import type {
  BatchItem,
  NormalizedIssue,
  NormalizedPullRequest,
  TelemetrySnapshot
} from "../domain/issue.ts"
import { extractPreview, extractSections } from "../domain/markdown.ts"
import { formatRepo } from "../domain/ref.ts"
import {
  detectDependencyCycles,
  flattenClassifiedTickets,
  type ClassifiedTicket,
  type MapAuditReport,
  type WayfinderMapTree
} from "../domain/wayfinder.ts"
import { isCheckFailed, isCheckPending } from "../services/GitHubClient.ts"
import type {
  BatchResolveResult,
  ChartResult,
  ClaimResult,
  ResolveResult,
  UnclaimResult
} from "../services/WayfinderService.ts"

export type OutputFormat = "compact" | "json" | "jsonl"
export type DetailLevel = "index" | "summary" | "full"

export interface RenderOptions {
  readonly format: OutputFormat
  readonly detail: DetailLevel
  readonly sections?: ReadonlyArray<string>
  readonly shallowSections?: boolean
  readonly maxChars?: number
  readonly page?: number
  readonly includeComments?: boolean
  readonly commentsMode?: "none" | "latest" | "all"
  readonly omitCommentsFlagHint?: boolean
  readonly forceRepoPrefix?: boolean
  readonly stats?: TelemetrySnapshot
  readonly showStats?: boolean
}

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4)

/**
 * Splits a single oversized block (> maxChars) cleanly on paragraph or newline boundaries
 * into sequential pages so `--page 2`, `--page 3`, ... advance deterministically without
 * blind truncation or repeating Page 1.
 */
const splitOversizedBlock = (block: string, maxChars: number): ReadonlyArray<string> => {
  const safeCap = Math.max(200, maxChars)
  const chunks: Array<string> = []
  let remaining = block

  while (remaining.length > safeCap) {
    // Prefer splitting at double-newline (paragraph), then single newline, then whitespace
    let cut = remaining.lastIndexOf("\n\n", safeCap)
    if (cut < safeCap * 0.4) cut = remaining.lastIndexOf("\n", safeCap)
    if (cut < safeCap * 0.4) cut = remaining.lastIndexOf(" ", safeCap)
    if (cut <= 0) cut = safeCap

    chunks.push(remaining.slice(0, cut).trimEnd())
    remaining = remaining.slice(cut).replace(/^\n+/, "")
  }
  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}

export const paginateBlocks = (
  blocks: ReadonlyArray<string>,
  maxChars: number,
  page: number
): {
  readonly output: string
  readonly totalPages: number
  readonly currentPage: number
  readonly shownStart: number
  readonly shownEnd: number
  readonly totalItems: number
  readonly outOfRange: boolean
} => {
  if (blocks.length === 0) {
    return {
      output: "",
      totalPages: 1,
      currentPage: 1,
      shownStart: 0,
      shownEnd: 0,
      totalItems: 0,
      outOfRange: false
    }
  }

  if (maxChars <= 0) {
    return {
      output: blocks.join("\n\n"),
      totalPages: 1,
      currentPage: 1,
      shownStart: 1,
      shownEnd: blocks.length,
      totalItems: blocks.length,
      outOfRange: false
    }
  }

  // Pack whole items into pages; if a single item exceeds maxChars, split it cleanly across
  // sequential pages on paragraph/line boundaries so every character is reachable via --page N.
  const pages: Array<{
    readonly start: number
    readonly end: number
    readonly part?: string
    readonly items: Array<string>
  }> = []
  let current: Array<string> = []
  let currentStart = 0
  let currentLen = 0

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    if (block.length > maxChars) {
      if (current.length > 0) {
        pages.push({ start: currentStart + 1, end: i, items: current })
        current = []
        currentLen = 0
      }
      const slices = splitOversizedBlock(block, maxChars)
      for (let s = 0; s < slices.length; s++) {
        pages.push({
          start: i + 1,
          end: i + 1,
          part: `part ${s + 1}/${slices.length}`,
          items: [slices[s]!]
        })
      }
      currentStart = i + 1
      continue
    }

    const addedLen = current.length === 0 ? block.length : block.length + 2
    if (current.length > 0 && currentLen + addedLen > maxChars) {
      pages.push({ start: currentStart + 1, end: i, items: current })
      current = [block]
      currentStart = i
      currentLen = block.length
    } else {
      if (current.length === 0) currentStart = i
      current.push(block)
      currentLen += addedLen
    }
  }
  if (current.length > 0) {
    pages.push({ start: currentStart + 1, end: blocks.length, items: current })
  }

  const requestedPage = Math.max(1, page)
  if (requestedPage > pages.length) {
    return {
      output: `[Page ${requestedPage} out of range — total pages: ${pages.length} for ${blocks.length} item(s) at --max-chars ${maxChars}. Use --page 1..${pages.length}.]`,
      totalPages: pages.length,
      currentPage: requestedPage,
      shownStart: 0,
      shownEnd: 0,
      totalItems: blocks.length,
      outOfRange: true
    }
  }

  const chosen = pages[requestedPage - 1]!
  const body = chosen.items.join("\n\n")
  const itemSpan =
    chosen.part
      ? `item ${chosen.start}/${blocks.length} (${chosen.part})`
      : `items ${chosen.start}-${chosen.end} of ${blocks.length}`
  const footer =
    pages.length > 1
      ? `\n\n---\n[Page ${requestedPage}/${pages.length} | ${itemSpan} | ${body.length} chars (~${estimateTokens(body)} tok)${requestedPage < pages.length ? ` | Next: --page ${requestedPage + 1} --max-chars ${maxChars}` : " | End"}]`
      : ""

  return {
    output: `${body}${footer}`,
    totalPages: pages.length,
    currentPage: requestedPage,
    shownStart: chosen.start,
    shownEnd: chosen.end,
    totalItems: blocks.length,
    outOfRange: false
  }
}

