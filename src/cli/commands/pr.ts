import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CheckItem, NormalizedPullRequest, PRFileItem } from "../../domain/issue.ts"
import {
  normalizeMarkdownForCompare,
  replaceBetweenMarkers
} from "../../domain/markdown.ts"
import { formatRepo, parseRefSpecs, parseSingleRef } from "../../domain/ref.ts"
import { WAYFINDER_LABELS } from "../../domain/wayfinder.ts"
import { GitHubNotFoundError, RefParseError } from "../../errors.ts"
import { paginateBlocks, renderBatchItems, type DetailLevel } from "../../format/render.ts"
import {
  buildChecksRollup,
  GitHubClient,
  isCheckCancelled,
  isCheckFailed,
  isCheckInProgress,
  isCheckPending,
  type CommentsMode
} from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import {
  detailFlag,
  emitOutput,
  parseCommaList,
  readSharedConfig,
  readTextInput
} from "../shared.ts"
import { commentsCommand } from "./comments.ts"
import { extractErrorSignature, extractSmartLogSnippet } from "./job.ts"

const prViewCommand = Command.make(
  "view",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    detail: detailFlag("full"),
    section: Flag.String("section").pipe(
      Flag.withAlias("s"),
      Flag.optional,
      Flag.withDescription("Extract specific markdown heading sections from PR body.")
    ),
    shallow: Flag.Boolean("shallow").pipe(
      Flag.withDefault(false),
      Flag.withDescription("When used with --section, emit only direct heading content.")
    ),
    comments: Flag.Literals("comments", ["none", "latest", "all"]).pipe(
      Flag.withDefault("none" as CommentsMode),
      Flag.withDescription(
        "Discussion comments to include: none (default, mega-PR safe — shows count), latest (last 5, clipped), or all."
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const commentsMode: CommentsMode =
        config.comments === "none" && shared.jsonFields?.includes("comments")
          ? "all"
          : config.comments
      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: true,
        comments: commentsMode,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      if (!item || item.kind === "not_found") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(resolved!.repo)}#${resolved!.number}`,
          hint: "Verify the PR number exists."
        })
      }
      if (shared.jsonMode) {
        yield* emitOutput(JSON.stringify(item, null, 2), shared)
        return
      }
      const sections = parseCommaList(config.section)
      const stats = yield* gh.getTelemetry
      const rendered = renderBatchItems([item], {
        format: shared.format,
        detail: config.detail as DetailLevel,
        sections: sections.length > 0 ? sections : undefined,
        shallowSections: config.shallow,
        maxChars: shared.maxChars,
        page: shared.page,
        includeComments: commentsMode !== "none",
        commentsMode,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withDescription(
    "Fetch PR body, diff stats, mergeability, reviews/requests, checks rollup, and unresolved threads in 1 call (mega-PR safe)."
  )
)

const prListCommand = Command.make(
  "list",
  {
    state: Flag.Literals("state", ["open", "closed", "merged", "all"]).pipe(
      Flag.withDefault("open" as const),
      Flag.withDescription("Filter PRs by state.")
    ),
    base: Flag.String("base").pipe(
      Flag.optional,
      Flag.withDescription("Filter PRs targeting this base branch.")
    ),
    head: Flag.String("head").pipe(
      Flag.optional,
      Flag.withDescription("Filter PRs from this head branch.")
    ),
    label: Flag.String("label").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Comma-separated label filter.")
    ),
    author: Flag.String("author").pipe(
      Flag.optional,
      Flag.withDescription("Filter PRs by author login.")
    ),
    draft: Flag.Boolean("draft").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Shortcut for --draft-state draft (matches `gh pr list --draft`).")
    ),
    draftState: Flag.Literals("draft-state", ["all", "draft", "ready"]).pipe(
      Flag.withDefault("all" as const),
      Flag.withDescription("Filter by draft state: all, draft, or ready.")
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("L"),
      Flag.withDefault(20),
      Flag.withDescription("Maximum PRs to return (auto-paginates cleanly up to 500).")
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fetch all matching PRs (up to 500, auto-paginated in lightweight batches).")
    ),
    stack: Flag.Boolean("stack").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Render stacked PRs as indented dependency trees grouped by root base branch.")
    ),
    detail: detailFlag("index")
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const labels = parseCommaList(config.label)
      const effectiveLimit = Math.min(500, Math.max(1, config.all ? 500 : config.limit))
      const effectiveDraft = config.draft ? ("draft" as const) : config.draftState
      const { totalCount, items: prs } = yield* gh.listPullRequests(repo, {
        state: config.state,
        base: Option.getOrUndefined(config.base),
        head: Option.getOrUndefined(config.head),
        labels: labels.length > 0 ? labels : undefined,
        author: Option.getOrUndefined(config.author),
        draftFilter: effectiveDraft,
        limit: effectiveLimit,
        includeBodies: config.detail !== "index" || shared.format !== "compact",
        cacheTtlSeconds: shared.cacheTtlSeconds
      })

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify({ totalCount, count: prs.length, items: prs }, null, 2),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(prs.map((p) => JSON.stringify(p)).join("\n"), shared)
        return
      }

      const cappedNext = Math.min(500, totalCount)
      const moreHint =
        totalCount > prs.length
          ? prs.length >= 500
            ? ` (capped at 500 of ${totalCount}; narrow with --label/--author/--base/--draft)`
            : ` (pass --limit ${cappedNext} or --all to fetch ${totalCount > 500 ? "up to 500" : "all"})`
          : ""
      const header = `# Pull Requests (${prs.length} of ${totalCount} ${config.state})${moreHint}`

      if (config.stack) {
        const byHead = new Map<string, NormalizedPullRequest>()
        const childrenByBase = new Map<string, Array<NormalizedPullRequest>>()
        for (const p of prs) {
          byHead.set(p.headRefName, p)
          const arr = childrenByBase.get(p.baseRefName) ?? []
          arr.push(p)
          childrenByBase.set(p.baseRefName, arr)
        }
        // Roots are PRs whose baseRefName is not another returned PR's headRefName
        const rootBases = new Map<string, Array<NormalizedPullRequest>>()
        for (const p of prs) {
          if (!byHead.has(p.baseRefName) || p.baseRefName === p.headRefName) {
            const arr = rootBases.get(p.baseRefName) ?? []
            arr.push(p)
            rootBases.set(p.baseRefName, arr)
          }
        }
        const sortedRootBases = [...rootBases.entries()].sort((a, b) => b[1].length - a[1].length)
        const visited = new Set<number>()
        const formatStackLine = (p: NormalizedPullRequest, depth: number): string => {
          const ciTag = p.checks
            ? p.checks.failed > 0
              ? `ci:FAIL(${p.checks.failed})`
              : p.checks.cancelled > 0 && p.checks.state === "FAILURE"
                ? `ci:CANCELLED(${p.checks.cancelled})`
                : p.checks.pending > 0
                  ? `ci:PENDING(${p.checks.pending})`
                  : `ci:${p.checks.state ?? "NONE"}`
            : "ci:NONE"
          const st = p.isDraft ? `${p.state}:DRAFT` : p.state
          const indent = depth === 0 ? "- " : `${"  ".repeat(depth)}└─ `
          return `${indent}PR #${p.number} [${st} | ${ciTag} | +${p.additions}/-${p.deletions}] \`${p.headRefName}\` — ${p.title}`
        }

        const lines = [header, ""]
        const emitTree = (p: NormalizedPullRequest, depth: number) => {
          if (visited.has(p.number)) return
          visited.add(p.number)
          lines.push(formatStackLine(p, depth))
          const kids = [...(childrenByBase.get(p.headRefName) ?? [])].sort((a, b) => a.number - b.number)
          for (const kid of kids) {
            emitTree(kid, depth + 1)
          }
        }

        for (const [baseName, roots] of sortedRootBases) {
          // Sort roots: stacks with children first, then newest PR number
          const orderedRoots = [...roots].sort((a, b) => {
            const aKids = (childrenByBase.get(a.headRefName) ?? []).length
            const bKids = (childrenByBase.get(b.headRefName) ?? []).length
            return bKids - aKids || b.number - a.number
          })
          lines.push(`## Base: \`${baseName}\` (${roots.length} root${roots.length === 1 ? "" : "s"})`)
          for (const r of orderedRoots) {
            emitTree(r, 0)
          }
          lines.push("")
        }
        // Any cyclic PRs not yet visited
        const leftovers = prs.filter((p) => !visited.has(p.number))
        if (leftovers.length > 0) {
          lines.push(`## Cyclic / Detached (${leftovers.length})`)
          for (const p of leftovers) emitTree(p, 0)
          lines.push("")
        }

        const paged = paginateBlocks([lines.join("\n").trimEnd()], shared.maxChars, shared.page)
        yield* emitOutput(paged.output, shared)
        return
      }

      const stats = yield* gh.getTelemetry
      const rendered = renderBatchItems(prs, {
        format: shared.format,
        detail: config.detail as DetailLevel,
        maxChars: shared.maxChars,
        page: shared.page,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(prs.length > 0 ? `${header}\n\n${rendered}` : `${header}\n\n_(none)_`, shared)
    })
).pipe(
  Command.withDescription(
    "List PRs cleanly with auto-pagination (no 502 on large repos), total counts, --stack view, and filters."
  )
)

