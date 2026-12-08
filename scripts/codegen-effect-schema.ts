#!/usr/bin/env bun
/**
 * Operation-scoped GraphQL -> Effect v4 Schema code generator.
 *
 * Reads GitHub's official SDL (`schema/github.docs.graphql`) and bgh's
 * fragment/operation catalog (`src/graphql/operations.ts`), validates every
 * operation against GitHub's live schema, and emits lean, nominal, non-cyclic
 * TypeScript interfaces + Effect v4 Schemas to `src/generated/github-schemas.ts`
 * with zero runtime `graphql` dependency.
 */
import * as fs from "node:fs"
import * as path from "node:path"
import {
  buildSchema,
  getNamedType,
  isAbstractType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  Kind,
  parse,
  TypeInfo,
  validate,
  visit,
  visitWithTypeInfo,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLAbstractType,
  type GraphQLEnumType,
  type GraphQLField,
  type GraphQLInputObjectType,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLNullableInputType,
  type GraphQLNullableOutputType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode
} from "graphql"
import {
  GITHUB_FRAGMENTS,
  GITHUB_MUTATION_INPUT_TYPES,
  GITHUB_OPERATIONS
} from "../src/graphql/operations.ts"

const ROOT_DIR = path.resolve(import.meta.dir, "..")
export const DEFAULT_SCHEMA_PATH = path.join(ROOT_DIR, "schema", "github.docs.graphql")
export const DEFAULT_OUTPUT_PATH = path.join(ROOT_DIR, "src", "generated", "github-schemas.ts")

export interface DeprecatedFieldUsage {
  readonly operation: string
  readonly parentType: string
  readonly fieldName: string
  readonly reason: string
}

export interface CodegenResult {
  readonly code: string
  readonly stats: {
    readonly schemaTypes: number
    readonly operationsValidated: number
    readonly fragmentsEmitted: number
    readonly enumsEmitted: number
    readonly inputsEmitted: number
    readonly deprecatedUsages: ReadonlyArray<DeprecatedFieldUsage>
  }
}

interface ScalarSpec {
  readonly schema: string
  readonly ts: string
  readonly customAlias?: string
}

const SCALAR_MAP: Readonly<Record<string, ScalarSpec>> = {
  String: { schema: "str", ts: "string" },
  Int: { schema: "int", ts: "number" },
  Float: { schema: "num", ts: "number" },
  Boolean: { schema: "bool", ts: "boolean" },
  ID: { schema: "GitHubID", ts: "GitHubID", customAlias: "GitHubID" },
  URI: { schema: "GitHubURI", ts: "GitHubURI", customAlias: "GitHubURI" },
  DateTime: { schema: "GitHubDateTime", ts: "GitHubDateTime", customAlias: "GitHubDateTime" },
  GitObjectID: { schema: "GitObjectID", ts: "GitObjectID", customAlias: "GitObjectID" },
  GitTimestamp: { schema: "GitTimestamp", ts: "GitTimestamp", customAlias: "GitTimestamp" },
  BigInt: { schema: "GitHubBigInt", ts: "GitHubBigInt", customAlias: "GitHubBigInt" },
  HTML: { schema: "str", ts: "string" },
  Base64String: { schema: "str", ts: "string" },
  PreciseDateTime: { schema: "GitHubDateTime", ts: "GitHubDateTime", customAlias: "GitHubDateTime" },
  X509Certificate: { schema: "str", ts: "string" }
}

const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, "\n")

const toPascal = (raw: string): string =>
  raw.length === 0 ? "" : raw[0]!.toUpperCase() + raw.slice(1)

const indentBlock = (code: string, spaces: number): string => {
  const pad = " ".repeat(spaces)
  return code
    .split("\n")
    .map((line) => (line.length > 0 ? pad + line : line))
    .join("\n")
}

export const loadGitHubSchema = (schemaPath = DEFAULT_SCHEMA_PATH): GraphQLSchema => {
  if (!fs.existsSync(schemaPath)) {
    throw new Error(
      `GitHub GraphQL schema not found at ${schemaPath}. Run \`bun run schema:pull\` first.`
    )
  }
  const sdl = fs.readFileSync(schemaPath, "utf8")
  return buildSchema(sdl, { assumeValidSDL: true, assumeValid: true })
}

const collectReferencedFragments = (
  node: OperationDefinitionNode | FragmentDefinitionNode,
  allFragments: ReadonlyMap<string, FragmentDefinitionNode>,
  out = new Set<string>()
): ReadonlySet<string> => {
  visit(node, {
    FragmentSpread(spread) {
      const name = spread.name.value
      if (!out.has(name)) {
        out.add(name)
        const frag = allFragments.get(name)
        if (frag) {
          collectReferencedFragments(frag, allFragments, out)
        }
      }
    }
  })
  return out
}

const topoSortFragments = (
  fragments: ReadonlyMap<string, FragmentDefinitionNode>
): ReadonlyArray<FragmentDefinitionNode> => {
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: Array<FragmentDefinitionNode> = []

  const dfs = (name: string) => {
    if (visited.has(name)) return
    if (visiting.has(name)) {
      throw new Error(`Cyclic GraphQL fragment dependency involving "${name}".`)
    }
    const frag = fragments.get(name)
    if (!frag) return
    visiting.add(name)
    visit(frag, {
      FragmentSpread(spread) {
        dfs(spread.name.value)
      }
    })
    visiting.delete(name)
    visited.add(name)
    ordered.push(frag)
  }

  for (const name of fragments.keys()) {
    dfs(name)
  }
  return ordered
}

const hasConditionalDirective = (field: FieldNode): boolean =>
  (field.directives ?? []).some((d) => d.name.value === "include" || d.name.value === "skip")

interface RenderedExpr {
  readonly ts: string
  readonly schema: string
  /** True when the rendered type is a scalar, enum, or named type reference (not an inline struct). */
  readonly isLeaf: boolean
}

interface StructFieldSpec {
  readonly kind: "field"
  readonly key: string
  readonly ts: string
  readonly schema: string
  readonly optional: boolean
  readonly isLeaf: boolean
}

interface StructSpreadSpec {
  readonly kind: "spread"
  readonly fragName: string
}

type StructEntry = StructFieldSpec | StructSpreadSpec

interface HoistedDecl {
  readonly token: string
  readonly dedupKey: string
  readonly gqlTypeName: string
  readonly owners: Set<string>
  readonly candidateName: string
  readonly kind: "interface" | "union"
  readonly doc: string
  readonly extendsList?: ReadonlyArray<string>
  readonly entries?: ReadonlyArray<StructEntry>
  readonly unionMembers?: ReadonlyArray<{ readonly ts: string; readonly schema: string }>
}

const needsParenthesesInArray = (ts: string): boolean => ts.includes(" | ") || ts.includes(" & ")