const formatCommentHeader = (c: {
  readonly id: string
  readonly author: string
  readonly createdAt: string
  readonly updatedAt: string
}): string => {
  const created = c.createdAt.slice(0, 10)
  const updated = c.updatedAt.slice(0, 10)
  const dateStr = updated && updated !== created ? `${created}, updated ${updated}` : created
  return `**@${c.author}** (${dateStr}, id: \`${c.id}\`)`
}

const formatChecksBadge = (checks: NormalizedPullRequest["checks"]): string => {
  if (!checks) return "checks:none"
  const neutral = checks.neutral ?? 0
  const countedSum =
    checks.passed + checks.failed + checks.cancelled + checks.pending + checks.skipped + neutral
  const hasCounts = checks.fetched > 0 || countedSum > 0
  if (!hasCounts) {
    return checks.total > 0
      ? `checks:${checks.state ?? "NONE"}(${checks.total} ${checks.total === 1 ? "job" : "jobs"})`
      : `checks:${checks.state ?? "NONE"}`
  }
  const cancelledPart = checks.cancelled > 0 ? `/⊘${checks.cancelled}` : ""
  const skippedTotal = checks.skipped + neutral
  const skippedPart = skippedTotal > 0 ? `/⏭${skippedTotal}` : ""
  const truncPart =
    checks.truncated && countedSum < checks.total ? ` | ${checks.fetched}/${checks.total}` : ""
  return `checks:${checks.state ?? "NONE"}(✓${checks.passed}/✗${checks.failed}${cancelledPart}/⏳${checks.pending}${skippedPart}${truncPart})`
}

const formatCommentBody = (body: string, mode?: "none" | "latest" | "all"): string => {
  const trimmed = body.trim()
  if (mode === "latest" && trimmed.length > 1500) {
    return `${trimmed.slice(0, 1500).trimEnd()}\n  [... comment clipped at 1500/${trimmed.length} chars; use \`bgh comments <ref>\` or --comments all]`
  }
  return trimmed
}

