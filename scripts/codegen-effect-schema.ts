#!/usr/bin/env bun
/**
 * Operation-scoped GraphQL -> Effect v4 Schema code generator.
 *
 * Reads GitHub's official SDL (`schema/github.docs.graphql`) and bgh's
 * fragment/operation catalog (`src/graphql/operations.ts`), validates every
 * operation against GitHub's live schema, and emits lean, flat, non-cyclic
 * Effect v4 Schemas + named TypeScript interfaces/unions to
 * `src/generated/github-schemas.ts` with zero runtime `graphql` dep.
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
    readonly helpersEmitted: number
    readonly enumsEmitted: number
    readonly inputsEmitted: number
    readonly deprecatedUsages: ReadonlyArray<DeprecatedFieldUsage>
  }
}

interface ScalarMapping {
  readonly schema: string
  readonly ts: string
  readonly exportedAlias?: string
}

const SCALAR_MAP: Readonly<Record<string, ScalarMapping>> = {
  String: { schema: "sString", ts: "string" },
  Int: { schema: "sInt", ts: "number" },
  Float: { schema: "sNumber", ts: "number" },
  Boolean: { schema: "sBoolean", ts: "boolean" },
  ID: { schema: "sString", ts: "string", exportedAlias: "GitHubID" },
  URI: { schema: "sString", ts: "string", exportedAlias: "GitHubURI" },
  DateTime: { schema: "sString", ts: "string", exportedAlias: "GitHubDateTime" },
  GitObjectID: { schema: "sString", ts: "string", exportedAlias: "GitObjectID" },
  GitTimestamp: { schema: "sString", ts: "string", exportedAlias: "GitTimestamp" },
  BigInt: { schema: "sBigInt", ts: "GitHubBigInt", exportedAlias: "GitHubBigInt" },
  HTML: { schema: "sString", ts: "string" },
  Base64String: { schema: "sString", ts: "string" },
  PreciseDateTime: { schema: "sString", ts: "string", exportedAlias: "GitHubDateTime" },
  X509Certificate: { schema: "sString", ts: "string" }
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

const indentBlock = (code: string, spaces: number): string => {
  const pad = " ".repeat(spaces)
  return code
    .split("\n")
    .map((line) => (line.length > 0 ? pad + line : line))
    .join("\n")
}

const toPascalCase = (s: string): string =>
  s.length === 0 ? "" : s[0]!.toUpperCase() + s.slice(1)

const stripOwnerSuffix = (owner: string): string =>
  owner
    .replace(/BaseFields$/, "")
    .replace(/Fields$/, "")
    .replace(/Data$/, "")

type FieldTypeIR =
  | { readonly kind: "scalar"; readonly ts: string; readonly schema: string }
  | { readonly kind: "enum"; readonly enumName: string }
  | { readonly kind: "nullable"; readonly inner: FieldTypeIR }
  | { readonly kind: "list"; readonly inner: FieldTypeIR }
  | { readonly kind: "fragment_ref"; readonly fragName: string }
  | { readonly kind: "node_ref"; readonly nodeId: string }
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "literals"; readonly values: ReadonlyArray<string> }
  | { readonly kind: "unknown" }

interface ObjectFieldIR {
  readonly key: string
  readonly fieldName: string
  readonly type: FieldTypeIR
  readonly optional: boolean
}

type UnionMemberIR =
  | { readonly kind: "fragment_ref"; readonly fragName: string }
  | { readonly kind: "node_ref"; readonly nodeId: string }
  | { readonly kind: "literals_only"; readonly values: ReadonlyArray<string> }
  | { readonly kind: "unknown_typename"; readonly knownNames: ReadonlyArray<string> }

interface BaseSelectionNode {
  readonly id: string
  readonly parentTypeName: string
  readonly explicitName?: string
  readonly isFragment: boolean
  readonly isOperation: boolean
  readonly operationKind?: "query" | "mutation" | "subscription"
  readonly operationName?: string
  usageCount: number
  readonly owners: Set<string>
  readonly fieldNames: Set<string>
  readonly unionParents: Set<string>
}

interface ObjectSelectionNode extends BaseSelectionNode {
  readonly kind: "object"
  readonly spreads: ReadonlyArray<string>
  readonly fields: ReadonlyArray<ObjectFieldIR>
}

interface UnionSelectionNode extends BaseSelectionNode {
  readonly kind: "union"
  readonly members: ReadonlyArray<UnionMemberIR>
}

type SelectionNode = ObjectSelectionNode | UnionSelectionNode

const canonicalFieldType = (t: FieldTypeIR): string => {
  switch (t.kind) {
    case "scalar":
      return `s(${t.schema})`
    case "enum":
      return `e(${t.enumName})`
    case "nullable":
      return `null(${canonicalFieldType(t.inner)})`
    case "list":
      return `list(${canonicalFieldType(t.inner)})`
    case "fragment_ref":
      return `frag(${t.fragName})`
    case "node_ref":
      return `node(${t.nodeId})`
    case "literal":
      return `lit(${t.value})`
    case "literals":
      return `lits(${t.values.join(",")})`
    case "unknown":
      return "unknown"
  }
}

const canonicalMember = (m: UnionMemberIR): string => {
  switch (m.kind) {
    case "fragment_ref":
      return `frag(${m.fragName})`
    case "node_ref":
      return `node(${m.nodeId})`
    case "literals_only":
      return `lits(${m.values.join(",")})`
    case "unknown_typename":
      return `unk(${m.knownNames.join(",")})`
  }
}

const canonicalObjectKey = (
  parentTypeName: string,
  spreads: ReadonlyArray<string>,
  fields: ReadonlyArray<ObjectFieldIR>
): string =>
  `obj:${parentTypeName}|sp:${spreads.join(",")}|f:${fields
    .map((f) => `${f.key}${f.optional ? "?" : ""}:${canonicalFieldType(f.type)}`)
    .join(";")}`

const canonicalUnionKey = (
  parentTypeName: string,
  members: ReadonlyArray<UnionMemberIR>
): string => `union:${parentTypeName}|m:${members.map(canonicalMember).join("|")}`

const fieldTypeContainsList = (t: FieldTypeIR): boolean => {
  switch (t.kind) {
    case "list":
      return true
    case "nullable":
      return fieldTypeContainsList(t.inner)
    default:
      return false
  }
}

const collectFieldTypeNodeRefs = (t: FieldTypeIR, out: Array<string>): void => {
  switch (t.kind) {
    case "nullable":
    case "list":
      collectFieldTypeNodeRefs(t.inner, out)
      break
    case "node_ref":
      out.push(t.nodeId)
      break
    default:
      break
  }
}

const collectFieldTypeFragRefs = (t: FieldTypeIR, out: Array<string>): void => {
  switch (t.kind) {
    case "nullable":
    case "list":
      collectFieldTypeFragRefs(t.inner, out)
      break
    case "fragment_ref":
      out.push(t.fragName)
      break
    default:
      break
  }
}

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

  // Track used enums & scalars so we only emit what bgh actually touches
  const usedEnums = new Map<string, GraphQLEnumType>()
  const usedScalars = new Set<string>()
  let usesUnknownTypename = false

  const registerScalar = (name: string): ScalarMapping => {
    const mapped = SCALAR_MAP[name] ?? { schema: "sString", ts: "string" }
    if (mapped.exportedAlias) {
      usedScalars.add(mapped.exportedAlias)
    }
    return mapped
  }

  const registerEnum = (enumType: GraphQLEnumType): string => {
    usedEnums.set(enumType.name, enumType)
    return enumType.name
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

  // 2. Build deduplicated Selection IR across all fragments and operations
  const nodesById = new Map<string, SelectionNode>()
  const fragmentNodeIds = new Map<string, string>()
  const operationNodeIds = new Map<string, string>()
  const spreadFragments = new Set<string>()

  const upsertObjectNode = (opts: {
    readonly parentTypeName: string
    readonly spreads: ReadonlyArray<string>
    readonly fields: ReadonlyArray<ObjectFieldIR>
    readonly owner: string
    readonly fieldName?: string
    readonly unionParent?: string
    readonly explicitName?: string
    readonly isFragment?: boolean
    readonly isOperation?: boolean
    readonly operationKind?: "query" | "mutation" | "subscription"
    readonly operationName?: string
  }): string => {
    const id = opts.explicitName
      ? `explicit:${opts.explicitName}`
      : canonicalObjectKey(opts.parentTypeName, opts.spreads, opts.fields)
    let existing = nodesById.get(id)
    if (!existing) {
      existing = {
        kind: "object",
        id,
        parentTypeName: opts.parentTypeName,
        spreads: opts.spreads,
        fields: opts.fields,
        explicitName: opts.explicitName,
        isFragment: Boolean(opts.isFragment),
        isOperation: Boolean(opts.isOperation),
        operationKind: opts.operationKind,
        operationName: opts.operationName,
        usageCount: 0,
        owners: new Set<string>(),
        fieldNames: new Set<string>(),
        unionParents: new Set<string>()
      }
      nodesById.set(id, existing)
    }
    existing.usageCount++
    existing.owners.add(opts.owner)
    if (opts.fieldName) existing.fieldNames.add(opts.fieldName)
    if (opts.unionParent) existing.unionParents.add(opts.unionParent)
    return id
  }

  const upsertUnionNode = (opts: {
    readonly parentTypeName: string
    readonly members: ReadonlyArray<UnionMemberIR>
    readonly owner: string
    readonly fieldName?: string
    readonly explicitName?: string
    readonly isFragment?: boolean
    readonly isOperation?: boolean
  }): string => {
    const id = opts.explicitName
      ? `explicit:${opts.explicitName}`
      : canonicalUnionKey(opts.parentTypeName, opts.members)
    let existing = nodesById.get(id)
    if (!existing) {
      existing = {
        kind: "union",
        id,
        parentTypeName: opts.parentTypeName,
        members: opts.members,
        explicitName: opts.explicitName,
        isFragment: Boolean(opts.isFragment),
        isOperation: Boolean(opts.isOperation),
        usageCount: 0,
        owners: new Set<string>(),
        fieldNames: new Set<string>(),
        unionParents: new Set<string>()
      }
      nodesById.set(id, existing)
    }
    existing.usageCount++
    existing.owners.add(opts.owner)
    if (opts.fieldName) existing.fieldNames.add(opts.fieldName)
    return id
  }

  const buildOutputTypeIR = (
    gqlType: GraphQLOutputType,
    selectionSet: SelectionSetNode | undefined,
    owner: string,
    fieldName: string
  ): FieldTypeIR => {
    if (isNonNullType(gqlType)) {
      return buildNonNullOutputTypeIR(gqlType.ofType, selectionSet, owner, fieldName)
    }
    return {
      kind: "nullable",
      inner: buildNonNullOutputTypeIR(gqlType, selectionSet, owner, fieldName)
    }
  }

  const buildNonNullOutputTypeIR = (
    gqlType: GraphQLNullableOutputType,
    selectionSet: SelectionSetNode | undefined,
    owner: string,
    fieldName: string
  ): FieldTypeIR => {
    if (isListType(gqlType)) {
      return {
        kind: "list",
        inner: buildOutputTypeIR(gqlType.ofType, selectionSet, owner, fieldName)
      }
    }
    if (isScalarType(gqlType)) {
      const s = registerScalar(gqlType.name)
      return { kind: "scalar", ts: s.ts, schema: s.schema }
    }
    if (isEnumType(gqlType)) {
      return { kind: "enum", enumName: registerEnum(gqlType) }
    }
    if (!selectionSet) {
      return { kind: "unknown" }
    }
    return buildSelectionIR(gqlType, selectionSet, { owner, fieldName })
  }

  const buildFieldIR = (
    parentType: GraphQLNamedType,
    field: FieldNode,
    concreteTypeName: string | undefined,
    owner: string
  ): ObjectFieldIR => {
    const responseKey = field.alias?.value ?? field.name.value
    if (field.name.value === "__typename") {
      return {
        key: responseKey,
        fieldName: "__typename",
        type: concreteTypeName
          ? { kind: "literal", value: concreteTypeName }
          : { kind: "scalar", ts: "string", schema: "sString" },
        optional: false
      }
    }
    const fieldDef = getFieldDef(parentType, field.name.value)
    if (!fieldDef) {
      throw new Error(
        `Internal codegen error: field "${field.name.value}" not found on "${parentType.name}".`
      )
    }
    const typeIR = buildOutputTypeIR(fieldDef.type, field.selectionSet, owner, responseKey)
    return {
      key: responseKey,
      fieldName: field.name.value,
      type: typeIR,
      optional: hasConditionalDirective(field)
    }
  }

  const buildSelectionIR = (
    parentType: GraphQLNamedType,
    selectionSet: SelectionSetNode,
    ctx: {
      readonly owner: string
      readonly fieldName?: string
      readonly explicitName?: string
      readonly isFragment?: boolean
      readonly isOperation?: boolean
      readonly operationKind?: "query" | "mutation" | "subscription"
      readonly operationName?: string
    }
  ): FieldTypeIR => {
    if (isObjectType(parentType)) {
      const spreads: Array<string> = []
      const fields: Array<ObjectFieldIR> = []
      const seenKeys = new Set<string>()

      for (const sel of selectionSet.selections) {
        if (sel.kind === Kind.FIELD) {
          const entry = buildFieldIR(parentType, sel, parentType.name, ctx.owner)
          if (!seenKeys.has(entry.key)) {
            seenKeys.add(entry.key)
            fields.push(entry)
          }
        } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
          spreads.push(sel.name.value)
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          const condName = sel.typeCondition?.name.value
          if (!condName || condName === parentType.name) {
            for (const sub of sel.selectionSet.selections) {
              if (sub.kind === Kind.FIELD) {
                const entry = buildFieldIR(parentType, sub, parentType.name, ctx.owner)
                if (!seenKeys.has(entry.key)) {
                  seenKeys.add(entry.key)
                  fields.push(entry)
                }
              } else if (sub.kind === Kind.FRAGMENT_SPREAD) {
                spreads.push(sub.name.value)
              }
            }
          }
        }
      }

      if (!ctx.explicitName && spreads.length === 1 && fields.length === 0) {
        return { kind: "fragment_ref", fragName: spreads[0]! }
      }

      for (const sp of spreads) {
        spreadFragments.add(sp)
      }

      const id = upsertObjectNode({
        parentTypeName: parentType.name,
        spreads,
        fields,
        owner: ctx.owner,
        fieldName: ctx.fieldName,
        explicitName: ctx.explicitName,
        isFragment: ctx.isFragment,
        isOperation: ctx.isOperation,
        operationKind: ctx.operationKind,
        operationName: ctx.operationName
      })
      return { kind: "node_ref", nodeId: id }
    }

    if (isAbstractType(parentType)) {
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

      for (const sel of selectionSet.selections) {
        if (sel.kind === Kind.FIELD) {
          baseFields.push(sel)
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          const condName = sel.typeCondition?.name.value
          if (!condName) continue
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
          const branch = ensureBranch(condName)
          branch.spreads.push(sel.name.value)
        }
      }

      if (branches.size === 0) {
        const fields = baseFields.map((f) => buildFieldIR(parentType, f, undefined, ctx.owner))
        const id = upsertObjectNode({
          parentTypeName: parentType.name,
          spreads: [],
          fields,
          owner: ctx.owner,
          fieldName: ctx.fieldName,
          explicitName: ctx.explicitName,
          isFragment: ctx.isFragment,
          isOperation: ctx.isOperation
        })
        return { kind: "node_ref", nodeId: id }
      }

      const selectsTypename = baseFields.some((f) => f.name.value === "__typename")
      const nonTypenameBaseFields = baseFields.filter((f) => f.name.value !== "__typename")

      const members: Array<UnionMemberIR> = []
      for (const [typeName, branch] of branches) {
        if (
          nonTypenameBaseFields.length === 0 &&
          branch.fields.length === 0 &&
          branch.spreads.length === 1
        ) {
          const frag = fragments.get(branch.spreads[0]!)
          const fragSelectsTypename = frag?.selectionSet.selections.some(
            (s) => s.kind === Kind.FIELD && s.name.value === "__typename"
          )
          if (!selectsTypename || fragSelectsTypename) {
            members.push({ kind: "fragment_ref", fragName: branch.spreads[0]! })
            continue
          }
        }

        const fields: Array<ObjectFieldIR> = []
        const seen = new Set<string>()
        if (selectsTypename) {
          seen.add("__typename")
          fields.push({
            key: "__typename",
            fieldName: "__typename",
            type: { kind: "literal", value: typeName },
            optional: false
          })
        }
        for (const f of nonTypenameBaseFields) {
          const entry = buildFieldIR(branch.concreteType, f, typeName, ctx.owner)
          if (!seen.has(entry.key)) {
            seen.add(entry.key)
            fields.push(entry)
          }
        }
        for (const sp of branch.spreads) {
          spreadFragments.add(sp)
        }
        for (const f of branch.fields) {
          const entry = buildFieldIR(branch.concreteType, f, typeName, ctx.owner)
          if (!seen.has(entry.key)) {
            seen.add(entry.key)
            fields.push(entry)
          }
        }
        const branchNodeId = upsertObjectNode({
          parentTypeName: typeName,
          spreads: branch.spreads,
          fields,
          owner: ctx.owner,
          unionParent: parentType.name
        })
        members.push({ kind: "node_ref", nodeId: branchNodeId })
      }

      const possibleTypes = schema.getPossibleTypes(parentType)
      const uncoveredNames = possibleTypes
        .map((t) => t.name)
        .filter((name) => !branches.has(name))
        .sort()

      if (uncoveredNames.length > 0 && selectsTypename && nonTypenameBaseFields.length === 0) {
        const handledNames = [...branches.keys()]
        usesUnknownTypename = true
        if (uncoveredNames.length <= 8) {
          members.push({ kind: "literals_only", values: uncoveredNames })
          members.push({ kind: "unknown_typename", knownNames: [...handledNames, ...uncoveredNames] })
        } else {
          members.push({ kind: "unknown_typename", knownNames: handledNames })
        }
      } else if (uncoveredNames.length > 0) {
        const fallbackFields: Array<ObjectFieldIR> = []
        if (selectsTypename) {
          fallbackFields.push({
            key: "__typename",
            fieldName: "__typename",
            type: { kind: "literals", values: uncoveredNames },
            optional: false
          })
        }
        for (const f of nonTypenameBaseFields) {
          fallbackFields.push(buildFieldIR(parentType, f, undefined, ctx.owner))
        }
        const fallbackNodeId = upsertObjectNode({
          parentTypeName: parentType.name,
          spreads: [],
          fields: fallbackFields,
          owner: ctx.owner,
          unionParent: parentType.name
        })
        members.push({ kind: "node_ref", nodeId: fallbackNodeId })
      }

      const unionId = upsertUnionNode({
        parentTypeName: parentType.name,
        members,
        owner: ctx.owner,
        fieldName: ctx.fieldName,
        explicitName: ctx.explicitName,
        isFragment: ctx.isFragment,
        isOperation: ctx.isOperation
      })
      return { kind: "node_ref", nodeId: unionId }
    }

    return { kind: "unknown" }
  }

  // Build fragments in topological dependency order
  const orderedFragments = topoSortFragments(fragments)
  for (const frag of orderedFragments) {
    const targetType = schema.getType(frag.typeCondition.name.value)
    if (!targetType) {
      throw new Error(
        `Fragment "${frag.name.value}" targets unknown type "${frag.typeCondition.name.value}".`
      )
    }
    const res = buildSelectionIR(targetType, frag.selectionSet, {
      owner: frag.name.value,
      explicitName: frag.name.value,
      isFragment: true
    })
    if (res.kind !== "node_ref") {
      throw new Error(`Fragment "${frag.name.value}" did not produce a selection node.`)
    }
    fragmentNodeIds.set(frag.name.value, res.nodeId)
  }

  // Build operations
  for (const [opName, opDef] of parsedOps) {
    const rootType =
      opDef.operation === "mutation" ? schema.getMutationType() : schema.getQueryType()
    if (!rootType) {
      throw new Error(`Schema is missing root ${opDef.operation} type.`)
    }
    const res = buildSelectionIR(rootType, opDef.selectionSet, {
      owner: opName,
      explicitName: `${opName}Data`,
      isOperation: true,
      operationKind: opDef.operation,
      operationName: opName
    })
    if (res.kind !== "node_ref") {
      throw new Error(`Operation "${opName}" did not produce a selection node.`)
    }
    operationNodeIds.set(opName, res.nodeId)
  }

  // 3. Collect Mutation Input schemas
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

  // 4. Bottom-up hoisting decision: hoisted children count as leaf references (depth 0),
  // avoiding redundant 1-field wrapper interfaces like `GetItemRepository`.
  const hoistedNodes = new Set<string>()
  const computedInlineDepth = new Map<string, number>()

  const evaluateHoist = (nodeId: string): number => {
    const cached = computedInlineDepth.get(nodeId)
    if (cached !== undefined) return cached
    const node = nodesById.get(nodeId)!

    if (node.kind === "union") {
      for (const m of node.members) {
        if (m.kind === "node_ref") evaluateHoist(m.nodeId)
      }
      hoistedNodes.add(nodeId)
      computedInlineDepth.set(nodeId, 0)
      return 0
    }

    let maxChildInlineDepth = 0
    let hasListField = false
    for (const f of node.fields) {
      if (fieldTypeContainsList(f.type)) hasListField = true
      const childRefs: Array<string> = []
      collectFieldTypeNodeRefs(f.type, childRefs)
      for (const cid of childRefs) {
        maxChildInlineDepth = Math.max(maxChildInlineDepth, evaluateHoist(cid))
      }
    }
    const inlineDepth = 1 + maxChildInlineDepth

    let hoist = false
    if (node.isFragment || node.isOperation) {
      hoist = true
    } else if (node.unionParents.size > 0) {
      // Concrete union branch: hoist if it spreads a fragment, has >=3 fields, or has a list/nested object
      if (node.spreads.length > 0 || node.fields.length >= 3 || hasListField) {
        hoist = true
      } else {
        for (const f of node.fields) {
          const refs: Array<string> = []
          collectFieldTypeNodeRefs(f.type, refs)
          if (refs.length > 0) {
            hoist = true
            break
          }
        }
      }
    } else if (node.spreads.length > 0) {
      hoist = true
    } else if (node.usageCount >= 2 && (node.fields.length >= 2 || hasListField || node.parentTypeName === "Actor")) {
      hoist = true
    } else if (hasListField || node.fields.length >= 4 || inlineDepth >= 3) {
      hoist = true
    }

    if (hoist) {
      hoistedNodes.add(nodeId)
      computedInlineDepth.set(nodeId, 0)
      return 0
    }
    computedInlineDepth.set(nodeId, inlineDepth)
    return inlineDepth
  }

  for (const nid of fragmentNodeIds.values()) evaluateHoist(nid)
  for (const nid of operationNodeIds.values()) evaluateHoist(nid)

  // Propagate `hasDecoderOnly` (true iff node contains unknownTypenameMember directly or transitively)
  const decoderOnlyCache = new Map<string, boolean>()
  const isDecoderOnlyNode = (nodeId: string): boolean => {
    const cached = decoderOnlyCache.get(nodeId)
    if (cached !== undefined) return cached
    const node = nodesById.get(nodeId)!
    let result = false
    if (node.kind === "union") {
      for (const m of node.members) {
        if (m.kind === "unknown_typename") {
          result = true
          break
        }
        if (m.kind === "fragment_ref") {
          const fid = fragmentNodeIds.get(m.fragName)
          if (fid && isDecoderOnlyNode(fid)) {
            result = true
            break
          }
        } else if (m.kind === "node_ref" && isDecoderOnlyNode(m.nodeId)) {
          result = true
          break
        }
      }
    } else {
      for (const sp of node.spreads) {
        const fid = fragmentNodeIds.get(sp)
        if (fid && isDecoderOnlyNode(fid)) {
          result = true
          break
        }
      }
      if (!result) {
        for (const f of node.fields) {
          const childNodes: Array<string> = []
          const childFrags: Array<string> = []
          collectFieldTypeNodeRefs(f.type, childNodes)
          collectFieldTypeFragRefs(f.type, childFrags)
          if (
            childNodes.some((cid) => isDecoderOnlyNode(cid)) ||
            childFrags.some((fn) => {
              const fid = fragmentNodeIds.get(fn)
              return fid !== undefined && isDecoderOnlyNode(fid)
            })
          ) {
            result = true
            break
          }
        }
      }
    }
    decoderOnlyCache.set(nodeId, result)
    return result
  }

  // Assign deterministic, human-readable names to all hoisted nodes
  const reservedNames = new Set<string>([
    "UnknownTypenameMember",
    "GitHubOperationDataSchemas",
    ...usedScalars,
    ...usedEnums.keys(),
    ...fragments.keys(),
    ...[...parsedOps.keys()].map((n) => `${n}Data`),
    ...inputOrdered.map((i) => i.name)
  ])

  const hoistedNames = new Map<string, string>()
  for (const [fragName, nid] of fragmentNodeIds) {
    hoistedNames.set(nid, fragName)
  }
  for (const [opName, nid] of operationNodeIds) {
    hoistedNames.set(nid, `${opName}Data`)
  }

  const helpersByParentType = new Map<string, Array<SelectionNode>>()
  for (const nid of hoistedNodes) {
    if (hoistedNames.has(nid)) continue
    const node = nodesById.get(nid)!
    const list = helpersByParentType.get(node.parentTypeName) ?? []
    list.push(node)
    helpersByParentType.set(node.parentTypeName, list)
  }

  const takeUniqueName = (candidate: string): string => {
    if (!reservedNames.has(candidate)) {
      reservedNames.add(candidate)
      return candidate
    }
    let idx = 2
    while (reservedNames.has(`${candidate}${idx}`)) idx++
    const finalName = `${candidate}${idx}`
    reservedNames.add(finalName)
    return finalName
  }

  const combineWithoutStutter = (prefix: string, suffix: string): string => {
    if (suffix.startsWith(prefix)) return suffix
    if (prefix.endsWith(suffix)) return `${prefix}Node`
    const singularPrefix = prefix.endsWith("s") ? prefix.slice(0, -1) : prefix
    if (singularPrefix.length >= 3 && suffix.startsWith(singularPrefix)) return suffix
    // Merge trailing word overlap: e.g. `ListPullRequestsSearch` + `SearchResultItem` -> `ListPullRequestsSearchResultItem`
    const trailingWord = prefix.match(/[A-Z][a-z]+$/)
    if (trailingWord && suffix.startsWith(trailingWord[0]!)) {
      return `${prefix}${suffix.slice(trailingWord[0]!.length)}`
    }
    const firstWordMatch = prefix.match(/^[A-Z][a-z]+/)
    if (
      firstWordMatch &&
      suffix.startsWith(firstWordMatch[0]!) &&
      suffix.length > firstWordMatch[0]!.length
    ) {
      return `${prefix}${suffix.slice(firstWordMatch[0]!.length)}`
    }
    return `${prefix}${suffix}`
  }

  const pickHelperName = (node: SelectionNode): string => {
    const parent = node.parentTypeName
    const siblings = helpersByParentType.get(parent) ?? []
    const owners = [...node.owners].sort()
    const fieldList = [...node.fieldNames].sort()

    // 1. Unique hoisted shape for this GraphQL type name (except single-owner union branches like `Commit`)
    if (
      siblings.length === 1 &&
      !reservedNames.has(parent) &&
      !(node.unionParents.size > 0 && owners.length === 1)
    ) {
      return takeUniqueName(parent)
    }

    // 2. Shared semantic helpers with multiple shapes on the same GraphQL type
    if (node.kind === "union" && parent === "StatusCheckRollupContext") {
      const hasDetailed = node.members.some(
        (m) => m.kind === "fragment_ref" && m.fragName.includes("Detailed")
      )
      return takeUniqueName(
        hasDetailed ? "DetailedStatusCheckRollupContext" : "LiteStatusCheckRollupContext"
      )
    }

    if (parent === "StatusCheckRollup") {
      if (owners.length === 1) {
        return takeUniqueName(combineWithoutStutter(stripOwnerSuffix(owners[0]!), "StatusCheckRollup"))
      }
      return takeUniqueName("DetailedStatusCheckRollup")
    }

    if (parent === "StatusCheckRollupContextConnection") {
      const hasDetailed =
        node.kind === "object" &&
        node.fields.some((f) => {
          const refs: Array<string> = []
          collectFieldTypeNodeRefs(f.type, refs)
          return refs.some((r) => {
            const sub = nodesById.get(r)
            return (
              sub?.kind === "union" &&
              sub.members.some((m) => m.kind === "fragment_ref" && m.fragName.includes("Detailed"))
            )
          })
        })
      if (owners.length === 1 && owners[0] === "StatusCheckRollupSummaryFields") {
        return takeUniqueName("StatusCheckRollupSummaryContexts")
      }
      return takeUniqueName(
        hasDetailed
          ? "DetailedStatusCheckRollupContexts"
          : "LiteStatusCheckRollupContexts"
      )
    }

    if (parent === "IssueConnection") {
      if (fieldList.includes("subIssues")) return takeUniqueName("SubIssuesConnection")
      if (fieldList.includes("blockedBy") || fieldList.includes("blocking")) {
        return takeUniqueName("LinkedIssueConnection")
      }
      if (fieldList.includes("issues")) return takeUniqueName("ListIssuesConnection")
    }

    if (parent === "LabelConnection") {
      if (owners.length === 1 && owners[0] === "GetRepoMeta") {
        return takeUniqueName("RepoLabelConnection")
      }
      return takeUniqueName("LabelNameConnection")
    }

    if (parent === "SearchResultItemConnection" && owners.length === 1) {
      return takeUniqueName(`${stripOwnerSuffix(owners[0]!)}Connection`)
    }

    if (parent === "IssueCommentConnection") {
      const hasSync =
        node.kind === "object" &&
        node.fields.some((f) => {
          const frags: Array<string> = []
          collectFieldTypeFragRefs(f.type, frags)
          return frags.includes("SyncCommentNodeFields")
        })
      const hasPageInfo =
        node.kind === "object" && node.fields.some((f) => f.key === "pageInfo")
      const hasTotalCount =
        node.kind === "object" && node.fields.some((f) => f.key === "totalCount")
      if (hasSync) {
        return takeUniqueName(hasTotalCount ? "SyncTargetCommentConnection" : "SyncCommentsPageConnection")
      }
      if (hasPageInfo) return takeUniqueName("PaginatedCommentConnection")
      if (node.kind === "object" && node.fields.length === 1) {
        return takeUniqueName("CommentCountConnection")
      }
      return takeUniqueName("IssueCommentConnection")
    }

    // 3. Single-owner helper
    if (owners.length === 1) {
      const ownerStem = stripOwnerSuffix(owners[0]!)
      if (node.unionParents.size > 0) {
        return takeUniqueName(combineWithoutStutter(ownerStem, parent))
      }
      if (node.kind === "union") {
        return takeUniqueName(combineWithoutStutter(ownerStem, parent))
      }
      if (fieldList.length === 1) {
        const fieldPascal = toPascalCase(fieldList[0]!)
        if (fieldPascal === "Parent" && parent === "Issue") return takeUniqueName("IssueParent")
        if (fieldPascal !== "Nodes" && fieldPascal !== "Repository" && fieldPascal !== "Commit") {
          return takeUniqueName(combineWithoutStutter(ownerStem, fieldPascal))
        }
      }
      return takeUniqueName(combineWithoutStutter(ownerStem, parent))
    }

    // 4. Multi-owner fallback
    if (fieldList.length === 1) {
      const fieldPascal = toPascalCase(fieldList[0]!)
      if (fieldPascal === "Assignees") return takeUniqueName("AssigneeConnection")
      if (fieldPascal === "Repository") return takeUniqueName("SearchRepository")
      if (fieldPascal === "Parent") return takeUniqueName("IssueParent")
      return takeUniqueName(combineWithoutStutter(fieldPascal, parent))
    }

    return takeUniqueName(parent)
  }

  // Deterministic topological emission order
  const emittedNodeIds = new Set<string>()
  const section3NodeIds: Array<string> = []
  const section4NodeIds: Array<string> = []

  const visitForOrder = (nodeId: string, targetList: Array<string>): void => {
    if (emittedNodeIds.has(nodeId)) return
    const node = nodesById.get(nodeId)!

    if (node.kind === "object") {
      for (const sp of node.spreads) {
        const fid = fragmentNodeIds.get(sp)
        if (fid) visitForOrder(fid, targetList)
      }
      for (const f of node.fields) {
        const childFrags: Array<string> = []
        const childNodes: Array<string> = []
        collectFieldTypeFragRefs(f.type, childFrags)
        collectFieldTypeNodeRefs(f.type, childNodes)
        for (const fn of childFrags) {
          const fid = fragmentNodeIds.get(fn)
          if (fid) visitForOrder(fid, targetList)
        }
        for (const cid of childNodes) {
          visitForOrder(cid, targetList)
        }
      }
    } else {
      for (const m of node.members) {
        if (m.kind === "fragment_ref") {
          const fid = fragmentNodeIds.get(m.fragName)
          if (fid) visitForOrder(fid, targetList)
        } else if (m.kind === "node_ref") {
          visitForOrder(m.nodeId, targetList)
        }
      }
    }

    if (hoistedNodes.has(nodeId)) {
      if (!hoistedNames.has(nodeId)) {
        hoistedNames.set(nodeId, pickHelperName(node))
      }
      emittedNodeIds.add(nodeId)
      targetList.push(nodeId)
    }
  }

  for (const frag of orderedFragments) {
    const nid = fragmentNodeIds.get(frag.name.value)!
    visitForOrder(nid, section3NodeIds)
  }
  for (const opName of parsedOps.keys()) {
    const nid = operationNodeIds.get(opName)!
    visitForOrder(nid, section4NodeIds)
  }

  const fragmentKeysCache = new Map<string, ReadonlySet<string>>()
  const getFragmentKeys = (fragName: string): ReadonlySet<string> => {
    const cached = fragmentKeysCache.get(fragName)
    if (cached) return cached
    const keys = new Set<string>()
    const nid = fragmentNodeIds.get(fragName)
    if (nid) {
      const node = nodesById.get(nid)
      if (node?.kind === "object") {
        for (const sp of node.spreads) {
          for (const k of getFragmentKeys(sp)) keys.add(k)
        }
        for (const f of node.fields) keys.add(f.key)
      }
    }
    fragmentKeysCache.set(fragName, keys)
    return keys
  }

  // 5. Render TypeScript types and lean, zero-bloat Effect v4 Schemas
  const renderFieldTsType = (t: FieldTypeIR): string => {
    switch (t.kind) {
      case "scalar":
        return t.ts
      case "enum":
        return t.enumName
      case "literal":
        return JSON.stringify(t.value)
      case "literals":
        return t.values.map((v) => JSON.stringify(v)).join(" | ")
      case "nullable":
        return `${renderFieldTsType(t.inner)} | null`
      case "list":
        return `ReadonlyArray<${renderFieldTsType(t.inner)}>`
      case "fragment_ref":
        return t.fragName
      case "node_ref": {
        const named = hoistedNames.get(t.nodeId)
        if (named) return named
        return renderInlineNodeTs(nodesById.get(t.nodeId)!)
      }
      case "unknown":
        return "unknown"
    }
  }

  const renderInlineNodeTs = (node: SelectionNode): string => {
    if (node.kind === "union") {
      return node.members.map(renderUnionMemberTs).join(" | ")
    }
    if (node.fields.length === 0) return "{}"
    const props = node.fields.map(
      (f) =>
        `readonly ${f.key}${f.optional ? "?" : ""}: ${renderFieldTsType(f.type)}${f.optional ? " | undefined" : ""}`
    )
    return `{ ${props.join("; ")} }`
  }

  const renderUnionMemberTs = (m: UnionMemberIR): string => {
    switch (m.kind) {
      case "fragment_ref":
        return m.fragName
      case "node_ref": {
        const named = hoistedNames.get(m.nodeId)
        if (named) return named
        return renderInlineNodeTs(nodesById.get(m.nodeId)!)
      }
      case "literals_only":
        return `{ readonly __typename: ${m.values.map((v) => JSON.stringify(v)).join(" | ")} }`
      case "unknown_typename":
        return "UnknownTypenameMember"
    }
  }

  const isFieldTypeDecoderOnly = (t: FieldTypeIR): boolean => {
    switch (t.kind) {
      case "nullable":
      case "list":
        return isFieldTypeDecoderOnly(t.inner)
      case "fragment_ref": {
        const fid = fragmentNodeIds.get(t.fragName)
        return fid !== undefined && isDecoderOnlyNode(fid)
      }
      case "node_ref":
        return isDecoderOnlyNode(t.nodeId)
      default:
        return false
    }
  }

  const renderFieldSchemaExpr = (t: FieldTypeIR): string => {
    switch (t.kind) {
      case "scalar":
        return t.schema
      case "enum":
        return `${t.enumName}Schema`
      case "literal":
        return `lit(${JSON.stringify(t.value)})`
      case "literals":
        return `lits([${t.values.map((v) => JSON.stringify(v)).join(", ")}])`
      case "nullable":
        if (t.inner.kind === "scalar") {
          if (t.inner.schema === "sString") return "sNullString"
          if (t.inner.schema === "sInt") return "sNullInt"
          if (t.inner.schema === "sNumber") return "sNullNumber"
          if (t.inner.schema === "sBoolean") return "sNullBoolean"
        }
        return isFieldTypeDecoderOnly(t.inner)
          ? `nullOrDecoder(${renderFieldSchemaExpr(t.inner)})`
          : `nullOrCodec(${renderFieldSchemaExpr(t.inner)})`
      case "list":
        if (t.inner.kind === "scalar" && t.inner.schema === "sString") return "sStringArray"
        return isFieldTypeDecoderOnly(t.inner)
          ? `arrayDecoder(${renderFieldSchemaExpr(t.inner)})`
          : `arrayCodec(${renderFieldSchemaExpr(t.inner)})`
      case "fragment_ref":
        return `${t.fragName}Schema`
      case "node_ref": {
        const named = hoistedNames.get(t.nodeId)
        if (named) return `${named}Schema`
        return renderInlineNodeSchema(nodesById.get(t.nodeId)!)
      }
      case "unknown":
        return "sUnknown"
    }
  }

  const renderOptionalFieldSchemaExpr = (t: FieldTypeIR): string => {
    if (t.kind === "scalar" && t.schema === "sString") return "sOptString"
    if (t.kind === "nullable") {
      if (t.inner.kind === "scalar") {
        if (t.inner.schema === "sString") return "sOptNullString"
        if (t.inner.schema === "sInt") return "sOptNullInt"
        if (t.inner.schema === "sNumber") return "sOptNullNumber"
        if (t.inner.schema === "sBoolean") return "sOptNullBoolean"
      }
      if (t.inner.kind === "list" && t.inner.inner.kind === "scalar" && t.inner.inner.schema === "sString") {
        return "sOptNullStringArray"
      }
    }
    const base = renderFieldSchemaExpr(t)
    const optFn = isFieldTypeDecoderOnly(t) ? "optDecoder" : "optCodec"
    return `${optFn}(${base})`
  }

  const renderInlineNodeSchema = (node: SelectionNode): string => {
    const dec = isDecoderOnlyNode(node.id)
    if (node.kind === "union") {
      const fn = dec ? "unionDecoder" : "unionCodec"
      return `${fn}<${renderInlineNodeTs(node)}>([${node.members.map(renderUnionMemberSchema).join(", ")}])`
    }
    const fn = dec ? "structDecoder" : "structCodec"
    const ts = renderInlineNodeTs(node)
    if (node.fields.length === 0 && node.spreads.length === 0) {
      return `${fn}<{}>({})`
    }
    const parts: Array<string> = [
      ...node.spreads.map((sp) => `...${sp}Fields`),
      ...node.fields.map((f) => {
        const expr = f.optional
          ? renderOptionalFieldSchemaExpr(f.type)
          : renderFieldSchemaExpr(f.type)
        return `${f.key}: ${expr}`
      })
    ]
    return `${fn}<${ts}>({ ${parts.join(", ")} })`
  }

  const renderUnionMemberSchema = (m: UnionMemberIR): string => {
    switch (m.kind) {
      case "fragment_ref":
        return `${m.fragName}Schema`
      case "node_ref": {
        const named = hoistedNames.get(m.nodeId)
        if (named) return `${named}Schema`
        return renderInlineNodeSchema(nodesById.get(m.nodeId)!)
      }
      case "literals_only": {
        const vals = m.values.map((v) => JSON.stringify(v))
        return `structCodec<{ readonly __typename: ${vals.join(" | ")} }>({ __typename: lits([${vals.join(", ")}]) })`
      }
      case "unknown_typename":
        return `unknownTypenameMember([${m.knownNames.map((n) => JSON.stringify(n)).join(", ")}])`
    }
  }

  const hasOptionalFieldCache = new Map<string, boolean>()
  const hasOptionalFieldInNode = (nodeId: string): boolean => {
    const cached = hasOptionalFieldCache.get(nodeId)
    if (cached !== undefined) return cached
    const node = nodesById.get(nodeId)
    let res = false
    if (node?.kind === "object") {
      res =
        node.fields.some((f) => f.optional) ||
        node.spreads.some((sp) => {
          const fid = fragmentNodeIds.get(sp)
          return fid !== undefined && hasOptionalFieldInNode(fid)
        })
    }
    hasOptionalFieldCache.set(nodeId, res)
    return res
  }

  const renderHoistedNodeBlock = (nodeId: string): string => {
    const node = nodesById.get(nodeId)!
    const name = hoistedNames.get(nodeId)!
    const decOnly = isDecoderOnlyNode(nodeId)
    const wrapper = decOnly ? "Schema.Decoder" : "Schema.Codec"
    const doc = node.isFragment
      ? `/** GraphQL fragment \`${name}\` on \`${node.parentTypeName}\`. */\n`
      : node.isOperation
        ? `/** Response \`data\` schema for GraphQL ${node.operationKind ?? "query"} \`${node.operationName ?? name}\`. */\n`
        : `/** GraphQL selection on \`${node.parentTypeName}\`. */\n`

    if (node.kind === "union") {
      const tsMembers = node.members.map((m) => `  | ${renderUnionMemberTs(m)}`).join("\n")
      const schemaMembers = node.members.map((m) => `  ${renderUnionMemberSchema(m)}`).join(",\n")
      const unionFn = decOnly ? "unionDecoder" : "unionCodec"
      return (
        `${doc}` +
        `export type ${name} =\n${tsMembers}\n` +
        `export const ${name}Schema: ${wrapper}<${name}> = ${unionFn}<${name}>([\n${schemaMembers}\n])`
      )
    }

    const spreadKeys = new Set<string>()
    for (const sp of node.spreads) {
      for (const k of getFragmentKeys(sp)) spreadKeys.add(k)
    }

    const ownFields = node.fields.filter((f) => !spreadKeys.has(f.key))
    const extendsClause =
      node.spreads.length > 0 ? ` extends ${node.spreads.join(", ")}` : ""

    const interfaceBody =
      ownFields.length === 0
        ? "{}"
        : `{\n${ownFields
            .map(
              (f) =>
                `  readonly ${f.key}${f.optional ? "?" : ""}: ${renderFieldTsType(f.type)}${f.optional ? " | undefined" : ""}`
            )
            .join("\n")}\n}`

    const structLines: Array<string> = []
    const typenameField = ownFields.find((f) => f.key === "__typename")
    if (typenameField) {
      structLines.push(`  __typename: ${renderFieldSchemaExpr(typenameField.type)}`)
    }
    for (const sp of node.spreads) {
      structLines.push(`  ...${sp}Fields`)
    }
    for (const f of ownFields) {
      if (f.key === "__typename") continue
      const expr = f.optional
        ? renderOptionalFieldSchemaExpr(f.type)
        : renderFieldSchemaExpr(f.type)
      structLines.push(`  ${f.key}: ${expr}`)
    }

    const fieldsLiteral =
      structLines.length === 0 ? "{}" : `{\n${structLines.join(",\n")}\n}`
    const structFn = decOnly ? "structDecoder" : "structCodec"
    const hasOptionalField =
      node.fields.some((f) => f.optional) ||
      node.spreads.some((sp) => {
        const fid = fragmentNodeIds.get(sp)
        return fid !== undefined && hasOptionalFieldInNode(fid)
      })
    const fieldsType = decOnly
      ? hasOptionalField
        ? "OptionalDecoderFields"
        : "DecoderFields"
      : hasOptionalField
        ? "OptionalCodecFields"
        : "CodecFields"
    const callFn = hasOptionalField ? `${structFn}Opt` : structFn

    if (node.isFragment && spreadFragments.has(name)) {
      return (
        `${doc}` +
        `export interface ${name}${extendsClause} ${interfaceBody}\n` +
        `const ${name}Fields: ${fieldsType}<${name}> = ${fieldsLiteral}\n` +
        `export const ${name}Schema: ${wrapper}<${name}> = ${callFn}<${name}>(${name}Fields)`
      )
    }

    return (
      `${doc}` +
      `export interface ${name}${extendsClause} ${interfaceBody}\n` +
      `export const ${name}Schema: ${wrapper}<${name}> = ${callFn}<${name}>(${fieldsLiteral})`
    )
  }

  const section3Blocks = section3NodeIds.map(renderHoistedNodeBlock)
  const section4Blocks = section4NodeIds.map(renderHoistedNodeBlock)

  const opNames = [...parsedOps.keys()]
  const operationInterfaceLines = opNames.map((opName) => {
    const nid = operationNodeIds.get(opName)!
    const wrapper = isDecoderOnlyNode(nid) ? "Schema.Decoder" : "Schema.Codec"
    return `  readonly ${opName}: ${wrapper}<${opName}Data>`
  })
  const operationMapEntries = opNames.map((opName) => `  ${opName}: ${opName}DataSchema`)

  // 6. Render Mutation Input interfaces & schemas
  const renderInputTsType = (gqlType: GraphQLInputType): string => {
    if (isNonNullType(gqlType)) {
      return renderNonNullInputTsType(gqlType.ofType)
    }
    return `${renderNonNullInputTsType(gqlType)} | null`
  }

  const renderNonNullInputTsType = (gqlType: GraphQLNullableInputType): string => {
    if (isListType(gqlType)) {
      return `ReadonlyArray<${renderInputTsType(gqlType.ofType)}>`
    }
    if (isScalarType(gqlType)) {
      return registerScalar(gqlType.name).ts
    }
    if (isEnumType(gqlType)) {
      return registerEnum(gqlType)
    }
    return gqlType.name
  }

  const renderInputSchemaType = (gqlType: GraphQLInputType): string => {
    if (isNonNullType(gqlType)) {
      return renderNonNullInputSchemaType(gqlType.ofType)
    }
    const inner = renderNonNullInputSchemaType(gqlType)
    if (inner === "sString") return "sNullString"
    if (inner === "sInt") return "sNullInt"
    if (inner === "sNumber") return "sNullNumber"
    if (inner === "sBoolean") return "sNullBoolean"
    return `nullOrCodec(${inner})`
  }

  const renderNonNullInputSchemaType = (gqlType: GraphQLNullableInputType): string => {
    if (isListType(gqlType)) {
      const inner = renderInputSchemaType(gqlType.ofType)
      if (inner === "sString") return "sStringArray"
      return `arrayCodec(${inner})`
    }
    if (isScalarType(gqlType)) {
      return registerScalar(gqlType.name).schema
    }
    if (isEnumType(gqlType)) {
      return `${registerEnum(gqlType)}Schema`
    }
    return `${gqlType.name}Schema`
  }

  const renderOptionalInputSchemaType = (gqlType: GraphQLInputType): string => {
    const base = renderInputSchemaType(gqlType)
    if (base === "sNullString") return "sOptNullString"
    if (base === "sNullInt") return "sOptNullInt"
    if (base === "sNullNumber") return "sOptNullNumber"
    if (base === "sNullBoolean") return "sOptNullBoolean"
    if (base === "nullOrCodec(sStringArray)") return "sOptNullStringArray"
    return `optCodec(${base})`
  }

  const inputBlocks: Array<string> = []
  for (const inputObj of inputOrdered) {
    const fields = Object.values(inputObj.getFields())
    const tsLines = fields.map((f) => {
      const required = isNonNullType(f.type) && f.defaultValue === undefined
      const base = renderInputTsType(f.type)
      return required
        ? `  readonly ${f.name}: ${base}`
        : `  readonly ${f.name}?: ${base} | undefined`
    })
    const schemaLines = fields.map((f) => {
      const required = isNonNullType(f.type) && f.defaultValue === undefined
      const expr = required
        ? renderInputSchemaType(f.type)
        : renderOptionalInputSchemaType(f.type)
      return `  ${f.name}: ${expr}`
    })
    const hasOptional = fields.some((f) => !(isNonNullType(f.type) && f.defaultValue === undefined))
    const inputFn = hasOptional ? "structCodecOpt" : "structCodec"
    inputBlocks.push(
      `/** GraphQL input type \`${inputObj.name}\`. */\n` +
        `export interface ${inputObj.name} {\n${tsLines.join("\n")}\n}\n` +
        `export const ${inputObj.name}Schema: Schema.Codec<${inputObj.name}> = ${inputFn}<${inputObj.name}>({\n${schemaLines.join(",\n")}\n})`
    )
  }

  // 7. Render Scalar aliases and Open Enum types & schemas
  const scalarDefs: Array<string> = []
  const orderedScalars = [...usedScalars].sort()
  for (const alias of orderedScalars) {
    if (alias === "GitHubBigInt") {
      scalarDefs.push(
        `export type GitHubBigInt = number | string\n` +
          `const sBigInt: CodecLike<GitHubBigInt> = unionCodec<GitHubBigInt>([sInt, sString])\n` +
          `export const GitHubBigInt: Schema.Codec<GitHubBigInt> = sBigInt as unknown as Schema.Codec<GitHubBigInt>`
      )
    } else {
      scalarDefs.push(`export const ${alias}: Schema.Codec<string> = Schema.String`)
    }
  }

  const enumBlocks: Array<string> = []
  const sortedEnums = [...usedEnums.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const enumType of sortedEnums) {
    const values = enumType.getValues().map((v) => JSON.stringify(v.name))
    const inlineList = values.join(", ")
    const tsUnionInline = [...values, "(string & {})"].join(" | ")
    const tsDecl =
      tsUnionInline.length <= 96
        ? `export type ${enumType.name} = ${tsUnionInline}`
        : `export type ${enumType.name} =\n${values.map((v) => `  | ${v}`).join("\n")}\n  | (string & {})`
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

  const helpersEmitted =
    section3NodeIds.length +
    section4NodeIds.length -
    orderedFragments.length -
    parsedOps.size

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
        `export interface UnknownTypenameMember {`,
        `  readonly __typename: "__Unknown"`,
        `  readonly rawTypename: string`,
        `}`,
        ``,
        `const unknownTypenameTarget = Schema.Struct({`,
        `  __typename: Schema.Literal("__Unknown"),`,
        `  rawTypename: Schema.String`,
        `})`,
        ``,
        `const unknownTypenameMember = (known: ReadonlyArray<string>): DecoderLike<UnknownTypenameMember> => {`,
        `  const rawTypename = Schema.String.pipe(`,
        `    Schema.check(`,
        `      Schema.makeFilter((s: string) => !known.includes(s), {`,
        `        title: \`TypenameOtherThan(\${known.join("|")})\``,
        `      })`,
        `    )`,
        `  )`,
        `  const rawStruct = Schema.Struct({ __typename: rawTypename })`,
        `  return rawStruct.pipe(`,
        `    Schema.decodeTo(unknownTypenameTarget, {`,
        `      decode: SchemaGetter.transform((raw) => ({`,
        `        __typename: "__Unknown" as const,`,
        `        rawTypename: raw.__typename`,
        `      })),`,
        `      encode: SchemaGetter.transform((decoded) => ({`,
        `        __typename: decoded.rawTypename`,
        `      }))`,
        `    })`,
        `  ) as unknown as DecoderLike<UnknownTypenameMember>`,
        `}`,
        ``
      ]
    : []

  const importsLine = usesUnknownTypename
    ? `import { Schema, SchemaGetter } from "effect"`
    : `import { Schema } from "effect"`

  const runtimeHelpersBlock = [
    `declare const OptionalFieldBrand: unique symbol`,
    `interface CodecLike<out T> {`,
    `  readonly Type: T`,
    `  readonly Encoded: T`,
    `  readonly DecodingServices: never`,
    `  readonly EncodingServices: never`,
    `}`,
    `interface DecoderLike<out T> {`,
    `  readonly Type: T`,
    `  readonly DecodingServices: never`,
    `}`,
    `interface OptionalCodec<out T> { readonly [OptionalFieldBrand]: CodecLike<T> }`,
    `interface OptionalDecoder<out T> { readonly [OptionalFieldBrand]: DecoderLike<T> }`,
    ``,
    `type CodecFields<T extends object> = { readonly [K in keyof T]: CodecLike<T[K]> }`,
    `type DecoderFields<T extends object> = { readonly [K in keyof T]: DecoderLike<T[K]> }`,
    `type OptionalCodecFields<T extends object> = {`,
    `  readonly [K in keyof T]-?: undefined extends T[K]`,
    `    ? OptionalCodec<Exclude<T[K], undefined>>`,
    `    : CodecLike<T[K]>`,
    `}`,
    `type OptionalDecoderFields<T extends object> = {`,
    `  readonly [K in keyof T]-?: undefined extends T[K]`,
    `    ? OptionalDecoder<Exclude<T[K], undefined>>`,
    `    : DecoderLike<T[K]>`,
    `}`,
    ``,
    `const sString: CodecLike<string> = Schema.String`,
    `const sInt: CodecLike<number> = Schema.Int`,
    `const sNumber: CodecLike<number> = Schema.Number`,
    `const sBoolean: CodecLike<boolean> = Schema.Boolean`,
    `const sUnknown: CodecLike<unknown> = Schema.Unknown`,
    ``,
    `const lit = <const V extends string>(value: V): CodecLike<V> =>`,
    `  Schema.Literal(value)`,
    `const lits = <const L extends ReadonlyArray<string>>(values: L): CodecLike<L[number]> =>`,
    `  Schema.Literals(values)`,
    `const openEnum = <const L extends ReadonlyArray<string>>(`,
    `  values: L`,
    `): Schema.Codec<L[number] | (string & {})> =>`,
    `  Schema.Union([`,
    `    Schema.Literals(values),`,
    `    Schema.StringForLiteralAutocomplete`,
    `  ]) as unknown as Schema.Codec<L[number] | (string & {})>`,
    `const optCodec = <T>(schema: CodecLike<T>): OptionalCodec<T> =>`,
    `  Schema.optional(schema as unknown as Schema.Top) as unknown as OptionalCodec<T>`,
    `const optDecoder = <T>(schema: DecoderLike<T>): OptionalDecoder<T> =>`,
    `  Schema.optional(schema as unknown as Schema.Top) as unknown as OptionalDecoder<T>`,
    `const nullOrCodec = <T>(schema: CodecLike<T>): CodecLike<T | null> =>`,
    `  Schema.NullOr(schema as unknown as Schema.Top) as unknown as CodecLike<T | null>`,
    `const nullOrDecoder = <T>(schema: DecoderLike<T>): DecoderLike<T | null> =>`,
    `  Schema.NullOr(schema as unknown as Schema.Top) as unknown as DecoderLike<T | null>`,
    `const arrayCodec = <T>(schema: CodecLike<T>): CodecLike<ReadonlyArray<T>> =>`,
    `  Schema.Array(schema as unknown as Schema.Top) as unknown as CodecLike<ReadonlyArray<T>>`,
    `const arrayDecoder = <T>(schema: DecoderLike<T>): DecoderLike<ReadonlyArray<T>> =>`,
    `  Schema.Array(schema as unknown as Schema.Top) as unknown as DecoderLike<ReadonlyArray<T>>`,
    `const structCodec = <T extends object>(fields: CodecFields<T>): Schema.Codec<T> =>`,
    `  Schema.Struct(fields as unknown as Schema.Struct.Fields) as unknown as Schema.Codec<T>`,
    `const structCodecOpt = <T extends object>(fields: OptionalCodecFields<T>): Schema.Codec<T> =>`,
    `  Schema.Struct(fields as unknown as Schema.Struct.Fields) as unknown as Schema.Codec<T>`,
    `const structDecoder = <T extends object>(fields: DecoderFields<T>): Schema.Decoder<T> =>`,
    `  Schema.Struct(fields as unknown as Schema.Struct.Fields) as unknown as Schema.Decoder<T>`,
    `const structDecoderOpt = <T extends object>(fields: OptionalDecoderFields<T>): Schema.Decoder<T> =>`,
    `  Schema.Struct(fields as unknown as Schema.Struct.Fields) as unknown as Schema.Decoder<T>`,
    `const unionCodec = <T>(members: ReadonlyArray<CodecLike<T>>): Schema.Codec<T> =>`,
    `  Schema.Union(members as unknown as ReadonlyArray<Schema.Top>) as unknown as Schema.Codec<T>`,
    `const unionDecoder = <T>(members: ReadonlyArray<DecoderLike<T>>): Schema.Decoder<T> =>`,
    `  Schema.Union(members as unknown as ReadonlyArray<Schema.Top>) as unknown as Schema.Decoder<T>`,
    ``,
    `const sNullString: CodecLike<string | null> = nullOrCodec(sString)`,
    `const sNullInt: CodecLike<number | null> = nullOrCodec(sInt)`,
    `const sNullNumber: CodecLike<number | null> = nullOrCodec(sNumber)`,
    `const sNullBoolean: CodecLike<boolean | null> = nullOrCodec(sBoolean)`,
    `const sStringArray: CodecLike<ReadonlyArray<string>> = arrayCodec(sString)`,
    `const sOptString: OptionalCodec<string> = optCodec(sString)`,
    `const sOptNullString: OptionalCodec<string | null> = optCodec(sNullString)`,
    `const sOptNullInt: OptionalCodec<number | null> = optCodec(sNullInt)`,
    `const sOptNullNumber: OptionalCodec<number | null> = optCodec(sNullNumber)`,
    `const sOptNullBoolean: OptionalCodec<boolean | null> = optCodec(sNullBoolean)`,
    `const sOptNullStringArray: OptionalCodec<ReadonlyArray<string> | null> = optCodec(nullOrCodec(sStringArray))`,
    ``
  ]

  const code = [
    `/* eslint-disable */`,
    `/**`,
    ` * AUTO-GENERATED by \`scripts/codegen-effect-schema.ts\` from \`schema/github.docs.graphql\`.`,
    ` * Do not edit by hand — regenerate with \`bun run schema:codegen\`.`,
    ` *`,
    ` * Source schema : ${schemaTypesCount} GitHub GraphQL types`,
    ` * Generated     : ${enumBlocks.length} open enums, ${orderedFragments.length} fragments, ${helpersEmitted} shared selections, ${parsedOps.size} operations, ${inputBlocks.length} mutation inputs`,
    ` * Runtime deps  : effect only (zero graphql dependency in compiled binary)`,
    deprecationNote,
    ` */`,
    importsLine,
    ``,
    ...runtimeHelpersBlock,
    ...unknownTypenameBlock,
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
    `// 3. Operation-Scoped Fragment & Shared Selection Schemas`,
    `// ============================================================================`,
    ``,
    section3Blocks.join("\n\n"),
    ``,
    `// ============================================================================`,
    `// 4. Operation Response Data Schemas`,
    `// ============================================================================`,
    ``,
    section4Blocks.join("\n\n"),
    ``,
    `export interface GitHubOperationDataSchemas {`,
    operationInterfaceLines.join("\n"),
    `}`,
    ``,
    `export const GitHubOperationDataSchemas: GitHubOperationDataSchemas = {`,
    operationMapEntries.join(",\n"),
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
      fragmentsEmitted: orderedFragments.length,
      helpersEmitted,
      enumsEmitted: enumBlocks.length,
      inputsEmitted: inputBlocks.length,
      deprecatedUsages
    }
  }
}

const normalizeNewlines = (s: string): string => s.replace(/\r\n/g, "\n")

if (import.meta.main) {
  const checkOnly = process.argv.includes("--check")
  const t0 = performance.now()
  const { code, stats } = generateGitHubEffectSchemas()
  const elapsed = Math.round(performance.now() - t0)

  if (checkOnly) {
    const existing = fs.existsSync(DEFAULT_OUTPUT_PATH)
      ? normalizeNewlines(fs.readFileSync(DEFAULT_OUTPUT_PATH, "utf8"))
      : ""
    if (existing !== code) {
      console.error(
        `Generated Effect schemas at ${DEFAULT_OUTPUT_PATH} are out of date. Run \`bun run schema:codegen\`.`
      )
      process.exit(1)
    }
    console.log(
      `Schema check OK in ${elapsed} ms (${stats.operationsValidated} ops validated, ${stats.fragmentsEmitted} fragments, ${stats.helpersEmitted} shared selections, ${stats.enumsEmitted} enums, ${stats.inputsEmitted} inputs, ${stats.deprecatedUsages.length} deprecated).`
    )
  } else {
    fs.mkdirSync(path.dirname(DEFAULT_OUTPUT_PATH), { recursive: true })
    fs.writeFileSync(DEFAULT_OUTPUT_PATH, code, "utf8")
    const sizeKib = (Buffer.byteLength(code, "utf8") / 1024).toFixed(1)
    console.log(
      `Generated ${DEFAULT_OUTPUT_PATH} (${sizeKib} KiB) in ${elapsed} ms:\n` +
        `  - ${stats.operationsValidated} operations validated against ${stats.schemaTypes} GitHub GraphQL types\n` +
        `  - ${stats.enumsEmitted} open enums, ${stats.fragmentsEmitted} fragments, ${stats.helpersEmitted} shared selections, ${stats.inputsEmitted} mutation inputs\n` +
        `  - ${stats.deprecatedUsages.length} deprecated field usage(s) detected`
    )
  }
}