export const generateGitHubEffectSchemas = (
  schemaPath = DEFAULT_SCHEMA_PATH
): CodegenResult => {
  const schema = loadGitHubSchema(schemaPath)
  const fragDoc = parse(GITHUB_FRAGMENTS)
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const def of fragDoc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def)
    }
  }

  const parsedOps = new Map<string, OperationDefinitionNode>()
  const validationErrors: Array<string> = []
  const deprecatedUsages: Array<DeprecatedFieldUsage> = []
  const seenDeprecations = new Set<string>()

  // 1. Parse and validate EVERY operation against GitHub's live schema
  for (const [opName, source] of Object.entries(GITHUB_OPERATIONS)) {
    const opDoc = parse(source)
    const opDef = opDoc.definitions.find(
      (d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION
    )
    if (!opDef) {
      throw new Error(`Operation "${opName}" did not contain an operation definition.`)
    }
    parsedOps.set(opName, opDef)

    const usedFrags = collectReferencedFragments(opDef, fragments)
    const combinedDoc: DocumentNode = {
      kind: Kind.DOCUMENT,
      definitions: [
        opDef,
        ...[...usedFrags]
          .map((n) => fragments.get(n))
          .filter((f): f is FragmentDefinitionNode => f !== undefined)
      ]
    }

    const errors = validate(schema, combinedDoc)
    for (const err of errors) {
      validationErrors.push(`[${opName}] ${err.message}`)
    }

    const typeInfo = new TypeInfo(schema)
    visit(
      combinedDoc,
      visitWithTypeInfo(typeInfo, {
        Field(node) {
          const fieldDef = typeInfo.getFieldDef()
          const parent = typeInfo.getParentType()
          if (fieldDef?.deprecationReason && parent) {
            const key = `${opName}:${parent.name}.${fieldDef.name}`
            if (!seenDeprecations.has(key)) {
              seenDeprecations.add(key)
              deprecatedUsages.push({
                operation: opName,
                parentType: parent.name,
                fieldName: fieldDef.name,
                reason: fieldDef.deprecationReason
              })
            }
          }
        }
      })
    )
  }

  if (validationErrors.length > 0) {
    throw new Error(
      `GraphQL schema validation failed with ${validationErrors.length} error(s):\n` +
        validationErrors.map((e) => `  - ${e}`).join("\n")
    )
  }

  // Track used enums, scalars, and fragments whose fields are spread into larger structs
  const usedEnums = new Map<string, GraphQLEnumType>()
  const usedScalars = new Set<string>()
  const spreadIntoStructs = new Set<string>()
  let usesUnknownTypename = false

  const registerScalar = (name: string): RenderedExpr => {
    const spec = SCALAR_MAP[name] ?? { schema: "str", ts: "string" }
    if (spec.customAlias) {
      usedScalars.add(spec.customAlias)
    }
    return { ts: spec.ts, schema: spec.schema, isLeaf: true }
  }

  const registerEnum = (enumType: GraphQLEnumType): RenderedExpr => {
    usedEnums.set(enumType.name, enumType)
    return { ts: enumType.name, schema: `${enumType.name}Schema`, isLeaf: true }
  }

  const getFieldDef = (
    parentType: GraphQLNamedType,
    fieldName: string
  ): GraphQLField<unknown, unknown> | undefined => {
    if (fieldName === "__typename") return undefined
    if (isObjectType(parentType) || (isAbstractType(parentType) && "getFields" in parentType)) {
      return parentType.getFields()[fieldName]
    }
    return undefined
  }

  // Hoisted auxiliary declarations (deduplicated by structural signature)
  const hoistedByKey = new Map<string, HoistedDecl>()
  const hoistedOrder: Array<HoistedDecl> = []
  let tokenCounter = 0

  const registerHoistedInterface = (opts: {
    readonly gqlTypeName: string
    readonly owner: string
    readonly candidateName: string
    readonly doc: string
    readonly extendsList: ReadonlyArray<string>
    readonly entries: ReadonlyArray<StructEntry>
  }): RenderedExpr => {
    const sig = JSON.stringify({
      kind: "interface",
      gqlTypeName: opts.gqlTypeName,
      extendsList: opts.extendsList,
      entries: opts.entries
    })
    const existing = hoistedByKey.get(sig)
    if (existing) {
      existing.owners.add(opts.owner)
      return { ts: existing.token, schema: `${existing.token}Schema`, isLeaf: true }
    }
    const token = `__HOIST_${++tokenCounter}__`
    const decl: HoistedDecl = {
      token,
      dedupKey: sig,
      gqlTypeName: opts.gqlTypeName,
      owners: new Set([opts.owner]),
      candidateName: opts.candidateName,
      kind: "interface",
      doc: opts.doc,
      extendsList: opts.extendsList,
      entries: opts.entries
    }
    hoistedByKey.set(sig, decl)
    hoistedOrder.push(decl)
    return { ts: token, schema: `${token}Schema`, isLeaf: true }
  }

  const registerHoistedUnion = (opts: {
    readonly gqlTypeName: string
    readonly owner: string
    readonly candidateName: string
    readonly doc: string
    readonly members: ReadonlyArray<{ readonly ts: string; readonly schema: string }>
  }): RenderedExpr => {
    const sig = JSON.stringify({
      kind: "union",
      gqlTypeName: opts.gqlTypeName,
      members: opts.members
    })
    const existing = hoistedByKey.get(sig)
    if (existing) {
      existing.owners.add(opts.owner)
      return { ts: existing.token, schema: `${existing.token}Schema`, isLeaf: true }
    }
    const token = `__HOIST_${++tokenCounter}__`
    const decl: HoistedDecl = {
      token,
      dedupKey: sig,
      gqlTypeName: opts.gqlTypeName,
      owners: new Set([opts.owner]),
      candidateName: opts.candidateName,
      kind: "union",
      doc: opts.doc,
      unionMembers: opts.members
    }
    hoistedByKey.set(sig, decl)
    hoistedOrder.push(decl)
    return { ts: token, schema: `${token}Schema`, isLeaf: true }
  }

  const renderInlineLeafStruct = (entries: ReadonlyArray<StructFieldSpec>): RenderedExpr => {
    if (entries.length === 0) {
      return { ts: "Record<string, never>", schema: "struct<Record<string, never>>({})", isLeaf: true }
    }
    const tsParts = entries.map((e) =>
      e.optional ? `readonly ${e.key}?: ${e.ts} | undefined` : `readonly ${e.key}: ${e.ts}`
    )
    const ts = `{ ${tsParts.join("; ")} }`
    const schemaParts = entries.map((e) => `${e.key}: ${e.schema}`)
    const schemaExpr = `struct<${ts}>({ ${schemaParts.join(", ")} })`
    return { ts, schema: schemaExpr, isLeaf: false }
  }

  const renderFieldEntry = (
    parentType: GraphQLNamedType,
    field: FieldNode,
    concreteTypeName: string | undefined,
    owner: string,
    pathPrefix: string
  ): StructFieldSpec => {
    const responseKey = field.alias?.value ?? field.name.value
    if (field.name.value === "__typename") {
      const ts = concreteTypeName ? JSON.stringify(concreteTypeName) : "string"
      const schemaExpr = concreteTypeName
        ? `lit(${JSON.stringify(concreteTypeName)})`
        : "str"
      return {
        kind: "field",
        key: responseKey,
        ts,
        schema: schemaExpr,
        optional: false,
        isLeaf: true
      }
    }
    const fieldDef = getFieldDef(parentType, field.name.value)
    if (!fieldDef) {
      throw new Error(
        `Internal codegen error: field "${field.name.value}" not found on "${parentType.name}".`
      )
    }
    const pascalKey = toPascal(responseKey)
    const childPrefix = pathPrefix.endsWith(pascalKey)
      ? `${pathPrefix}Payload`
      : `${pathPrefix}${pascalKey}`
    const rendered = renderOutputType(fieldDef.type, field.selectionSet, owner, childPrefix)
    const conditional = hasConditionalDirective(field)
    return {
      kind: "field",
      key: responseKey,
      ts: rendered.ts,
      schema: conditional ? `opt(${rendered.schema})` : rendered.schema,
      optional: conditional,
      isLeaf: rendered.isLeaf
    }
  }

  const renderOutputType = (
    gqlType: GraphQLOutputType,
    selectionSet: SelectionSetNode | undefined,
    owner: string,
    pathPrefix: string
  ): RenderedExpr => {
    if (isNonNullType(gqlType)) {
      return renderNonNullOutputType(gqlType.ofType, selectionSet, owner, pathPrefix)
    }
    const inner = renderNonNullOutputType(gqlType, selectionSet, owner, pathPrefix)
    return {
      ts: `${inner.ts} | null`,
      schema: `nullable(${inner.schema})`,
      isLeaf: inner.isLeaf
    }
  }

  const renderNonNullOutputType = (
    gqlType: GraphQLNullableOutputType,
    selectionSet: SelectionSetNode | undefined,
    owner: string,
    pathPrefix: string
  ): RenderedExpr => {
    if (isListType(gqlType)) {
      const elem = renderOutputType(gqlType.ofType, selectionSet, owner, pathPrefix)
      const elemTs = needsParenthesesInArray(elem.ts) ? `(${elem.ts})` : elem.ts
      return {
        ts: `ReadonlyArray<${elem.ts}>`,
        schema: `list(${elem.schema})`,
        isLeaf: elem.isLeaf && elemTs.indexOf("{") === -1
      }
    }
    if (isScalarType(gqlType)) {
      return registerScalar(gqlType.name)
    }
    if (isEnumType(gqlType)) {
      return registerEnum(gqlType)
    }
    if (!selectionSet) {
      return { ts: "unknown", schema: "Schema.Unknown", isLeaf: true }
    }
    return renderNestedSelectionSet(gqlType, selectionSet, owner, pathPrefix)
  }

  const collectConcreteEntries = (
    parentType: GraphQLObjectType,
    selectionSet: SelectionSetNode,
    owner: string,
    pathPrefix: string
  ): { readonly spreads: Array<string>; readonly entries: Array<StructEntry> } => {
    const entries: Array<StructEntry> = []
    const spreads: Array<string> = []
    const seenKeys = new Set<string>()
    const seenSpreads = new Set<string>()

    const addSpread = (fragName: string) => {
      if (!seenSpreads.has(fragName)) {
        seenSpreads.add(fragName)
        spreads.push(fragName)
        entries.push({ kind: "spread", fragName })
      }
    }

    for (const sel of selectionSet.selections) {
      if (sel.kind === Kind.FIELD) {
        const entry = renderFieldEntry(parentType, sel, parentType.name, owner, pathPrefix)
        if (!seenKeys.has(entry.key)) {
          seenKeys.add(entry.key)
          entries.push(entry)
        }
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        addSpread(sel.name.value)
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const condName = sel.typeCondition?.name.value
        if (!condName || condName === parentType.name) {
          for (const sub of sel.selectionSet.selections) {
            if (sub.kind === Kind.FIELD) {
              const entry = renderFieldEntry(parentType, sub, parentType.name, owner, pathPrefix)
              if (!seenKeys.has(entry.key)) {
                seenKeys.add(entry.key)
                entries.push(entry)
              }
            } else if (sub.kind === Kind.FRAGMENT_SPREAD) {
              addSpread(sub.name.value)
            }
          }
        }
      }
    }

    return { spreads, entries }
  }

  const buildAbstractUnionMembers = (
    parentType: GraphQLAbstractType,
    selectionSet: SelectionSetNode,
    owner: string,
    unionCandidateName: string
  ):
    | { readonly kind: "struct"; readonly entries: ReadonlyArray<StructFieldSpec> }
    | {
        readonly kind: "union"
        readonly members: ReadonlyArray<{ readonly ts: string; readonly schema: string }>
      } => {
    const baseFields: Array<FieldNode> = []
    const branches = new Map<
      string,
      {
        readonly concreteType: GraphQLObjectType
        readonly fields: Array<FieldNode>
        readonly spreads: Array<string>
      }
    >()

    const ensureBranch = (typeName: string) => {
      let b = branches.get(typeName)
      if (!b) {
        const resolved = schema.getType(typeName)
        if (!isObjectType(resolved)) {
          throw new Error(
            `Expected concrete object type "${typeName}" on abstract "${parentType.name}".`
          )
        }
        b = { concreteType: resolved, fields: [], spreads: [] }
        branches.set(typeName, b)
      }
      return b
    }

    const processSelections = (sels: SelectionSetNode["selections"]) => {
      for (const sel of sels) {
        if (sel.kind === Kind.FIELD) {
          baseFields.push(sel)
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          const condName = sel.typeCondition?.name.value
          if (!condName) {
            processSelections(sel.selectionSet.selections)
            continue
          }
          const resolved = schema.getType(condName)
          if (resolved && isAbstractType(resolved)) {
            processSelections(sel.selectionSet.selections)
            continue
          }
          const branch = ensureBranch(condName)
          for (const sub of sel.selectionSet.selections) {
            if (sub.kind === Kind.FIELD) {
              branch.fields.push(sub)
            } else if (sub.kind === Kind.FRAGMENT_SPREAD) {
              branch.spreads.push(sub.name.value)
            }
          }
        } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
          const frag = fragments.get(sel.name.value)
          if (!frag) continue
          const condName = frag.typeCondition.name.value
          const resolved = schema.getType(condName)
          if (resolved && isAbstractType(resolved)) {
            processSelections(frag.selectionSet.selections)
            continue
          }
          const branch = ensureBranch(condName)
          branch.spreads.push(sel.name.value)
        }
      }
    }

    processSelections(selectionSet.selections)

    if (branches.size === 0) {
      const entries = baseFields.map((f) =>
        renderFieldEntry(parentType, f, undefined, owner, unionCandidateName)
      )
      return { kind: "struct", entries }
    }

    const selectsTypename = baseFields.some((f) => f.name.value === "__typename")
    const nonTypenameBaseFields = baseFields.filter((f) => f.name.value !== "__typename")

    const members: Array<{ readonly ts: string; readonly schema: string }> = []
    const ownerStem = owner.replace(/Fields$/, "")
    for (const [typeName, branch] of branches) {
      // Fast-path: single named fragment spread that already selects `__typename`
      if (
        nonTypenameBaseFields.length === 0 &&
        branch.fields.length === 0 &&
        branch.spreads.length === 1
      ) {
        const fragName = branch.spreads[0]!
        const frag = fragments.get(fragName)
        const fragSelectsTypename = frag?.selectionSet.selections.some(
          (s) => s.kind === Kind.FIELD && s.name.value === "__typename"
        )
        if (!selectsTypename || fragSelectsTypename) {
          members.push({ ts: fragName, schema: `${fragName}Schema` })
          continue
        }
      }

      const entries: Array<StructEntry> = []
      const extendsList: Array<string> = []
      const seen = new Set<string>()
      const branchCandidateName = `${ownerStem}${typeName}`

      if (selectsTypename) {
        seen.add("__typename")
        entries.push({
          kind: "field",
          key: "__typename",
          ts: JSON.stringify(typeName),
          schema: `lit(${JSON.stringify(typeName)})`,
          optional: false,
          isLeaf: true
        })
      }
      for (const f of nonTypenameBaseFields) {
        const entry = renderFieldEntry(branch.concreteType, f, typeName, owner, branchCandidateName)
        if (!seen.has(entry.key)) {
          seen.add(entry.key)
          entries.push(entry)
        }
      }
      for (const spread of branch.spreads) {
        spreadIntoStructs.add(spread)
        extendsList.push(spread)
        entries.push({ kind: "spread", fragName: spread })
      }
      for (const f of branch.fields) {
        const entry = renderFieldEntry(branch.concreteType, f, typeName, owner, branchCandidateName)
        if (!seen.has(entry.key)) {
          seen.add(entry.key)
          entries.push(entry)
        }
      }

      const ref = registerHoistedInterface({
        gqlTypeName: `${parentType.name}_${typeName}`,
        owner,
        candidateName: branchCandidateName,
        doc: `\`${typeName}\` branch of \`${parentType.name}\`.`,
        extendsList,
        entries
      })
      members.push({ ts: ref.ts, schema: ref.schema })
    }

    const possibleTypes = schema.getPossibleTypes(parentType)
    const handledNames = [...branches.keys()]
    const uncoveredNames = possibleTypes
      .map((t) => t.name)
      .filter((name) => !branches.has(name))
      .sort()

    if (selectsTypename && nonTypenameBaseFields.length === 0) {
      if (uncoveredNames.length > 0 && uncoveredNames.length <= 8) {
        const uncoveredTs = uncoveredNames.map((n) => JSON.stringify(n)).join(" | ")
        const uncoveredList = uncoveredNames.map((n) => JSON.stringify(n)).join(", ")
        const otherRef = registerHoistedInterface({
          gqlTypeName: `${parentType.name}_Other`,
          owner,
          candidateName: `${ownerStem}Other`,
          doc: `Uncovered concrete \`${parentType.name}\` variants.`,
          extendsList: [],
          entries: [
            {
              kind: "field",
              key: "__typename",
              ts: uncoveredTs,
              schema: `lits([${uncoveredList}])`,
              optional: false,
              isLeaf: true
            }
          ]
        })
        members.push({ ts: otherRef.ts, schema: otherRef.schema })
        const allKnownList = [...handledNames, ...uncoveredNames]
          .map((n) => JSON.stringify(n))
          .join(", ")
        usesUnknownTypename = true
        members.push({
          ts: "UnknownTypename",
          schema: `unknownTypenameMember([${allKnownList}])`
        })
      } else {
        const handledList = handledNames.map((n) => JSON.stringify(n)).join(", ")
        usesUnknownTypename = true
        members.push({
          ts: "UnknownTypename",
          schema: `unknownTypenameMember([${handledList}])`
        })
      }
    } else if (uncoveredNames.length > 0) {
      const fallbackEntries: Array<StructEntry> = []
      if (selectsTypename) {
        const uncoveredTs = uncoveredNames.map((n) => JSON.stringify(n)).join(" | ")
        const uncoveredList = uncoveredNames.map((n) => JSON.stringify(n)).join(", ")
        fallbackEntries.push({
          kind: "field",
          key: "__typename",
          ts: uncoveredTs,
          schema: `lits([${uncoveredList}])`,
          optional: false,
          isLeaf: true
        })
      }
      for (const f of nonTypenameBaseFields) {
        fallbackEntries.push(
          renderFieldEntry(parentType, f, undefined, owner, `${ownerStem}Other`)
        )
      }
      const otherRef = registerHoistedInterface({
        gqlTypeName: `${parentType.name}_Other`,
        owner,
        candidateName: `${ownerStem}Other`,
        doc: `Fallback concrete \`${parentType.name}\` variants.`,
        extendsList: [],
        entries: fallbackEntries
      })
      members.push({ ts: otherRef.ts, schema: otherRef.schema })
    }

    return { kind: "union", members }
  }

  const renderNestedSelectionSet = (
    parentType: GraphQLNamedType,
    selectionSet: SelectionSetNode,
    owner: string,
    pathPrefix: string
  ): RenderedExpr => {
    // Fast-path: single fragment spread targeting this exact type (concrete OR abstract)
    if (
      selectionSet.selections.length === 1 &&
      selectionSet.selections[0]!.kind === Kind.FRAGMENT_SPREAD
    ) {
      const fragName = selectionSet.selections[0]!.name.value
      const frag = fragments.get(fragName)
      if (frag && frag.typeCondition.name.value === parentType.name) {
        return { ts: fragName, schema: `${fragName}Schema`, isLeaf: true }
      }
    }

    if (isObjectType(parentType)) {
      const { spreads, entries } = collectConcreteEntries(parentType, selectionSet, owner, pathPrefix)
      if (entries.length === 1 && entries[0]!.kind === "spread") {
        const fragName = entries[0]!.fragName
        return { ts: fragName, schema: `${fragName}Schema`, isLeaf: true }
      }

      // Keep simple flat leaf structs (<= 2 scalar/enum fields, no spreads) inline for readability
      const allSimpleLeafFields =
        spreads.length === 0 &&
        entries.length <= 2 &&
        entries.every((e): e is StructFieldSpec => e.kind === "field" && e.isLeaf)

      if (allSimpleLeafFields) {
        return renderInlineLeafStruct(entries as ReadonlyArray<StructFieldSpec>)
      }

      for (const sp of spreads) {
        spreadIntoStructs.add(sp)
      }
      return registerHoistedInterface({
        gqlTypeName: parentType.name,
        owner,
        candidateName: pathPrefix,
        doc: `Nested selection on GraphQL \`${parentType.name}\`.`,
        extendsList: spreads,
        entries
      })
    }

    if (isAbstractType(parentType)) {
      const built = buildAbstractUnionMembers(parentType, selectionSet, owner, pathPrefix)
      if (built.kind === "struct") {
        const allSimpleLeaf =
          built.entries.length <= 2 && built.entries.every((e) => e.isLeaf)
        if (allSimpleLeaf) {
          return renderInlineLeafStruct(built.entries)
        }
        return registerHoistedInterface({
          gqlTypeName: parentType.name,
          owner,
          candidateName: pathPrefix,
          doc: `Interface selection on GraphQL \`${parentType.name}\`.`,
          extendsList: [],
          entries: built.entries
        })
      }

      const unionCandidate =
        parentType.name === "StatusCheckRollupContext"
          ? `${owner.replace(/Contexts(Lite|Detailed)Fields$/, "Context$1")}`
          : `${owner.replace(/Fields$/, "")}${parentType.name}`
      return registerHoistedUnion({
        gqlTypeName: parentType.name,
        owner,
        candidateName: unionCandidate,
        doc: `Discriminated union on GraphQL \`${parentType.name}\`.`,
        members: built.members
      })
    }

    return { ts: "unknown", schema: "Schema.Unknown", isLeaf: true }
  }

  interface TopLevelDecl {
    readonly name: string
    readonly doc: string
    readonly kind: "interface" | "union"
    readonly isFragment: boolean
    readonly extendsList?: ReadonlyArray<string>
    readonly entries?: ReadonlyArray<StructEntry>
    readonly unionMembers?: ReadonlyArray<{ readonly ts: string; readonly schema: string }>
  }

  // 2. Collect top-level Fragment IR in topological dependency order
  const orderedFragments = topoSortFragments(fragments)
  const fragmentDecls: Array<TopLevelDecl> = []
  for (const frag of orderedFragments) {
    const fragName = frag.name.value
    const targetType = schema.getType(frag.typeCondition.name.value)
    if (!targetType) {
      throw new Error(
        `Fragment "${fragName}" targets unknown type "${frag.typeCondition.name.value}".`
      )
    }
    if (isObjectType(targetType)) {
      const { spreads, entries } = collectConcreteEntries(
        targetType,
        frag.selectionSet,
        fragName,
        fragName
      )
      for (const sp of spreads) {
        spreadIntoStructs.add(sp)
      }
      fragmentDecls.push({
        name: fragName,
        doc: `GraphQL fragment \`${fragName}\` on \`${targetType.name}\`.`,
        kind: "interface",
        isFragment: true,
        extendsList: spreads,
        entries
      })
    } else if (isAbstractType(targetType)) {
      const built = buildAbstractUnionMembers(targetType, frag.selectionSet, fragName, fragName)
      if (built.kind === "struct") {
        fragmentDecls.push({
          name: fragName,
          doc: `GraphQL fragment \`${fragName}\` on \`${targetType.name}\`.`,
          kind: "interface",
          isFragment: true,
          extendsList: [],
          entries: built.entries
        })
      } else {
        fragmentDecls.push({
          name: fragName,
          doc: `GraphQL fragment \`${fragName}\` on \`${targetType.name}\`.`,
          kind: "union",
          isFragment: true,
          unionMembers: built.members
        })
      }
    } else {
      throw new Error(`Unsupported fragment target kind for "${fragName}".`)
    }
  }

  // 3. Collect top-level Operation response IR
  const operationDecls: Array<TopLevelDecl> = []
  const operationNames: Array<string> = []
  for (const [opName, opDef] of parsedOps) {
    const rootType =
      opDef.operation === "mutation" ? schema.getMutationType() : schema.getQueryType()
    if (!rootType) {
      throw new Error(`Schema is missing root ${opDef.operation} type.`)
    }
    const { spreads, entries } = collectConcreteEntries(
      rootType,
      opDef.selectionSet,
      opName,
      opName
    )
    for (const sp of spreads) {
      spreadIntoStructs.add(sp)
    }
    operationDecls.push({
      name: `${opName}Data`,
      doc: `Response \`data\` schema for GraphQL ${opDef.operation} \`${opName}\`.`,
      kind: "interface",
      isFragment: false,
      extendsList: spreads,
      entries
    })
    operationNames.push(opName)
  }

  // 4. Collect and topologically sort Mutation Input schemas
  const inputOrdered: Array<GraphQLInputObjectType> = []
  const inputVisited = new Set<string>()
  const inputVisiting = new Set<string>()

  const visitInputType = (inputType: GraphQLInputObjectType) => {
    if (inputVisited.has(inputType.name)) return
    if (inputVisiting.has(inputType.name)) {
      throw new Error(
        `Cyclic GraphQL input type "${inputType.name}" is not supported without Schema.suspend.`
      )
    }
    inputVisiting.add(inputType.name)
    for (const field of Object.values(inputType.getFields())) {
      const named = getNamedType(field.type)
      if (isInputObjectType(named)) {
        visitInputType(named)
      } else if (isEnumType(named)) {
        registerEnum(named)
      } else if (isScalarType(named)) {
        registerScalar(named.name)
      }
    }
    inputVisiting.delete(inputType.name)
    inputVisited.add(inputType.name)
    inputOrdered.push(inputType)
  }

  for (const name of GITHUB_MUTATION_INPUT_TYPES) {
    const t = schema.getType(name)
    if (!isInputObjectType(t)) {
      throw new Error(`Input type "${name}" not found in GitHub GraphQL schema.`)
    }
    visitInputType(t)
  }

  const renderInputType = (gqlType: GraphQLInputType): RenderedExpr => {
    if (isNonNullType(gqlType)) {
      return renderNonNullInputType(gqlType.ofType)
    }
    const inner = renderNonNullInputType(gqlType)
    return {
      ts: `${inner.ts} | null`,
      schema: `nullableCodec(${inner.schema})`,
      isLeaf: inner.isLeaf
    }
  }

  const renderNonNullInputType = (gqlType: GraphQLNullableInputType): RenderedExpr => {
    if (isListType(gqlType)) {
      const elem = renderInputType(gqlType.ofType)
      return {
        ts: `ReadonlyArray<${elem.ts}>`,
        schema: `listCodec(${elem.schema})`,
        isLeaf: elem.isLeaf
      }
    }
    if (isScalarType(gqlType)) {
      return registerScalar(gqlType.name)
    }
    if (isEnumType(gqlType)) {
      return registerEnum(gqlType)
    }
    return { ts: gqlType.name, schema: `${gqlType.name}Schema`, isLeaf: true }
  }

  // 5. Assign clean, collision-free names to all hoisted declarations
  const reservedNames = new Set<string>([
    "UnknownTypename",
    "GitHubOperationDataSchemaMap",
    "GitHubOperationDataSchemas",
    ...usedScalars,
    ...usedEnums.keys(),
    ...fragmentDecls.map((d) => d.name),
    ...operationDecls.map((d) => d.name),
    ...inputOrdered.map((i) => i.name)
  ])

  const tokenToName = new Map<string, string>()

  const claimName = (preferred: string): string => {
    let candidate = preferred
    if (!reservedNames.has(candidate)) {
      reservedNames.add(candidate)
      return candidate
    }
    let idx = 2
    while (reservedNames.has(`${candidate}${idx}`)) {
      idx++
    }
    const finalName = `${candidate}${idx}`
    reservedNames.add(finalName)
    return finalName
  }

  // Clean up repetitive `Fields` suffixes in candidate names (e.g. `PRCoreBaseFieldsReviews` -> `PRCoreBaseReviews`)
  const tidyCandidateName = (name: string): string =>
    name
      .replace(/Fields(?=[A-Z])/g, "")
      .replace(/Nodes$/g, "Node")
      .replace(/CommitsNodesCommit$/g, "CommitNode")

  for (const decl of hoistedOrder) {
    const isShared = decl.owners.size > 1
    let preferred: string
    if (isShared && !decl.gqlTypeName.includes("_")) {
      preferred = decl.gqlTypeName
    } else {
      preferred = tidyCandidateName(decl.candidateName)
    }
    tokenToName.set(decl.token, claimName(preferred))
  }

  const resolveTokens = (text: string): string =>
    text.replace(/__HOIST_\d+__/g, (tok) => tokenToName.get(tok) ?? tok)

  const emitInterfaceAndSchema = (opts: {
    readonly name: string
    readonly doc: string
    readonly extendsList: ReadonlyArray<string>
    readonly entries: ReadonlyArray<StructEntry>
    readonly emitFieldsConst: boolean
  }): string => {
    const extClause =
      opts.extendsList.length > 0 ? ` extends ${opts.extendsList.join(", ")}` : ""

    const fieldTypeLines = opts.entries
      .filter((e): e is StructFieldSpec => e.kind === "field")
      .map((e) =>
        e.optional
          ? `  readonly ${e.key}?: ${resolveTokens(e.ts)} | undefined`
          : `  readonly ${e.key}: ${resolveTokens(e.ts)}`
      )

    const interfaceDecl =
      fieldTypeLines.length > 0
        ? `export interface ${opts.name}${extClause} {\n${fieldTypeLines.join("\n")}\n}`
        : `export interface ${opts.name}${extClause} {}`

    const schemaLines = opts.entries.map((e) =>
      e.kind === "spread"
        ? `  ...${e.fragName}Fields`
        : `  ${e.key}: ${resolveTokens(e.schema)}`
    )

    const schemaObj = schemaLines.length > 0 ? `{\n${schemaLines.join(",\n")}\n}` : `{}`

    const schemaDecl = opts.emitFieldsConst
      ? `const ${opts.name}Fields: DecoderFields<${opts.name}> = ${schemaObj}\n` +
        `export const ${opts.name}Schema: Schema.Decoder<${opts.name}> = struct(${opts.name}Fields)`
      : `export const ${opts.name}Schema: Schema.Decoder<${opts.name}> = struct<${opts.name}>(${schemaObj})`

    return `/** ${opts.doc} */\n${interfaceDecl}\n${schemaDecl}`
  }

  const emitUnionAndSchema = (opts: {
    readonly name: string
    readonly doc: string
    readonly members: ReadonlyArray<{ readonly ts: string; readonly schema: string }>
  }): string => {
    const tsLines = opts.members.map((m) => `  | ${resolveTokens(m.ts)}`)
    const schemaLines = opts.members.map((m) => `  ${resolveTokens(m.schema)}`)
    return (
      `/** ${opts.doc} */\n` +
      `export type ${opts.name} =\n${tsLines.join("\n")}\n` +
      `export const ${opts.name}Schema: Schema.Decoder<${opts.name}> = unionOf<${opts.name}>()([\n` +
      `${schemaLines.join(",\n")}\n])`
    )
  }

  // Emit Scalars
  const scalarDefs: Array<string> = []
  const orderedScalars = [...usedScalars].sort()
  for (const alias of orderedScalars) {
    if (alias === "GitHubBigInt") {
      scalarDefs.push(
        `export type GitHubBigInt = number | string\n` +
          `export const GitHubBigInt: Schema.Codec<GitHubBigInt> = Schema.Union([Schema.Int, Schema.String])`
      )
    } else {
      scalarDefs.push(
        `export type ${alias} = string\n` +
          `export const ${alias}: Schema.Codec<${alias}> = Schema.String`
      )
    }
  }

  // Emit Open Enums
  const enumBlocks: Array<string> = []
  const sortedEnums = [...usedEnums.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const enumType of sortedEnums) {
    const values = enumType.getValues().map((v) => JSON.stringify(v.name))
    const inlineUnion = `${values.join(" | ")} | (string & {})`
    const tsDecl =
      inlineUnion.length <= 88
        ? `export type ${enumType.name} = ${inlineUnion}`
        : `export type ${enumType.name} =\n${values.map((v) => `  | ${v}`).join("\n")}\n  | (string & {})`
    const inlineList = values.join(", ")
    const literalsArg =
      inlineList.length <= 72
        ? `[${inlineList}]`
        : `[\n${indentBlock(values.join(",\n"), 2)}\n]`
    enumBlocks.push(
      `/** Open GraphQL enum \`${enumType.name}\` (autocompletes known values, tolerates future GitHub additions). */\n` +
        `${tsDecl}\n` +
        `export const ${enumType.name}Schema: Schema.Codec<${enumType.name}> = openEnum(${literalsArg})`
    )
  }

  // Emit Hoisted Nested & Union Types in dependency order
  // Note: some hoisted types reference fragments (e.g. `IssueConnection` references `LinkedIssueFieldsSchema`)
  // while fragments also reference hoisted types (e.g. `IssueCoreFields` references `IssueConnectionSchema`).
  // So we emit hoisted types interleaved right before the fragment/operation that first needs them!
  const emittedHoisted = new Set<string>()
  const emitHoistedDeps = (text: string, out: Array<string>): void => {
    for (const match of text.matchAll(/__HOIST_\d+__/g)) {
      const tok = match[0]!
      if (emittedHoisted.has(tok)) continue
      const decl = hoistedOrder.find((d) => d.token === tok)
      if (!decl) continue
      emittedHoisted.add(tok)
      // Emit transitive hoisted dependencies first
      const innerText =
        decl.kind === "interface"
          ? (decl.entries ?? [])
              .map((e) => (e.kind === "field" ? `${e.ts} ${e.schema}` : ""))
              .join(" ")
          : (decl.unionMembers ?? []).map((m) => `${m.ts} ${m.schema}`).join(" ")
      emitHoistedDeps(innerText, out)
      const name = tokenToName.get(tok)!
      if (decl.kind === "interface") {
        out.push(
          emitInterfaceAndSchema({
            name,
            doc: decl.doc,
            extendsList: decl.extendsList ?? [],
            entries: decl.entries ?? [],
            emitFieldsConst: false
          })
        )
      } else {
        out.push(
          emitUnionAndSchema({
            name,
            doc: decl.doc,
            members: decl.unionMembers ?? []
          })
        )
      }
    }
  }

  const fragmentBlocks: Array<string> = []
  for (const decl of fragmentDecls) {
    const depScan =
      decl.kind === "interface"
        ? (decl.entries ?? [])
            .map((e) => (e.kind === "field" ? `${e.ts} ${e.schema}` : ""))
            .join(" ")
        : (decl.unionMembers ?? []).map((m) => `${m.ts} ${m.schema}`).join(" ")
    emitHoistedDeps(depScan, fragmentBlocks)
    if (decl.kind === "interface") {
      fragmentBlocks.push(
        emitInterfaceAndSchema({
          name: decl.name,
          doc: decl.doc,
          extendsList: decl.extendsList ?? [],
          entries: decl.entries ?? [],
          emitFieldsConst: spreadIntoStructs.has(decl.name)
        })
      )
    } else {
      fragmentBlocks.push(
        emitUnionAndSchema({
          name: decl.name,
          doc: decl.doc,
          members: decl.unionMembers ?? []
        })
      )
    }
  }

  const operationBlocks: Array<string> = []
  for (const decl of operationDecls) {
    const depScan = (decl.entries ?? [])
      .map((e) => (e.kind === "field" ? `${e.ts} ${e.schema}` : ""))
      .join(" ")
    emitHoistedDeps(depScan, operationBlocks)
    operationBlocks.push(
      emitInterfaceAndSchema({
        name: decl.name,
        doc: decl.doc,
        extendsList: decl.extendsList ?? [],
        entries: decl.entries ?? [],
        emitFieldsConst: false
      })
    )
  }

  const operationMapInterfaceLines = operationNames.map(
    (opName) => `  readonly ${opName}: Schema.Decoder<${opName}Data>`
  )
  const operationMapValueLines = operationNames.map(
    (opName) => `  ${opName}: ${opName}DataSchema`
  )

  // Emit Mutation Input Schemas (Codec for bidirectional decode + encode)
  const inputBlocks: Array<string> = []
  for (const inputObj of inputOrdered) {
    const tsLines: Array<string> = []
    const fieldLines: Array<string> = []
    for (const f of Object.values(inputObj.getFields())) {
      const required = isNonNullType(f.type) && f.defaultValue === undefined
      const rendered = renderInputType(f.type)
      if (required) {
        tsLines.push(`  readonly ${f.name}: ${rendered.ts}`)
        fieldLines.push(`  ${f.name}: ${rendered.schema}`)
      } else {
        tsLines.push(`  readonly ${f.name}?: ${rendered.ts} | undefined`)
        fieldLines.push(`  ${f.name}: optCodec(${rendered.schema})`)
      }
    }
    inputBlocks.push(
      `/** GraphQL input type \`${inputObj.name}\`. */\n` +
        `export interface ${inputObj.name} {\n${tsLines.join("\n")}\n}\n` +
        `export const ${inputObj.name}Schema: Schema.Codec<${inputObj.name}> = codecStruct<${inputObj.name}>({\n${fieldLines.join(",\n")}\n})`
    )
  }

  const schemaTypesCount = Object.keys(schema.getTypeMap()).filter((n) => !n.startsWith("__")).length
  const deprecationNote =
    deprecatedUsages.length > 0
      ? ` *\n * Deprecated fields currently referenced (${deprecatedUsages.length}):\n` +
        deprecatedUsages
          .map(
            (d) =>
              ` *   - ${d.operation}: ${d.parentType}.${d.fieldName} (${d.reason.replace(/\s+/g, " ").trim()})`
          )
          .join("\n")
      : ` *\n * Deprecated fields referenced: 0`

  const unknownTypenameBlock = usesUnknownTypename
    ? [
        `/** Forward-compatible fallback branch for future GraphQL concrete union/interface members. */`,
        `export interface UnknownTypename {`,
        `  readonly __typename: "__Unknown"`,
        `  readonly rawTypename: string`,
        `}`,
        ``,
        `const unknownTypenameMember = (known: ReadonlyArray<string>): Schema.Decoder<UnknownTypename> =>`,
        `  Schema.Struct({`,
        `    __typename: Schema.String.pipe(`,
        `      Schema.check(`,
        `        Schema.makeFilter((s) => !known.includes(s), {`,
        `          title: \`TypenameOtherThan(\${known.join("|")})\``,
        `        })`,
        `      )`,
        `    )`,
        `  }).pipe(`,
        `    Schema.decodeTo(`,
        `      Schema.Struct({`,
        `        __typename: Schema.Literal("__Unknown"),`,
        `        rawTypename: Schema.String`,
        `      }),`,
        `      {`,
        `        decode: SchemaGetter.transform((raw) => ({`,
        `          __typename: "__Unknown" as const,`,
        `          rawTypename: raw.__typename`,
        `        })),`,
        `        encode: SchemaGetter.transform((decoded) => ({`,
        `          __typename: decoded.rawTypename`,
        `        }))`,
        `      }`,
        `    )`,
        `  )`
      ].join("\n")
    : ""

  const code = [
    `/* eslint-disable */`,
    `/**`,
    ` * AUTO-GENERATED by \`scripts/codegen-effect-schema.ts\` from \`schema/github.docs.graphql\`.`,
    ` * Do not edit by hand — regenerate with \`bun run schema:codegen\`.`,
    ` *`,
    ` * Source schema : ${schemaTypesCount} GitHub GraphQL types`,
    ` * Generated     : ${enumBlocks.length} open enums, ${fragmentDecls.length} fragments, ${operationDecls.length} operations, ${inputBlocks.length} mutation inputs`,
    ` * Runtime deps  : effect only (zero graphql dependency in compiled binary)`,
    deprecationNote,
    ` */`,
    `import { Schema, SchemaGetter } from "effect"`,
    ``,
    `// Thin statically-checked combinator wrappers that verify every field & union`,
    `// branch against its nominal TypeScript interface without expanding Effect's`,
    `// deep internal Struct/Union AST types at every call site.`,
    `interface DecoderLike<out T> {`,
    `  readonly ast: Schema.Top["ast"]`,
    `  readonly Type: T`,
    `}`,
    `interface CodecLike<out T, out E = T> extends DecoderLike<T> {`,
    `  readonly Encoded: E`,
    `}`,
    `interface OptionalDecoderLike<out T> extends DecoderLike<T> {`,
    `  readonly "~type.optionality": "optional"`,
    `}`,
    `interface OptionalCodecLike<out T, out E = T> extends CodecLike<T, E> {`,
    `  readonly "~type.optionality": "optional"`,
    `  readonly "~encoded.optionality": "optional"`,
    `}`,
    `type DecoderFields<T> = {`,
    `  readonly [K in keyof T]-?: undefined extends T[K]`,
    `    ? OptionalDecoderLike<T[K]>`,
    `    : DecoderLike<T[K]>`,
    `}`,
    `type CodecFields<T> = {`,
    `  readonly [K in keyof T]-?: undefined extends T[K]`,
    `    ? OptionalCodecLike<T[K]>`,
    `    : CodecLike<T[K]>`,
    `}`,
    ``,
    `const str: CodecLike<string> = Schema.String`,
    `const int: CodecLike<number> = Schema.Int`,
    `const num: CodecLike<number> = Schema.Number`,
    `const bool: CodecLike<boolean> = Schema.Boolean`,
    `const lit = <const L extends string>(value: L): CodecLike<L> => Schema.Literal(value)`,
    `const lits = <const L extends ReadonlyArray<string>>(values: L): CodecLike<L[number]> =>`,
    `  Schema.Literals(values)`,
    `const nullable = <T>(s: DecoderLike<T>): DecoderLike<T | null> =>`,
    `  Schema.NullOr(s as unknown as Schema.Decoder<T>)`,
    `const nullableCodec = <T>(s: CodecLike<T>): CodecLike<T | null> =>`,
    `  Schema.NullOr(s as unknown as Schema.Codec<T>)`,
    `const list = <T>(s: DecoderLike<T>): DecoderLike<ReadonlyArray<T>> =>`,
    `  Schema.Array(s as unknown as Schema.Decoder<T>)`,
    `const listCodec = <T>(s: CodecLike<T>): CodecLike<ReadonlyArray<T>> =>`,
    `  Schema.Array(s as unknown as Schema.Codec<T>)`,
    `const opt = <T>(s: DecoderLike<T>): OptionalDecoderLike<T | undefined> =>`,
    `  Schema.optional(s as unknown as Schema.Decoder<T>)`,
    `const optCodec = <T>(s: CodecLike<T>): OptionalCodecLike<T | undefined> =>`,
    `  Schema.optional(s as unknown as Schema.Codec<T>)`,
    `const struct = <T>(fields: DecoderFields<T>): Schema.Decoder<T> =>`,
    `  Schema.Struct(fields as unknown as Schema.Struct.Fields) as unknown as Schema.Decoder<T>`,
    `const codecStruct = <T>(fields: CodecFields<T>): Schema.Codec<T> =>`,
    `  Schema.Struct(fields as unknown as Schema.Struct.Fields) as unknown as Schema.Codec<T>`,
    `const unionOf =`,
    `  <T>() =>`,
    `  <const M extends ReadonlyArray<DecoderLike<T>>>(`,
    `    members: M & ([T] extends [M[number]["Type"]] ? unknown : never)`,
    `  ): Schema.Decoder<T> =>`,
    `    Schema.Union(members as unknown as ReadonlyArray<Schema.Top>) as unknown as Schema.Decoder<T>`,
    `const openEnum = <const L extends ReadonlyArray<string>>(`,
    `  values: L`,
    `): Schema.Codec<L[number] | (string & {})> =>`,
    `  Schema.Union([Schema.Literals(values), Schema.StringForLiteralAutocomplete])`,
    ``,
    ...(unknownTypenameBlock ? [unknownTypenameBlock, ``] : []),
    `// ============================================================================`,
    `// 1. GitHub GraphQL Scalars`,
    `// ============================================================================`,
    ``,
    scalarDefs.join("\n"),
    ``,
    `// ============================================================================`,
    `// 2. Forward-Compatible GitHub Enums`,
    `// ============================================================================`,
    ``,
    enumBlocks.join("\n\n"),
    ``,
    `// ============================================================================`,
    `// 3. Operation-Scoped Fragment Schemas`,
    `// ============================================================================`,
    ``,
    fragmentBlocks.join("\n\n"),
    ``,
    `// ============================================================================`,
    `// 4. Operation Response Data Schemas`,
    `// ============================================================================`,
    ``,
    operationBlocks.join("\n\n"),
    ``,
    `export interface GitHubOperationDataSchemaMap {`,
    operationMapInterfaceLines.join("\n"),
    `}`,
    ``,
    `export const GitHubOperationDataSchemas: GitHubOperationDataSchemaMap = {`,
    operationMapValueLines.join(",\n"),
    `}`,
    ``,
    `// ============================================================================`,
    `// 5. Mutation Input Schemas`,
    `// ============================================================================`,
    ``,
    inputBlocks.join("\n\n"),
    ``
  ].join("\n")

  return {
    code,
    stats: {
      schemaTypes: schemaTypesCount,
      operationsValidated: parsedOps.size,
      fragmentsEmitted: fragmentDecls.length,
      enumsEmitted: enumBlocks.length,
      inputsEmitted: inputBlocks.length,
      deprecatedUsages
    }
  }
}