const formatIssueCompact = (
  issue: NormalizedIssue,
  detail: DetailLevel,
  options: {
    readonly sections?: ReadonlyArray<string>
    readonly shallowSections?: boolean
    readonly includeComments?: boolean
    readonly commentsMode?: "none" | "latest" | "all"
    readonly omitCommentsFlagHint?: boolean
    readonly showRepoPrefix?: boolean
  }
): string => {
  const repoPrefix = formatRepo(issue.repo)
  const fullRef = `${repoPrefix}#${issue.number}`
  const numTag = options.showRepoPrefix ? fullRef : `#${issue.number}`
  const openBlockers = issue.blockedBy.filter((b) => b.state === "OPEN")
  const metaParts: Array<string> = [issue.state]
  if (issue.labels.length > 0) metaParts.push(issue.labels.join(","))
  if (issue.assignees.length > 0) metaParts.push(`@${issue.assignees.join(",@")}`)
  if (openBlockers.length > 0) {
    metaParts.push(`blocked-by:${openBlockers.map((b) => `#${b.number}`).join(",")}`)
  }
  if (issue.blocking.length > 0) {
    metaParts.push(`blocks:${issue.blocking.map((b) => `#${b.number}`).join(",")}`)
  }
  if (issue.commentCount > 0) metaParts.push(`comments:${issue.commentCount}`)
  if (issue.subIssuesSummary && issue.subIssuesSummary.total > 0) {
    metaParts.push(`sub:${issue.subIssuesSummary.completed}/${issue.subIssuesSummary.total}`)
  }

  if (detail === "index") {
    return `- ${numTag} [${metaParts.join(" | ")}] ${issue.title}`
  }

  if (detail === "summary") {
    const preview = extractPreview(issue.body, 260)
    const lines = [
      `### ${numTag} [${issue.state}] ${issue.title}`,
      `url: ${issue.url} | repo: ${repoPrefix} | ${metaParts.slice(1).join(" | ")}`
    ]
    if (issue.parent) lines.push(`parent: #${issue.parent.number} (${issue.parent.title})`)
    if (preview) lines.push(`> ${preview}`)
    return lines.join("\n")
  }

  // detail === "full"
  const lines = [
    `## ${numTag} [${issue.state}] ${issue.title}`,
    `url: ${issue.url} | author: @${issue.author} | updated: ${issue.updatedAt.slice(0, 10)}${issue.labels.length > 0 ? ` | labels: ${issue.labels.join(", ")}` : ""}${issue.assignees.length > 0 ? ` | assignees: ${issue.assignees.map((a) => `@${a}`).join(", ")}` : ""}`
  ]
  if (issue.parent) {
    lines.push(`parent: [#${issue.parent.number} ${issue.parent.title}](${issue.parent.url})`)
  }
  if (issue.blockedBy.length > 0) {
    lines.push(
      `blocked_by: ${issue.blockedBy.map((b) => `#${b.number} [${b.state}] ${b.title}`).join("; ")}`
    )
  }
  if (issue.blocking.length > 0) {
    lines.push(
      `blocking: ${issue.blocking.map((b) => `#${b.number} [${b.state}] ${b.title}`).join("; ")}`
    )
  }

  const bodyText =
    options.sections && options.sections.length > 0
      ? extractSections(issue.body, options.sections, { shallow: options.shallowSections })
      : issue.body.trim()
  if (bodyText) {
    lines.push("", bodyText)
  } else if (options.sections && options.sections.length > 0) {
    lines.push("", `_(No matching sections for: ${options.sections.join(", ")})_`)
  }

  if (options.includeComments && issue.comments.length > 0) {
    lines.push("", `### Comments (${issue.comments.length}/${issue.commentCount})`)
    for (const c of issue.comments) {
      lines.push(
        `- ${formatCommentHeader(c)}: ${formatCommentBody(c.body, options.commentsMode)}`
      )
    }
  } else if (issue.commentCount > 0) {
    const flagHint = options.omitCommentsFlagHint ? "" : " or pass --comments latest|all"
    lines.push("", `comments: ${issue.commentCount} (run \`bgh comments ${fullRef}\`${flagHint})`)
  }

  return lines.join("\n")
}

const formatPRCompact = (
  pr: NormalizedPullRequest,
  detail: DetailLevel,
  options: {
    readonly sections?: ReadonlyArray<string>
    readonly shallowSections?: boolean
    readonly includeComments?: boolean
    readonly commentsMode?: "none" | "latest" | "all"
    readonly omitCommentsFlagHint?: boolean
    readonly showRepoPrefix?: boolean
  }
): string => {
  const repoPrefix = formatRepo(pr.repo)
  const fullRef = `${repoPrefix}#${pr.number}`
  const numTag = options.showRepoPrefix ? `PR ${fullRef}` : `PR #${pr.number}`
  const unresolved = pr.reviewThreads.filter((t) => !t.isResolved)
  const checksSummary = formatChecksBadge(pr.checks)
  const metaParts: Array<string> = [
    pr.isDraft ? `${pr.state}:DRAFT` : pr.state,
    `${pr.headRefName}->${pr.baseRefName}`,
    `+${pr.additions}/-${pr.deletions} (${pr.changedFiles}f)`,
    checksSummary
  ]
  if (pr.state === "OPEN" && pr.mergeable) {
    metaParts.push(`merge:${pr.mergeable}${pr.mergeStateStatus ? `/${pr.mergeStateStatus}` : ""}`)
  }
  metaParts.push(`reviews:${pr.reviewCount}${pr.reviewDecision ? `(${pr.reviewDecision})` : ""}`)
  if (pr.unresolvedThreadCount > 0) metaParts.push(`unresolved-threads:${pr.unresolvedThreadCount}`)
  if (pr.commentCount > 0) metaParts.push(`comments:${pr.commentCount}`)

  if (detail === "index") {
    return `- ${numTag} [${metaParts.join(" | ")}] ${pr.title}`
  }

  if (detail === "summary") {
    const preview = extractPreview(pr.body, 260)
    const lines = [
      `### ${numTag} [${pr.state}${pr.isDraft ? " DRAFT" : ""}] ${pr.title}`,
      `url: ${pr.url} | repo: ${repoPrefix} | ${metaParts.slice(1).join(" | ")}`
    ]
    if (preview) lines.push(`> ${preview}`)
    if (unresolved.length > 0) {
      lines.push(`unresolved_threads: ${unresolved.map((t) => `${t.path}${t.line ? `:${t.line}` : ""}`).join(", ")}`)
    }
    return lines.join("\n")
  }

  const lines = [
    `## ${numTag} [${pr.state}${pr.isDraft ? " DRAFT" : ""}] ${pr.title}`,
    `url: ${pr.url} | author: @${pr.author} | branch: ${pr.headRefName} -> ${pr.baseRefName} | diff: +${pr.additions}/-${pr.deletions} across ${pr.changedFiles} files`,
    `status: mergeable=${pr.mergeable ?? "?"} (${pr.mergeStateStatus ?? "?"}) | reviews=${pr.reviewCount} (decision=${pr.reviewDecision ?? "NONE"}, pending_requests=${pr.reviewRequests.length}) | threads=${pr.unresolvedThreadCount} unresolved/${pr.totalThreadCount} total | ${checksSummary}`
  ]
  if (pr.reviewRequests.length > 0) {
    lines.push(`requested_reviewers: ${pr.reviewRequests.join(", ")}`)
  }
  if (pr.labels.length > 0) lines.push(`labels: ${pr.labels.join(", ")}`)
  if (pr.closingIssues.length > 0) {
    lines.push(
      `closes: ${pr.closingIssues.map((i) => `#${i.number} [${i.state}] ${i.title}`).join("; ")}`
    )
  }

  const bodyText =
    options.sections && options.sections.length > 0
      ? extractSections(pr.body, options.sections, { shallow: options.shallowSections })
      : pr.body.trim()
  if (bodyText) lines.push("", bodyText)

  if (pr.checks) {
    const failedChecks = pr.checks.checks.filter(isCheckFailed)
    const pendingCount = pr.checks.pending
    if (failedChecks.length > 0) {
      lines.push(
        "",
        `### Failing Checks (${failedChecks.length}${pr.checks.truncated ? ` of ${pr.checks.fetched}/${pr.checks.total} fetched — run \`bgh pr checks ${fullRef} --failed-only\` for all` : ""})`
      )
      for (const c of failedChecks.slice(0, 20)) {
        const desc = c.description ? ` — ${c.description}` : ""
        lines.push(`- [${c.conclusion ?? c.status}] ${c.name}${desc}${c.url ? ` (${c.url})` : ""}`)
      }
      if (failedChecks.length > 20) {
        lines.push(`- ... and ${failedChecks.length - 20} more (run \`bgh pr checks ${fullRef} --failed-only\`)`)
      }
    } else if (pr.checks.failed > 0) {
      lines.push("", `checks_failed: ${pr.checks.failed} (run \`bgh pr checks ${fullRef} --failed-only --logs\` to inspect)`)
    } else if (pendingCount > 0) {
      lines.push("", `checks_pending: ${pendingCount} (run \`bgh pr checks ${fullRef}\` to inspect)`)
    }
  }

  if (unresolved.length > 0) {
    lines.push("", `### Unresolved Review Threads (${unresolved.length})`)
    for (const th of unresolved) {
      const lineStr =
        th.line != null ? `:${th.line}` : th.originalLine != null ? `:${th.originalLine}` : ""
      const loc = `${th.path}${lineStr}${th.isOutdated ? " (outdated)" : ""}`
      lines.push(`- **${loc}** (id: \`${th.id}\`)`)
      for (const c of th.comments) {
        lines.push(`  - @${c.author}: ${c.body.trim().replace(/\n/g, "\n    ")}`)
      }
    }
  }

  if (options.includeComments && pr.comments.length > 0) {
    lines.push("", `### Discussion Comments (${pr.comments.length}/${pr.commentCount})`)
    for (const c of pr.comments) {
      lines.push(
        `- ${formatCommentHeader(c)}: ${formatCommentBody(c.body, options.commentsMode)}`
      )
    }
  } else if (pr.commentCount > 0) {
    const flagHint = options.omitCommentsFlagHint
      ? ""
      : " for index/slicing, or pass --comments latest|all"
    lines.push(
      "",
      `comments: ${pr.commentCount} (run \`bgh comments ${fullRef}\`${flagHint})`
    )
  }

  return lines.join("\n")
}

