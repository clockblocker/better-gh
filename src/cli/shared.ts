import { Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import * as fs from "node:fs"
import { parseTtlSeconds } from "../domain/ref.ts"
import { RefParseError } from "../errors.ts"
import { projectJsonText } from "../format/json-project.ts"
import { renderStatsLine, type DetailLevel, type OutputFormat } from "../format/render.ts"
import { GitHubClient } from "../services/GitHubClient.ts"

export const sharedFlags = {
  repo: Flag.String("repo").pipe(
    Flag.withAlias("R"),
    Flag.optional,
    Flag.withDescription("Target repository (owner/name or URL). Defaults to git origin.")
  ),
  format: Flag.Literals("format", ["compact", "json", "jsonl"]).pipe(
    Flag.withAlias("f"),
    Flag.withDefault("compact" as OutputFormat),
    Flag.withDescription("Output format: compact (agent-first markdown), json, or jsonl.")
  ),
  json: Flag.String("json").pipe(
    Flag.optional,
    Flag.withDescription(
      "Emit JSON output, optionally projected to comma-separated fields (gh-compatible, e.g. `--json number,title,headRefOid,updatedAt` or bare `--json`)."
    )
  ),
  cache: Flag.String("cache").pipe(
    Flag.withDefault("0"),
    Flag.withDescription("Read cache TTL (e.g. 30s, 5m, 1h, or 0/off for live).")
  ),
  fresh: Flag.Boolean("fresh").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Force live API request, bypassing read cache.")
  ),
  maxChars: Flag.Int("max-chars").pipe(
    Flag.withDefault(0),
    Flag.withDescription(
      "Budget-aware pagination cap in characters (0 = unlimited). Splits oversized items across pages cleanly."
    )
  ),
  page: Flag.Int("page").pipe(
    Flag.withDefault(1),
    Flag.withDescription("Page number when --max-chars pagination is active (1-indexed).")
  ),
  stats: Flag.Boolean("stats").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Emit API call count, latency, rate-limit cost, and token telemetry to stderr.")
  ),
  allowExternal: Flag.Boolean("allow-external").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Bypass fork/external-repo write safety guard for mutations.")
  )
}

export const rootBase = Command.make("bgh").pipe(
  Command.withDescription(
    "Effect-powered, agent-first GitHub CLI (also available as better-gh): batched GraphQL, Wayfinder maps, full PR workflows, progressive disclosure, and safe mutations."
  ),
  Command.withSharedFlags(sharedFlags)
)

export interface SharedConfig {
  readonly repo: string | undefined
  readonly format: OutputFormat
  readonly jsonMode: boolean
  readonly jsonFields: ReadonlyArray<string> | undefined
  readonly cacheTtlSeconds: number
  readonly maxChars: number
  readonly page: number
  readonly stats: boolean
  readonly allowExternal: boolean
}

export const readSharedConfig = Effect.gen(function* () {
  const raw = yield* rootBase
  const ttl = raw.fresh ? 0 : yield* parseTtlSeconds(raw.cache)
  const jsonOpt = Option.getOrUndefined(raw.json)
  const jsonMode = jsonOpt !== undefined
  const jsonFields =
    jsonOpt !== undefined && jsonOpt.trim() !== "" && jsonOpt.trim() !== "*"
      ? jsonOpt
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined
  return {
    repo: Option.getOrUndefined(raw.repo),
    format: jsonMode ? ("json" as OutputFormat) : (raw.format as OutputFormat),
    jsonMode,
    jsonFields,
    cacheTtlSeconds: ttl,
    maxChars: Math.max(0, raw.maxChars),
    page: Math.max(1, raw.page),
    stats: raw.stats,
    allowExternal: raw.allowExternal
  } satisfies SharedConfig
})

export const parseCommaList = (opt: Option.Option<string>): ReadonlyArray<string> => {
  const val = Option.getOrUndefined(opt)
  if (!val) return []
  return val
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

export const readTextInput = (
  inline: Option.Option<string>,
  filePath: Option.Option<string>,
  fieldName: string
): Effect.Effect<string | undefined, RefParseError> =>
  Effect.gen(function* () {
    const inlineVal = Option.getOrUndefined(inline)
    const fileVal = Option.getOrUndefined(filePath)
    if (inlineVal !== undefined && fileVal !== undefined) {
      return yield* new RefParseError({
        input: `${fieldName}`,
        message: `Provide either --${fieldName} or --${fieldName}-file, not both.`,
        hint: `Use --${fieldName} "..." for short text or --${fieldName}-file path.md (or '-' for stdin).`
      })
    }
    if (fileVal !== undefined) {
      return yield* Effect.tryPromise({
        try: async () => {
          if (fileVal === "-") {
            return await Bun.stdin.text()
          }
          return fs.readFileSync(fileVal, "utf8")
        },
        catch: (err) =>
          new RefParseError({
            input: fileVal,
            message: `Failed reading --${fieldName}-file "${fileVal}": ${String(err)}`,
            hint: "Verify the file path exists and is readable, or pass '-' to read stdin."
          })
      })
    }
    return inlineVal
  })

export const detailFlag = (defaultLevel: DetailLevel) =>
  Flag.Literals("detail", ["index", "summary", "full"]).pipe(
    Flag.withAlias("d"),
    Flag.withDefault(defaultLevel),
    Flag.withDescription("Progressive disclosure level: index (1-line), summary (preview), or full.")
  )

const writeSafe = (stream: NodeJS.WriteStream, text: string): void => {
  try {
    stream.write(text)
  } catch (err: any) {
    if (err?.code === "EPIPE") {
      process.exit(0)
    }
    throw err
  }
}

export const emitOutput = (
  content: string,
  shared: SharedConfig
): Effect.Effect<void, never, GitHubClient> =>
  Effect.gen(function* () {
    const gh = yield* GitHubClient
    const stats = yield* gh.getTelemetry
    const finalContent =
      shared.format === "json" && shared.jsonFields && shared.jsonFields.length > 0
        ? projectJsonText(content, shared.jsonFields)
        : content
    yield* Effect.sync(() => {
      writeSafe(process.stdout, finalContent.endsWith("\n") ? finalContent : `${finalContent}\n`)
      // ALWAYS write telemetry to stderr (even for json/jsonl!) so stdout schema never mutates.
      if (shared.stats) {
        writeSafe(process.stderr, `${renderStatsLine(stats, finalContent.length)}\n`)
      }
    })
  })
