#!/usr/bin/env bun
import { BunHttpClient, BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Effect, Layer } from "effect"
import { CliError, CliOutput, Command } from "effect/cli"
import { rootCommand } from "./cli/root.ts"
import { buildCliParseHint, type SubcommandDescriptor } from "./cli/hints.ts"
import { formatAgentError, type BetterGhError } from "./errors.ts"
import { AuthLive } from "./services/Auth.ts"
import { CacheNoopLive, makeSqliteCacheLayer } from "./services/CacheStore.ts"
import { GitHubClientLive } from "./services/GitHubClient.ts"
import { RepoResolverLive } from "./services/RepoResolver.ts"
import { WayfinderServiceLive } from "./services/WayfinderService.ts"

// Gracefully exit on broken pipes (e.g. `bgh ... | head -n 5`) with exit 0 and no stack trace!
const ignoreEpipe = (err: NodeJS.ErrnoException) => {
  if (err?.code === "EPIPE") {
    process.exit(0)
  }
}
process.stdout.on("error", ignoreEpipe)
process.stderr.on("error", ignoreEpipe)

// Allow string-valued flags like `--grep "--- FAIL:"` or `--marker "<!-- tag -->"` when the
// value begins with `-` (effect/cli otherwise parses a leading `-` token as a separate flag).
const DASH_VALUE_FLAGS = new Set([
  "--grep",
  "--marker",
  "--gist",
  "--title",
  "--body",
  "--answer",
  "--append-out-of-scope",
  "--clear-fog",
  "--query"
])
const KNOWN_META_FLAGS = new Set(["--help", "-h", "--version"])
const KNOWN_EDIT_FLAGS = new Set([
  "--title",
  "-t",
  "--body",
  "-b",
  "--body-file",
  "--base",
  "-B",
  "--add-label",
  "--remove-label",
  "--ensure-labels",
  "--ready",
  "--draft",
  "--add-assignee",
  "--remove-assignee",
  "--if-changed",
  "--dry-run",
  "--repo",
  "-R",
  "--format",
  "-f",
  "--cache",
  "--fresh",
  "--max-chars",
  "--page",
  "--stats",
  "--allow-external",
  "--help",
  "-h",
  "--version"
])

// Identify `bgh ... api graphql` even when shared flags precede the subcommand
let isApiGraphql = false
for (let i = 2; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "api" && process.argv[i + 1] === "graphql") {
    isApiGraphql = true
    break
  }
}

// 1. For `bgh api graphql`, rewrite `-f k=v` / `-f=k=v` to `--raw-field=...` so `-f`
//    matches `gh api graphql` instead of colliding with root shared `--format, -f`.
if (isApiGraphql) {
  for (let i = 2; i < process.argv.length; i++) {
    const cur = process.argv[i]!
    if (cur === "-f" && i + 1 < process.argv.length) {
      const next = process.argv[i + 1]!
      if (next.includes("=")) {
        process.argv.splice(i, 2, `--raw-field=${next}`)
      }
    } else if (cur.startsWith("-f=") && cur.slice(3).includes("=")) {
      process.argv[i] = `--raw-field=${cur.slice(3)}`
    }
  }
}

// 2. Support 2-argument `--replace-between <start> <end>` syntax cleanly by expanding into
//    two repeatable `--replace-between=<val>` tokens when only one flag occurrence is present.
const replaceBetweenCount = process.argv.filter(
  (a) => a === "--replace-between" || a.startsWith("--replace-between=")
).length
if (replaceBetweenCount === 1) {
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--replace-between" && i + 2 < process.argv.length) {
      const start = process.argv[i + 1]!
      const end = process.argv[i + 2]!
      const endLooksLikeFlag =
        KNOWN_EDIT_FLAGS.has(end) ||
        KNOWN_EDIT_FLAGS.has(end.split("=")[0] ?? "") ||
        /^--[a-z]/.test(end)
      if (!KNOWN_META_FLAGS.has(start) && !endLooksLikeFlag) {
        process.argv.splice(i, 3, `--replace-between=${start}`, `--replace-between=${end}`)
      }
      break
    }
  }
}

// 3. Rewrite bare `--comments` (gh boolean style) to `--comments=all` when not followed by none|latest|all,
//    and bare `--json` (without a field list) to `--json=*`.
const COMMENTS_MODES = new Set(["none", "latest", "all"])
for (let i = 2; i < process.argv.length; i++) {
  const cur = process.argv[i]!
  const next = process.argv[i + 1]
  if (cur === "--comments") {
    if (next === undefined || !COMMENTS_MODES.has(next)) {
      process.argv[i] = "--comments=all"
    }
  } else if (cur === "--json") {
    if (next === undefined || next.startsWith("-")) {
      process.argv[i] = "--json=*"
    }
  }
}

// 4. Rewrite leading-dash values for string-valued flags so effect/cli treats them as values.
for (let i = 2; i < process.argv.length - 1; i++) {
  const cur = process.argv[i]!
  const next = process.argv[i + 1]!
  if (DASH_VALUE_FLAGS.has(cur) && next.startsWith("-") && !KNOWN_META_FLAGS.has(next)) {
    process.argv.splice(i, 2, `${cur}=${next}`)
  }
}

const CacheLayer = makeSqliteCacheLayer().pipe(
  Layer.catch(() => CacheNoopLive)
)

const wantsJsonError = process.argv.some(
  (a, idx) =>
    a === "--json" ||
    a.startsWith("--json=") ||
    a === "--format=json" ||
    a === "--format=jsonl" ||
    ((a === "--format" || a === "-f") &&
      (process.argv[idx + 1] === "json" || process.argv[idx + 1] === "jsonl"))
)