export const renderBatchItems = (
  items: ReadonlyArray<BatchItem>,
  options: RenderOptions
): string => {
  if (options.format === "json") {
    // Stable JSON stdout schema: telemetry ALWAYS goes to stderr when --stats is passed!
    return JSON.stringify(items, null, 2)
  }
  if (options.format === "jsonl") {
    return items.map((it) => JSON.stringify(it)).join("\n")
  }

  const repoSet = new Set(items.map((it) => formatRepo(it.repo).toLowerCase()))
  const multiRepo = Boolean(options.forceRepoPrefix) || repoSet.size > 1

  const blocks = items.map((item) => {
    if (item.kind === "not_found") {
      const tag = multiRepo ? `${formatRepo(item.repo)}#${item.number}` : `#${item.number}`
      return `- ${tag} [NOT_FOUND] ${item.reason}`
    }
    const fmtOpts = {
      sections: options.sections,
      shallowSections: options.shallowSections,
      includeComments: options.includeComments,
      commentsMode: options.commentsMode,
      omitCommentsFlagHint: options.omitCommentsFlagHint,
      showRepoPrefix: multiRepo
    }
    if (item.kind === "pull_request") {
      return formatPRCompact(item, options.detail, fmtOpts)
    }
    return formatIssueCompact(item, options.detail, fmtOpts)
  })

  if (options.detail === "index") {
    if (options.maxChars && options.maxChars > 0) {
      return paginateBlocks(blocks, options.maxChars, options.page ?? 1).output
    }
    return blocks.join("\n")
  }

  const paged = paginateBlocks(blocks, options.maxChars ?? 0, options.page ?? 1)
  return paged.output
}