const prThreadsCommand = Command.make(
  "threads",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Include resolved threads as well (default: unresolved only).")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      if (!item || item.kind !== "pull_request") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(resolved!.repo)}#${resolved!.number}`,
          hint: "Pass a pull request number or URL."
        })
      }

      const threads = config.all
        ? item.reviewThreads
        : item.reviewThreads.filter((t) => !t.isResolved)

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              pr: { number: item.number, title: item.title, url: item.url },
              totalThreads: item.totalThreadCount,
              unresolvedCount: item.unresolvedThreadCount,
              threads
            },
            null,
            2
          ),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(threads.map((t) => JSON.stringify(t)).join("\n"), shared)
        return
      }

      const headerLines = [
        `# Review Threads: PR #${item.number} — ${item.title}`,
        `showing: ${threads.length} (${config.all ? "all" : "unresolved only"}) of ${item.totalThreadCount} total`
      ]
      if (threads.length === 0) {
        yield* emitOutput(`${headerLines.join("\n")}\n\n_No matching review threads._`, shared)
        return
      }
      const threadBlocks = threads.map((th) => {
        const flags = [
          th.isResolved ? "RESOLVED" : "UNRESOLVED",
          ...(th.isOutdated ? ["OUTDATED"] : [])
        ].join(",")
        const linePart =
          th.line != null
            ? `:${th.line}`
            : th.originalLine != null
              ? `:${th.originalLine}`
              : ""
        const tLines = [`- **[${flags}] ${th.path}${linePart}** (id: \`${th.id}\`)`]
        for (const c of th.comments) {
          tLines.push(`  - @${c.author} (${c.createdAt.slice(0, 10)}): ${c.body.trim().replace(/\n/g, "\n    ")}`)
        }
        return tLines.join("\n")
      })
      const paged = paginateBlocks(threadBlocks, shared.maxChars, shared.page)
      yield* emitOutput(`${headerLines.join("\n")}\n\n${paged.output}`, shared)
    })
).pipe(
  Command.withDescription("Inspect inline PR review threads (defaults to unresolved threads with file:line and thread ID).")
)

