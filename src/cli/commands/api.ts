import { Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import * as fs from "node:fs"
import { RefParseError } from "../../errors.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { emitOutput, readSharedConfig, readTextInput } from "../shared.ts"

const splitKeyValue = (
  entry: string,
  flagName: string
): Effect.Effect<{ readonly key: string; readonly rawValue: string }, RefParseError> => {
  const idx = entry.indexOf("=")
  if (idx <= 0) {
    return Effect.fail(
      new RefParseError({
        input: entry,
        message: `Invalid ${flagName} entry "${entry}". Expected key=value.`,
        hint: `Pass ${flagName} key=value (e.g. -f query='query { viewer { login } }' or -F num=209).`
      })
    )
  }
  return Effect.succeed({
    key: entry.slice(0, idx),
    rawValue: entry.slice(idx + 1)
  })
}

export const parseTypedFieldValue = (rawValue: string): Effect.Effect<unknown, RefParseError> => {
  if (rawValue === "@-") {
    return Effect.tryPromise({
      try: async () => await Bun.stdin.text(),
      catch: (err) =>
        new RefParseError({
          input: rawValue,
          message: `Failed reading stdin for -F @-: ${String(err)}`,
          hint: "Pipe content into stdin when using -F key=@-."
        })
    })
  }
  if (rawValue.startsWith("@") && rawValue.length > 1) {
    const filePath = rawValue.slice(1)
    return Effect.try({
      try: () => fs.readFileSync(filePath, "utf8"),
      catch: (err) =>
        new RefParseError({
          input: rawValue,
          message: `Failed reading file "${filePath}" for -F: ${String(err)}`,
          hint: "Verify the file path after '@' exists and is readable."
        })
    })
  }
  if (rawValue === "true") return Effect.succeed(true)
  if (rawValue === "false") return Effect.succeed(false)
  if (rawValue === "null") return Effect.succeed(null)
  if (/^-?\d+$/.test(rawValue)) {
    const n = Number.parseInt(rawValue, 10)
    if (Number.isSafeInteger(n)) return Effect.succeed(n)
  }
  if (/^-?\d+\.\d+$/.test(rawValue)) {
    const f = Number.parseFloat(rawValue)
    if (Number.isFinite(f)) return Effect.succeed(f)
  }
  if (
    (rawValue.startsWith("{") && rawValue.endsWith("}")) ||
    (rawValue.startsWith("[") && rawValue.endsWith("]"))
  ) {
    try {
      return Effect.succeed(JSON.parse(rawValue))
    } catch {
      return Effect.succeed(rawValue)
    }
  }
  return Effect.succeed(rawValue)
}

const apiGraphqlCommand = Command.make(
  "graphql",
  {
    rawField: Flag.String("raw-field").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Raw string GraphQL parameter k=v (repeatable; shorthand `-f k=v` supported, e.g. `-f query=...`)."
      )
    ),
    field: Flag.String("field").pipe(
      Flag.withAlias("F"),
      Flag.atLeast(0),
      Flag.withDescription(
        "Typed GraphQL parameter k=v (repeatable; parses int/float/bool/null/JSON and `@file` / `@-`)."
      )
    ),
    query: Flag.String("query").pipe(
      Flag.optional,
      Flag.withDescription("GraphQL query/mutation string (alternative to `-f query=...`).")
    ),
    queryFile: Flag.String("query-file").pipe(
      Flag.optional,
      Flag.withDescription("Read GraphQL query/mutation from file path or '-' for stdin.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const gh = yield* GitHubClient

      let queryText = yield* readTextInput(config.query, config.queryFile, "query")
      const variables: Record<string, unknown> = {}

      for (const entry of config.rawField) {
        const { key, rawValue } = yield* splitKeyValue(entry, "-f / --raw-field")
        if (key === "query") {
          queryText = rawValue
        } else {
          variables[key] = rawValue
        }
      }

      for (const entry of config.field) {
        const { key, rawValue } = yield* splitKeyValue(entry, "-F / --field")
        const typedVal = yield* parseTypedFieldValue(rawValue)
        if (key === "query") {
          queryText = typeof typedVal === "string" ? typedVal : String(typedVal)
        } else {
          variables[key] = typedVal
        }
      }

      if (!queryText || queryText.trim().length === 0) {
        return yield* new RefParseError({
          input: "query",
          message: "GraphQL query is required.",
          hint: "Pass -f query='query { viewer { login } }' or --query-file query.graphql."
        })
      }

      const { data } = yield* gh.rawGraphql(
        queryText,
        Object.keys(variables).length > 0 ? variables : undefined
      )

      yield* emitOutput(JSON.stringify({ data }, null, 2), shared)
    })
).pipe(
  Command.withDescription(
    "Execute a raw GitHub GraphQL query/mutation reusing AuthService, retry/backoff, and --stats (`-f query=... [-f k=v] [-F k=int]`)."
  )
)

export const apiCommand = Command.make("api").pipe(
  Command.withDescription("Raw GitHub API escape hatch (graphql)."),
  Command.withSubcommands([apiGraphqlCommand])
)