if (import.meta.main) {
  const checkOnly = process.argv.includes("--check")
  const t0 = performance.now()
  const { code, stats } = generateGitHubEffectSchemas()
  const elapsed = Math.round(performance.now() - t0)

  if (checkOnly) {
    const existing = fs.existsSync(DEFAULT_OUTPUT_PATH)
      ? fs.readFileSync(DEFAULT_OUTPUT_PATH, "utf8")
      : ""
    if (normalizeNewlines(existing) !== normalizeNewlines(code)) {
      console.error(
        `Generated Effect schemas at ${DEFAULT_OUTPUT_PATH} are out of date. Run \`bun run schema:codegen\`.`
      )
      process.exit(1)
    }
    console.log(
      `Schema check OK in ${elapsed} ms (${stats.operationsValidated} ops validated, ${stats.fragmentsEmitted} fragments, ${stats.enumsEmitted} enums, ${stats.inputsEmitted} inputs, ${stats.deprecatedUsages.length} deprecated).`
    )
  } else {
    fs.mkdirSync(path.dirname(DEFAULT_OUTPUT_PATH), { recursive: true })
    fs.writeFileSync(DEFAULT_OUTPUT_PATH, code, "utf8")
    const sizeKib = (Buffer.byteLength(code, "utf8") / 1024).toFixed(1)
    console.log(
      `Generated ${DEFAULT_OUTPUT_PATH} (${sizeKib} KiB) in ${elapsed} ms:\n` +
        `  - ${stats.operationsValidated} operations validated against ${stats.schemaTypes} GitHub GraphQL types\n` +
        `  - ${stats.enumsEmitted} open enums, ${stats.fragmentsEmitted} fragments, ${stats.inputsEmitted} mutation inputs\n` +
        `  - ${stats.deprecatedUsages.length} deprecated field usage(s)`
    )
  }
}