const prThreadResolveCommand = Command.make(
  "thread-resolve",
  {
    threadId: Argument.String("thread-id").pipe(
      Argument.withDescription("Review thread GraphQL node ID (shown by `bgh pr threads`).")
    ),
    unresolve: Flag.Boolean("unresolve").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Reopen/unresolve the thread instead of resolving it.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      if (config.dryRun) {
        const action = config.unresolve ? "Unresolve" : "Resolve"
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] ${action} review thread ${config.threadId} on ${formatRepo(repo)}`
            : JSON.stringify({ dryRun: true, threadId: config.threadId, resolved: !config.unresolve }, null, 2),
          shared
        )
        return
      }

      const res = yield* gh.setReviewThreadResolved(repo, config.threadId, !config.unresolve)
      yield* emitOutput(
        shared.format === "compact"
          ? `Review thread ${res.id}: isResolved=${res.isResolved}`
          : JSON.stringify(res, null, 2),
        shared
      )
    })
).pipe(Command.withDescription("Resolve or unresolve a PR inline review thread by ID."))

const dedupeChecksByName = (checks: ReadonlyArray<CheckItem>): ReadonlyArray<CheckItem> => {
  const rank = (c: CheckItem): number => {
    const statusRank = isCheckFailed(c)
      ? 0
      : isCheckInProgress(c)
        ? 1
        : c.status === "COMPLETED" && !isCheckCancelled(c)
          ? 2
          : isCheckPending(c)
            ? 3
            : 4
    const eventBias = c.event === "pull_request" ? 0 : 0.1
    return statusRank + eventBias
  }
  const best = new Map<string, CheckItem>()
  for (const c of checks) {
    const prev = best.get(c.name)
    if (!prev || rank(c) < rank(prev)) {
      best.set(c.name, c)
    }
  }
  return [...best.values()]
}

const prChecksCommand = Command.make(
  "checks",
  {
    refs: Argument.String("pr-refs").pipe(
      Argument.atLeast(1),
      Argument.withDescription("One or more PR refs: 209, 209,210,211, owner/repo#803, or GitHub URLs.")
    ),
    failedOnly: Flag.Boolean("failed-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Show strictly real failed checks (excludes CANCELLED, QUEUED, IN_PROGRESS unless opted in)."
      )
    ),
    includeCancelled: Flag.Boolean("include-cancelled").pipe(
      Flag.withDefault(false),
      Flag.withDescription("When combined with --failed-only, also include CANCELLED checks.")
    ),
    includePending: Flag.Boolean("include-pending").pipe(
      Flag.withDefault(false),
      Flag.withDescription("When combined with --failed-only, also include IN_PROGRESS/QUEUED checks.")
    ),
    dedupe: Flag.Boolean("dedupe").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Collapse duplicate check names across push/pull_request suites (prefers pull_request & failed/active runs).")
    ),
    event: Flag.String("event").pipe(
      Flag.optional,
      Flag.withDescription("Filter checks by workflow trigger event (e.g. 'pull_request' or 'push').")
    ),
    workflow: Flag.String("workflow").pipe(
      Flag.optional,
      Flag.withDescription("Filter checks by workflow name substring (e.g. 'macos', 'linux').")
    ),
    logs: Flag.Boolean("logs").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fetch GitHub Actions failure log snippets for failed check runs.")
    ),
    grep: Flag.String("grep").pipe(
      Flag.optional,
      Flag.withDescription("Grep full failure logs for a regex/substring (implies --logs).")
    ),
    context: Flag.Int("context").pipe(
      Flag.withAlias("C"),
      Flag.withDefault(5),
      Flag.withDescription("Context lines around each --grep match in failure logs.")
    ),
    logLines: Flag.Int("log-lines").pipe(
      Flag.withDefault(80),
      Flag.withDescription("Max lines per failed job log snippet.")
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("List every individual check line even when 40+ checks share identical non-failing status.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsedRefs = yield* parseRefSpecs(config.refs)
      const resolvedRefs = yield* resolver.resolveRefs(parsedRefs, shared.repo)
      const eventFilter = Option.getOrUndefined(config.event)?.toLowerCase()
      const workflowFilter = Option.getOrUndefined(config.workflow)?.toLowerCase()
      const grepOpt = Option.getOrUndefined(config.grep)
      const wantsLogs = config.logs || Boolean(grepOpt)

      const results = yield* Effect.forEach(
        resolvedRefs,
        (ref) =>
          Effect.gen(function* () {
            const prChecks = yield* gh.getPRChecks(ref.repo, ref.number, shared.cacheTtlSeconds)
            const rawRollup = prChecks.rollup
            let checks = rawRollup?.checks ?? []

            if (eventFilter) {
              checks = checks.filter((c) => c.event?.toLowerCase() === eventFilter)
            }
            if (workflowFilter) {
              checks = checks.filter((c) => c.workflow?.toLowerCase().includes(workflowFilter))
            }
            if (config.dedupe) {
              checks = dedupeChecksByName(checks)
            }

            // Recompute rollup summary when --dedupe / --event / --workflow narrows the check list
            // so header counters always match the displayed slice!
            const rollup =
              rawRollup && (config.dedupe || eventFilter || workflowFilter)
                ? buildChecksRollup(rawRollup.state, checks, checks.length)
                : rawRollup

            const filtered = checks.filter((c) => {
              if (!config.failedOnly) return true
              if (isCheckFailed(c)) return true
              if (config.includeCancelled && isCheckCancelled(c)) return true
              if (config.includePending && isCheckPending(c)) return true
              return false
            })

            const logsByJobId = new Map<number, string>()
            if (wantsLogs) {
              // Avoid downloading duplicate logs for the exact same failing job name when not already deduped!
              const seenFailedNames = new Set<string>()
              const jobsToFetch: Array<CheckItem> = []
              for (const c of filtered) {
                if (!isCheckFailed(c) || typeof c.jobId !== "number") continue
                if (config.dedupe && seenFailedNames.has(c.name)) continue
                seenFailedNames.add(c.name)
                jobsToFetch.push(c)
                if (jobsToFetch.length >= 10) break
              }
              yield* Effect.forEach(
                jobsToFetch,
                (c) =>
                  gh.getJobLog(ref.repo, c.jobId!).pipe(
                    Effect.tap((rawLog) =>
                      Effect.sync(() => {
                        const snippet = extractSmartLogSnippet(rawLog, {
                          maxLines: config.logLines,
                          grep: grepOpt,
                          context: config.context
                        })
                        logsByJobId.set(c.jobId!, snippet.text)
                      })
                    ),
                    Effect.catch(() => Effect.void)
                  ),
                { concurrency: 4 }
              )
            }

            return { ref, prChecks, rawRollup, rollup, filtered, logsByJobId }
          }),
        { concurrency: 3 }
      )

      if (shared.format === "json") {
        const jsonEntries = results.map(({ ref, prChecks, rollup, filtered, logsByJobId }) => ({
          repo: formatRepo(ref.repo),
          pr: { number: prChecks.number, title: prChecks.title, headOid: prChecks.headOid, url: prChecks.url },
          state: rollup?.state ?? null,
          summary: rollup
            ? {
                total: rollup.total,
                fetched: rollup.fetched,
                truncated: rollup.truncated,
                uniqueJobs: rollup.uniqueJobs,
                events: rollup.events,
                passed: rollup.passed,
                failed: rollup.failed,
                cancelled: rollup.cancelled,
                inProgress: rollup.inProgress,
                queued: rollup.queued,
                waiting: rollup.waiting ?? 0,
                pending: rollup.pending,
                skipped: rollup.skipped,
                neutral: rollup.neutral ?? 0
              }
            : null,
          checks: filtered.map((c) => ({
            ...c,
            ...(c.jobId && logsByJobId.has(c.jobId) ? { logSnippet: logsByJobId.get(c.jobId) } : {})
          }))
        }))
        yield* emitOutput(
          JSON.stringify(jsonEntries.length === 1 ? jsonEntries[0] : jsonEntries, null, 2),
          shared
        )
        return
      }

      if (shared.format === "jsonl") {
        const flat = results.flatMap(({ ref, prChecks, filtered }) =>
          filtered.map((c) => JSON.stringify({ repo: formatRepo(ref.repo), pr: prChecks.number, ...c }))
        )
        yield* emitOutput(flat.join("\n"), shared)
        return
      }

      const multiRepo = new Set(results.map((r) => formatRepo(r.ref.repo))).size > 1
      const blocks = results.map(({ ref, prChecks, rawRollup, rollup, filtered, logsByJobId }) => {
        const prTag = multiRepo ? `${formatRepo(ref.repo)}#${prChecks.number}` : `#${prChecks.number}`
        const truncNote = rollup?.truncated ? ` (showing ${rollup.fetched}/${rollup.total})` : ""
        const dedupeNote =
          config.dedupe && rawRollup && rawRollup.total > (rollup?.total ?? 0)
            ? ` (deduped from ${rawRollup.total})`
            : ""
        const dupeNote =
          !config.dedupe && rollup && rollup.uniqueJobs > 0 && rollup.total > rollup.uniqueJobs
            ? ` | unique=${rollup.uniqueJobs}${rollup.events.length > 0 ? ` (${rollup.events.join(",")})` : ""}`
            : rollup && rollup.events.length > 0
              ? ` | events=${rollup.events.join(",")}`
              : ""
        const waitingPart = rollup && (rollup.waiting ?? 0) > 0 ? ` waiting=${rollup.waiting}` : ""
        const neutralPart = rollup && (rollup.neutral ?? 0) > 0 ? ` neutral=${rollup.neutral}` : ""
        const lines = [
          `# CI Checks: PR ${prTag} (${prChecks.headOid?.slice(0, 8) ?? "?"}) — ${prChecks.title}`,
          rollup
            ? `rollup: ${rollup.state ?? "NONE"} | total=${rollup.total}${dedupeNote}${truncNote}${dupeNote} | passed=${rollup.passed} failed=${rollup.failed} cancelled=${rollup.cancelled} in_progress=${rollup.inProgress} queued=${rollup.queued}${waitingPart} skipped=${rollup.skipped}${neutralPart}`
            : "rollup: none"
        ]

        if (filtered.length === 0) {
          lines.push(
            "",
            config.failedOnly
              ? rollup && rollup.cancelled > 0
                ? `_0 real failures (${rollup.cancelled} cancelled; pass --include-cancelled to list)._`
                : "_0 failed checks._"
              : "_No checks found._"
          )
        } else if (
          !config.all &&
          !config.failedOnly &&
          !grepOpt &&
          filtered.length > 40 &&
          filtered.every((c) => !isCheckFailed(c))
        ) {
          // Compact matrix collapse when 40+ non-failing checks (e.g. 352/352 QUEUED or 350 CANCELLED)
          // would otherwise burn ~30k tokens repeating identical lines!
          const grouped = new Map<string, number>()
          for (const c of filtered) {
            const key = `${c.conclusion ?? c.status} | ${c.workflow ?? (c.kind === "status_context" ? "external-status" : "other")}${c.event ? ` (${c.event})` : ""}`
            grouped.set(key, (grouped.get(key) ?? 0) + 1)
          }
          lines.push("", `## Matrix Summary (${filtered.length} non-failing checks collapsed; pass --all to list every check)`)
          for (const [k, count] of [...grouped.entries()].sort((a, b) => b[1] - a[1])) {
            lines.push(`- ${k}: ${count} ${count === 1 ? "job" : "jobs"}`)
          }
        } else {
          lines.push("")
          for (const c of filtered) {
            const meta: Array<string> = []
            if (c.kind === "status_context") meta.push("status")
            if (c.workflow) meta.push(c.workflow)
            if (c.event) meta.push(c.event)
            if (c.jobId) meta.push(`job:${c.jobId}`)
            const metaStr = meta.length > 0 ? ` (${meta.join(" | ")})` : ""
            const descStr = c.description ? ` — "${c.description}"` : ""
            lines.push(`- [${c.conclusion ?? c.status}] ${c.name}${metaStr}${descStr}${c.url ? ` — ${c.url}` : ""}`)
            if (c.jobId && logsByJobId.has(c.jobId)) {
              const snippet = logsByJobId.get(c.jobId)!
              lines.push("```text", snippet || "(no matching log lines)", "```")
            } else if (wantsLogs && isCheckFailed(c) && !c.jobId) {
              lines.push("  _(external check — GitHub Actions logs unavailable; inspect details URL above)_")
            }
          }
        }
        return lines.join("\n")
      })

      const paged = paginateBlocks(blocks, shared.maxChars, shared.page)
      yield* emitOutput(paged.output, shared)
    })
).pipe(
  Command.withDescription(
    "Inspect ALL paginated PR CI checks across 1 or many PRs: separates failed/cancelled/in_progress/queued, supports --dedupe, --event, --workflow, --logs, --grep."
  )
)

const isTestOrDocPath = (filePath: string): boolean =>
  /^(tests?|__tests__|bench|benchmarks?|docs?)\//i.test(filePath) ||
  /\/(tests?|__tests__|bench|benchmarks?)\//i.test(filePath) ||
  /(?:^|\/)(?:test_[^/]+|[^/]+_test\.(?:go|rs|py|cc|cpp|c|ts|js)|[^/]+\.(?:test|spec)\.[jt]sx?)$/i.test(
    filePath
  )

const dirPrefix = (filePath: string, depth: number): string => {
  const parts = filePath.split("/")
  if (parts.length <= 1) return "(root)"
  const dirParts = parts.slice(0, -1)
  return `${dirParts.slice(0, Math.max(1, depth)).join("/")}/`
}

