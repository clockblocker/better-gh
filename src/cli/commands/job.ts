import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { RefParseError } from "../../errors.ts"
import { paginateBlocks } from "../../format/render.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { emitOutput, readSharedConfig } from "../shared.ts"

const stripAnsiAndTimestamp = (line: string): string =>
  line
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s?/, "")

const ERROR_SIGNATURE_PATTERNS: ReadonlyArray<RegExp> = [
  /##\[error\](.+)/i,
  /\bfatal error:\s*(.+)/i,
  /\bCMake Error(?:\s+at\s+\S+)?:\s*(.+)/i,
  /^---\s*FAIL:\s*(\S+.*)/,
  /^FAIL\t(\S+.*)/,
  /\berror\[E\d+\]:\s*(.+)/i,
  /\berror TS\d+:\s*(.+)/,
  /\bAssertion(?:Error| failed)[^\n]*/i,
  /\bSegmentation fault[^\n]*/i,
  /\berror:\s*(.+)/i,
  /^FAILED\s+(\S+.*)/
]

const normalizeErrorLine = (raw: string): string =>
  raw
    .trim()
    .replace(/^##\[error\]\s*/i, "")
    .replace(/(?:\/home\/runner\/work\/[^/]+\/[^/]+\/|\/Users\/runner\/work\/[^/]+\/[^/]+\/|[A-Za-z]:\\a\\[^\\]+\\[^\\]+\\)/g, "")
    .replace(/(\.[a-zA-Z0-9]+):\d+(?::\d+)?:/g, "$1:")
    .replace(/\b0x[0-9a-f]{6,}\b/gi, "0xADDR")
    .replace(/\s+/g, " ")
    .slice(0, 180)

/**
 * Extracts a single normalized, cross-PR-comparable root failure signature from a CI job log.
 */
export const extractErrorSignature = (rawLog: string): string => {
  const lines = rawLog.replace(/\r\n/g, "\n").split("\n").map(stripAnsiAndTimestamp)
  // First pass: prefer high-signal compiler/test failure lines over generic exit-code wrappers
  for (const pat of ERROR_SIGNATURE_PATTERNS) {
    for (const line of lines) {
      if (
        /Process completed with exit code \d+/i.test(line) ||
        /Post job cleanup|Post Run actions\//i.test(line)
      ) {
        continue
      }
      if (pat.test(line)) {
        return normalizeErrorLine(line)
      }
    }
  }
  // Second pass: fall back to ##[error] even if it's an exit-code line
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.includes("##[error]")) {
      return normalizeErrorLine(lines[i]!)
    }
  }
  return "(unclassified CI failure — inspect job log)"
}

export const extractSmartLogSnippet = (
  rawLog: string,
  options: {
    readonly maxLines: number
    readonly grep?: string
    readonly context?: number
  }
): { readonly mode: "grep" | "error_window" | "tail"; readonly matchCount: number; readonly text: string } => {
  const lines = rawLog.replace(/\r\n/g, "\n").split("\n").map(stripAnsiAndTimestamp)

  if (options.grep) {
    let re: RegExp
    try {
      re = new RegExp(options.grep, "i")
    } catch {
      re = new RegExp(options.grep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    }
    const ctx = Math.max(0, options.context ?? 3)
    const hits: Array<number> = []
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]!)) hits.push(i)
    }
    if (hits.length === 0) return { mode: "grep", matchCount: 0, text: "" }
    const ranges: Array<[number, number]> = []
    for (const h of hits) {
      const s = Math.max(0, h - ctx)
      const e = Math.min(lines.length - 1, h + ctx)
      const prev = ranges[ranges.length - 1]
      if (prev && s <= prev[1] + 1) prev[1] = Math.max(prev[1], e)
      else ranges.push([s, e])
    }
    const out: Array<string> = []
    for (const [s, e] of ranges) {
      if (out.length > 0) out.push("---")
      for (let i = s; i <= e; i++) {
        out.push(`${hits.includes(i) ? ">" : " "} ${String(i + 1).padStart(5, " ")} | ${lines[i]!}`)
      }
    }
    const capped = options.maxLines > 0 ? out.slice(0, options.maxLines) : out
    return { mode: "grep", matchCount: hits.length, text: capped.join("\n") }
  }

  const cap = Math.max(5, options.maxLines)
  // Prefer concrete test/compiler failure anchors (Go `--- FAIL:`, C++ `fatal error:`, Rust `error[E`, TS `error TS`)
  // BEFORE falling back to generic `##[error]Process completed with exit code 1` at the very end!
  const concreteAnchorRe =
    /(^---\s*FAIL:|^FAIL\t|\bfatal error:|\berror\[E\d+\]:|\berror TS\d+:|\bCMake Error|\bAssertion(?:Error| failed)|\bSegmentation fault|\bFAILED\b)/
  let anchorIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!
    if (/Process completed with exit code \d+/i.test(l)) continue
    if (concreteAnchorRe.test(l)) {
      anchorIdx = i
      break
    }
  }
  if (anchorIdx === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.includes("##[error]")) {
        anchorIdx = i
        break
      }
    }
  }
  if (anchorIdx === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/\b(error:|FATAL)\b/i.test(lines[i]!)) {
        anchorIdx = i
        break
      }
    }
  }
  if (anchorIdx !== -1) {
    const halfBefore = Math.max(5, Math.floor(cap * 0.6))
    const start = Math.max(0, anchorIdx - halfBefore)
    const end = Math.min(lines.length, start + cap)
    return { mode: "error_window", matchCount: 1, text: lines.slice(start, end).join("\n").trim() }
  }

  const cleanupIdx = lines.findIndex((l) => /Post job cleanup|Post Run actions\/checkout/i.test(l))
  const effective = cleanupIdx > 0 ? lines.slice(0, cleanupIdx) : lines
  return { mode: "tail", matchCount: 0, text: effective.slice(-cap).join("\n").trim() }
}

