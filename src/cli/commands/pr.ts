import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { formatRepo, parseSingleRef } from "../../domain/ref.ts"
import { WAYFINDER_LABELS } from "../../domain/wayfinder.ts"
import { GitHubNotFoundError, RefParseError } from "../../errors.ts"
import { paginateBlocks, renderBatchItems, type DetailLevel } from "../../format/render.ts"
import {
  GitHubClient,
  isCheckFailed,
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
      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: true,
        comments: config.comments,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      if (!item || item.kind === "not_found") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(resolved!.repo)}#${resolved!.number}`,
          hint: "Verify the PR number exists."
        })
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
        includeComments: config.comments !== "none",
        commentsMode: config.comments,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withDescription(
    "Fetch PR body, diff stats, mergeability, checks rollup, and unresolved review threads in 1 call (mega-PR comment safe, zero TTY divergence)."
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
    draftState: Flag.Literals("draft-state", ["all", "draft", "ready"]).pipe(
      Flag.withDefault("all" as const),
      Flag.withDescription("Filter by draft state: all, draft, or ready.")
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("L"),
      Flag.withDefault(20),
      Flag.withDescription("Maximum PRs to return.")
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
      const prs = yield* gh.listPullRequests(repo, {
        state: config.state,
        base: Option.getOrUndefined(config.base),
        head: Option.getOrUndefined(config.head),
        labels: labels.length > 0 ? labels : undefined,
        author: Option.getOrUndefined(config.author),
        draftFilter: config.draftState,
        limit: config.limit,
        includeBodies: config.detail !== "index" || shared.format !== "compact",
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry
      const rendered = renderBatchItems(prs, {
        format: shared.format,
        detail: config.detail as DetailLevel,
        maxChars: shared.maxChars,
        page: shared.page,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withDescription(
    "List PRs with merge state, checks rollup, unresolved thread counts, and branch/author/draft/label filters."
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
        const stats = yield* gh.getTelemetry
        yield* emitOutput(
          JSON.stringify(
            {
              pr: { number: item.number, title: item.title, url: item.url },
              totalThreads: item.reviewThreads.length,
              unresolvedCount: item.reviewThreads.filter((t) => !t.isResolved).length,
              threads,
              ...(shared.stats ? { _stats: stats } : {})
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

      const lines = [
        `# Review Threads: PR #${item.number} — ${item.title}`,
        `showing: ${threads.length} (${config.all ? "all" : "unresolved only"}) of ${item.reviewThreads.length} total`
      ]
      if (threads.length === 0) {
        lines.push("", "_No matching review threads._")
      } else {
        lines.push("")
        for (const th of threads) {
          const flags = [
            th.isResolved ? "RESOLVED" : "UNRESOLVED",
            ...(th.isOutdated ? ["OUTDATED"] : [])
          ].join(",")
          lines.push(`- **[${flags}] ${th.path}${th.line ? `:${th.line}` : ""}** (id: \`${th.id}\`)`)
          for (const c of th.comments) {
            lines.push(`  - @${c.author} (${c.createdAt.slice(0, 10)}): ${c.body.trim().replace(/\n/g, "\n    ")}`)
          }
        }
      }
      yield* emitOutput(lines.join("\n"), shared)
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

const extractFailureLogSnippet = (rawLog: string, maxLines: number): string => {
  const cap = Math.max(5, maxLines)
  const rawLines = rawLog
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s?/, ""))

  // Find the last real error marker (preferring ##[error], then compiler/test failure lines)
  let lastErrorIdx = -1
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const l = rawLines[i]!
    if (l.includes("##[error]")) {
      lastErrorIdx = i
      break
    }
  }
  if (lastErrorIdx === -1) {
    for (let i = rawLines.length - 1; i >= 0; i--) {
      const l = rawLines[i]!
      if (/\b(error:|FAILED|Assertion failed|Segmentation fault|FATAL)\b/.test(l)) {
        lastErrorIdx = i
        break
      }
    }
  }

  if (lastErrorIdx !== -1) {
    const end = Math.min(rawLines.length, lastErrorIdx + 6)
    const start = Math.max(0, end - cap)
    return rawLines.slice(start, end).join("\n").trim()
  }

  // Fallback: strip trailing Post job cleanup boilerplate if present
  const cleanupIdx = rawLines.findIndex((l) => /Post job cleanup|Post Run actions\/checkout/i.test(l))
  const effective = cleanupIdx > 0 ? rawLines.slice(0, cleanupIdx) : rawLines
  return effective.slice(-cap).join("\n").trim()
}

const prChecksCommand = Command.make(
  "checks",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
    ),
    failedOnly: Flag.Boolean("failed-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Show strictly failed checks (excludes QUEUED/IN_PROGRESS unless --include-pending is set).")
    ),
    includePending: Flag.Boolean("include-pending").pipe(
      Flag.withDefault(false),
      Flag.withDescription("When combined with --failed-only, also include QUEUED/IN_PROGRESS checks.")
    ),
    logs: Flag.Boolean("logs").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fetch GitHub Actions failure log tails for failed check runs.")
    ),
    logLines: Flag.Int("log-lines").pipe(
      Flag.withDefault(80),
      Flag.withDescription("Max tail lines to show per failed job when --logs is enabled.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const prChecks = yield* gh.getPRChecks(
        resolved!.repo,
        resolved!.number,
        shared.cacheTtlSeconds
      )

      const rollup = prChecks.rollup
      const checks = (rollup?.checks ?? []).filter((c) => {
        if (!config.failedOnly) return true
        if (isCheckFailed(c)) return true
        if (config.includePending && isCheckPending(c)) return true
        return false
      })

      // Optionally fetch failure logs for failed GitHub Actions jobs
      const logsByJobId = new Map<number, string>()
      if (config.logs) {
        const failedJobs = (rollup?.checks ?? [])
          .filter((c) => isCheckFailed(c) && typeof c.jobId === "number")
          .slice(0, 10)
        yield* Effect.forEach(
          failedJobs,
          (c) =>
            gh.getJobLog(resolved!.repo, c.jobId!).pipe(
              Effect.tap((rawLog) =>
                Effect.sync(() => {
                  logsByJobId.set(c.jobId!, extractFailureLogSnippet(rawLog, config.logLines))
                })
              ),
              Effect.catch(() => Effect.void)
            ),
          { concurrency: 4 }
        )
      }

      const stats = yield* gh.getTelemetry

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              pr: { number: prChecks.number, title: prChecks.title, headOid: prChecks.headOid, url: prChecks.url },
              state: rollup?.state ?? null,
              summary: rollup
                ? {
                    total: rollup.total,
                    fetched: rollup.fetched,
                    truncated: rollup.truncated,
                    passed: rollup.passed,
                    failed: rollup.failed,
                    pending: rollup.pending,
                    skipped: rollup.skipped
                  }
                : null,
              checks: checks.map((c) => ({
                ...c,
                ...(c.jobId && logsByJobId.has(c.jobId) ? { logTail: logsByJobId.get(c.jobId) } : {})
              })),
              ...(shared.stats ? { _stats: stats } : {})
            },
            null,
            2
          ),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(checks.map((c) => JSON.stringify(c)).join("\n"), shared)
        return
      }

      const truncNote = rollup?.truncated
        ? ` (showing ${rollup.fetched} of ${rollup.total} total)`
        : ""
      const lines = [
        `# CI Checks: PR #${prChecks.number} (${prChecks.headOid?.slice(0, 8) ?? "?"}) — ${prChecks.title}`,
        rollup
          ? `rollup: ${rollup.state ?? "NONE"} | total=${rollup.total}${truncNote} passed=${rollup.passed} failed=${rollup.failed} pending=${rollup.pending} skipped=${rollup.skipped}`
          : "rollup: none"
      ]

      if (checks.length === 0) {
        lines.push("", config.failedOnly ? "_No failed checks._" : "_No checks found._")
      } else {
        lines.push("")
        for (const c of checks) {
          lines.push(`- [${c.conclusion ?? c.status}] ${c.name}${c.url ? ` — ${c.url}` : ""}`)
          if (c.jobId && logsByJobId.has(c.jobId)) {
            lines.push("```text", logsByJobId.get(c.jobId)!, "```")
          }
        }
      }
      yield* emitOutput(lines.join("\n"), shared)
    })
).pipe(
  Command.withDescription(
    "Inspect ALL paginated PR CI checks (never capped at 50) with strict --failed-only and --logs failure tails."
  )
)