const prFilesCommand = Command.make(
  "files",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    sort: Flag.Literals("sort", ["path", "churn", "additions", "deletions"]).pipe(
      Flag.withDefault("path" as const),
      Flag.withDescription("Sort files by path, churn (add+del), additions, or deletions.")
    ),
    groupBy: Flag.Literals("group-by", ["none", "dir"]).pipe(
      Flag.withDefault("none" as const),
      Flag.withDescription("Aggregate file counts and +/- LOC by directory prefix (`dir`).")
    ),
    groupDepth: Flag.Int("group-depth").pipe(
      Flag.withDefault(3),
      Flag.withDescription("Directory depth when --group-by dir is active (e.g. 1=include/, 3=include/rfl/parsing/).")
    ),
    top: Flag.Int("top").pipe(
      Flag.withDefault(0),
      Flag.withDescription("Limit output to top N files or directory groups (0 = all).")
    ),
    excludeTests: Flag.Boolean("exclude-tests").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Exclude tests/, benchmarks/, and docs/ files.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const res = yield* gh.getPRFiles(resolved!.repo, resolved!.number, shared.cacheTtlSeconds)

      let files: Array<PRFileItem> = config.excludeTests
        ? res.files.filter((f) => !isTestOrDocPath(f.path))
        : [...res.files]

      const totalAdd = files.reduce((s, f) => s + f.additions, 0)
      const totalDel = files.reduce((s, f) => s + f.deletions, 0)

      if (config.groupBy === "dir") {
        const buckets = new Map<
          string,
          { readonly dir: string; files: number; additions: number; deletions: number; churn: number }
        >()
        for (const f of files) {
          const d = dirPrefix(f.path, config.groupDepth)
          const b = buckets.get(d) ?? { dir: d, files: 0, additions: 0, deletions: 0, churn: 0 }
          b.files++
          b.additions += f.additions
          b.deletions += f.deletions
          b.churn += f.additions + f.deletions
          buckets.set(d, b)
        }
        const allGroups = [...buckets.values()].sort((a, b) =>
          config.sort === "path"
            ? a.dir.localeCompare(b.dir)
            : config.sort === "additions"
              ? b.additions - a.additions
              : config.sort === "deletions"
                ? b.deletions - a.deletions
                : b.churn - a.churn
        )
        const groups = config.top > 0 ? allGroups.slice(0, config.top) : allGroups

        if (shared.format === "json") {
          yield* emitOutput(
            JSON.stringify(
              {
                number: res.number,
                title: res.title,
                totalCount: res.totalCount,
                fetchedFiles: res.files.length,
                truncated: res.truncated,
                totalFiles: files.length,
                totalGroups: allGroups.length,
                totalAdditions: totalAdd,
                totalDeletions: totalDel,
                groups
              },
              null,
              2
            ),
            shared
          )
          return
        }
        if (shared.format === "jsonl") {
          yield* emitOutput(groups.map((g) => JSON.stringify(g)).join("\n"), shared)
          return
        }

        const topNote =
          config.top > 0 && allGroups.length > groups.length
            ? ` | showing top ${groups.length} of ${allGroups.length} dirs`
            : ""
        const lines = [
          `# Changed Files by Directory (depth=${config.groupDepth}): PR #${res.number} — ${res.title}`,
          `files: ${files.length}${config.excludeTests ? " (non-test/doc)" : ""} | +${totalAdd}/-${totalDel} (churn ${totalAdd + totalDel})${topNote}`
        ]
        if (res.truncated) {
          lines.push(
            `⚠️ TRUNCATED: fetched ${res.files.length} of ${res.totalCount} changed files (GitHub API cap) — rankings/totals reflect the fetched slice only.`
          )
        }
        lines.push("")
        for (const g of groups) {
          lines.push(
            `- ${g.dir}: ${g.files} ${g.files === 1 ? "file" : "files"} | +${g.additions}/-${g.deletions} (churn ${g.churn})`
          )
        }
        yield* emitOutput(lines.join("\n"), shared)
        return
      }

      if (config.sort === "churn") {
        files.sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
      } else if (config.sort === "additions") {
        files.sort((a, b) => b.additions - a.additions)
      } else if (config.sort === "deletions") {
        files.sort((a, b) => b.deletions - a.deletions)
      }
      const matchedFileCount = files.length
      if (config.top > 0) files = files.slice(0, config.top)

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              number: res.number,
              title: res.title,
              totalCount: res.totalCount,
              fetchedFiles: res.files.length,
              truncated: res.truncated,
              shownCount: files.length,
              totalAdditions: totalAdd,
              totalDeletions: totalDel,
              files
            },
            null,
            2
          ),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(files.map((f) => JSON.stringify(f)).join("\n"), shared)
        return
      }

      const topNote =
        config.top > 0 && matchedFileCount > files.length
          ? ` (top ${files.length} of ${matchedFileCount})`
          : ""
      const lines = [
        `# Changed Files: PR #${res.number} — ${res.title}`,
        `files: ${files.length}/${res.totalCount}${topNote}${config.excludeTests ? " (non-test/doc)" : ""} | +${totalAdd}/-${totalDel} | sort=${config.sort}`
      ]
      if (res.truncated) {
        lines.push(
          `⚠️ TRUNCATED: fetched ${res.files.length} of ${res.totalCount} changed files (GitHub API cap).`
        )
      }
      lines.push("")
      for (const f of files) {
        const churn = f.additions + f.deletions
        lines.push(`- [${f.changeType}] ${f.path} (+${f.additions}/-${f.deletions}, churn ${churn})`)
      }
      const paged = paginateBlocks([lines.join("\n")], shared.maxChars, shared.page)
      yield* emitOutput(paged.output, shared)
    })
).pipe(
  Command.withDescription(
    "List & aggregate changed files for a PR (--sort churn|additions|deletions, --group-by dir, --top N, --exclude-tests)."
  )
)

const extractCommitType = (subject: string): string => {
  // Require whitespace after colon so module specifiers like `node:dtls` are not misclassified
  const m = subject.match(/^([a-zA-Z]+)(?:\([^)]*\))?!?:\s/)
  return m ? m[1]!.toLowerCase() : "other"
}

const prCommitsCommand = Command.make(
  "commits",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    fullMessage: Flag.Boolean("full-message").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Include full commit bodies in compact output (untruncated subjects are always shown).")
    ),
    grep: Flag.String("grep").pipe(
      Flag.optional,
      Flag.withDescription("Case-insensitive regex/substring filter across full commit messages (or subject only with --headline-only).")
    ),
    headlineOnly: Flag.Boolean("headline-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Restrict --grep matching to commit subjects (first line) only.")
    ),
    reverse: Flag.Boolean("reverse").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Order newest-first instead of oldest-first.")
    ),
    head: Flag.Int("head").pipe(
      Flag.withDefault(0),
      Flag.withDescription("Show only the first N commits after filtering/ordering.")
    ),
    tail: Flag.Int("tail").pipe(
      Flag.withDefault(0),
      Flag.withDescription("Show only the last N commits after filtering/ordering.")
    ),
    statsByType: Flag.Boolean("stats-by-type").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Include conventional-commit type breakdown (perf, fix, feat, build, etc.).")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const res = yield* gh.getPRCommits(resolved!.repo, resolved!.number, shared.cacheTtlSeconds)

      const grepOpt = Option.getOrUndefined(config.grep)
      let grepRe: RegExp | undefined
      if (grepOpt) {
        try {
          grepRe = new RegExp(grepOpt, "i")
        } catch {
          grepRe = new RegExp(grepOpt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
        }
      }

      let indexed = res.commits.map((c, idx) => ({ position: res.startPosition + idx, commit: c }))
      let subjectMatches = 0
      let bodyOnlyMatches = 0
      if (grepRe) {
        indexed = indexed.filter(({ commit }) => {
          const inSubject = grepRe!.test(commit.subject)
          const inBody = !config.headlineOnly && grepRe!.test(commit.body)
          if (inSubject) subjectMatches++
          else if (inBody) bodyOnlyMatches++
          return inSubject || inBody
        })
      }

      const typeCounts: Record<string, number> = {}
      for (const { commit } of indexed) {
        const t = extractCommitType(commit.subject)
        typeCounts[t] = (typeCounts[t] ?? 0) + 1
      }

      const matchedTotal = indexed.length
      if (config.reverse) indexed = [...indexed].reverse()
      if (config.head > 0) indexed = indexed.slice(0, config.head)
      if (config.tail > 0) indexed = indexed.slice(-config.tail)

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              number: res.number,
              title: res.title,
              totalCount: res.totalCount,
              fetchedCount: res.commits.length,
              truncated: res.truncated,
              startPosition: res.startPosition,
              matchedCount: matchedTotal,
              shownCount: indexed.length,
              ...(grepOpt ? { subjectMatches, bodyOnlyMatches } : {}),
              ...(config.statsByType ? { typeCounts } : {}),
              commits: indexed.map(({ position, commit }) => ({ position, ...commit }))
            },
            null,
            2
          ),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(
          indexed.map(({ position, commit }) => JSON.stringify({ position, ...commit })).join("\n"),
          shared
        )
        return
      }

      const grepNote = grepOpt
        ? ` (grep="${grepOpt}", matched=${matchedTotal}: ${subjectMatches} subject, ${bodyOnlyMatches} body-only)`
        : ""
      const lines = [
        `# Commits: PR #${res.number} — ${res.title}`,
        `showing: ${indexed.length} of ${res.totalCount} total${grepNote}${config.reverse ? " (newest-first)" : " (oldest-first)"}`
      ]
      if (res.truncated) {
        lines.push(
          `⚠️ TRUNCATED: GitHub GraphQL returned the latest ${res.commits.length} of ${res.totalCount} commits ([${res.startPosition}]..[${res.totalCount}]); stats/grep reflect those ${res.commits.length} commits.`
        )
      }
      if (config.statsByType) {
        const parts = Object.entries(typeCounts)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${k}=${v}`)
        lines.push(`types: ${parts.join(" | ")}`)
      }
      lines.push("")

      for (const { position, commit } of indexed) {
        const ci = commit.checksState ? ` | ci:${commit.checksState}` : ""
        const authored = commit.authoredDate.slice(0, 10)
        const committed = commit.committedDate.slice(0, 10)
        const dates = committed !== authored ? `${authored}, comm ${committed}` : authored
        lines.push(`- [${position}] \`${commit.abbreviatedOid}\` (${dates} @${commit.author}${ci}) ${commit.subject}`)
        if (config.fullMessage && commit.body) {
          lines.push(...commit.body.split("\n").map((l) => `  ${l}`))
        }
      }

      const paged = paginateBlocks([lines.join("\n")], shared.maxChars, shared.page)
      yield* emitOutput(paged.output, shared)
    })
).pipe(
  Command.withDescription(
    "List commits on a PR with FULL untruncated subjects & bodies, --grep, --head/--tail/--reverse, and --stats-by-type."
  )
)