export const jobCommand = Command.make(
  "job",
  {
    jobId: Argument.String("job-id").pipe(
      Argument.withDescription("GitHub Actions job numeric ID or Actions job URL.")
    ),
    logs: Flag.Boolean("logs").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Download and display the job log (auto-focuses around ##[error], or uses --grep).")
    ),
    grep: Flag.String("grep").pipe(
      Flag.optional,
      Flag.withDescription("Search the full job log with a case-insensitive regex/substring (implies --logs).")
    ),
    context: Flag.Int("context").pipe(
      Flag.withAlias("C"),
      Flag.withDefault(3),
      Flag.withDescription("Context lines around each --grep match.")
    ),
    logLines: Flag.Int("log-lines").pipe(
      Flag.withDefault(120),
      Flag.withDescription("Max log lines to output (0 = unlimited with --grep).")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      let numericId: number
      let repoOverride = shared.repo
      const urlMatch = config.jobId.match(
        /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/\d+\/job\/(\d+)/
      )
      if (urlMatch) {
        repoOverride = repoOverride ?? urlMatch[1]!
        numericId = Number.parseInt(urlMatch[2]!, 10)
      } else if (/^\d+$/.test(config.jobId.trim())) {
        numericId = Number.parseInt(config.jobId.trim(), 10)
      } else {
        return yield* new RefParseError({
          input: config.jobId,
          message: "Expected a numeric GitHub Actions job ID or Actions job URL.",
          hint: "Pass e.g. `bgh job 146906632611 -R owner/repo --logs --grep 'fatal error'`."
        })
      }

      const repo = yield* resolver.resolveRepo(repoOverride)
      const detail = yield* gh.getJobDetail(repo, numericId)
      const grepOpt = Option.getOrUndefined(config.grep)
      const wantsLogs = config.logs || Boolean(grepOpt)

      let logInfo:
        | { readonly mode: "grep" | "error_window" | "tail"; readonly matchCount: number; readonly text: string }
        | undefined
      if (wantsLogs) {
        const rawLog = yield* gh.getJobLog(repo, numericId)
        logInfo = extractSmartLogSnippet(rawLog, {
          maxLines: config.logLines,
          grep: grepOpt,
          context: config.context
        })
      }

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify({ job: detail, ...(logInfo ? { log: logInfo } : {}) }, null, 2),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(detail.steps.map((s) => JSON.stringify(s)).join("\n"), shared)
        return
      }

      const lines = [
        `# Job ${detail.id} [${detail.conclusion ?? detail.status}] ${detail.name}`,
        `run_id: ${detail.runId ?? "?"} | started: ${detail.startedAt ?? "-"} | completed: ${detail.completedAt ?? "-"}${detail.url ? `\nurl: ${detail.url}` : ""}`,
        "",
        `## Steps (${detail.steps.length})`
      ]
      for (const s of detail.steps) {
        lines.push(`- ${s.number}. [${s.conclusion ?? s.status}] ${s.name}`)
      }
      if (logInfo) {
        lines.push(
          "",
          `## Log (${logInfo.mode}${grepOpt ? ` | grep="${grepOpt}" | matches=${logInfo.matchCount}` : ""})`
        )
        if (logInfo.text) {
          lines.push("```text", logInfo.text, "```")
        } else {
          lines.push("_(no matching log lines)_")
        }
      }

      const paged = paginateBlocks([lines.join("\n")], shared.maxChars, shared.page)
      yield* emitOutput(paged.output, shared)
    })
).pipe(
  Command.withDescription(
    "Inspect a GitHub Actions job's step breakdown and search/tail its full log (--logs, --grep)."
  )
)
