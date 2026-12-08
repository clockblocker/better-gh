#!/usr/bin/env bun
/**
 * Operation-scoped GraphQL -> Effect v4 Schema code generator.
 *
 * Reads GitHub's official SDL (`schema/github.docs.graphql`) and bgh's
 * fragment/operation catalog (`src/graphql/operations.ts`), validates every
 * operation against GitHub's live schema, and emits lean, non-cyclic Effect v4
 * Schemas to `src/generated/github-schemas.ts` with zero runtime `graphql` dep.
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
    readonly enumsEmitted: number
    readonly inputsEmitted: number
    readonly deprecatedUsages: ReadonlyArray<DeprecatedFieldUsage>
  }
}

const SCALAR_MAP: Readonly<Record<string, string>> = {
  String: "Schema.String",
  Int: "Schema.Int",
  Float: "Schema.Number",
  Boolean: "Schema.Boolean",
  ID: "GitHubID",
  URI: "GitHubURI",
  DateTime: "GitHubDateTime",
  GitObjectID: "GitObjectID",
  GitTimestamp: "GitTimestamp",
  BigInt: "GitHubBigInt",
  HTML: "Schema.String",
  Base64String: "Schema.String",
  PreciseDateTime: "GitHubDateTime",
  X509Certificate: "Schema.String"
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

    // Also record deprecated fields referenced by this operation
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

  const registerScalar = (name: string): string => {
    const mapped = SCALAR_MAP[name] ?? "Schema.String"
    if (!mapped.startsWith("Schema.")) {
      usedScalars.add(mapped)
    }
    return mapped
  }

  const registerEnum = (enumType: GraphQLEnumType): string => {
    usedEnums.set(enumType.name, enumType)
    return `${enumType.name}Schema`
  }

  const renderOutputType = (
    gqlType: GraphQLOutputType,
    selectionSet: SelectionSetNode | undefined,
    depth: number
  ): string => {
    if (isNonNullType(gqlType)) {
      return renderNonNullOutputType(gqlType.ofType, selectionSet, depth)
    }
    return `Schema.NullOr(${renderNonNullOutputType(gqlType, selectionSet, depth)})`
  }

  const renderNonNullOutputType = (
    gqlType: GraphQLNullableOutputType,
    selectionSet: SelectionSetNode | undefined,
    depth: number
  ): string => {
    if (isListType(gqlType)) {
      return `Schema.Array(${renderOutputType(gqlType.ofType, selectionSet, depth)})`
    }
    if (isScalarType(gqlType)) {
      return registerScalar(gqlType.name)
    }
    if (isEnumType(gqlType)) {
      return registerEnum(gqlType)
    }
    if (!selectionSet) {
      return "Schema.Unknown"
    }
    return renderSelectionSet(gqlType, selectionSet, depth)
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

  interface ObjectFieldEntry {
    readonly kind: "field"
    readonly key: string
    readonly expr: string
  }
  interface ObjectSpreadEntry {
    readonly kind: "spread"
    readonly fragName: string
  }
  type ObjectEntry = ObjectFieldEntry | ObjectSpreadEntry

  const renderObjectStruct = (
    entries: ReadonlyArray<ObjectEntry>,
    depth: number
  ): string => {
    if (entries.length === 1 && entries[0]!.kind === "spread") {
      return `${entries[0]!.fragName}Schema`
    }
    if (entries.length === 0) {
      return "Schema.Struct({})"
    }
    const innerPad = " ".repeat((depth + 1) * 2)
    const closePad = " ".repeat(depth * 2)
    const lines = entries.map((e) =>
      e.kind === "spread"
        ? `${innerPad}...${e.fragName}Schema.fields`
        : `${innerPad}${e.key}: ${e.expr}`
    )
    return `Schema.Struct({\n${lines.join(",\n")}\n${closePad}})`
  }

  const renderFieldSchema = (
    parentType: GraphQLNamedType,
    field: FieldNode,
    concreteTypeName: string | undefined,
    depth: number
  ): ObjectFieldEntry => {
    const responseKey = field.alias?.value ?? field.name.value
    if (field.name.value === "__typename") {
      const expr = concreteTypeName
        ? `Schema.Literal("${concreteTypeName}")`
        : "Schema.String"
      return { kind: "field", key: responseKey, expr }
    }
    const fieldDef = getFieldDef(parentType, field.name.value)
    if (!fieldDef) {
      throw new Error(
        `Internal codegen error: field "${field.name.value}" not found on "${parentType.name}".`
      )
    }
    let expr = renderOutputType(fieldDef.type, field.selectionSet, depth + 1)
    if (hasConditionalDirective(field)) {
      expr = `Schema.optional(${expr})`
    }
    return { kind: "field", key: responseKey, expr }
  }

  const renderSelectionSet = (
    parentType: GraphQLNamedType,
    selectionSet: SelectionSetNode,
    depth: number
  ): string => {
    // Concrete Object type
    if (isObjectType(parentType)) {
      const entries: Array<ObjectEntry> = []
      const seenKeys = new Set<string>()

      for (const sel of selectionSet.selections) {
        if (sel.kind === Kind.FIELD) {
          const entry = renderFieldSchema(parentType, sel, parentType.name, depth)
          if (!seenKeys.has(entry.key)) {
            seenKeys.add(entry.key)
            entries.push(entry)
          }
        } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
          entries.push({ kind: "spread", fragName: sel.name.value })
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          const condName = sel.typeCondition?.name.value
          if (!condName || condName === parentType.name) {
            for (const sub of sel.selectionSet.selections) {
              if (sub.kind === Kind.FIELD) {
                const entry = renderFieldSchema(parentType, sub, parentType.name, depth)
                if (!seenKeys.has(entry.key)) {
                  seenKeys.add(entry.key)
                  entries.push(entry)
                }
              } else if (sub.kind === Kind.FRAGMENT_SPREAD) {
                entries.push({ kind: "spread", fragName: sub.name.value })
              }
            }
          }
        }
      }

      return renderObjectStruct(entries, depth)
    }

    // Abstract type (Union or Interface) -> discriminated Schema.Union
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
            throw new Error(`Expected concrete object type "${typeName}" on abstract "${parentType.name}".`)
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

      // If no type-specific branches were selected (e.g. only interface base fields like `author { login }`),
      // render as a simple Struct of the interface fields.
      if (branches.size === 0) {
        const entries = baseFields.map((f) => renderFieldSchema(parentType, f, undefined, depth))
        return renderObjectStruct(entries, depth)
      }

      const selectsTypename = baseFields.some((f) => f.name.value === "__typename")
      const nonTypenameBaseFields = baseFields.filter((f) => f.name.value !== "__typename")

      const memberExprs: Array<string> = []
      for (const [typeName, branch] of branches) {
        // Clean fast-path: single named fragment spread that already selects `__typename`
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
            memberExprs.push(`${branch.spreads[0]!}Schema`)
            continue
          }
        }

        const entries: Array<ObjectEntry> = []
        const seen = new Set<string>()
        if (selectsTypename) {
          seen.add("__typename")
          entries.push({ kind: "field", key: "__typename", expr: `Schema.Literal("${typeName}")` })
        }
        for (const f of nonTypenameBaseFields) {
          const entry = renderFieldSchema(branch.concreteType, f, typeName, depth + 1)
          if (!seen.has(entry.key)) {
            seen.add(entry.key)
            entries.push(entry)
          }
        }
        for (const spread of branch.spreads) {
          entries.push({ kind: "spread", fragName: spread })
        }
        for (const f of branch.fields) {
          const entry = renderFieldSchema(branch.concreteType, f, typeName, depth + 1)
          if (!seen.has(entry.key)) {
            seen.add(entry.key)
            entries.push(entry)
          }
        }
        memberExprs.push(renderObjectStruct(entries, depth + 1))
      }

      // Forward-compatible fallback when GitHub's abstract type has additional concrete members
      // (e.g. Bot / Mannequin on RequestedReviewer, App on StatusCheckRollupContext, Blob/Tree on GitObject).
      // Keeps every branch's `__typename` a TypeScript unit literal for exact discriminated-union narrowing,
      // while decoding future unknown GitHub types into `{ __typename: "__Unknown", rawTypename }`
      // and rejecting malformed payloads for explicitly handled variants.
      const possibleTypes = schema.getPossibleTypes(parentType)
      const uncoveredNames = possibleTypes
        .map((t) => t.name)
        .filter((name) => !branches.has(name))
        .sort()
      if (uncoveredNames.length > 0 && selectsTypename && nonTypenameBaseFields.length === 0) {
        const handledNames = [...branches.keys()]
        if (uncoveredNames.length <= 8) {
          const uncoveredList = uncoveredNames.map((n) => JSON.stringify(n)).join(", ")
          memberExprs.push(`Schema.Struct({ __typename: Schema.Literals([${uncoveredList}]) })`)
          const allKnownList = [...handledNames, ...uncoveredNames].map((n) => JSON.stringify(n)).join(", ")
          memberExprs.push(`unknownTypenameMember([${allKnownList}])`)
        } else {
          const handledList = handledNames.map((n) => JSON.stringify(n)).join(", ")
          memberExprs.push(`unknownTypenameMember([${handledList}])`)
        }
      } else if (uncoveredNames.length > 0) {
        const fallbackEntries: Array<ObjectEntry> = []
        if (selectsTypename) {
          const uncoveredList = uncoveredNames.map((n) => JSON.stringify(n)).join(", ")
          fallbackEntries.push({
            kind: "field",
            key: "__typename",
            expr: `Schema.Literals([${uncoveredList}])`
          })
        }
        for (const f of nonTypenameBaseFields) {
          fallbackEntries.push(renderFieldSchema(parentType, f, undefined, depth + 1))
        }
        memberExprs.push(renderObjectStruct(fallbackEntries, depth + 1))
      }

      const itemPad = " ".repeat((depth + 1) * 2)
      const closePad = " ".repeat(depth * 2)
      return `Schema.Union([\n${memberExprs.map((m) => `${itemPad}${m}`).join(",\n")}\n${closePad}])`
    }

    return "Schema.Unknown"
  }

  // 2. Render Fragment schemas in topological dependency order
  const orderedFragments = topoSortFragments(fragments)
  const fragmentBlocks: Array<string> = []
  for (const frag of orderedFragments) {
    const targetType = schema.getType(frag.typeCondition.name.value)
    if (!targetType) {
      throw new Error(`Fragment "${frag.name.value}" targets unknown type "${frag.typeCondition.name.value}".`)
    }
    const expr = renderSelectionSet(targetType, frag.selectionSet, 0)
    fragmentBlocks.push(
      `/** GraphQL fragment \`${frag.name.value}\` on \`${targetType.name}\`. */\n` +
        `export const ${frag.name.value}Schema = ${expr}\n` +
        `export type ${frag.name.value} = typeof ${frag.name.value}Schema.Type`
    )
  }

  // 3. Render Operation response schemas
  const operationBlocks: Array<string> = []
  const operationMapEntries: Array<string> = []
  for (const [opName, opDef] of parsedOps) {
    const rootType =
      opDef.operation === "mutation" ? schema.getMutationType() : schema.getQueryType()
    if (!rootType) {
      throw new Error(`Schema is missing root ${opDef.operation} type.`)
    }
    const expr = renderSelectionSet(rootType, opDef.selectionSet, 0)
    operationBlocks.push(
      `/** Response \`data\` schema for GraphQL ${opDef.operation} \`${opName}\`. */\n` +
        `export const ${opName}DataSchema = ${expr}\n` +
        `export type ${opName}Data = typeof ${opName}DataSchema.Type`
    )
    operationMapEntries.push(`  ${opName}: ${opName}DataSchema`)
  }

  // 4. Collect and topologically sort Mutation Input schemas
  const inputOrdered: Array<GraphQLInputObjectType> = []
  const inputVisited = new Set<string>()
  const inputVisiting = new Set<string>()

  const visitInputType = (inputType: GraphQLInputObjectType) => {
    if (inputVisited.has(inputType.name)) return
    if (inputVisiting.has(inputType.name)) {
      throw new Error(`Cyclic GraphQL input type "${inputType.name}" is not supported without Schema.suspend.`)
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

  const renderInputType = (gqlType: GraphQLInputType): string => {
    if (isNonNullType(gqlType)) {
      return renderNonNullInputType(gqlType.ofType)
    }
    return `Schema.NullOr(${renderNonNullInputType(gqlType)})`
  }

  const renderNonNullInputType = (
    gqlType: GraphQLNullableInputType
  ): string => {
    if (isListType(gqlType)) {
      return `Schema.Array(${renderInputType(gqlType.ofType)})`
    }
    if (isScalarType(gqlType)) {
      return registerScalar(gqlType.name)
    }
    if (isEnumType(gqlType)) {
      return registerEnum(gqlType)
    }
    return `${gqlType.name}Schema`
  }

  const inputBlocks: Array<string> = []
  for (const inputObj of inputOrdered) {
    const fieldLines = Object.values(inputObj.getFields()).map((f) => {
      const required = isNonNullType(f.type) && f.defaultValue === undefined
      const base = renderInputType(f.type)
      const expr = required ? base : `Schema.optional(${base})`
      return `  ${f.name}: ${expr}`
    })
    inputBlocks.push(
      `/** GraphQL input type \`${inputObj.name}\`. */\n` +
        `export const ${inputObj.name}Schema = Schema.Struct({\n${fieldLines.join(",\n")}\n})\n` +
        `export type ${inputObj.name} = typeof ${inputObj.name}Schema.Type`
    )
  }

  // 5. Render Scalar aliases and Enum schemas (sorted deterministically)
  const scalarDefs: Array<string> = []
  const orderedScalars = [...usedScalars].sort()
  for (const alias of orderedScalars) {
    if (alias === "GitHubBigInt") {
      scalarDefs.push(`export const GitHubBigInt = Schema.Union([Schema.Int, Schema.String])`)
    } else {
      scalarDefs.push(`export const ${alias} = Schema.String`)
    }
  }

  const enumBlocks: Array<string> = []
  const sortedEnums = [...usedEnums.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const enumType of sortedEnums) {
    const values = enumType.getValues().map((v) => JSON.stringify(v.name))
    const inlineList = values.join(", ")
    const literalsExpr =
      inlineList.length <= 72
        ? `Schema.Literals([${inlineList}])`
        : `Schema.Literals([\n${indentBlock(values.join(",\n"), 4)}\n  ])`
    enumBlocks.push(
      `/** Open GraphQL enum \`${enumType.name}\` (autocompletes known values, tolerates future GitHub additions). */\n` +
        `export const ${enumType.name}Schema = Schema.Union([\n` +
        `  ${literalsExpr},\n` +
        `  Schema.StringForLiteralAutocomplete\n` +
        `])\n` +
        `export type ${enumType.name} = typeof ${enumType.name}Schema.Type`
    )
  }

  const schemaTypesCount = Object.keys(schema.getTypeMap()).filter((n) => !n.startsWith("__")).length
  const deprecationNote =
    deprecatedUsages.length > 0
      ? ` *\n * Deprecated fields currently referenced (${deprecatedUsages.length}):\n` +
        deprecatedUsages
          .map((d) => ` *   - ${d.operation}: ${d.parentType}.${d.fieldName} (${d.reason.replace(/\s+/g, " ").trim()})`)
          .join("\n")
      : ` *\n * Deprecated fields referenced: 0`

  const code = [
    `/* eslint-disable */`,
    `/**`,
    ` * AUTO-GENERATED by \`scripts/codegen-effect-schema.ts\` from \`schema/github.docs.graphql\`.`,
    ` * Do not edit by hand — regenerate with \`bun run schema:codegen\`.`,
    ` *`,
    ` * Source schema : ${schemaTypesCount} GitHub GraphQL types`,
    ` * Generated     : ${enumBlocks.length} open enums, ${fragmentBlocks.length} fragments, ${operationBlocks.length} operations, ${inputBlocks.length} mutation inputs`,
    ` * Runtime deps  : effect only (zero graphql dependency in compiled binary)`,
    deprecationNote,
    ` */`,
    `import { Schema, SchemaGetter } from "effect"`,
    ``,
    `const unknownTypenameMember = (known: ReadonlyArray<string>) =>`,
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
    `  )`,
    ``,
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
    `export const GitHubOperationDataSchemas = {`,
    operationMapEntries.join(",\n"),
    `} as const`,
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
      fragmentsEmitted: fragmentBlocks.length,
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
    if (existing !== code) {
      console.error(
        `Generated Effect schemas at ${DEFAULT_OUTPUT_PATH} are out of date. Run \`bun run schema:codegen\`.`
      )
      process.exit(1)
    }
    console.log(
      `Schema check OK in ${elapsed} ms (${stats.operationsValidated} ops validated, ${stats.fragmentsEmitted} fragments, ${stats.enumsEmitted} enums, ${stats.inputsEmitted} inputs).`
    )
  } else {
    fs.mkdirSync(path.dirname(DEFAULT_OUTPUT_PATH), { recursive: true })
    fs.writeFileSync(DEFAULT_OUTPUT_PATH, code, "utf8")
    const sizeKib = (Buffer.byteLength(code, "utf8") / 1024).toFixed(1)
    console.log(
      `Generated ${DEFAULT_OUTPUT_PATH} (${sizeKib} KiB) in ${elapsed} ms:\n` +
        `  - ${stats.operationsValidated} operations validated against ${stats.schemaTypes} GitHub GraphQL types\n` +
        `  - ${stats.enumsEmitted} open enums, ${stats.fragmentsEmitted} fragments, ${stats.inputsEmitted} mutation inputs\n` +
        `  - ${stats.deprecatedUsages.length} deprecated field warning(s)`
    )
    for (const d of stats.deprecatedUsages) {
      console.log(`    [deprecated] ${d.operation}: ${d.parentType}.${d.fieldName} — ${d.reason.replace(/\s+/g, " ").trim()}`)
    }
  }
}