const splitUnifiedDiffByFile = (diff: string): ReadonlyArray<{ readonly path: string; readonly chunk: string }> => {
  const parts = diff.split(/(?=^diff --git )/m).filter((p) => p.trim().length > 0)
  return parts.map((chunk) => {
    const m = chunk.match(/^diff --git a\/(.+?) b\/(.+?)$/m)
    return { path: m ? m[2]! : "(unknown)", chunk: chunk.trimEnd() }
  })
}

const prDiffCommand = Command.make(
  "diff",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    file: Flag.String("file").pipe(
      Flag.optional,
      Flag.withDescription("Filter diff to files whose path matches this comma-separated substring list.")
    ),
    statOnly: Flag.Boolean("stat-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Show only per-file +/- summary (uses fast GraphQL files API, never hits 20k-line diff limit).")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const filters = parseCommaList(config.file).map((f) => f.toLowerCase())

      // Fast path: --stat-only uses paginated GraphQL files (immune to 20k-line HTTP 406!)
      if (config.statOnly) {
        const res = yield* gh.getPRFiles(resolved!.repo, resolved!.number, shared.cacheTtlSeconds)
        const matched = res.files.filter((f) =>
          filters.length === 0 ? true : filters.some((flt) => f.path.toLowerCase().includes(flt))
        )
        if (shared.format === "json") {
          yield* emitOutput(
            JSON.stringify(
              {
                number: res.number,
                totalCount: res.totalCount,
                fetchedFiles: res.files.length,
                truncated: res.truncated,
                files: matched
              },
              null,
              2
            ),
            shared
          )
        } else if (shared.format === "jsonl") {
          yield* emitOutput(matched.map((r) => JSON.stringify(r)).join("\n"), shared)
        } else {
          const warn = res.truncated
            ? `⚠️ TRUNCATED: fetched ${res.files.length} of ${res.totalCount} files (GitHub API cap).\n`
            : ""
          const body =
            matched.map((r) => `- [${r.changeType}] ${r.path} (+${r.additions}/-${r.deletions})`).join("\n") ||
            (res.truncated
              ? "_(no matches within the first fetched slice — matching files may lie past GitHub's API file cap)_"
              : "_(no matching files)_")
          const paged = paginateBlocks([`${warn}${body}`], shared.maxChars, shared.page)
          yield* emitOutput(paged.output, shared)
        }
        return
      }

      const { diff: rawDiff, source, truncated } = yield* gh.getPRDiff(
        resolved!.repo,
        resolved!.number,
        shared.cacheTtlSeconds
      )

      const fileChunks = splitUnifiedDiffByFile(rawDiff).filter((fc) =>
        filters.length === 0 ? true : filters.some((f) => fc.path.toLowerCase().includes(f))
      )

      if (shared.format === "json") {
        yield* emitOutput(JSON.stringify({ source, truncated, files: fileChunks }, null, 2), shared)
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(fileChunks.map((f) => JSON.stringify(f)).join("\n"), shared)
        return
      }

      if (fileChunks.length === 0) {
        const msg = truncated
          ? "⚠️ TRUNCATED: PR diff fallback hit GitHub's 3,000-file REST cap; no matching files appeared in the first 3,000 files (files sorting later may still be changed in this PR)."
          : "_(empty diff)_"
        yield* emitOutput(msg, shared)
        return
      }

      const paged = paginateBlocks(
        fileChunks.map((f) => f.chunk),
        shared.maxChars,
        shared.page
      )
      const truncPrefix = truncated
        ? "⚠️ TRUNCATED: PR diff fallback hit GitHub's 3,000-file REST cap.\n\n"
        : ""
      yield* emitOutput(`${truncPrefix}${paged.output}`, shared)
    })
).pipe(
  Command.withDescription(
    "Fetch PR unified diff (auto-falls back to per-file patches past GitHub's 20k-line HTTP 406 cap) with --file, --stat-only, and --max-chars."
  )
)

const prCreateCommand = Command.make(
  "create",
  {
    title: Flag.String("title").pipe(
      Flag.withAlias("t"),
      Flag.withDescription("Pull request title.")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("Pull request body markdown.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read PR body from file path or '-' for stdin.")
    ),
    base: Flag.String("base").pipe(
      Flag.withAlias("B"),
      Flag.optional,
      Flag.withDescription("Base branch (defaults to repository default branch).")
    ),
    head: Flag.String("head").pipe(
      Flag.withAlias("H"),
      Flag.optional,
      Flag.withDescription("Head branch (defaults to current git branch).")
    ),
    draft: Flag.Boolean("draft").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Create as a draft pull request.")
    ),
    label: Flag.String("label").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Comma-separated labels to apply.")
    ),
    ensureLabels: Flag.Boolean("ensure-labels").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Auto-create missing labels before applying.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview PR creation without writing.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      const body = (yield* readTextInput(config.body, config.bodyFile, "body")) ?? ""
      const labelNames = parseCommaList(config.label)
      const headOpt = Option.getOrUndefined(config.head)
      const head = headOpt ?? (yield* resolver.getCurrentBranch)
      if (!head) {
        return yield* new RefParseError({
          input: "head",
          message: "Could not infer head branch from git.",
          hint: "Pass --head <branch> explicitly."
        })
      }

      const baseOpt = Option.getOrUndefined(config.base)
      const base = baseOpt ?? (yield* gh.getRepoMeta(repo, 60)).defaultBranch

      if (config.dryRun) {
        const preview = {
          dryRun: true,
          repo: formatRepo(repo),
          title: config.title,
          head,
          base,
          draft: config.draft,
          labels: labelNames,
          bodyLength: body.length
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Create ${config.draft ? "DRAFT " : ""}PR in ${preview.repo}: "${preview.title}" (${head} -> ${base}, labels: ${labelNames.join(", ") || "none"}, body: ${body.length} chars)`
            : JSON.stringify(preview, null, 2),
          shared
        )
        return
      }

      if (config.ensureLabels && labelNames.length > 0) {
        yield* gh.ensureLabels(
          repo,
          labelNames.map((name) => {
            const wf = WAYFINDER_LABELS[name as keyof typeof WAYFINDER_LABELS]
            return { name, color: wf?.color ?? "EDEDED", description: wf?.description ?? "" }
          })
        )
      }

      const created = yield* gh.createPullRequest(repo, {
        title: config.title,
        body,
        baseRefName: base,
        headRefName: head,
        draft: config.draft,
        labelNames
      })

      yield* emitOutput(
        shared.format === "compact"
          ? `Created ${created.isDraft ? "DRAFT " : ""}PR #${created.number}: ${created.title}\nurl: ${created.url}`
          : JSON.stringify(created, null, 2),
        shared
      )
    })
).pipe(Command.withDescription("Create a pull request with --base, --head, --draft, --body-file, and fork safety."))