const prFilesCommand = Command.make(
  "files",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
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
      const totalAdd = res.files.reduce((s, f) => s + f.additions, 0)
      const totalDel = res.files.reduce((s, f) => s + f.deletions, 0)
      const stats = yield* gh.getTelemetry

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              ...res,
              totalAdditions: totalAdd,
              totalDeletions: totalDel,
              ...(shared.stats ? { _stats: stats } : {})
            },
            null,
            2
          ),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(res.files.map((f) => JSON.stringify(f)).join("\n"), shared)
        return
      }

      const lines = [
        `# Changed Files: PR #${res.number} — ${res.title}`,
        `files: ${res.files.length}/${res.totalCount} | +${totalAdd}/-${totalDel}`,
        ""
      ]
      for (const f of res.files) {
        lines.push(`- [${f.changeType}] ${f.path} (+${f.additions}/-${f.deletions})`)
      }
      yield* emitOutput(lines.join("\n"), shared)
    })
).pipe(Command.withDescription("List all changed files and exact +/- line counts for a PR."))

const prCommitsCommand = Command.make(
  "commits",
  {
    ref: Argument.String("pr-ref").pipe(
      Argument.withDescription("PR number, owner/repo#number, or GitHub PR URL.")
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
      const stats = yield* gh.getTelemetry

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify({ ...res, ...(shared.stats ? { _stats: stats } : {}) }, null, 2),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(res.commits.map((c) => JSON.stringify(c)).join("\n"), shared)
        return
      }

      const lines = [
        `# Commits: PR #${res.number} — ${res.title}`,
        `commits: ${res.commits.length}/${res.totalCount}`,
        ""
      ]
      for (const c of res.commits) {
        const ci = c.checksState ? ` | ci:${c.checksState}` : ""
        lines.push(`- \`${c.abbreviatedOid}\` (${c.authoredDate.slice(0, 10)} @${c.author}${ci}) ${c.messageHeadline}`)
      }
      yield* emitOutput(lines.join("\n"), shared)
    })
).pipe(Command.withDescription("List all commits (SHAs, headlines, authors, CI states) on a PR."))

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
      Flag.withDescription("Show only per-file +/- summary instead of patch hunks.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const rawDiff = yield* gh.getPRDiff(resolved!.repo, resolved!.number, shared.cacheTtlSeconds)

      const filters = parseCommaList(config.file).map((f) => f.toLowerCase())
      const fileChunks = splitUnifiedDiffByFile(rawDiff).filter((fc) =>
        filters.length === 0 ? true : filters.some((f) => fc.path.toLowerCase().includes(f))
      )

      if (config.statOnly) {
        const statsRows = fileChunks.map((fc) => {
          const lines = fc.chunk.split("\n")
          let add = 0
          let del = 0
          for (const l of lines) {
            if (l.startsWith("+") && !l.startsWith("+++")) add++
            else if (l.startsWith("-") && !l.startsWith("---")) del++
          }
          return { path: fc.path, additions: add, deletions: del }
        })
        if (shared.format === "json") {
          yield* emitOutput(JSON.stringify(statsRows, null, 2), shared)
        } else if (shared.format === "jsonl") {
          yield* emitOutput(statsRows.map((r) => JSON.stringify(r)).join("\n"), shared)
        } else {
          yield* emitOutput(
            statsRows.map((r) => `- ${r.path} (+${r.additions}/-${r.deletions})`).join("\n") ||
              "_(no matching files)_",
            shared
          )
        }
        return
      }

      if (shared.format === "json") {
        yield* emitOutput(JSON.stringify(fileChunks, null, 2), shared)
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(fileChunks.map((f) => JSON.stringify(f)).join("\n"), shared)
        return
      }

      const paged = paginateBlocks(
        fileChunks.map((f) => f.chunk),
        shared.maxChars,
        shared.page
      )
      yield* emitOutput(paged.output || "_(empty diff)_", shared)
    })
).pipe(
  Command.withDescription(
    "Fetch PR unified diff with optional --file filtering, --stat-only, and --max-chars/--page budget pagination."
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
      const base = Option.getOrUndefined(config.base)
      const addLabelsList = parseCommaList(config.addLabel)
      const removeLabelsList = parseCommaList(config.removeLabel)
      const addAssigneesList = parseCommaList(config.addAssignee)
      const removeAssigneesList = parseCommaList(config.removeAssignee)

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

      if (config.dryRun) {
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
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind !== "pull_request") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(repo)}#${resolved!.number}`,
          hint: "Verify the pull request number exists."
        })
      }

      if (title !== undefined || body !== undefined || base !== undefined) {
        yield* gh.updatePullRequest(repo, item.id, { title, body, baseRefName: base })
      }
      if (config.ready) yield* gh.setPullRequestDraft(repo, item.id, false)
      if (config.draft) yield* gh.setPullRequestDraft(repo, item.id, true)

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
        if (addIds.length > 0) yield* gh.addLabels(repo, item.id, addIds)
        if (removeIds.length > 0) yield* gh.removeLabels(repo, item.id, removeIds)
      }

      if (addAssigneesList.length > 0 || removeAssigneesList.length > 0) {
        const userIds = yield* gh.resolveUserIds([...addAssigneesList, ...removeAssigneesList])
        const addIds = addAssigneesList
          .map((u) => userIds[u.replace(/^@/, "").toLowerCase()])
          .filter((id): id is string => Boolean(id))
        const removeIds = removeAssigneesList
          .map((u) => userIds[u.replace(/^@/, "").toLowerCase()])
          .filter((id): id is string => Boolean(id))
        if (addIds.length > 0) yield* gh.addAssignees(repo, item.id, addIds)
        if (removeIds.length > 0) yield* gh.removeAssignees(repo, item.id, removeIds)
      }

      yield* emitOutput(
        shared.format === "compact"
          ? `Updated PR #${item.number}: ${item.url}`
          : JSON.stringify({ updated: true, number: item.number, url: item.url }, null, 2),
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

export const prCommand = Command.make("pr").pipe(
  Command.withDescription(
    "Agent-first PR inspection & shipping (view, list, create, edit, diff, files, commits, checks, threads, thread-resolve, review)."
  ),
  Command.withSubcommands([
    prViewCommand,
    prListCommand,
    prCreateCommand,
    prEditCommand,
    prDiffCommand,
    prFilesCommand,
    prCommitsCommand,
    prChecksCommand,
    prThreadsCommand,
    prThreadResolveCommand,
    prReviewCommand
  ])
)