const extractSubcommands = (
  helpDoc: { readonly subcommands?: ReadonlyArray<{ readonly commands: ReadonlyArray<SubcommandDescriptor> }> }
): ReadonlyArray<SubcommandDescriptor> =>
  (helpDoc.subcommands ?? []).flatMap((group) => group.commands)

const hintFromCliErrors = (
  commandPath: ReadonlyArray<string>,
  errors: ReadonlyArray<unknown>,
  validSubcommands?: ReadonlyArray<SubcommandDescriptor>
): string => {
  const unknownErr = errors.find(
    (e): e is {
      readonly _tag: "UnknownSubcommand"
      readonly subcommand: string
      readonly parent?: ReadonlyArray<string>
      readonly suggestions?: ReadonlyArray<string>
    } => typeof e === "object" && e !== null && (e as { _tag?: unknown })._tag === "UnknownSubcommand"
  )
  if (unknownErr) {
    return buildCliParseHint({
      commandPath:
        unknownErr.parent && unknownErr.parent.length > 0 ? unknownErr.parent : commandPath,
      unknownSubcommand: unknownErr.subcommand,
      validSubcommands,
      cliSuggestions: unknownErr.suggestions
    })
  }
  return buildCliParseHint({ commandPath, validSubcommands })
}

// Concise, agent-friendly CLI formatting:
// - Explicit `--help` omits noisy global/wizard flags and summarizes inherited flags.
// - Parse errors (`InvalidInvocation`) print ONLY the concise error + 1-line usage + `--help` hint on stderr.
const AgentCliFormatter = CliOutput.layer(
  CliOutput.defaultFormatter({
    colors: false,
    inheritedFlags: "summary",
    globalFlags: "none"
  })
)

const AgentCliPresenter = CliOutput.layerPresenter({
  present: (event) => {
    if (event._tag === "InvalidInvocation") {
      return Effect.sync(() => {
        const msgs = event.errors.map((e) => (e as any).message ?? String(e))
        const firstTag = (event.errors[0] as any)?._tag ?? "InvalidInvocation"
        const usage = event.helpDoc.usage
        const hint = hintFromCliErrors(
          event.commandPath,
          event.errors,
          extractSubcommands(event.helpDoc)
        )
        if (wantsJsonError) {
          process.stderr.write(
            `${JSON.stringify(
              { error: `CliParseError:${firstTag}`, message: msgs.join("; "), usage, hint },
              null,
              2
            )}\n`
          )
        } else {
          process.stderr.write(
            `Error [CliParseError:${firstTag}]: ${msgs.join("; ")}\nUsage: ${usage}\nHint: ${hint}\n`
          )
        }
      })
    }
    return CliOutput.defaultPresenter.present(event)
  }
})

const BaseServices = Layer.mergeAll(
  BunServices.layer,
  BunHttpClient.layer,
  AgentCliFormatter,
  AgentCliPresenter,
  AuthLive,
  RepoResolverLive,
  CacheLayer
)

const GitHubLayer = GitHubClientLive.pipe(Layer.provide(BaseServices))
const WayfinderLayer = WayfinderServiceLive.pipe(
  Layer.provide(Layer.mergeAll(GitHubLayer, RepoResolverLive, CacheLayer))
)

export const AppLayer = Layer.mergeAll(BaseServices, GitHubLayer, WayfinderLayer)

const BETTER_GH_TAGS = new Set([
  "GitHubAuthError",
  "GitHubRateLimitError",
  "GitHubHttpError",
  "GitHubGraphQLError",
  "GitHubNotFoundError",
  "RepoResolutionError",
  "ForkSafetyError",
  "RefParseError",
  "WayfinderConflictError",
  "SyncConflictError",
  "CacheError"
])

const isBetterGhError = (u: unknown): u is BetterGhError =>
  typeof u === "object" &&
  u !== null &&
  "_tag" in u &&
  typeof (u as any)._tag === "string" &&
  BETTER_GH_TAGS.has((u as any)._tag)

const program = Command.run(rootCommand, {
  version: "0.4.0"
}).pipe(
  Effect.provide(AppLayer),
  Effect.catchCause((cause) => {
    const failure = Cause.squash(cause)
    if (CliError.isCliError(failure)) {
      if (failure._tag !== "ShowHelp") {
        const msg = (failure as any).message ?? String(failure)
        const hint = hintFromCliErrors(["bgh"], [failure])
        if (wantsJsonError) {
          process.stderr.write(
            `${JSON.stringify({ error: `CliParseError:${failure._tag}`, message: msg, hint }, null, 2)}\n`
          )
        } else {
          process.stderr.write(`Error [CliParseError:${failure._tag}]: ${msg}\nHint: ${hint}\n`)
        }
      }
      process.exitCode = 1
      return Effect.void
    }
    if (isBetterGhError(failure)) {
      const formatted = formatAgentError(failure)
      if (wantsJsonError) {
        process.stderr.write(`${JSON.stringify(formatted, null, 2)}\n`)
      } else {
        process.stderr.write(`Error [${formatted.error}]: ${formatted.message}\n`)
        if (formatted.hint) {
          process.stderr.write(`Hint: ${formatted.hint}\n`)
        }
      }
      process.exitCode = 1
      return Effect.void
    }
    return Effect.failCause(cause)
  })
)

BunRuntime.runMain(program, { disableErrorReporting: false })