const prEditCommand = Command.make(
  "edit",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    title: Flag.String("title").pipe(
      Flag.withAlias("t"),
      Flag.optional,
      Flag.withDescription("New PR title.")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("New PR body markdown.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read new PR body from file or '-' for stdin.")
    ),
    replaceBetween: Flag.String("replace-between").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Targeted body block upsert (`--replace-between <start> <end>`): replaces content between markers inclusive, or appends if absent, skipping write if unchanged."
      )
    ),
    ifChanged: Flag.Boolean("if-changed").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Skip body/title/base/draft mutation when normalized content matches existing PR."
      )
    ),
    base: Flag.String("base").pipe(
      Flag.withAlias("B"),
      Flag.optional,
      Flag.withDescription("Retarget PR to a different base branch.")
    ),
    addLabel: Flag.String("add-label").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated labels to add.")
    ),
    removeLabel: Flag.String("remove-label").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated labels to remove.")
    ),
    ensureLabels: Flag.Boolean("ensure-labels").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Auto-create missing labels in --add-label.")
    ),
    ready: Flag.Boolean("ready").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Mark draft PR ready for review.")
    ),
    draft: Flag.Boolean("draft").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Convert PR to draft.")
    ),
    addAssignee: Flag.String("add-assignee").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated logins to assign (supports @me).")
    ),
    removeAssignee: Flag.String("remove-assignee").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated logins to unassign (supports @me).")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview edits without writing.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const repo = resolved!.repo

      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      if (config.ready && config.draft) {
        return yield* new RefParseError({
          input: "--ready / --draft",
          message: "Cannot specify both --ready and --draft.",
          hint: "Pass only one of --ready or --draft."
        })
      }

      const title = Option.getOrUndefined(config.title)
      const body = yield* readTextInput(config.body, config.bodyFile, "body")
      const replaceBetween = config.replaceBetween
      const base = Option.getOrUndefined(config.base)
      const addLabelsList = parseCommaList(config.addLabel)
      const removeLabelsList = parseCommaList(config.removeLabel)
      const addAssigneesList = parseCommaList(config.addAssignee)
      const removeAssigneesList = parseCommaList(config.removeAssignee)

      if (replaceBetween.length > 0 && replaceBetween.length !== 2) {
        return yield* new RefParseError({
          input: replaceBetween.join(" "),
          message: "--replace-between requires exactly two markers: <start> and <end>.",
          hint: "Pass `--replace-between '<!-- start -->' '<!-- end -->'` together with --body or --body-file."
        })
      }
      if (replaceBetween.length === 2) {
        if (!replaceBetween[0] || !replaceBetween[1]) {
          return yield* new RefParseError({
            input: "--replace-between",
            message: "--replace-between markers must be non-empty strings.",
            hint: "Pass non-empty <start> and <end> markers."
          })
        }
        if (body === undefined) {
          return yield* new RefParseError({
            input: "--replace-between",
            message: "--replace-between requires --body or --body-file.",
            hint: "Pass --body '...' or --body-file path.md (or '-') for the block content."
          })
        }
      }

      if (
        title === undefined &&
        body === undefined &&
        base === undefined &&
        !config.ready &&
        !config.draft &&
        addLabelsList.length === 0 &&
        removeLabelsList.length === 0 &&
        addAssigneesList.length === 0 &&
        removeAssigneesList.length === 0
      ) {
        return yield* new RefParseError({
          input: config.ref,
          message: "No edits specified.",
          hint: "Pass --title, --body/--body-file, --base, --add-label, --remove-label, --ready, --draft, or --add-assignee."
        })
      }

      const needsExistingBody =
        replaceBetween.length === 2 || (config.ifChanged && body !== undefined)

      if (config.dryRun && !needsExistingBody && !config.ifChanged) {
        const preview = {
          dryRun: true,
          repo: formatRepo(repo),
          pr: resolved!.number,
          title: title ?? null,
          bodyChars: body !== undefined ? body.length : null,
          base: base ?? null,
          draftTransition: config.ready ? "ready" : config.draft ? "draft" : null,
          addLabels: addLabelsList,
          removeLabels: removeLabelsList,
          addAssignees: addAssigneesList,
          removeAssignees: removeAssigneesList
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Edit PR ${formatRepo(repo)}#${resolved!.number}: title=${title ? "update" : "-"}, body=${body !== undefined ? `${body.length}c` : "-"}, base=${base ?? "-"}, draft=${preview.draftTransition ?? "-"}, labels+=[${addLabelsList.join(",")}], labels-=[${removeLabelsList.join(",")}]`
            : JSON.stringify(preview, null, 2),
          shared
        )
        return
      }

      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: needsExistingBody,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind !== "pull_request") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(repo)}#${resolved!.number}`,
          hint: "Verify the pull request number exists."
        })
      }

      let nextBody = body
      let bodyChanged = body !== undefined
      let replaceMode: "replaced" | "appended" | undefined
      if (body !== undefined && replaceBetween.length === 2) {
        const res = yield* replaceBetweenMarkers(
          item.body,
          replaceBetween[0]!,
          replaceBetween[1]!,
          body
        )
        nextBody = res.body
        bodyChanged = res.changed
        replaceMode = res.mode
      } else if (body !== undefined && config.ifChanged) {
        bodyChanged =
          normalizeMarkdownForCompare(item.body) !== normalizeMarkdownForCompare(body)
      }

      const titleChanged =
        title !== undefined && (!config.ifChanged || title !== item.title)
      const baseChanged =
        base !== undefined && (!config.ifChanged || base !== item.baseRefName)
      const readyChanged = config.ready && (!config.ifChanged || item.isDraft)
      const draftChanged = config.draft && (!config.ifChanged || !item.isDraft)

      if (config.dryRun) {
        const preview = {
          dryRun: true,
          repo: formatRepo(repo),
          pr: resolved!.number,
          action:
            titleChanged ||
            bodyChanged ||
            baseChanged ||
            readyChanged ||
            draftChanged ||
            addLabelsList.length > 0 ||
            removeLabelsList.length > 0 ||
            addAssigneesList.length > 0 ||
            removeAssigneesList.length > 0
              ? "would_update"
              : "unchanged",
          titleChanged,
          bodyChanged,
          baseChanged,
          ...(replaceMode ? { replaceMode } : {}),
          bodyChars: nextBody !== undefined ? nextBody.length : null,
          base: base ?? null,
          draftTransition: readyChanged ? "ready" : draftChanged ? "draft" : null,
          addLabels: addLabelsList,
          removeLabels: removeLabelsList,
          addAssignees: addAssigneesList,
          removeAssignees: removeAssigneesList
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Edit PR ${formatRepo(repo)}#${resolved!.number}: action=${preview.action}, title=${titleChanged ? "update" : "unchanged"}, body=${bodyChanged ? `${nextBody?.length ?? 0}c${replaceMode ? ` (${replaceMode})` : ""}` : "unchanged"}`
            : JSON.stringify(preview, null, 2),
          shared
        )
        return
      }

      let didMutate = false
      if (titleChanged || bodyChanged || baseChanged) {
        yield* gh.updatePullRequest(repo, item.id, {
          ...(titleChanged ? { title } : {}),
          ...(bodyChanged ? { body: nextBody } : {}),
          ...(baseChanged ? { baseRefName: base } : {})
        })
        didMutate = true
      }
      if (readyChanged) {
        yield* gh.setPullRequestDraft(repo, item.id, false)
        didMutate = true
      }
      if (draftChanged) {
        yield* gh.setPullRequestDraft(repo, item.id, true)
        didMutate = true
      }

      if (addLabelsList.length > 0 || removeLabelsList.length > 0) {
        let labelMap: Readonly<Record<string, string>>
        if (config.ensureLabels && addLabelsList.length > 0) {
          labelMap = yield* gh.ensureLabels(
            repo,
            addLabelsList.map((name) => {
              const wf = WAYFINDER_LABELS[name as keyof typeof WAYFINDER_LABELS]
              return { name, color: wf?.color ?? "EDEDED", description: wf?.description ?? "" }
            })
          )
        } else {
          labelMap = (yield* gh.getRepoMeta(repo, 0)).labels
        }
        const addIds = addLabelsList
          .map((l) => labelMap[l.toLowerCase()])
          .filter((id): id is string => Boolean(id))
        const removeIds = removeLabelsList
          .map((l) => labelMap[l.toLowerCase()])
          .filter((id): id is string => Boolean(id))
        if (addIds.length > 0) {
          yield* gh.addLabels(repo, item.id, addIds)
          didMutate = true
        }
        if (removeIds.length > 0) {
          yield* gh.removeLabels(repo, item.id, removeIds)
          didMutate = true
        }
      }

      if (addAssigneesList.length > 0 || removeAssigneesList.length > 0) {
        const userIds = yield* gh.resolveUserIds([...addAssigneesList, ...removeAssigneesList])
        const addIds = addAssigneesList
          .map((u) => userIds[u.replace(/^@/, "").toLowerCase()])
          .filter((id): id is string => Boolean(id))
        const removeIds = removeAssigneesList
          .map((u) => userIds[u.replace(/^@/, "").toLowerCase()])
          .filter((id): id is string => Boolean(id))
        if (addIds.length > 0) {
          yield* gh.addAssignees(repo, item.id, addIds)
          didMutate = true
        }
        if (removeIds.length > 0) {
          yield* gh.removeAssignees(repo, item.id, removeIds)
          didMutate = true
        }
      }

      yield* emitOutput(
        shared.format === "compact"
          ? `${didMutate ? "Updated" : "Unchanged"} PR #${item.number}: ${item.url}`
          : JSON.stringify(
              {
                updated: didMutate,
                unchanged: !didMutate,
                action: didMutate ? "updated" : "unchanged",
                ...(replaceMode ? { replaceMode } : {}),
                number: item.number,
                url: item.url
              },
              null,
              2
            ),
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Edit PR title, body, base branch, labels, assignees, or draft/ready state with fork safety."
  )
)