const formatClassifiedTicketLine = (
  t: ClassifiedTicket,
  indent = 0,
  detail: DetailLevel = "index",
  sections?: ReadonlyArray<string>,
  shallowSections?: boolean
): string => {
  const pad = "  ".repeat(indent)
  const statusTag =
    t.status === "frontier"
      ? "FRONTIER"
      : t.status === "claimed"
        ? `CLAIMED:${t.issue.assignees.map((a) => `@${a}`).join(",")}`
        : t.status === "blocked"
          ? `BLOCKED:${t.openBlockers.map((b) => `#${b.number}`).join(",")}`
          : t.status === "submap"
            ? `SUBMAP:${t.issue.subIssuesSummary?.completed ?? 0}/${t.issue.subIssuesSummary?.total ?? t.children.length}`
            : "CLOSED"

  const extraParts: Array<string> = [t.ticketType]
  if (t.issue.blocking.length > 0) {
    extraParts.push(`blocks:${t.issue.blocking.map((b) => `#${b.number}`).join(",")}`)
  }
  if (t.closedBlockers.length > 0 && t.openBlockers.length === 0 && t.status !== "closed") {
    extraParts.push(`unblocked-from:${t.closedBlockers.map((b) => `#${b.number}`).join(",")}`)
  }
  if (t.issue.commentCount > 0) extraParts.push(`c:${t.issue.commentCount}`)

  const header = `${pad}- #${t.issue.number} [${statusTag}] (${extraParts.join(" | ")}) ${t.issue.title}`
  const lines: Array<string> = [header]

  if (detail === "summary") {
    const preview = extractPreview(t.issue.body, 220)
    if (preview) lines.push(`${pad}  > ${preview}`)
  } else if (detail === "full") {
    const bodyText =
      sections && sections.length > 0
        ? extractSections(t.issue.body, sections, { shallow: shallowSections })
        : t.issue.body.trim()
    if (bodyText) {
      lines.push(
        ...bodyText.split("\n").map((l) => `${pad}  ${l}`)
      )
    }
  }

  for (const child of t.children) {
    lines.push(formatClassifiedTicketLine(child, indent + 1, detail, sections, shallowSections))
  }
  return lines.join("\n")
}

export const renderWayfinderMap = (
  tree: WayfinderMapTree,
  options: RenderOptions & { readonly statusFilter?: string }
): string => {
  const filteredTickets = options.statusFilter
    ? tree.tickets.filter((t) => t.status === options.statusFilter)
    : tree.tickets

  if (options.format === "json") {
    const payload = {
      map: {
        number: tree.map.number,
        title: tree.map.title,
        state: tree.map.state,
        url: tree.map.url,
        repo: formatRepo(tree.map.repo),
        labels: tree.map.labels,
        destination: tree.parsedBody.destination,
        notes: tree.parsedBody.notes,
        decisionsSoFar: tree.parsedBody.decisionsSoFar,
        notYetSpecified: tree.parsedBody.notYetSpecified,
        outOfScope: tree.parsedBody.outOfScope
      },
      counts: tree.counts,
      tickets: filteredTickets
    }
    return JSON.stringify(payload, null, 2)
  }

  if (options.format === "jsonl") {
    return flattenClassifiedTickets(filteredTickets)
      .map((t) =>
        JSON.stringify({
          number: t.issue.number,
          title: t.issue.title,
          state: t.issue.state,
          status: t.status,
          type: t.ticketType,
          assignees: t.issue.assignees,
          openBlockers: t.openBlockers.map((b) => b.number),
          blocking: t.issue.blocking.map((b) => b.number),
          commentCount: t.issue.commentCount,
          url: t.issue.url,
          ...(options.detail !== "index" ? { body: t.issue.body } : {})
        })
      )
      .join("\n")
  }

  const headerLines: Array<string> = [
    `# Map #${tree.map.number} [${tree.map.state}] ${tree.map.title}`,
    `url: ${tree.map.url} | tickets: ${tree.counts.total} total (${tree.counts.frontier} frontier, ${tree.counts.claimed} claimed, ${tree.counts.blocked} blocked, ${tree.counts.closed} closed${tree.counts.submaps > 0 ? `, ${tree.counts.submaps} submaps` : ""})`
  ]

  if (tree.parsedBody.destination) {
    headerLines.push("", `**Destination:** ${tree.parsedBody.destination}`)
  }
  if (options.detail !== "index" && tree.parsedBody.notes) {
    headerLines.push("", `**Notes:**\n${tree.parsedBody.notes}`)
  }
  if (tree.parsedBody.decisionsSoFar.length > 0) {
    headerLines.push("", `**Decisions so far (${tree.parsedBody.decisionsSoFar.length}):**`)
    for (const d of tree.parsedBody.decisionsSoFar) {
      headerLines.push(`- ${d.number ? `#${d.number} ` : ""}[${d.title}](${d.url})${d.gist ? `: ${d.gist}` : ""}`)
    }
  }
  if (tree.parsedBody.notYetSpecified.length > 0) {
    headerLines.push(
      "",
      `**Fog / Not yet specified (${tree.parsedBody.notYetSpecified.length}):** ${tree.parsedBody.notYetSpecified.slice(0, options.detail === "index" ? 5 : 50).join(" | ")}${options.detail === "index" && tree.parsedBody.notYetSpecified.length > 5 ? ` (+${tree.parsedBody.notYetSpecified.length - 5} more)` : ""}`
    )
  }

  const ticketBlocks = filteredTickets.map((t) =>
    formatClassifiedTicketLine(t, 0, options.detail, options.sections, options.shallowSections)
  )

  if (options.detail === "full" && (options.maxChars ?? 0) > 0) {
    const paged = paginateBlocks(ticketBlocks, options.maxChars ?? 0, options.page ?? 1)
    return `${headerLines.join("\n")}\n\n## Tickets (${filteredTickets.length})\n${paged.output}`
  }

  const ticketsBody =
    ticketBlocks.length > 0
      ? ticketBlocks.join(options.detail === "index" ? "\n" : "\n\n")
      : "_(no tickets matching filter)_"

  return `${headerLines.join("\n")}\n\n## Tickets (${filteredTickets.length})\n${ticketsBody}`
}

export const renderFrontier = (
  tree: WayfinderMapTree,
  frontier: ReadonlyArray<ClassifiedTicket>,
  options: RenderOptions & { readonly claimed?: ClaimResult }
): string => {
  if (options.format === "json") {
    return JSON.stringify(
      {
        map: { number: tree.map.number, title: tree.map.title, url: tree.map.url },
        counts: tree.counts,
        frontier: frontier.map((t) => ({
          number: t.issue.number,
          title: t.issue.title,
          type: t.ticketType,
          url: t.issue.url,
          blocking: t.issue.blocking.map((b) => b.number),
          closedBlockers: t.closedBlockers.map((b) => b.number),
          preview: extractPreview(t.issue.body, 260),
          ...(options.detail === "full" ? { body: t.issue.body } : {})
        })),
        ...(options.claimed ? { claimed: options.claimed } : {})
      },
      null,
      2
    )
  }

  if (options.format === "jsonl") {
    return frontier
      .map((t) =>
        JSON.stringify({
          number: t.issue.number,
          title: t.issue.title,
          type: t.ticketType,
          url: t.issue.url
        })
      )
      .join("\n")
  }

  const lines: Array<string> = [
    `# Frontier for Map #${tree.map.number}: ${tree.map.title}`,
    `actionable: ${frontier.length} of ${tree.counts.total} tickets (${tree.counts.claimed} claimed, ${tree.counts.blocked} blocked, ${tree.counts.closed} closed)`
  ]

  if (options.claimed) {
    lines.push(
      options.claimed.alreadyClaimedByMe
        ? `claimed: #${options.claimed.ticket.number} already assigned to @${options.claimed.claimedBy}`
        : `claimed: assigned #${options.claimed.ticket.number} ("${options.claimed.ticket.title}") to @${options.claimed.claimedBy}`
    )
  }

  if (frontier.length === 0) {
    lines.push("", "_Frontier is empty — no open, unblocked, unassigned tickets._")
    return lines.join("\n")
  }

  lines.push("")
  for (const t of frontier) {
    lines.push(formatClassifiedTicketLine(t, 0, options.detail, options.sections))
  }
  return lines.join("\n")
}

export const renderMapGraph = (
  tree: WayfinderMapTree,
  graphFormat: "compact" | "mermaid" | "json",
  stats?: TelemetrySnapshot,
  showStats?: boolean
): string => {
  const flat = flattenClassifiedTickets(tree.tickets)
  const cycles = detectDependencyCycles(tree.tickets)
  const edges: Array<{ readonly from: number; readonly to: number; readonly state: string }> = []
  for (const t of flat) {
    for (const b of t.openBlockers) {
      edges.push({ from: b.number, to: t.issue.number, state: "OPEN" })
    }
    for (const b of t.closedBlockers) {
      edges.push({ from: b.number, to: t.issue.number, state: "CLOSED" })
    }
  }

  if (graphFormat === "json") {
    return JSON.stringify(
      {
        map: { number: tree.map.number, title: tree.map.title },
        nodes: flat.map((t) => ({
          number: t.issue.number,
          title: t.issue.title,
          status: t.status,
          type: t.ticketType
        })),
        edges,
        cycles
      },
      null,
      2
    )
  }

  if (graphFormat === "mermaid") {
    const lines = ["flowchart TD"]
    for (const t of flat) {
      const safeTitle = t.issue.title.replace(/"/g, "'").slice(0, 60)
      lines.push(`  n${t.issue.number}["#${t.issue.number} [${t.status}] ${safeTitle}"]`)
    }
    for (const e of edges) {
      const arrow = e.state === "OPEN" ? "-->" : "-.->"
      lines.push(`  n${e.from} ${arrow} n${e.to}`)
    }
    return lines.join("\n")
  }

  // compact ASCII DAG
  const lines: Array<string> = [
    `# Dependency Graph: Map #${tree.map.number} — ${tree.map.title}`,
    `nodes: ${flat.length} | edges: ${edges.length} (${edges.filter((e) => e.state === "OPEN").length} active) | cycles: ${cycles.length}`,
    ""
  ]
  for (const t of tree.tickets) {
    lines.push(formatClassifiedTicketLine(t, 0, "index"))
  }
  if (edges.length > 0) {
    lines.push("", "## Blocking Edges (blocker -> blocked)")
    for (const e of edges) {
      lines.push(`- #${e.from} -> #${e.to} [${e.state === "OPEN" ? "ACTIVE" : "satisfied"}]`)
    }
  }
  if (cycles.length > 0) {
    lines.push("", "## CYCLES DETECTED")
    for (const c of cycles) {
      lines.push(`- ${c.map((n) => `#${n}`).join(" -> ")}`)
    }
  }
  return lines.join("\n")
}

export const renderAuditReport = (
  report: MapAuditReport,
  format: OutputFormat
): string => {
  if (format === "json") {
    return JSON.stringify(report, null, 2)
  }
  if (format === "jsonl") {
    return report.findings.map((f) => JSON.stringify(f)).join("\n")
  }

  const lines: Array<string> = [
    `# Map Audit #${report.mapNumber}: ${report.mapTitle}`,
    `status: ${report.healthy ? "HEALTHY" : "NEEDS_ATTENTION"} | findings: ${report.findings.length}`
  ]
  if (report.findings.length === 0) {
    lines.push("", "All checks passed: no cycles, no unindexed closed tickets, clean labels, no duplicates.")
    return lines.join("\n")
  }
  lines.push("")
  for (const f of report.findings) {
    lines.push(`- [${f.severity.toUpperCase()}:${f.code}] ${f.message}`)
    lines.push(`  hint: ${f.hint}`)
  }
  return lines.join("\n")
}

export const renderClaimResult = (res: ClaimResult, format: OutputFormat): string => {
  if (format === "json" || format === "jsonl") return JSON.stringify(res, null, 2)
  const prefix = res.dryRun ? "[DRY-RUN] " : ""
  if (res.alreadyClaimedByMe) {
    return `${prefix}#${res.ticket.number} ("${res.ticket.title}") is already claimed by @${res.claimedBy}.\nurl: ${res.ticket.url}`
  }
  return `${prefix}Claimed #${res.ticket.number} ("${res.ticket.title}") as @${res.claimedBy}.\nurl: ${res.ticket.url}`
}

export const renderUnclaimResult = (res: UnclaimResult, format: OutputFormat): string => {
  if (format === "json" || format === "jsonl") return JSON.stringify(res, null, 2)
  const prefix = res.dryRun ? "[DRY-RUN] " : ""
  if (res.removedAssignees.length === 0) {
    return `${prefix}#${res.ticketNumber} ("${res.ticketTitle}") had no matching assignees to remove.\nurl: ${res.ticketUrl}`
  }
  return `${prefix}Unclaimed #${res.ticketNumber} ("${res.ticketTitle}") — removed: ${res.removedAssignees.map((a) => `@${a}`).join(", ")}.\nurl: ${res.ticketUrl}`
}

export const renderBatchResolveResult = (res: BatchResolveResult, format: OutputFormat): string => {
  if (format === "json" || format === "jsonl") return JSON.stringify(res, null, 2)
  const prefix = res.dryRun ? "[DRY-RUN] " : ""
  const extraParts: Array<string> = []
  if (res.removedFogCount > 0) extraParts.push(`fog bullets cleared: ${res.removedFogCount}`)
  if (res.appendedOutOfScopeCount > 0) {
    extraParts.push(`out-of-scope notes added: ${res.appendedOutOfScopeCount}`)
  }
  const extraSuffix = extraParts.length > 0 ? ` | ${extraParts.join(" | ")}` : ""
  const lines = [
    `${prefix}Batch resolved ${res.ticketsResolved.length} ticket(s) against Map #${res.mapNumber} ("${res.mapTitle}")`,
    `map updated: ${res.mapUpdated ? "yes (single atomic edit)" : "no"}${extraSuffix}`,
    ""
  ]
  for (const t of res.ticketsResolved) {
    lines.push(
      `- #${t.number} [${t.targetSection}${t.alreadyInMap ? " (already indexed)" : ""}] comment=${t.commented ? "yes" : "no"} closed=${t.closedNow ? "yes" : "already"} — ${t.title}`
    )
  }
  return lines.join("\n")
}

export const renderResolveResult = (res: ResolveResult, format: OutputFormat): string => {
  if (format === "json" || format === "jsonl") return JSON.stringify(res, null, 2)
  const prefix = res.dryRun ? "[DRY-RUN] " : ""
  const lines = [
    `${prefix}Resolved #${res.ticketNumber} ("${res.ticketTitle}")`,
    `- comment posted: ${res.commented ? "yes" : "no"}`,
    `- issue closed: ${res.closedNow ? "yes" : "already closed"}`,
    `- map #${res.mapNumber ?? "none"} updated: ${res.mapUpdated ? `yes (${res.targetSection})` : "no"}`
  ]
  if (res.appendedOutOfScopeCount > 0) {
    lines.push(`- out-of-scope notes added: ${res.appendedOutOfScopeCount}`)
  }
  if (res.removedFogCount > 0) {
    lines.push(`- graduated fog bullets removed: ${res.removedFogCount}`)
  }
  lines.push(`url: ${res.ticketUrl}`)
  return lines.join("\n")
}

export const renderChartResult = (res: ChartResult, format: OutputFormat): string => {
  if (format === "json" || format === "jsonl") return JSON.stringify(res, null, 2)
  const prefix = res.dryRun ? "[DRY-RUN — pass --apply to write to GitHub] " : ""
  const lines = [
    `${prefix}Charted Map on ${res.repo}: ${res.map.number ? `#${res.map.number} ` : ""}${res.map.title}`,
    `labels ensured: ${res.labelsEnsured.join(", ")} | tickets: ${res.tickets.length} | dependency edges: ${res.edgesWired}`
  ]
  if (res.map.url) lines.push(`map url: ${res.map.url}`)
  lines.push("")
  for (const t of res.tickets) {
    const idStr = t.number ? `#${t.number}` : `@${t.key}`
    const deps = t.blockedBy.length > 0 ? ` blocked-by:${t.blockedBy.join(",")}` : ""
    lines.push(`- ${idStr} (wayfinder:${t.type}${deps}) ${t.title}`)
  }
  return lines.join("\n")
}

export const renderStatsLine = (stats: TelemetrySnapshot, outputChars: number): string =>
  `[bgh] api_calls=${stats.apiCalls} cache_hits=${stats.cacheHits} duration=${stats.durationMs}ms gql_cost=${stats.rateLimitCost} rl_remaining=${stats.rateLimitRemaining ?? "?"} out_chars=${outputChars} (~${estimateTokens("x".repeat(outputChars))} est_tokens)`