const prReviewCommand = Command.make(
  "review",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    event: Flag.Literals("event", ["approve", "request-changes", "comment"]).pipe(
      Flag.withAlias("e"),
      Flag.withDefault("comment" as const),
      Flag.withDescription("Review action: approve, request-changes, or comment.")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("Review summary body.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read review body from file or '-' for stdin.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview review submission without writing.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const repo = resolved!.repo

      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      const body = yield* readTextInput(config.body, config.bodyFile, "body")
      const gqlEvent =
        config.event === "approve"
          ? "APPROVE"
          : config.event === "request-changes"
            ? "REQUEST_CHANGES"
            : "COMMENT"

      if (config.dryRun) {
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Submit PR review (${gqlEvent}) on ${formatRepo(repo)}#${resolved!.number} (body: ${body?.length ?? 0} chars)`
            : JSON.stringify({ dryRun: true, pr: resolved!.number, event: gqlEvent, bodyLength: body?.length ?? 0 }, null, 2),
          shared
        )
        return
      }

      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind !== "pull_request") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(repo)}#${resolved!.number}`,
          hint: "Verify the pull request exists."
        })
      }

      const posted = yield* gh.addPullRequestReview(repo, item.id, { event: gqlEvent, body })
      yield* emitOutput(
        shared.format === "compact"
          ? `Submitted ${posted.state} review on PR #${item.number}: ${posted.url}`
          : JSON.stringify(posted, null, 2),
        shared
      )
    })
).pipe(Command.withDescription("Submit a PR review (approve, request-changes, or comment) with fork safety."))

interface ErrorCluster {
  readonly signature: string
  readonly preExistingOnBase: boolean
  readonly checkNames: ReadonlyArray<string>
  readonly prs: ReadonlyArray<{ readonly number: number; readonly title: string; readonly jobId: number | null }>
}

const prFleetCommand = Command.make(
  "fleet",
  {
    base: Flag.String("base").pipe(
      Flag.optional,
      Flag.withDescription("Filter open PRs targeting this base branch.")
    ),
    author: Flag.String("author").pipe(
      Flag.optional,
      Flag.withDescription("Filter open PRs by author login.")
    ),
    label: Flag.String("label").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Comma-separated label filter.")
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("L"),
      Flag.withDefault(200),
      Flag.withDescription("Maximum open PRs to inspect (up to 500).")
    ),
    clusterErrors: Flag.Boolean("cluster-errors").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Fetch failing job logs for PRs with real CI failures and cluster them by normalized root error signature."
      )
    ),
    compareBase: Flag.Boolean("compare-base").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Compare failing checks against the repo's default branch (or --base) to flag pre-existing flakes vs PR regressions."
      )
    ),
    maxLogPrs: Flag.Int("max-log-prs").pipe(
      Flag.withDefault(15),
      Flag.withDescription("Max failing PRs to download job logs for when --cluster-errors is active.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const labels = parseCommaList(config.label)
      const effectiveLimit = Math.min(500, Math.max(1, config.limit))

      const { totalCount, items: prs } = yield* gh.listPullRequests(repo, {
        state: "open",
        base: Option.getOrUndefined(config.base),
        author: Option.getOrUndefined(config.author),
        labels: labels.length > 0 ? labels : undefined,
        limit: effectiveLimit,
        includeBodies: false,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })

      const realFailures: Array<NormalizedPullRequest> = []
      const cancelledFalseAlarms: Array<NormalizedPullRequest> = []
      const pendingPrs: Array<NormalizedPullRequest> = []
      const greenReady: Array<NormalizedPullRequest> = []
      const conflicting: Array<NormalizedPullRequest> = []
      const withUnresolvedThreads: Array<NormalizedPullRequest> = []
      const drafts: Array<NormalizedPullRequest> = []
      const noChecks: Array<NormalizedPullRequest> = []

      for (const p of prs) {
        if (p.isDraft) drafts.push(p)
        if (p.mergeable === "CONFLICTING") conflicting.push(p)
        if (p.unresolvedThreadCount > 0) withUnresolvedThreads.push(p)

        const c = p.checks
        if (!c || c.total === 0) {
          noChecks.push(p)
        } else if (c.failed > 0) {
          realFailures.push(p)
        } else if (c.cancelled > 0 && (c.state === "FAILURE" || c.pending === 0)) {
          cancelledFalseAlarms.push(p)
        } else if (c.pending > 0) {
          pendingPrs.push(p)
        } else if (c.passed > 0 && !p.isDraft && p.mergeable !== "CONFLICTING") {
          greenReady.push(p)
        }
      }

      // Optional: fetch base branch checks to distinguish pre-existing failures vs PR-introduced regressions
      let baseBranchName: string | null = null
      let baseFailingCheckNames = new Set<string>()
      let baseErrorSignatures = new Set<string>()
      let baseCheckSummary: { readonly branch: string; readonly oid: string | null; readonly failed: number; readonly state: string | null } | null = null

      if (config.compareBase) {
        const meta = yield* gh.getRepoMeta(repo, Math.max(60, shared.cacheTtlSeconds))
        baseBranchName = Option.getOrUndefined(config.base) ?? meta.defaultBranch
        const baseRes = yield* gh.getBranchChecks(repo, baseBranchName, shared.cacheTtlSeconds)
        const baseFailedChecks = (baseRes.rollup?.checks ?? []).filter(isCheckFailed)
        baseFailingCheckNames = new Set(baseFailedChecks.map((c) => c.name))
        baseCheckSummary = {
          branch: baseBranchName,
          oid: baseRes.oid,
          failed: baseRes.rollup?.failed ?? baseFailedChecks.length,
          state: baseRes.rollup?.state ?? null
        }
        if (config.clusterErrors && baseFailedChecks.length > 0) {
          const baseJobs = dedupeChecksByName(baseFailedChecks)
            .filter((c) => typeof c.jobId === "number")
            .slice(0, 5)
          yield* Effect.forEach(
            baseJobs,
            (c) =>
              gh.getJobLog(repo, c.jobId!).pipe(
                Effect.tap((raw) =>
                  Effect.sync(() => {
                    baseErrorSignatures.add(extractErrorSignature(raw))
                  })
                ),
                Effect.catch(() => Effect.void)
              ),
            { concurrency: 4 }
          )
        }
      }

      // Optional: cluster real failing PRs by root error signature
      const clusters: Array<ErrorCluster> = []
      let sampledFailPrCount = 0
      if (config.clusterErrors && realFailures.length > 0) {
        const toInspect = realFailures.slice(0, Math.max(1, config.maxLogPrs))
        sampledFailPrCount = toInspect.length

        const clusterMap = new Map<
          string,
          {
            signature: string
            preExisting: boolean
            checkNames: Set<string>
            prs: Map<number, { number: number; title: string; jobId: number | null }>
          }
        >()

        yield* Effect.forEach(
          toInspect,
          (pr) =>
            Effect.gen(function* () {
              const checkRes = yield* gh.getPRChecks(repo, pr.number, shared.cacheTtlSeconds)
              const failedChecks = dedupeChecksByName(
                (checkRes.rollup?.checks ?? []).filter(isCheckFailed)
              )
              if (failedChecks.length === 0) return

              // Inspect up to 2 failing jobs per PR (Actions logs or external StatusContext description)
              const sampleChecks = failedChecks.slice(0, 2)
              yield* Effect.forEach(
                sampleChecks,
                (c) =>
                  Effect.gen(function* () {
                    let sig: string
                    if (typeof c.jobId === "number") {
                      const rawLog = yield* gh
                        .getJobLog(repo, c.jobId)
                        .pipe(Effect.catch(() => Effect.succeed("")))
                      sig = rawLog
                        ? extractErrorSignature(rawLog)
                        : `[${c.conclusion ?? c.status}] ${c.name} (log unavailable)`
                    } else {
                      sig = c.description
                        ? `${c.name}: ${c.description}`
                        : `[external ${c.conclusion ?? c.status}] ${c.name}`
                    }
                    const preExisting =
                      baseFailingCheckNames.has(c.name) || baseErrorSignatures.has(sig)
                    const entry = clusterMap.get(sig) ?? {
                      signature: sig,
                      preExisting,
                      checkNames: new Set<string>(),
                      prs: new Map()
                    }
                    entry.preExisting = entry.preExisting || preExisting
                    entry.checkNames.add(c.name)
                    if (!entry.prs.has(pr.number)) {
                      entry.prs.set(pr.number, { number: pr.number, title: pr.title, jobId: c.jobId ?? null })
                    }
                    clusterMap.set(sig, entry)
                  }),
                { concurrency: 2 }
              )
            }),
          { concurrency: 4 }
        )

        clusters.push(
          ...[...clusterMap.values()]
            .sort((a, b) => b.prs.size - a.prs.size || a.signature.localeCompare(b.signature))
            .map((e) => ({
              signature: e.signature,
              preExistingOnBase: e.preExisting,
              checkNames: [...e.checkNames].sort(),
              prs: [...e.prs.values()].sort((a, b) => a.number - b.number)
            }))
        )
      }

      const summary = {
        repo: formatRepo(repo),
        totalOpen: totalCount,
        inspected: prs.length,
        realFailures: realFailures.length,
        cancelledFalseAlarms: cancelledFalseAlarms.length,
        pending: pendingPrs.length,
        greenReady: greenReady.length,
        conflicting: conflicting.length,
        unresolvedThreads: withUnresolvedThreads.length,
        drafts: drafts.length,
        noChecks: noChecks.length,
        ...(baseCheckSummary ? { baseBranch: baseCheckSummary } : {}),
        ...(config.clusterErrors ? { sampledFailPrCount, errorClusterCount: clusters.length } : {})
      }

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              summary,
              realFailures: realFailures.map((p) => ({
                number: p.number,
                title: p.title,
                head: p.headRefName,
                base: p.baseRefName,
                failed: p.checks?.failed ?? 0,
                cancelled: p.checks?.cancelled ?? 0,
                passed: p.checks?.passed ?? 0,
                mergeable: p.mergeable,
                unresolvedThreads: p.unresolvedThreadCount
              })),
              ...(config.clusterErrors ? { errorClusters: clusters } : {}),
              conflicting: conflicting.map((p) => ({ number: p.number, title: p.title, head: p.headRefName, base: p.baseRefName })),
              unresolvedThreads: withUnresolvedThreads.map((p) => ({
                number: p.number,
                title: p.title,
                unresolvedThreads: p.unresolvedThreadCount
              })),
              greenReady: greenReady.map((p) => ({ number: p.number, title: p.title, head: p.headRefName, base: p.baseRefName })),
              cancelledFalseAlarms: cancelledFalseAlarms.map((p) => ({
                number: p.number,
                title: p.title,
                cancelled: p.checks?.cancelled ?? 0,
                passed: p.checks?.passed ?? 0
              }))
            },
            null,
            2
          ),
          shared
        )
        return
      }

      if (shared.format === "jsonl") {
        yield* emitOutput(
          prs
            .map((p) =>
              JSON.stringify({
                number: p.number,
                title: p.title,
                isDraft: p.isDraft,
                mergeable: p.mergeable,
                unresolvedThreads: p.unresolvedThreadCount,
                ciState: p.checks?.state ?? null,
                failed: p.checks?.failed ?? 0,
                cancelled: p.checks?.cancelled ?? 0,
                pending: p.checks?.pending ?? 0,
                passed: p.checks?.passed ?? 0
              })
            )
            .join("\n"),
          shared
        )
        return
      }

      const sections: Array<string> = []
      const headerLines = [
        `# PR Fleet Triage: ${formatRepo(repo)} (${prs.length} of ${totalCount} open)`,
        `real_failures: ${realFailures.length} | cancelled_false_alarms: ${cancelledFalseAlarms.length} | pending: ${pendingPrs.length} | green_ready: ${greenReady.length} | conflicts: ${conflicting.length} | unresolved_threads: ${withUnresolvedThreads.length} | drafts: ${drafts.length}`
      ]
      if (baseCheckSummary) {
        headerLines.push(
          `base_branch: \`${baseCheckSummary.branch}\` (${baseCheckSummary.oid?.slice(0, 8) ?? "?"}) rollup=${baseCheckSummary.state ?? "NONE"} failed=${baseCheckSummary.failed}`
        )
      }
      sections.push(headerLines.join("\n"))

      if (clusters.length > 0) {
        const cLines = [
          `## Error Signature Clusters (${clusters.length} distinct across ${sampledFailPrCount}/${realFailures.length} failing PRs)`
        ]
        for (let i = 0; i < clusters.length; i++) {
          const cl = clusters[i]!
          const badge = config.compareBase
            ? cl.preExistingOnBase
              ? ` [PRE-EXISTING ON ${baseBranchName}]`
              : " [PR-INTRODUCED]"
            : ""
          const prNums = cl.prs.map((x) => `#${x.number}`).join(", ")
          cLines.push(`- **Cluster ${i + 1} (${cl.prs.length} ${cl.prs.length === 1 ? "PR" : "PRs"})${badge}**: \`${cl.signature}\``)
          cLines.push(`  PRs: ${prNums} | checks: ${cl.checkNames.slice(0, 4).join(", ")}${cl.checkNames.length > 4 ? ` (+${cl.checkNames.length - 4})` : ""}`)
        }
        sections.push(cLines.join("\n"))
      }

      if (realFailures.length > 0) {
        const fLines = [`## Real CI Failures (${realFailures.length})`]
        for (const p of realFailures) {
          const c = p.checks!
          fLines.push(
            `- PR #${p.number} [✗${c.failed} failed | ✓${c.passed} | ⊘${c.cancelled} | ⏳${c.pending}${p.mergeable === "CONFLICTING" ? " | CONFLICT" : ""}] \`${p.headRefName}\` — ${p.title}`
          )
        }
        if (!config.clusterErrors) {
          fLines.push(`_Tip: pass \`--cluster-errors\` (and optionally \`--compare-base\`) to download & cluster root failure signatures._`)
        }
        sections.push(fLines.join("\n"))
      }

      if (conflicting.length > 0) {
        const cLines = [`## Merge Conflicts (${conflicting.length})`]
        for (const p of conflicting) {
          cLines.push(`- PR #${p.number} (\`${p.headRefName}\` -> \`${p.baseRefName}\`) — ${p.title}`)
        }
        sections.push(cLines.join("\n"))
      }

      if (withUnresolvedThreads.length > 0) {
        const tLines = [`## Unresolved Review Threads (${withUnresolvedThreads.length})`]
        for (const p of withUnresolvedThreads) {
          tLines.push(`- PR #${p.number} (${p.unresolvedThreadCount} unresolved) — ${p.title}`)
        }
        sections.push(tLines.join("\n"))
      }

      if (greenReady.length > 0) {
        const gLines = [`## Green & Ready to Merge (${greenReady.length})`]
        for (const p of greenReady) {
          gLines.push(
            `- PR #${p.number} [✓${p.checks?.passed ?? 0} | +${p.additions}/-${p.deletions}] \`${p.headRefName}\` -> \`${p.baseRefName}\` — ${p.title}`
          )
        }
        sections.push(gLines.join("\n"))
      }

      if (cancelledFalseAlarms.length > 0) {
        const sample = cancelledFalseAlarms.slice(0, 10).map((p) => `#${p.number}`).join(", ")
        const rest = cancelledFalseAlarms.length > 10 ? ` (+${cancelledFalseAlarms.length - 10} more)` : ""
        sections.push(
          `## Cancelled-Only Rollup False Alarms (${cancelledFalseAlarms.length})\nGitHub marks these \`rollup:FAILURE\`, but they have **0 real failures** (cancelled runs only): ${sample}${rest}`
        )
      }

      if (pendingPrs.length > 0) {
        const sample = pendingPrs.slice(0, 10).map((p) => `#${p.number}`).join(", ")
        const rest = pendingPrs.length > 10 ? ` (+${pendingPrs.length - 10} more)` : ""
        sections.push(`## Pending / Queued CI (${pendingPrs.length})\n${sample}${rest}`)
      }

      const paged = paginateBlocks(sections, shared.maxChars, shared.page)
      yield* emitOutput(paged.output, shared)
    })
).pipe(
  Command.withDescription(
    "Triage an entire open PR fleet in batched GraphQL: separates real CI failures vs cancelled false alarms, conflicts, threads, green PRs, plus optional --cluster-errors & --compare-base."
  )
)

export const prCommand = Command.make("pr").pipe(
  Command.withDescription(
    "Agent-first PR inspection & shipping (view, list, fleet, create, edit, diff, files, commits, checks, comments, threads, thread-resolve, review)."
  ),
  Command.withSubcommands([
    prViewCommand,
    prListCommand,
    prFleetCommand,
    prCreateCommand,
    prEditCommand,
    prDiffCommand,
    prFilesCommand,
    prCommitsCommand,
    prChecksCommand,
    commentsCommand,
    prThreadsCommand,
    prThreadResolveCommand,
    prReviewCommand
  ])
)
