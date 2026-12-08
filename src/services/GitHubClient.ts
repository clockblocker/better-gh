import { Context, Duration, Effect, Layer, Ref, Result } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type {
  BatchItem,
  CheckItem,
  ChecksRollup,
  CommentItem,
  JobDetail,
  LinkedIssueRef,
  NormalizedIssue,
  NormalizedPullRequest,
  PRCommitItem,
  PRFileItem,
  ReviewItem,
  ReviewThreadItem,
  TelemetrySnapshot
} from "../domain/issue.ts"
import { formatRepo, type RepoId, type ResolvedItemRef } from "../domain/ref.ts"
import { normalizeMarkdownForCompare } from "../domain/markdown.ts"
import {
  CacheError,
  GitHubAuthError,
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubNotFoundError,
  GitHubRateLimitError,
  SyncConflictError
} from "../errors.ts"
import { AuthService } from "./Auth.ts"
import { CacheStore } from "./CacheStore.ts"

export type CommentsMode = "none" | "latest" | "all"

export interface ViewerInfo {
  readonly id: string
  readonly login: string
}

export interface AuthStatusRateLimit {
  readonly remaining: number
  readonly limit: number
  readonly resetAt: string
}

export interface ViewerAuthStatus {
  readonly id: string
  readonly login: string
  readonly rateLimit: AuthStatusRateLimit | null
}

export interface RepoMetaInfo {
  readonly id: string
  readonly nameWithOwner: string
  readonly defaultBranch: string
  readonly labels: Readonly<Record<string, string>> // lowercased label name -> node id
}

export interface BatchGetOptions {
  readonly includeBodies?: boolean
  readonly comments?: CommentsMode
  readonly cacheTtlSeconds?: number
}

export interface LoadMapOptions {
  readonly depth?: number
  readonly includeChildBodies?: boolean
  readonly comments?: CommentsMode
  readonly cacheTtlSeconds?: number
}

export interface ListIssuesOptions {
  readonly state?: "open" | "closed" | "all"
  readonly labels?: ReadonlyArray<string>
  readonly assignee?: string
  readonly limit?: number
  readonly includeBodies?: boolean
  readonly marker?: string
  readonly cacheTtlSeconds?: number
}

export interface ListPRsOptions {
  readonly state?: "open" | "closed" | "merged" | "all"
  readonly base?: string
  readonly head?: string
  readonly labels?: ReadonlyArray<string>
  readonly author?: string
  readonly draftFilter?: "all" | "draft" | "ready"
  readonly limit?: number
  readonly includeBodies?: boolean
  readonly cacheTtlSeconds?: number
}

export interface SearchOptions {
  readonly limit?: number
  readonly includeBodies?: boolean
  readonly cacheTtlSeconds?: number
}

export interface CreateIssueInput {
  readonly title: string
  readonly body: string
  readonly labelNames?: ReadonlyArray<string>
  readonly assigneeIds?: ReadonlyArray<string>
  readonly parentIssueId?: string
}

export interface CreatedIssueResult {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly url: string
}

export interface CreatePullRequestInput {
  readonly title: string
  readonly body: string
  readonly baseRefName: string
  readonly headRefName: string
  readonly draft?: boolean
  readonly labelNames?: ReadonlyArray<string>
}

export interface CreatedPRResult {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly url: string
  readonly isDraft: boolean
}

export interface UpsertCommentOptions {
  readonly ifChanged?: boolean
  readonly strictMarker?: boolean
  readonly commentId?: string
}

export interface UpsertCommentResult {
  readonly id: string
  readonly url: string
  readonly updated: boolean
  readonly unchanged: boolean
  readonly action: "created" | "updated" | "unchanged"
}

export interface SyncTargetSpec {
  readonly repo: RepoId
  readonly number: number
  readonly needBody: boolean
  readonly needComments: boolean
}

export interface SyncCommentNode {
  readonly id: string
  readonly body: string
  readonly url: string
}

export type SyncTargetState =
  | {
      readonly kind: "issue" | "pull_request"
      readonly repo: RepoId
      readonly number: number
      readonly id: string
      readonly url: string
      readonly body: string
      readonly comments: ReadonlyArray<SyncCommentNode>
    }
  | {
      readonly kind: "not_found"
      readonly repo: RepoId
      readonly number: number
      readonly reason: string
    }

export interface PRChecksResult {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly headOid: string | null
  readonly rollup: ChecksRollup | null
}

const FAILED_CHECK_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
  "STALE"
])

export const isCheckFailed = (c: CheckItem): boolean =>
  c.status === "COMPLETED" &&
  c.conclusion !== null &&
  FAILED_CHECK_CONCLUSIONS.has(c.conclusion.toUpperCase())

export const isCheckCancelled = (c: CheckItem): boolean =>
  c.status === "COMPLETED" && c.conclusion?.toUpperCase() === "CANCELLED"

export const isCheckInProgress = (c: CheckItem): boolean =>
  c.status.toUpperCase() === "IN_PROGRESS"

export const isCheckQueued = (c: CheckItem): boolean =>
  c.status !== "COMPLETED" && c.status.toUpperCase() !== "IN_PROGRESS"

export const isCheckPending = (c: CheckItem): boolean =>
  c.status !== "COMPLETED"

export const extractJobIdFromUrl = (url: string | null): number | null => {
  if (!url) return null
  const m = url.match(/\/actions\/runs\/\d+\/job\/(\d+)/)
  if (!m) return null
  const n = Number.parseInt(m[1]!, 10)
  return Number.isSafeInteger(n) ? n : null
}

export type GitHubClientError =
  | GitHubAuthError
  | GitHubRateLimitError
  | GitHubHttpError
  | GitHubGraphQLError
  | GitHubNotFoundError
  | CacheError

export interface GitHubClientShape {
  readonly getTelemetry: Effect.Effect<TelemetrySnapshot>
  readonly getViewer: Effect.Effect<ViewerInfo, GitHubClientError>
  readonly getAuthStatus: Effect.Effect<ViewerAuthStatus, GitHubClientError>
  readonly rawGraphql: (
    query: string,
    variables?: Record<string, unknown>
  ) => Effect.Effect<
    { readonly data: Record<string, unknown>; readonly errors: ReadonlyArray<unknown> },
    GitHubClientError
  >
  readonly getRepoMeta: (
    repo: RepoId,
    cacheTtlSeconds?: number
  ) => Effect.Effect<RepoMetaInfo, GitHubClientError>
  readonly batchGetItems: (
    refs: ReadonlyArray<ResolvedItemRef>,
    options?: BatchGetOptions
  ) => Effect.Effect<ReadonlyArray<BatchItem>, GitHubClientError>
  readonly batchGetSyncTargets: (
    specs: ReadonlyArray<SyncTargetSpec>
  ) => Effect.Effect<ReadonlyArray<SyncTargetState>, GitHubClientError>
  readonly loadMapTree: (
    repo: RepoId,
    mapNumber: number,
    options?: LoadMapOptions
  ) => Effect.Effect<NormalizedIssue, GitHubClientError>
  readonly listIssues: (
    repo: RepoId,
    options?: ListIssuesOptions
  ) => Effect.Effect<ReadonlyArray<NormalizedIssue>, GitHubClientError>
  readonly listPullRequests: (
    repo: RepoId,
    options?: ListPRsOptions
  ) => Effect.Effect<
    { readonly totalCount: number; readonly items: ReadonlyArray<NormalizedPullRequest> },
    GitHubClientError
  >
  readonly getComments: (
    repo: RepoId,
    number: number,
    cacheTtlSeconds?: number
  ) => Effect.Effect<
    {
      readonly kind: "issue" | "pull_request"
      readonly number: number
      readonly title: string
      readonly url: string
      readonly totalCount: number
      readonly comments: ReadonlyArray<CommentItem>
    },
    GitHubClientError
  >
  readonly search: (
    query: string,
    options?: SearchOptions
  ) => Effect.Effect<
    { readonly totalCount: number; readonly items: ReadonlyArray<NormalizedIssue | NormalizedPullRequest> },
    GitHubClientError
  >
  readonly ensureLabels: (
    repo: RepoId,
    labels: ReadonlyArray<{ readonly name: string; readonly color: string; readonly description: string }>
  ) => Effect.Effect<Readonly<Record<string, string>>, GitHubClientError>
  readonly createIssue: (
    repo: RepoId,
    input: CreateIssueInput
  ) => Effect.Effect<CreatedIssueResult, GitHubClientError>
  readonly updateIssue: (
    repo: RepoId,
    issueId: string,
    patch: { readonly title?: string; readonly body?: string }
  ) => Effect.Effect<void, GitHubClientError>
  readonly addComment: (
    repo: RepoId,
    subjectId: string,
    body: string
  ) => Effect.Effect<{ readonly id: string; readonly url: string }, GitHubClientError>
  readonly updateIssueComment: (
    repo: RepoId,
    commentId: string,
    body: string
  ) => Effect.Effect<{ readonly id: string; readonly url: string }, GitHubClientError>
  readonly upsertCommentByMarker: (
    repo: RepoId,
    number: number,
    marker: string | undefined,
    body: string,
    options?: UpsertCommentOptions
  ) => Effect.Effect<UpsertCommentResult, GitHubClientError | SyncConflictError>
  readonly closeIssueSafely: (
    repo: RepoId,
    issue: { readonly id: string; readonly state: "OPEN" | "CLOSED" },
    options?: {
      readonly comment?: string
      readonly stateReason?: "COMPLETED" | "NOT_PLANNED"
    }
  ) => Effect.Effect<{ readonly commented: boolean; readonly closedNow: boolean; readonly commentUrl?: string }, GitHubClientError>
  readonly reopenIssue: (
    repo: RepoId,
    issueId: string,
    comment?: string
  ) => Effect.Effect<{ readonly commented: boolean; readonly commentUrl?: string }, GitHubClientError>
  readonly addLabels: (
    repo: RepoId,
    labelableId: string,
    labelIds: ReadonlyArray<string>
  ) => Effect.Effect<void, GitHubClientError>
  readonly removeLabels: (
    repo: RepoId,
    labelableId: string,
    labelIds: ReadonlyArray<string>
  ) => Effect.Effect<void, GitHubClientError>
  readonly resolveUserIds: (
    logins: ReadonlyArray<string>
  ) => Effect.Effect<Readonly<Record<string, string>>, GitHubClientError>
  readonly addAssignees: (
    repo: RepoId,
    assignableId: string,
    assigneeIds: ReadonlyArray<string>
  ) => Effect.Effect<ReadonlyArray<string>, GitHubClientError>
  readonly removeAssignees: (
    repo: RepoId,
    assignableId: string,
    assigneeIds: ReadonlyArray<string>
  ) => Effect.Effect<void, GitHubClientError>
  readonly addSubIssue: (
    repo: RepoId,
    parentId: string,
    childId: string
  ) => Effect.Effect<void, GitHubClientError>
  readonly removeSubIssue: (
    repo: RepoId,
    parentId: string,
    childId: string
  ) => Effect.Effect<void, GitHubClientError>
  readonly batchAddBlockedBy: (
    repo: RepoId,
    edges: ReadonlyArray<{ readonly issueId: string; readonly blockingIssueId: string }>
  ) => Effect.Effect<void, GitHubClientError>
  readonly removeBlockedBy: (
    repo: RepoId,
    issueId: string,
    blockingIssueId: string
  ) => Effect.Effect<void, GitHubClientError>
  readonly getPRChecks: (
    repo: RepoId,
    prNumber: number,
    cacheTtlSeconds?: number
  ) => Effect.Effect<PRChecksResult, GitHubClientError>
  readonly getBranchChecks: (
    repo: RepoId,
    branchName: string,
    cacheTtlSeconds?: number
  ) => Effect.Effect<{ readonly branch: string; readonly oid: string | null; readonly rollup: ChecksRollup | null }, GitHubClientError>
  readonly getPRFiles: (
    repo: RepoId,
    prNumber: number,
    cacheTtlSeconds?: number
  ) => Effect.Effect<{ readonly number: number; readonly title: string; readonly totalCount: number; readonly truncated: boolean; readonly files: ReadonlyArray<PRFileItem> }, GitHubClientError>
  readonly getPRCommits: (
    repo: RepoId,
    prNumber: number,
    cacheTtlSeconds?: number
  ) => Effect.Effect<{ readonly number: number; readonly title: string; readonly totalCount: number; readonly truncated: boolean; readonly startPosition: number; readonly commits: ReadonlyArray<PRCommitItem> }, GitHubClientError>
  readonly getPRDiff: (
    repo: RepoId,
    prNumber: number,
    cacheTtlSeconds?: number
  ) => Effect.Effect<{ readonly diff: string; readonly source: "monolithic" | "files_fallback"; readonly truncated: boolean }, GitHubClientError>
  readonly getJobDetail: (
    repo: RepoId,
    jobId: number
  ) => Effect.Effect<JobDetail, GitHubClientError>
  readonly getJobLog: (
    repo: RepoId,
    jobId: number
  ) => Effect.Effect<string, GitHubClientError>
  readonly createPullRequest: (
    repo: RepoId,
    input: CreatePullRequestInput
  ) => Effect.Effect<CreatedPRResult, GitHubClientError>
  readonly updatePullRequest: (
    repo: RepoId,
    prId: string,
    patch: { readonly title?: string; readonly body?: string; readonly baseRefName?: string }
  ) => Effect.Effect<void, GitHubClientError>
  readonly setPullRequestDraft: (
    repo: RepoId,
    prId: string,
    draft: boolean
  ) => Effect.Effect<void, GitHubClientError>
  readonly addPullRequestReview: (
    repo: RepoId,
    prId: string,
    input: { readonly event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; readonly body?: string }
  ) => Effect.Effect<{ readonly id: string; readonly state: string; readonly url: string }, GitHubClientError>
  readonly setReviewThreadResolved: (
    repo: RepoId,
    threadId: string,
    resolved: boolean
  ) => Effect.Effect<{ readonly id: string; readonly isResolved: boolean }, GitHubClientError>
}

export class GitHubClient extends Context.Service<GitHubClient, GitHubClientShape>()(
  "better-gh/GitHubClient"
) {}

const GITHUB_GRAPHQL_URL = process.env.BETTER_GH_GRAPHQL_URL ?? "https://api.github.com/graphql"
const GITHUB_REST_URL = process.env.BETTER_GH_REST_URL ?? "https://api.github.com"

interface TelemetryState {
  apiCalls: number
  cacheHits: number
  rateLimitRemaining: number | null
  rateLimitCost: number
  startedAtMs: number
}

interface RawGraphQLResponse {
  readonly data?: Record<string, any> | null
  readonly errors?: ReadonlyArray<{
    readonly message: string
    readonly type?: string
    readonly path?: ReadonlyArray<string | number>
  }>
}

const gqStr = (s: string): string => JSON.stringify(s)

const commentsSelection = (mode: CommentsMode): string => {
  if (mode === "none") return "comments { totalCount }"
  if (mode === "latest") {
    return `comments(last: 5) { totalCount nodes { id author { login } body createdAt updatedAt url } }`
  }
  return `comments(first: 100) { totalCount nodes { id author { login } body createdAt updatedAt url } }`
}

const issueCoreSelection = (includeBody: boolean, commentsMode: CommentsMode): string => `
  id
  databaseId
  number
  title
  state
  stateReason
  url
  author { login }
  ${includeBody ? "body" : ""}
  labels(first: 20) { nodes { name } }
  assignees(first: 10) { nodes { login } }
  createdAt
  updatedAt
  closedAt
  ${commentsSelection(commentsMode)}
  parent { number title state url }
  subIssuesSummary { total completed percentCompleted }
  blockedBy(first: 25) { nodes { number title state url repository { nameWithOwner } } }
  blocking(first: 25) { nodes { number title state url repository { nameWithOwner } } }
`

const prListSelection = (includeBody: boolean): string => `
  id
  databaseId
  number
  title
  state
  isDraft
  url
  author { login }
  ${includeBody ? "body" : ""}
  labels(first: 20) { nodes { name } }
  assignees(first: 10) { nodes { login } }
  headRefName
  baseRefName
  mergeable
  mergeStateStatus
  reviewDecision
  additions
  deletions
  changedFiles
  createdAt
  updatedAt
  mergedAt
  comments { totalCount }
  reviews { totalCount }
  reviewThreads(first: 20) {
    totalCount
    nodes { isResolved }
  }
  reviewRequests(first: 10) {
    totalCount
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } }
  }
  commits(last: 1) {
    nodes {
      commit {
        oid
        statusCheckRollup {
          state
          contexts {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
          }
        }
      }
    }
  }
`

const prCoreSelection = (includeBody: boolean, commentsMode: CommentsMode): string => `
  id
  databaseId
  number
  title
  state
  isDraft
  url
  author { login }
  ${includeBody ? "body" : ""}
  labels(first: 20) { nodes { name } }
  assignees(first: 10) { nodes { login } }
  headRefName
  baseRefName
  mergeable
  mergeStateStatus
  reviewDecision
  additions
  deletions
  changedFiles
  createdAt
  updatedAt
  mergedAt
  ${commentsSelection(commentsMode)}
  reviews(last: 20) {
    totalCount
    nodes { author { login } state body submittedAt }
  }
  reviewRequests(first: 10) {
    totalCount
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } }
  }
  reviewThreads(first: 50) {
    totalCount
    nodes {
      id
      isResolved
      isOutdated
      path
      line
      originalLine
      comments(first: 10) {
        nodes { author { login } body createdAt url }
      }
    }
  }
  closingIssuesReferences(first: 15) {
    nodes { number title state url repository { nameWithOwner } }
  }
  commits(last: 1) {
    nodes {
      commit {
        oid
        statusCheckRollup {
          state
          contexts(first: 100) {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun { name status conclusion detailsUrl }
              ... on StatusContext { context state description targetUrl }
            }
          }
        }
      }
    }
  }
`

const normalizeLinked = (raw: any): LinkedIssueRef => ({
  number: Number(raw.number),
  title: String(raw.title ?? ""),
  state: String(raw.state ?? "OPEN"),
  url: String(raw.url ?? ""),
  ...(raw.repository?.nameWithOwner ? { repo: String(raw.repository.nameWithOwner) } : {})
})

const normalizeComments = (rawComments: any): { readonly count: number; readonly items: ReadonlyArray<CommentItem> } => {
  const count = Number(rawComments?.totalCount ?? 0)
  const nodes: ReadonlyArray<any> = rawComments?.nodes ?? []
  const items: Array<CommentItem> = nodes.filter(Boolean).map((c) => ({
    id: String(c.id ?? ""),
    author: String(c.author?.login ?? "ghost"),
    body: String(c.body ?? ""),
    createdAt: String(c.createdAt ?? ""),
    updatedAt: String(c.updatedAt ?? ""),
    url: String(c.url ?? "")
  }))
  return { count, items }
}

const normalizeIssue = (raw: any, repo: RepoId, subIssues: ReadonlyArray<NormalizedIssue> = []): NormalizedIssue => {
  const { count, items } = normalizeComments(raw.comments)
  return {
    kind: "issue",
    id: String(raw.id),
    databaseId: typeof raw.databaseId === "number" ? raw.databaseId : null,
    repo,
    number: Number(raw.number),
    title: String(raw.title ?? ""),
    state: raw.state === "CLOSED" ? "CLOSED" : "OPEN",
    stateReason: raw.stateReason ? String(raw.stateReason) : null,
    url: String(raw.url ?? ""),
    author: String(raw.author?.login ?? "ghost"),
    body: String(raw.body ?? ""),
    labels: (raw.labels?.nodes ?? []).filter(Boolean).map((l: any) => String(l.name)),
    assignees: (raw.assignees?.nodes ?? []).filter(Boolean).map((a: any) => String(a.login)),
    createdAt: String(raw.createdAt ?? ""),
    updatedAt: String(raw.updatedAt ?? ""),
    closedAt: raw.closedAt ? String(raw.closedAt) : null,
    commentCount: count,
    comments: items,
    parent: raw.parent ? normalizeLinked(raw.parent) : null,
    subIssuesSummary: raw.subIssuesSummary
      ? {
          total: Number(raw.subIssuesSummary.total ?? 0),
          completed: Number(raw.subIssuesSummary.completed ?? 0),
          percentCompleted: Number(raw.subIssuesSummary.percentCompleted ?? 0)
        }
      : null,
    subIssues,
    blockedBy: (raw.blockedBy?.nodes ?? []).filter(Boolean).map(normalizeLinked),
    blocking: (raw.blocking?.nodes ?? []).filter(Boolean).map(normalizeLinked)
  }
}

const parseCheckContextNodes = (nodes: ReadonlyArray<any>): ReadonlyArray<CheckItem> => {
  const checks: Array<CheckItem> = []
  for (const n of nodes) {
    if (!n) continue
    if (n.__typename === "CheckRun") {
      const url = n.detailsUrl ? String(n.detailsUrl) : null
      const wfRun = n.checkSuite?.workflowRun
      checks.push({
        kind: "check_run",
        name: String(n.name ?? ""),
        status: String(n.status ?? ""),
        conclusion: n.conclusion ? String(n.conclusion) : null,
        description: null,
        url,
        jobId: extractJobIdFromUrl(url),
        workflow: wfRun?.workflow?.name ? String(wfRun.workflow.name) : null,
        event: wfRun?.event ? String(wfRun.event) : null,
        runNumber: typeof wfRun?.runNumber === "number" ? wfRun.runNumber : null,
        startedAt: n.startedAt ? String(n.startedAt) : null,
        completedAt: n.completedAt ? String(n.completedAt) : null
      })
    } else if (n.__typename === "StatusContext") {
      const state = String(n.state ?? "").toUpperCase()
      const isPendingStatus = state === "PENDING" || state === "EXPECTED"
      checks.push({
        kind: "status_context",
        name: String(n.context ?? ""),
        status: isPendingStatus ? "PENDING" : "COMPLETED",
        conclusion: isPendingStatus ? null : state,
        description: n.description ? String(n.description) : null,
        url: n.targetUrl ? String(n.targetUrl) : null,
        jobId: null,
        workflow: null,
        event: null,
        runNumber: null,
        startedAt: null,
        completedAt: null
      })
    }
  }
  return checks
}

interface RawStateCount {
  readonly state?: string
  readonly count?: number
}

export const buildChecksRollup = (
  state: string | null,
  checks: ReadonlyArray<CheckItem>,
  totalCount?: number,
  serverCounts?: {
    readonly checkRunCountsByState?: ReadonlyArray<RawStateCount>
    readonly statusContextCountsByState?: ReadonlyArray<RawStateCount>
  }
): ChecksRollup => {
  let passed = 0
  let failed = 0
  let cancelled = 0
  let inProgress = 0
  let queued = 0
  let waiting = 0
  let skipped = 0
  let neutral = 0
  const uniqueNames = new Set<string>()
  const eventSet = new Set<string>()

  for (const c of checks) {
    uniqueNames.add(c.name)
    if (c.event) eventSet.add(c.event)
    const st = c.status.toUpperCase()
    const conc = c.conclusion?.toUpperCase() ?? null
    if (st === "IN_PROGRESS") {
      inProgress++
    } else if (st === "WAITING") {
      waiting++
    } else if (st !== "COMPLETED") {
      queued++
    } else if (isCheckFailed(c)) {
      failed++
    } else if (isCheckCancelled(c)) {
      cancelled++
    } else if (conc === "SKIPPED") {
      skipped++
    } else if (conc === "NEUTRAL") {
      neutral++
    } else {
      passed++
    }
  }

  // If GitHub provided server-aggregated counts (exact across ALL 352+ checks even when
  // contexts.nodes is omitted or truncated at 100!), prefer them over partial node counts!
  const hasServerCounts =
    (Array.isArray(serverCounts?.checkRunCountsByState) && serverCounts.checkRunCountsByState.length > 0) ||
    (Array.isArray(serverCounts?.statusContextCountsByState) &&
      serverCounts.statusContextCountsByState.length > 0)

  if (hasServerCounts) {
    passed = 0
    failed = 0
    cancelled = 0
    inProgress = 0
    queued = 0
    waiting = 0
    skipped = 0
    neutral = 0
    for (const row of serverCounts?.checkRunCountsByState ?? []) {
      const s = String(row?.state ?? "").toUpperCase()
      const n = Number(row?.count ?? 0)
      if (!Number.isFinite(n) || n <= 0) continue
      if (s === "SUCCESS") passed += n
      else if (FAILED_CHECK_CONCLUSIONS.has(s)) failed += n
      else if (s === "CANCELLED") cancelled += n
      else if (s === "IN_PROGRESS") inProgress += n
      else if (s === "WAITING") waiting += n
      else if (s === "QUEUED" || s === "PENDING") queued += n
      else if (s === "SKIPPED") skipped += n
      else if (s === "NEUTRAL") neutral += n
    }
    for (const row of serverCounts?.statusContextCountsByState ?? []) {
      const s = String(row?.state ?? "").toUpperCase()
      const n = Number(row?.count ?? 0)
      if (!Number.isFinite(n) || n <= 0) continue
      if (s === "SUCCESS") passed += n
      else if (s === "FAILURE" || s === "ERROR") failed += n
      else if (s === "PENDING" || s === "EXPECTED") queued += n
    }
  }

  const pending = inProgress + queued + waiting

  // Deterministic ordering: failed -> in_progress -> queued/waiting -> cancelled -> passed/skipped/neutral
  const priority = (c: CheckItem) =>
    isCheckFailed(c)
      ? 0
      : isCheckInProgress(c)
        ? 1
        : isCheckQueued(c)
          ? 2
          : isCheckCancelled(c)
            ? 3
            : c.conclusion === "SUCCESS"
              ? 4
              : 5
  const sorted = [...checks].sort((a, b) => priority(a) - priority(b) || a.name.localeCompare(b.name))
  const totalFromCounts = passed + failed + cancelled + pending + skipped + neutral
  const total =
    typeof totalCount === "number" && totalCount >= Math.max(sorted.length, totalFromCounts)
      ? totalCount
      : Math.max(sorted.length, totalFromCounts)

  return {
    state,
    total,
    fetched: sorted.length,
    truncated: sorted.length > 0 && total > sorted.length,
    passed,
    failed,
    cancelled,
    inProgress,
    queued,
    waiting,
    pending,
    skipped,
    neutral,
    uniqueJobs: uniqueNames.size,
    events: [...eventSet].sort(),
    checks: sorted
  }
}

const normalizeChecks = (rollup: any): ChecksRollup | null => {
  if (!rollup) return null
  const checks = parseCheckContextNodes(rollup.contexts?.nodes ?? [])
  const totalCount =
    typeof rollup.contexts?.totalCount === "number" ? rollup.contexts.totalCount : undefined
  return buildChecksRollup(rollup.state ? String(rollup.state) : null, checks, totalCount, {
    checkRunCountsByState: rollup.contexts?.checkRunCountsByState,
    statusContextCountsByState: rollup.contexts?.statusContextCountsByState
  })
}

const normalizePR = (raw: any, repo: RepoId): NormalizedPullRequest => {
  const { count, items } = normalizeComments(raw.comments)
  const lastCommit = raw.commits?.nodes?.[0]?.commit
  const reviews: Array<ReviewItem> = (raw.reviews?.nodes ?? []).filter(Boolean).map((r: any) => ({
    author: String(r.author?.login ?? "ghost"),
    state: String(r.state ?? ""),
    body: String(r.body ?? ""),
    submittedAt: r.submittedAt ? String(r.submittedAt) : null
  }))
  const reviewThreads: Array<ReviewThreadItem> = (raw.reviewThreads?.nodes ?? [])
    .filter(Boolean)
    .map((th: any) => ({
      id: String(th.id ?? ""),
      isResolved: Boolean(th.isResolved),
      isOutdated: Boolean(th.isOutdated),
      path: String(th.path ?? ""),
      line: typeof th.line === "number" ? th.line : null,
      originalLine: typeof th.originalLine === "number" ? th.originalLine : null,
      comments: (th.comments?.nodes ?? []).filter(Boolean).map((c: any) => ({
        author: String(c.author?.login ?? "ghost"),
        body: String(c.body ?? ""),
        createdAt: String(c.createdAt ?? ""),
        url: String(c.url ?? "")
      }))
    }))

  const reviewRequests: Array<string> = (raw.reviewRequests?.nodes ?? [])
    .filter(Boolean)
    .map((rr: any) => {
      const rev = rr.requestedReviewer
      if (!rev) return ""
      if (rev.login) return `@${rev.login}`
      if (rev.name) return `team:${rev.name}`
      return ""
    })
    .filter((s: string) => s.length > 0)

  const reviewCount =
    typeof raw.reviews?.totalCount === "number" ? raw.reviews.totalCount : reviews.length
  const totalThreadCount =
    typeof raw.reviewThreads?.totalCount === "number"
      ? raw.reviewThreads.totalCount
      : reviewThreads.length
  const unresolvedThreadCount = reviewThreads.filter((t) => !t.isResolved).length

  const state: "OPEN" | "CLOSED" | "MERGED" =
    raw.state === "MERGED" ? "MERGED" : raw.state === "CLOSED" ? "CLOSED" : "OPEN"

  return {
    kind: "pull_request",
    id: String(raw.id),
    databaseId: typeof raw.databaseId === "number" ? raw.databaseId : null,
    repo,
    number: Number(raw.number),
    title: String(raw.title ?? ""),
    state,
    isDraft: Boolean(raw.isDraft),
    url: String(raw.url ?? ""),
    author: String(raw.author?.login ?? "ghost"),
    body: String(raw.body ?? ""),
    labels: (raw.labels?.nodes ?? []).filter(Boolean).map((l: any) => String(l.name)),
    assignees: (raw.assignees?.nodes ?? []).filter(Boolean).map((a: any) => String(a.login)),
    headRefName: String(raw.headRefName ?? ""),
    baseRefName: String(raw.baseRefName ?? ""),
    headOid: lastCommit?.oid ? String(lastCommit.oid) : null,
    mergeable: raw.mergeable ? String(raw.mergeable) : null,
    mergeStateStatus: raw.mergeStateStatus ? String(raw.mergeStateStatus) : null,
    reviewDecision: raw.reviewDecision ? String(raw.reviewDecision) : null,
    reviewCount,
    reviewRequests,
    totalThreadCount,
    unresolvedThreadCount,
    additions: Number(raw.additions ?? 0),
    deletions: Number(raw.deletions ?? 0),
    changedFiles: Number(raw.changedFiles ?? 0),
    createdAt: String(raw.createdAt ?? ""),
    updatedAt: String(raw.updatedAt ?? ""),
    mergedAt: raw.mergedAt ? String(raw.mergedAt) : null,
    commentCount: count,
    comments: items,
    reviews,
    reviewThreads,
    checks: normalizeChecks(lastCommit?.statusCheckRollup),
    closingIssues: (raw.closingIssuesReferences?.nodes ?? []).filter(Boolean).map(normalizeLinked)
  }
}

const isRetryableError = (err: GitHubClientError): boolean => {
  if (err._tag === "GitHubHttpError") return err.retryable
  if (err._tag === "GitHubRateLimitError") {
    return err.retryAfterSeconds === undefined || err.retryAfterSeconds <= 15
  }
  return false
}

const retryWithRateLimitBackoff = <A>(
  eff: Effect.Effect<A, GitHubClientError>
): Effect.Effect<A, GitHubClientError> =>
  Effect.gen(function* () {
    let attemptNum = 0
    while (true) {
      const res = yield* eff.pipe(Effect.result)
      if (Result.isSuccess(res)) return res.success
      const err = res.failure
      attemptNum++
      if (attemptNum > 3 || !isRetryableError(err)) {
        return yield* Effect.fail(err)
      }
      let waitMs: number
      if (
        err._tag === "GitHubRateLimitError" &&
        typeof err.retryAfterSeconds === "number" &&
        err.retryAfterSeconds > 0
      ) {
        // Respect GitHub's secondary rate-limit Retry-After header cleanly!
        waitMs = err.retryAfterSeconds * 1000 + 150
      } else {
        const base = 250 * Math.pow(2, attemptNum - 1)
        waitMs = Math.round(base * (0.75 + Math.random() * 0.5))
      }
      yield* Effect.sleep(Duration.millis(waitMs))
    }
  })

export const GitHubClientLive: Layer.Layer<
  GitHubClient,
  never,
  HttpClient.HttpClient | AuthService | CacheStore
> = Layer.effect(
  GitHubClient,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const auth = yield* AuthService
    const cache = yield* CacheStore

    const telemetryRef = yield* Ref.make<TelemetryState>({
      apiCalls: 0,
      cacheHits: 0,
      rateLimitRemaining: null,
      rateLimitCost: 0,
      startedAtMs: Date.now()
    })

    const viewerCacheRef = yield* Ref.make<ViewerInfo | undefined>(undefined)

    const graphql = <T = Record<string, any>>(
      query: string,
      variables?: Record<string, unknown>,
      options?: { readonly allowPartialNotFound?: boolean }
    ): Effect.Effect<{ readonly data: T; readonly errors: ReadonlyArray<any> }, GitHubClientError> => {
      const attempt = Effect.gen(function* () {
        const token = yield* auth.getToken
        yield* Ref.update(telemetryRef, (s) => ({ ...s, apiCalls: s.apiCalls + 1 }))

        const req = HttpClientRequest.post(GITHUB_GRAPHQL_URL).pipe(
          HttpClientRequest.setHeaders({
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "bgh/0.4.0",
            "GraphQL-Features": "sub_issues,issue_types"
          }),
          HttpClientRequest.bodyJsonUnsafe(
            variables ? { query, variables } : { query }
          )
        )

        const res = yield* http.execute(req).pipe(
          Effect.mapError((err) =>
            new GitHubHttpError({
              message: `Network error calling GitHub GraphQL: ${String(err)}`,
              status: 0,
              endpoint: GITHUB_GRAPHQL_URL,
              retryable: true,
              body: undefined
            })
          )
        )

        const status = res.status
        const rawText = yield* res.text.pipe(
          Effect.mapError((err) =>
            new GitHubHttpError({
              message: `Failed reading GitHub response body: ${String(err)}`,
              status,
              endpoint: GITHUB_GRAPHQL_URL,
              retryable: true,
              body: undefined
            })
          )
        )

        const remainingHeader = res.headers["x-ratelimit-remaining"]
        const resetHeader = res.headers["x-ratelimit-reset"]
        const retryAfterHeader = res.headers["retry-after"]
        const remaining =
          remainingHeader !== undefined ? Number.parseInt(remainingHeader, 10) : undefined
        const retryAfter =
          retryAfterHeader !== undefined ? Number.parseInt(retryAfterHeader, 10) : undefined
        const resetAt =
          resetHeader !== undefined && Number.isFinite(Number(resetHeader))
            ? new Date(Number(resetHeader) * 1000).toISOString()
            : undefined

        if (remaining !== undefined && Number.isFinite(remaining)) {
          yield* Ref.update(telemetryRef, (s) => ({ ...s, rateLimitRemaining: remaining }))
        }

        if (status === 401) {
          return yield* new GitHubAuthError({
            message: "GitHub token rejected (HTTP 401 Unauthorized).",
            hint: "Re-authenticate with `gh auth login` or verify GH_TOKEN / GITHUB_TOKEN."
          })
        }

        if (
          status === 429 ||
          (status === 403 &&
            (remaining === 0 ||
              /rate limit|secondary rate/i.test(rawText) ||
              retryAfter !== undefined))
        ) {
          return yield* new GitHubRateLimitError({
            message: `GitHub API rate limit exceeded (HTTP ${status}).`,
            status,
            retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : undefined,
            resetAt,
            remaining: Number.isFinite(remaining) ? remaining : undefined
          })
        }

        if (status >= 500) {
          return yield* new GitHubHttpError({
            message: `GitHub GraphQL transient server error (HTTP ${status}).`,
            status,
            endpoint: GITHUB_GRAPHQL_URL,
            retryable: true,
            body: rawText.slice(0, 500)
          })
        }

        if (status < 200 || status >= 300) {
          return yield* new GitHubHttpError({
            message: `GitHub GraphQL HTTP ${status}: ${rawText.slice(0, 300)}`,
            status,
            endpoint: GITHUB_GRAPHQL_URL,
            retryable: false,
            body: rawText.slice(0, 500)
          })
        }

        let parsed: RawGraphQLResponse
        try {
          parsed = JSON.parse(rawText) as RawGraphQLResponse
        } catch {
          return yield* new GitHubHttpError({
            message: "GitHub GraphQL returned invalid JSON.",
            status,
            endpoint: GITHUB_GRAPHQL_URL,
            retryable: true,
            body: rawText.slice(0, 300)
          })
        }

        const rl = parsed.data?.rateLimit
        if (rl) {
          yield* Ref.update(telemetryRef, (s) => ({
            ...s,
            rateLimitRemaining: typeof rl.remaining === "number" ? rl.remaining : s.rateLimitRemaining,
            rateLimitCost: s.rateLimitCost + (typeof rl.cost === "number" ? rl.cost : 0)
          }))
        }

        const errors = parsed.errors ?? []
        if (errors.length > 0) {
          const fatalErrors = options?.allowPartialNotFound
            ? errors.filter((e) => e.type !== "NOT_FOUND")
            : errors

          if (fatalErrors.length > 0) {
            const isRateLimited = fatalErrors.some((e) => e.type === "RATE_LIMITED")
            if (isRateLimited) {
              return yield* new GitHubRateLimitError({
                message: fatalErrors.map((e) => e.message).join("; "),
                status: 403,
                retryAfterSeconds: undefined,
                resetAt,
                remaining: 0
              })
            }
            return yield* new GitHubGraphQLError({
              message: fatalErrors.map((e) => e.message).join("; "),
              errors: fatalErrors,
              hint: fatalErrors.some((e) => /NOT_FOUND|Could not resolve/i.test(e.message))
                ? "Verify the repository owner/name and issue/PR number exist and your token has access."
                : undefined
            })
          }
        }

        return { data: (parsed.data ?? {}) as T, errors }
      })

      return retryWithRateLimitBackoff(attempt)
    }

    const restText = (
      urlPath: string,
      accept = "application/vnd.github+json"
    ): Effect.Effect<string, GitHubClientError> => {
      const fullUrl = urlPath.startsWith("http") ? urlPath : `${GITHUB_REST_URL}${urlPath}`
      const attempt = Effect.gen(function* () {
        const token = yield* auth.getToken
        yield* Ref.update(telemetryRef, (s) => ({ ...s, apiCalls: s.apiCalls + 1 }))

        const req = HttpClientRequest.get(fullUrl).pipe(
          HttpClientRequest.setHeaders({
            Authorization: `Bearer ${token}`,
            Accept: accept,
            "User-Agent": "bgh/0.4.0"
          })
        )

        const res = yield* http.execute(req).pipe(
          Effect.mapError((err) =>
            new GitHubHttpError({
              message: `Network error calling GitHub REST ${fullUrl}: ${String(err)}`,
              status: 0,
              endpoint: fullUrl,
              retryable: true,
              body: undefined
            })
          )
        )

        const remainingHeader = res.headers["x-ratelimit-remaining"]
        const retryAfterHeader = res.headers["retry-after"]
        const resetHeader = res.headers["x-ratelimit-reset"]
        const remaining =
          remainingHeader !== undefined ? Number.parseInt(remainingHeader, 10) : undefined
        const retryAfter =
          retryAfterHeader !== undefined ? Number.parseInt(retryAfterHeader, 10) : undefined
        const resetAt =
          resetHeader !== undefined && Number.isFinite(Number(resetHeader))
            ? new Date(Number(resetHeader) * 1000).toISOString()
            : undefined

        if (remaining !== undefined && Number.isFinite(remaining)) {
          yield* Ref.update(telemetryRef, (s) => ({ ...s, rateLimitRemaining: remaining }))
        }

        // Handle 302 redirect (e.g. GitHub Actions job logs -> Azure Blob SAS URL) WITHOUT forwarding Bearer token!
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers["location"]
          if (location) {
            const redirectReq = HttpClientRequest.get(location).pipe(
              HttpClientRequest.setHeaders({ "User-Agent": "bgh/0.4.0" })
            )
            const redirectRes = yield* http.execute(redirectReq).pipe(
              Effect.mapError((err) =>
                new GitHubHttpError({
                  message: `Network error following redirect for ${fullUrl}: ${String(err)}`,
                  status: 0,
                  endpoint: location,
                  retryable: true,
                  body: undefined
                })
              )
            )
            if (redirectRes.status >= 200 && redirectRes.status < 300) {
              return yield* redirectRes.text.pipe(
                Effect.mapError((err) =>
                  new GitHubHttpError({
                    message: `Failed reading redirected response: ${String(err)}`,
                    status: redirectRes.status,
                    endpoint: location,
                    retryable: true,
                    body: undefined
                  })
                )
              )
            }
            return yield* new GitHubHttpError({
              message: `Redirect target returned HTTP ${redirectRes.status}.`,
              status: redirectRes.status,
              endpoint: location,
              retryable: redirectRes.status >= 500,
              body: undefined
            })
          }
        }

        const rawText = yield* res.text.pipe(
          Effect.mapError((err) =>
            new GitHubHttpError({
              message: `Failed reading GitHub REST response: ${String(err)}`,
              status: res.status,
              endpoint: fullUrl,
              retryable: true,
              body: undefined
            })
          )
        )

        if (res.status === 401) {
          return yield* new GitHubAuthError({
            message: "GitHub token rejected (HTTP 401 Unauthorized).",
            hint: "Re-authenticate with `gh auth login` or check GH_TOKEN."
          })
        }
        if (res.status === 404) {
          return yield* new GitHubNotFoundError({
            resource: fullUrl,
            hint: "Resource not found (or job log has expired / not yet available)."
          })
        }
        if (
          res.status === 429 ||
          (res.status === 403 &&
            (remaining === 0 || /rate limit|secondary rate/i.test(rawText) || retryAfter !== undefined))
        ) {
          return yield* new GitHubRateLimitError({
            message: `GitHub REST rate limit exceeded (HTTP ${res.status}).`,
            status: res.status,
            retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : undefined,
            resetAt,
            remaining: Number.isFinite(remaining) ? remaining : 0
          })
        }
        if (res.status >= 500) {
          return yield* new GitHubHttpError({
            message: `GitHub REST transient HTTP ${res.status}`,
            status: res.status,
            endpoint: fullUrl,
            retryable: true,
            body: rawText.slice(0, 300)
          })
        }
        if (res.status < 200 || res.status >= 300) {
          return yield* new GitHubHttpError({
            message: `GitHub REST HTTP ${res.status}: ${rawText.slice(0, 300)}`,
            status: res.status,
            endpoint: fullUrl,
            retryable: false,
            body: rawText.slice(0, 300)
          })
        }
        return rawText
      })
      return retryWithRateLimitBackoff(attempt)
    }

    const withReadCache = <A>(
      cacheKey: string,
      repoScope: string,
      ttlSeconds: number | undefined,
      compute: Effect.Effect<A, GitHubClientError>
    ): Effect.Effect<A, GitHubClientError> =>
      Effect.gen(function* () {
        const ttl = ttlSeconds ?? 0
        if (ttl > 0) {
          const hit = yield* cache.get<A>(cacheKey, ttl)
          if (hit) {
            yield* Ref.update(telemetryRef, (s) => ({ ...s, cacheHits: s.cacheHits + 1 }))
            return hit.value
          }
        }
        const value = yield* compute
        // Always populate cache on live reads so subsequent --cache zooms are instant
        yield* cache.set(cacheKey, repoScope, value).pipe(Effect.catch(() => Effect.void))
        return value
      })

    const getTelemetry: Effect.Effect<TelemetrySnapshot> = Effect.gen(function* () {
      const s = yield* Ref.get(telemetryRef)
      return {
        apiCalls: s.apiCalls,
        cacheHits: s.cacheHits,
        durationMs: Math.max(0, Date.now() - s.startedAtMs),
        rateLimitRemaining: s.rateLimitRemaining,
        rateLimitCost: s.rateLimitCost
      }
    })

    const getViewer: Effect.Effect<ViewerInfo, GitHubClientError> = Effect.gen(function* () {
      const cached = yield* Ref.get(viewerCacheRef)
      if (cached) return cached
      const { data } = yield* graphql<{ viewer: { id: string; login: string } }>(`
        query {
          viewer { id login }
          rateLimit { remaining cost resetAt }
        }
      `)
      const info: ViewerInfo = { id: data.viewer.id, login: data.viewer.login }
      yield* Ref.set(viewerCacheRef, info)
      return info
    })

    const getAuthStatus: Effect.Effect<ViewerAuthStatus, GitHubClientError> = Effect.gen(
      function* () {
        const { data } = yield* graphql<{
          viewer: { id: string; login: string }
          rateLimit?: { remaining?: number; limit?: number; cost?: number; resetAt?: string }
        }>(`
          query {
            viewer { id login }
            rateLimit { remaining limit cost resetAt }
          }
        `)
        const info: ViewerInfo = { id: data.viewer.id, login: data.viewer.login }
        yield* Ref.set(viewerCacheRef, info)
        const rl = data.rateLimit
        return {
          id: info.id,
          login: info.login,
          rateLimit: rl
            ? {
                remaining: typeof rl.remaining === "number" ? rl.remaining : 0,
                limit: typeof rl.limit === "number" ? rl.limit : 5000,
                resetAt: String(rl.resetAt ?? "")
              }
            : null
        }
      }
    )

    const rawGraphql = (
      query: string,
      variables?: Record<string, unknown>
    ): Effect.Effect<
      { readonly data: Record<string, unknown>; readonly errors: ReadonlyArray<unknown> },
      GitHubClientError
    > => graphql<Record<string, unknown>>(query, variables)

    const getRepoMeta = (
      repo: RepoId,
      cacheTtlSeconds = 300
    ): Effect.Effect<RepoMetaInfo, GitHubClientError> => {
      const slug = formatRepo(repo)
      return withReadCache(
        `repoMeta:${slug.toLowerCase()}`,
        slug,
        cacheTtlSeconds,
        Effect.gen(function* () {
          const { data } = yield* graphql<{ repository: any }>(
            `
            query($owner: String!, $name: String!) {
              repository(owner: $owner, name: $name) {
                id
                nameWithOwner
                defaultBranchRef { name }
                labels(first: 100) {
                  nodes { id name }
                }
              }
              rateLimit { remaining cost resetAt }
            }
          `,
            { owner: repo.owner, name: repo.name }
          )
          if (!data.repository) {
            return yield* new GitHubNotFoundError({
              resource: slug,
              hint: "Verify the repository exists and your token has read access."
            })
          }
          const labels: Record<string, string> = {}
          for (const node of data.repository.labels?.nodes ?? []) {
            if (node?.name && node?.id) {
              labels[String(node.name).toLowerCase()] = String(node.id)
            }
          }
          return {
            id: String(data.repository.id),
            nameWithOwner: String(data.repository.nameWithOwner),
            defaultBranch: String(data.repository.defaultBranchRef?.name ?? "main"),
            labels
          }
        })
      )
    }

    const batchGetItems = (
      refs: ReadonlyArray<ResolvedItemRef>,
      options?: BatchGetOptions
    ): Effect.Effect<ReadonlyArray<BatchItem>, GitHubClientError> =>
      Effect.gen(function* () {
        if (refs.length === 0) return []
        const includeBodies = options?.includeBodies ?? true
        const commentsMode: CommentsMode = options?.comments ?? "all"
        const ttl = options?.cacheTtlSeconds ?? 0

        // Check per-ref cache first if ttl > 0
        const resultsByIndex = new Map<number, BatchItem>()
        const misses: Array<{ readonly index: number; readonly ref: ResolvedItemRef }> = []

        for (let i = 0; i < refs.length; i++) {
          const ref = refs[i]!
          const key = `item:${formatRepo(ref.repo).toLowerCase()}#${ref.number}:b${includeBodies ? 1 : 0}:c${commentsMode}`
          if (ttl > 0) {
            const hit = yield* cache.get<BatchItem>(key, ttl)
            if (hit) {
              yield* Ref.update(telemetryRef, (s) => ({ ...s, cacheHits: s.cacheHits + 1 }))
              resultsByIndex.set(i, hit.value)
              continue
            }
          }
          misses.push({ index: i, ref })
        }

        if (misses.length > 0) {
          // Chunk misses into batches of 25 across repos (even multiple repos fit in ONE query!)
          const CHUNK_SIZE = 25
          for (let start = 0; start < misses.length; start += CHUNK_SIZE) {
            const chunk = misses.slice(start, start + CHUNK_SIZE)
            const byRepo = new Map<
              string,
              { readonly repo: RepoId; readonly entries: Array<{ readonly index: number; readonly ref: ResolvedItemRef }> }
            >()

            for (const entry of chunk) {
              const slug = formatRepo(entry.ref.repo)
              const bucket = byRepo.get(slug) ?? { repo: entry.ref.repo, entries: [] }
              bucket.entries.push(entry)
              byRepo.set(slug, bucket)
            }

            const repoBuckets = [...byRepo.values()]
            const repoFragments = repoBuckets.map((bucket, rIdx) => {
              const itemFragments = bucket.entries
                .map(
                  (e, iIdx) => `
                  i${iIdx}: issueOrPullRequest(number: ${e.ref.number}) {
                    __typename
                    ... on Issue { ${issueCoreSelection(includeBodies, commentsMode)} }
                    ... on PullRequest { ${prCoreSelection(includeBodies, commentsMode)} }
                  }`
                )
                .join("\n")
              return `r${rIdx}: repository(owner: ${gqStr(bucket.repo.owner)}, name: ${gqStr(bucket.repo.name)}) {\n${itemFragments}\n}`
            })

            const query = `query {\n${repoFragments.join("\n")}\nrateLimit { remaining cost resetAt }\n}`
            const { data } = yield* graphql<Record<string, any>>(query, undefined, {
              allowPartialNotFound: true
            })

            for (let rIdx = 0; rIdx < repoBuckets.length; rIdx++) {
              const bucket = repoBuckets[rIdx]!
              const repoData = data[`r${rIdx}`]
              const repoSlug = formatRepo(bucket.repo)
              for (let iIdx = 0; iIdx < bucket.entries.length; iIdx++) {
                const entry = bucket.entries[iIdx]!
                const rawItem = repoData?.[`i${iIdx}`]
                let item: BatchItem
                if (!rawItem) {
                  item = {
                    kind: "not_found",
                    repo: bucket.repo,
                    number: entry.ref.number,
                    reason: `Issue or PR #${entry.ref.number} not found in ${repoSlug}.`
                  }
                } else if (rawItem.__typename === "PullRequest") {
                  item = normalizePR(rawItem, bucket.repo)
                } else {
                  item = normalizeIssue(rawItem, bucket.repo)
                }
                resultsByIndex.set(entry.index, item)
                const cacheKey = `item:${repoSlug.toLowerCase()}#${entry.ref.number}:b${includeBodies ? 1 : 0}:c${commentsMode}`
                yield* cache.set(cacheKey, repoSlug, item).pipe(Effect.catch(() => Effect.void))
              }
            }
          }
        }

        return refs.map((_, idx) => resultsByIndex.get(idx)!)
      })

    const fetchSyncCommentsTail = (
      repo: RepoId,
      number: number,
      initialCursor: string
    ): Effect.Effect<ReadonlyArray<SyncCommentNode>, GitHubClientError> =>
      Effect.gen(function* () {
        const extra: Array<SyncCommentNode> = []
        let cursor: string | null = initialCursor
        let pages = 0
        while (cursor && pages < 20) {
          pages++
          const afterArg: string = cursor
          const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
            `
            query($owner: String!, $name: String!, $num: Int!, $after: String!) {
              repository(owner: $owner, name: $name) {
                issueOrPullRequest(number: $num) {
                  ... on Issue {
                    comments(first: 100, after: $after) {
                      pageInfo { hasNextPage endCursor }
                      nodes { id body url }
                    }
                  }
                  ... on PullRequest {
                    comments(first: 100, after: $after) {
                      pageInfo { hasNextPage endCursor }
                      nodes { id body url }
                    }
                  }
                }
              }
              rateLimit { remaining cost resetAt }
            }
          `,
            { owner: repo.owner, name: repo.name, num: number, after: afterArg }
          )
          const conn = res.data.repository?.issueOrPullRequest?.comments
          for (const c of conn?.nodes ?? []) {
            if (!c) continue
            extra.push({
              id: String(c.id ?? ""),
              body: String(c.body ?? ""),
              url: String(c.url ?? "")
            })
          }
          cursor = conn?.pageInfo?.hasNextPage && conn?.pageInfo?.endCursor
            ? String(conn.pageInfo.endCursor)
            : null
        }
        return extra
      })

    const batchGetSyncTargets = (
      specs: ReadonlyArray<SyncTargetSpec>
    ): Effect.Effect<ReadonlyArray<SyncTargetState>, GitHubClientError> =>
      Effect.gen(function* () {
        if (specs.length === 0) return []
        const resultsByIndex = new Map<number, SyncTargetState>()
        const CHUNK_SIZE = 25

        for (let start = 0; start < specs.length; start += CHUNK_SIZE) {
          const chunk = specs.slice(start, start + CHUNK_SIZE).map((spec, offset) => ({
            index: start + offset,
            spec
          }))

          const byRepo = new Map<
            string,
            { readonly repo: RepoId; readonly entries: Array<{ readonly index: number; readonly spec: SyncTargetSpec }> }
          >()
          for (const entry of chunk) {
            const slug = formatRepo(entry.spec.repo)
            const bucket = byRepo.get(slug) ?? { repo: entry.spec.repo, entries: [] }
            bucket.entries.push(entry)
            byRepo.set(slug, bucket)
          }

          const repoBuckets = [...byRepo.values()]
          const repoFragments = repoBuckets.map((bucket, rIdx) => {
            const itemFragments = bucket.entries
              .map((e, iIdx) => {
                const bodyField = e.spec.needBody ? "body" : ""
                const commentsField = e.spec.needComments
                  ? `comments(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { id body url } }`
                  : ""
                const inner = `id number url ${bodyField} ${commentsField}`
                return `
                  i${iIdx}: issueOrPullRequest(number: ${e.spec.number}) {
                    __typename
                    ... on Issue { ${inner} }
                    ... on PullRequest { ${inner} }
                  }`
              })
              .join("\n")
            return `r${rIdx}: repository(owner: ${gqStr(bucket.repo.owner)}, name: ${gqStr(bucket.repo.name)}) {\n${itemFragments}\n}`
          })

          const query = `query {\n${repoFragments.join("\n")}\nrateLimit { remaining cost resetAt }\n}`
          const { data } = yield* graphql<Record<string, any>>(query, undefined, {
            allowPartialNotFound: true
          })

          for (let rIdx = 0; rIdx < repoBuckets.length; rIdx++) {
            const bucket = repoBuckets[rIdx]!
            const repoData = data[`r${rIdx}`]
            const repoSlug = formatRepo(bucket.repo)
            for (let iIdx = 0; iIdx < bucket.entries.length; iIdx++) {
              const entry = bucket.entries[iIdx]!
              const rawItem = repoData?.[`i${iIdx}`]
              if (!rawItem) {
                resultsByIndex.set(entry.index, {
                  kind: "not_found",
                  repo: bucket.repo,
                  number: entry.spec.number,
                  reason: `Issue or PR #${entry.spec.number} not found in ${repoSlug}.`
                })
                continue
              }

              const comments: Array<SyncCommentNode> = []
              if (entry.spec.needComments && rawItem.comments) {
                for (const c of rawItem.comments.nodes ?? []) {
                  if (!c) continue
                  comments.push({
                    id: String(c.id ?? ""),
                    body: String(c.body ?? ""),
                    url: String(c.url ?? "")
                  })
                }
                if (rawItem.comments.pageInfo?.hasNextPage && rawItem.comments.pageInfo?.endCursor) {
                  const tail = yield* fetchSyncCommentsTail(
                    bucket.repo,
                    entry.spec.number,
                    String(rawItem.comments.pageInfo.endCursor)
                  )
                  comments.push(...tail)
                }
              }

              resultsByIndex.set(entry.index, {
                kind: rawItem.__typename === "PullRequest" ? "pull_request" : "issue",
                repo: bucket.repo,
                number: Number(rawItem.number ?? entry.spec.number),
                id: String(rawItem.id ?? ""),
                url: String(rawItem.url ?? ""),
                body: String(rawItem.body ?? ""),
                comments
              })
            }
          }
        }

        return specs.map((_, idx) => resultsByIndex.get(idx)!)
      })

    const fetchSubIssuesPage = (
      repo: RepoId,
      issueNumber: number,
      afterCursor: string,
      includeChildBodies: boolean,
      commentsMode: CommentsMode
    ): Effect.Effect<{ readonly nodes: ReadonlyArray<NormalizedIssue>; readonly nextCursor: string | null }, GitHubClientError> =>
      Effect.gen(function* () {
        const { data } = yield* graphql<{ repository: any }>(
          `
          query($owner: String!, $name: String!, $num: Int!, $after: String!) {
            repository(owner: $owner, name: $name) {
              issue(number: $num) {
                subIssues(first: 50, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  nodes { ${issueCoreSelection(includeChildBodies, commentsMode)} }
                }
              }
            }
            rateLimit { remaining cost resetAt }
          }
        `,
          { owner: repo.owner, name: repo.name, num: issueNumber, after: afterCursor }
        )
        const conn = data.repository?.issue?.subIssues
        const nodes = (conn?.nodes ?? []).filter(Boolean).map((n: any) => normalizeIssue(n, repo))
        const nextCursor = conn?.pageInfo?.hasNextPage ? String(conn.pageInfo.endCursor) : null
        return { nodes, nextCursor }
      })

    const hydrateChildrenBatch = (
      repo: RepoId,
      parents: ReadonlyArray<NormalizedIssue>,
      remainingDepth: number,
      includeChildBodies: boolean,
      commentsMode: CommentsMode
    ): Effect.Effect<ReadonlyArray<NormalizedIssue>, GitHubClientError> =>
      Effect.gen(function* () {
        if (remainingDepth <= 0) return parents
        const needHydrate = parents.filter((p) => (p.subIssuesSummary?.total ?? 0) > 0)
        if (needHydrate.length === 0) return parents

        // Fetch ALL sub-maps' children in ONE batched aliased GraphQL query!
        const childrenByParent = new Map<number, ReadonlyArray<NormalizedIssue>>()
        const CHUNK = 15
        for (let start = 0; start < needHydrate.length; start += CHUNK) {
          const chunk = needHydrate.slice(start, start + CHUNK)
          const fields = chunk
            .map(
              (p, idx) => `
              p${idx}: issue(number: ${p.number}) {
                subIssues(first: 50) {
                  pageInfo { hasNextPage endCursor }
                  nodes { ${issueCoreSelection(includeChildBodies, commentsMode)} }
                }
              }`
            )
            .join("\n")

          const query = `
            query {
              repository(owner: ${gqStr(repo.owner)}, name: ${gqStr(repo.name)}) {
                ${fields}
              }
              rateLimit { remaining cost resetAt }
            }
          `
          const { data } = yield* graphql<{ repository: Record<string, any> }>(query)

          for (let idx = 0; idx < chunk.length; idx++) {
            const parent = chunk[idx]!
            const conn = data.repository?.[`p${idx}`]?.subIssues
            const collected: Array<NormalizedIssue> = (conn?.nodes ?? [])
              .filter(Boolean)
              .map((n: any) => normalizeIssue(n, repo))
            let cursor: string | null = conn?.pageInfo?.hasNextPage
              ? String(conn.pageInfo.endCursor)
              : null
            while (cursor) {
              const page = yield* fetchSubIssuesPage(
                repo,
                parent.number,
                cursor,
                includeChildBodies,
                commentsMode
              )
              collected.push(...page.nodes)
              cursor = page.nextCursor
            }
            const hydrated = yield* hydrateChildrenBatch(
              repo,
              collected,
              remainingDepth - 1,
              includeChildBodies,
              commentsMode
            )
            childrenByParent.set(parent.number, hydrated)
          }
        }

        return parents.map((p) => {
          const kids = childrenByParent.get(p.number)
          return kids ? { ...p, subIssues: kids } : p
        })
      })

    const loadMapTree = (
      repo: RepoId,
      mapNumber: number,
      options?: LoadMapOptions
    ): Effect.Effect<NormalizedIssue, GitHubClientError> => {
      const depth = Math.max(1, options?.depth ?? 1)
      const includeChildBodies = options?.includeChildBodies ?? true
      const commentsMode: CommentsMode = options?.comments ?? "none"
      const slug = formatRepo(repo)
      const cacheKey = `map:${slug.toLowerCase()}#${mapNumber}:d${depth}:b${includeChildBodies ? 1 : 0}:c${commentsMode}`

      return withReadCache(
        cacheKey,
        slug,
        options?.cacheTtlSeconds,
        Effect.gen(function* () {
          const { data } = yield* graphql<{ repository: any }>(
            `
            query($owner: String!, $name: String!, $num: Int!) {
              repository(owner: $owner, name: $name) {
                issue(number: $num) {
                  ${issueCoreSelection(true, commentsMode)}
                  subIssues(first: 50) {
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      ${issueCoreSelection(includeChildBodies, commentsMode)}
                    }
                  }
                }
              }
              rateLimit { remaining cost resetAt }
            }
          `,
            { owner: repo.owner, name: repo.name, num: mapNumber }
          )

          const rawMap = data.repository?.issue
          if (!rawMap) {
            return yield* new GitHubNotFoundError({
              resource: `${slug}#${mapNumber}`,
              hint: "Check that the map issue number exists in the target repository."
            })
          }

          const conn = rawMap.subIssues
          const children: Array<NormalizedIssue> = (conn?.nodes ?? [])
            .filter(Boolean)
            .map((n: any) => normalizeIssue(n, repo))

          let cursor: string | null = conn?.pageInfo?.hasNextPage
            ? String(conn.pageInfo.endCursor)
            : null
          while (cursor) {
            const page = yield* fetchSubIssuesPage(
              repo,
              mapNumber,
              cursor,
              includeChildBodies,
              commentsMode
            )
            children.push(...page.nodes)
            cursor = page.nextCursor
          }

          const hydratedChildren =
            depth > 1
              ? yield* hydrateChildrenBatch(
                  repo,
                  children,
                  depth - 1,
                  includeChildBodies,
                  commentsMode
                )
              : children

          const rootIssue = normalizeIssue(rawMap, repo, hydratedChildren)

          // Opportunistically seed per-item cache entries so subsequent `better-gh get --cache`
          // zooms into child tickets hit SQLite with 0 API calls!
          const seedTree = (node: NormalizedIssue): Effect.Effect<void, never> =>
            Effect.gen(function* () {
              const itemKey = `item:${slug.toLowerCase()}#${node.number}:b${includeChildBodies || node.number === mapNumber ? 1 : 0}:c${commentsMode}`
              yield* cache.set(itemKey, slug, node).pipe(Effect.catch(() => Effect.void))
              for (const child of node.subIssues) {
                yield* seedTree(child)
              }
            })
          yield* seedTree(rootIssue)

          return rootIssue
        })
      )
    }

    const listIssues = (
      repo: RepoId,
      options?: ListIssuesOptions
    ): Effect.Effect<ReadonlyArray<NormalizedIssue>, GitHubClientError> => {
      const slug = formatRepo(repo)
      const limit = Math.min(500, Math.max(1, options?.limit ?? 30))
      const marker = options?.marker && options.marker.length > 0 ? options.marker : undefined
      const includeBodies = Boolean(options?.includeBodies) || Boolean(marker)
      const states =
        options?.state === "closed"
          ? ["CLOSED"]
          : options?.state === "all"
            ? ["OPEN", "CLOSED"]
            : ["OPEN"]
      const labels = options?.labels && options.labels.length > 0 ? options.labels : undefined
      const cacheKey = `listIssues:v2:${slug.toLowerCase()}:${states.join(",")}:${(labels ?? []).join(",")}:${options?.assignee ?? ""}:${limit}:b${includeBodies ? 1 : 0}:m${marker ?? ""}`

      return withReadCache(
        cacheKey,
        slug,
        options?.cacheTtlSeconds,
        Effect.gen(function* () {
          const filterBy: Record<string, unknown> = {}
          if (options?.assignee) filterBy.assignee = options.assignee

          const maxScan = 500
          let cursor: string | null = null
          let hasNext = true
          let scanned = 0
          let pages = 0
          const collected: Array<NormalizedIssue> = []

          while (hasNext && collected.length < limit && scanned < maxScan && pages < 10) {
            pages++
            const pageSize = marker
              ? Math.min(100, maxScan - scanned)
              : Math.min(100, limit - collected.length)
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $first: Int!, $after: String, $states: [IssueState!], $labels: [String!], $filterBy: IssueFilters) {
                repository(owner: $owner, name: $name) {
                  issues(first: $first, after: $after, states: $states, labels: $labels, filterBy: $filterBy, orderBy: { field: UPDATED_AT, direction: DESC }) {
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      ${issueCoreSelection(includeBodies, "none")}
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              {
                owner: repo.owner,
                name: repo.name,
                first: pageSize,
                after: afterArg,
                states,
                labels: labels ?? null,
                filterBy: Object.keys(filterBy).length > 0 ? filterBy : null
              }
            )
            if (!res.data.repository) {
              return yield* new GitHubNotFoundError({
                resource: slug,
                hint: "Verify repository owner/name."
              })
            }
            const conn = res.data.repository.issues
            const nodes: ReadonlyArray<any> = (conn?.nodes ?? []).filter(Boolean)
            for (const n of nodes) {
              scanned++
              const issue = normalizeIssue(n, repo)
              if (!marker || issue.body.includes(marker)) {
                collected.push(issue)
              }
            }
            hasNext = Boolean(conn?.pageInfo?.hasNextPage)
            cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
            if (nodes.length === 0) break
          }

          return collected.slice(0, limit)
        })
      )
    }

    const listPullRequests = (
      repo: RepoId,
      options?: ListPRsOptions
    ): Effect.Effect<
      { readonly totalCount: number; readonly items: ReadonlyArray<NormalizedPullRequest> },
      GitHubClientError
    > => {
      const slug = formatRepo(repo)
      const limit = Math.min(500, Math.max(1, options?.limit ?? 20))
      const includeBodies = options?.includeBodies ?? false
      const states =
        options?.state === "closed"
          ? ["CLOSED"]
          : options?.state === "merged"
            ? ["MERGED"]
            : options?.state === "all"
              ? ["OPEN", "CLOSED", "MERGED"]
              : ["OPEN"]
      const labels = options?.labels && options.labels.length > 0 ? options.labels : undefined
      const useSearchFilter = Boolean(
        options?.author || (options?.draftFilter && options.draftFilter !== "all")
      )
      const cacheKey = `listPRs:v3:${slug.toLowerCase()}:${states.join(",")}:${options?.base ?? ""}:${options?.head ?? ""}:${(labels ?? []).join(",")}:${options?.author ?? ""}:${options?.draftFilter ?? "all"}:${limit}:b${includeBodies ? 1 : 0}`

      return withReadCache(
        cacheKey,
        slug,
        options?.cacheTtlSeconds,
        Effect.gen(function* () {
          // Server-side GitHub Search fast path for --draft/--draft-state/--author filters!
          // Avoids scanning 150-2,000+ PRs client-side and returns an accurate filtered totalCount.
          if (useSearchFilter) {
            const qParts: Array<string> = [`repo:${slug}`, "is:pr", "sort:updated-desc"]
            if (options?.state === "closed") qParts.push("is:closed", "is:unmerged")
            else if (options?.state === "merged") qParts.push("is:merged")
            else if (options?.state !== "all") qParts.push("is:open")

            if (options?.draftFilter === "draft") qParts.push("draft:true")
            else if (options?.draftFilter === "ready") qParts.push("draft:false")

            if (options?.author) qParts.push(`author:${options.author.replace(/^@/, "")}`)
            if (options?.base) qParts.push(`base:${options.base}`)
            if (options?.head) qParts.push(`head:${options.head}`)
            for (const lbl of labels ?? []) {
              const escaped = lbl.replace(/"/g, '\\"')
              qParts.push(/[\s"]/.test(lbl) ? `label:"${escaped}"` : `label:${escaped}`)
            }
            const qStr = qParts.join(" ")

            let cursor: string | null = null
            let hasNext = true
            let totalCount = 0
            const collected: Array<NormalizedPullRequest> = []
            let pages = 0

            while (hasNext && collected.length < limit && pages < 12) {
              pages++
              const pageSize = Math.min(50, limit - collected.length)
              const afterArg: string | null = cursor
              const res: { readonly data: { search: any } } = yield* graphql<{ search: any }>(
                `
                query($q: String!, $first: Int!, $after: String) {
                  search(query: $q, type: ISSUE, first: $first, after: $after) {
                    issueCount
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      __typename
                      ... on PullRequest {
                        ${prListSelection(includeBodies)}
                      }
                    }
                  }
                  rateLimit { remaining cost resetAt }
                }
              `,
                { q: qStr, first: pageSize, after: afterArg }
              )
              const conn = res.data.search
              totalCount = Number(conn?.issueCount ?? totalCount)
              for (const n of conn?.nodes ?? []) {
                if (n && n.__typename === "PullRequest") {
                  collected.push(normalizePR(n, repo))
                }
              }
              hasNext = Boolean(conn?.pageInfo?.hasNextPage)
              cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
            }

            return { totalCount, items: collected.slice(0, limit) }
          }

          let cursor: string | null = null
          let hasNext = true
          let totalCount = 0
          const collected: Array<NormalizedPullRequest> = []
          let pages = 0

          while (hasNext && collected.length < limit && pages < 12) {
            pages++
            const pageSize = Math.min(50, limit - collected.length)
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $first: Int!, $after: String, $states: [PullRequestState!], $baseRefName: String, $headRefName: String, $labels: [String!]) {
                repository(owner: $owner, name: $name) {
                  pullRequests(first: $first, after: $after, states: $states, baseRefName: $baseRefName, headRefName: $headRefName, labels: $labels, orderBy: { field: UPDATED_AT, direction: DESC }) {
                    totalCount
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      ${prListSelection(includeBodies)}
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              {
                owner: repo.owner,
                name: repo.name,
                first: pageSize,
                after: afterArg,
                states,
                baseRefName: options?.base ?? null,
                headRefName: options?.head ?? null,
                labels: labels ?? null
              }
            )
            if (!res.data.repository) {
              return yield* new GitHubNotFoundError({
                resource: slug,
                hint: "Verify repository owner/name."
              })
            }
            const conn = res.data.repository.pullRequests
            totalCount = Number(conn?.totalCount ?? 0)
            const batch: Array<NormalizedPullRequest> = (conn?.nodes ?? [])
              .filter(Boolean)
              .map((n: any) => normalizePR(n, repo))

            collected.push(...batch)
            hasNext = Boolean(conn?.pageInfo?.hasNextPage)
            cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
          }

          return { totalCount, items: collected.slice(0, limit) }
        })
      )
    }

    const search = (
      queryStr: string,
      options?: SearchOptions
    ): Effect.Effect<
      { readonly totalCount: number; readonly items: ReadonlyArray<NormalizedIssue | NormalizedPullRequest> },
      GitHubClientError
    > => {
      const limit = Math.min(500, Math.max(1, options?.limit ?? 20))
      const includeBodies = options?.includeBodies ?? false
      const cacheKey = `search:v2:${queryStr}:${limit}:b${includeBodies ? 1 : 0}`

      return withReadCache(
        cacheKey,
        "__search__",
        options?.cacheTtlSeconds,
        Effect.gen(function* () {
          let cursor: string | null = null
          let hasNext = true
          let totalCount = 0
          const items: Array<NormalizedIssue | NormalizedPullRequest> = []
          let pages = 0

          while (hasNext && items.length < limit && pages < 12) {
            pages++
            const pageSize = Math.min(50, limit - items.length)
            const afterArg: string | null = cursor
            const res: { readonly data: { search: any } } = yield* graphql<{ search: any }>(
              `
              query($q: String!, $first: Int!, $after: String) {
                search(query: $q, type: ISSUE, first: $first, after: $after) {
                  issueCount
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    __typename
                    ... on Issue {
                      repository { owner { login } name }
                      ${issueCoreSelection(includeBodies, "none")}
                    }
                    ... on PullRequest {
                      repository { owner { login } name }
                      ${prListSelection(includeBodies)}
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              { q: queryStr, first: pageSize, after: afterArg }
            )
            const conn = res.data.search
            totalCount = Number(conn?.issueCount ?? totalCount)
            for (const n of conn?.nodes ?? []) {
              if (!n || !n.repository) continue
              const r: RepoId = {
                owner: String(n.repository.owner?.login ?? ""),
                name: String(n.repository.name ?? "")
              }
              if (n.__typename === "PullRequest") {
                items.push(normalizePR(n, r))
              } else if (n.__typename === "Issue") {
                items.push(normalizeIssue(n, r))
              }
            }
            hasNext = Boolean(conn?.pageInfo?.hasNextPage)
            cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
          }

          return {
            totalCount,
            items: items.slice(0, limit)
          }
        })
      )
    }

    const getComments = (
      repo: RepoId,
      number: number,
      cacheTtlSeconds?: number
    ) => {
      const slug = formatRepo(repo)
      return withReadCache(
        `comments:${slug.toLowerCase()}#${number}`,
        slug,
        cacheTtlSeconds,
        Effect.gen(function* () {
          let cursor: string | null = null
          let hasNext = true
          let kind: "issue" | "pull_request" = "issue"
          let title = ""
          let url = ""
          let totalCount = 0
          const comments: Array<CommentItem> = []
          let pages = 0

          while (hasNext && pages < 20) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $num: Int!, $after: String) {
                repository(owner: $owner, name: $name) {
                  issueOrPullRequest(number: $num) {
                    __typename
                    ... on Issue {
                      title url
                      comments(first: 100, after: $after) {
                        totalCount
                        pageInfo { hasNextPage endCursor }
                        nodes { id author { login } body createdAt updatedAt url }
                      }
                    }
                    ... on PullRequest {
                      title url
                      comments(first: 100, after: $after) {
                        totalCount
                        pageInfo { hasNextPage endCursor }
                        nodes { id author { login } body createdAt updatedAt url }
                      }
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              { owner: repo.owner, name: repo.name, num: number, after: afterArg }
            )

            const item = res.data.repository?.issueOrPullRequest
            if (!item) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${number}`,
                hint: "Verify the issue or PR number exists."
              })
            }
            kind = item.__typename === "PullRequest" ? "pull_request" : "issue"
            title = String(item.title ?? "")
            url = String(item.url ?? "")
            const conn = item.comments
            totalCount = Number(conn?.totalCount ?? 0)
            for (const c of conn?.nodes ?? []) {
              if (!c) continue
              comments.push({
                id: String(c.id ?? ""),
                author: String(c.author?.login ?? "ghost"),
                body: String(c.body ?? ""),
                createdAt: String(c.createdAt ?? ""),
                updatedAt: String(c.updatedAt ?? ""),
                url: String(c.url ?? "")
              })
            }
            hasNext = Boolean(conn?.pageInfo?.hasNextPage)
            cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
          }

          return { kind, number, title, url, totalCount, comments }
        })
      )
    }

    const ensureLabels = (
      repo: RepoId,
      labels: ReadonlyArray<{ readonly name: string; readonly color: string; readonly description: string }>
    ): Effect.Effect<Readonly<Record<string, string>>, GitHubClientError> =>
      Effect.gen(function* () {
        const meta = yield* getRepoMeta(repo, 0)
        const map: Record<string, string> = { ...meta.labels }
        const missing = labels.filter((l) => !map[l.name.toLowerCase()])

        if (missing.length > 0) {
          yield* Effect.forEach(
            missing,
            (lbl) =>
              Effect.gen(function* () {
                const { data } = yield* graphql<{ createLabel: { label: { id: string; name: string } } }>(
                  `
                  mutation($input: CreateLabelInput!) {
                    createLabel(input: $input) {
                      label { id name }
                    }
                  }
                `,
                  {
                    input: {
                      repositoryId: meta.id,
                      name: lbl.name,
                      color: lbl.color,
                      description: lbl.description
                    }
                  }
                )
                const created = data.createLabel?.label
                if (created) {
                  map[created.name.toLowerCase()] = created.id
                }
              }),
            { concurrency: 4 }
          )
          yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        }

        return map
      })

    const createIssue = (
      repo: RepoId,
      input: CreateIssueInput
    ): Effect.Effect<CreatedIssueResult, GitHubClientError> =>
      Effect.gen(function* () {
        const meta = yield* getRepoMeta(repo, 60)
        const labelIds: Array<string> = []
        for (const name of input.labelNames ?? []) {
          const id = meta.labels[name.toLowerCase()]
          if (id) labelIds.push(id)
        }

        const mutationInput: Record<string, unknown> = {
          repositoryId: meta.id,
          title: input.title,
          body: input.body
        }
        if (labelIds.length > 0) mutationInput.labelIds = labelIds
        if (input.assigneeIds && input.assigneeIds.length > 0) {
          mutationInput.assigneeIds = input.assigneeIds
        }
        if (input.parentIssueId) mutationInput.parentIssueId = input.parentIssueId

        const { data } = yield* graphql<{ createIssue: { issue: CreatedIssueResult } }>(
          `
          mutation($input: CreateIssueInput!) {
            createIssue(input: $input) {
              issue { id number title url }
            }
          }
        `,
          { input: mutationInput }
        )

        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return data.createIssue.issue
      })

    const updateIssue = (
      repo: RepoId,
      issueId: string,
      patch: { readonly title?: string; readonly body?: string }
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        const input: Record<string, unknown> = { id: issueId }
        if (patch.title !== undefined) input.title = patch.title
        if (patch.body !== undefined) input.body = patch.body
        yield* graphql(
          `
          mutation($input: UpdateIssueInput!) {
            updateIssue(input: $input) {
              issue { id }
            }
          }
        `,
          { input }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const addComment = (
      repo: RepoId,
      subjectId: string,
      body: string
    ): Effect.Effect<{ readonly id: string; readonly url: string }, GitHubClientError> =>
      Effect.gen(function* () {
        const { data } = yield* graphql<{
          addComment: { commentEdge: { node: { id: string; url: string } } }
        }>(
          `
          mutation($input: AddCommentInput!) {
            addComment(input: $input) {
              commentEdge { node { id url } }
            }
          }
        `,
          { input: { subjectId, body } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return data.addComment.commentEdge.node
      })

    const closeIssueSafely = (
      repo: RepoId,
      issue: { readonly id: string; readonly state: "OPEN" | "CLOSED" },
      options?: { readonly comment?: string; readonly stateReason?: "COMPLETED" | "NOT_PLANNED" }
    ) =>
      Effect.gen(function* () {
        let commented = false
        let commentUrl: string | undefined

        // Always post the comment FIRST (fixes `gh issue close --comment` dropping comments on closed issues!)
        if (options?.comment && options.comment.trim().length > 0) {
          const posted = yield* addComment(repo, issue.id, options.comment)
          commented = true
          commentUrl = posted.url
        }

        let closedNow = false
        if (issue.state !== "CLOSED") {
          const input: Record<string, unknown> = { issueId: issue.id }
          if (options?.stateReason) input.stateReason = options.stateReason
          yield* graphql(
            `
            mutation($input: CloseIssueInput!) {
              closeIssue(input: $input) {
                issue { id state }
              }
            }
          `,
            { input }
          )
          closedNow = true
          yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        }

        return { commented, closedNow, commentUrl }
      })

    const addAssignees = (
      repo: RepoId,
      assignableId: string,
      assigneeIds: ReadonlyArray<string>
    ): Effect.Effect<ReadonlyArray<string>, GitHubClientError> =>
      Effect.gen(function* () {
        const { data } = yield* graphql<{
          addAssigneesToAssignable?: {
            assignable?: {
              assignees?: { nodes?: ReadonlyArray<{ login?: string } | null> }
            }
          }
        }>(
          `
          mutation($input: AddAssigneesToAssignableInput!) {
            addAssigneesToAssignable(input: $input) {
              assignable {
                ... on Issue {
                  assignees(first: 20) { nodes { login } }
                }
                ... on PullRequest {
                  assignees(first: 20) { nodes { login } }
                }
              }
            }
          }
        `,
          { input: { assignableId, assigneeIds } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return (data.addAssigneesToAssignable?.assignable?.assignees?.nodes ?? [])
          .filter((n): n is { login: string } => Boolean(n?.login))
          .map((n) => String(n.login))
      })

    const removeAssignees = (
      repo: RepoId,
      assignableId: string,
      assigneeIds: ReadonlyArray<string>
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        yield* graphql(
          `
          mutation($input: RemoveAssigneesFromAssignableInput!) {
            removeAssigneesFromAssignable(input: $input) {
              clientMutationId
            }
          }
        `,
          { input: { assignableId, assigneeIds } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const addSubIssue = (
      repo: RepoId,
      parentId: string,
      childId: string
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        yield* graphql(
          `
          mutation($input: AddSubIssueInput!) {
            addSubIssue(input: $input) {
              issue { id }
              subIssue { id }
            }
          }
        `,
          { input: { issueId: parentId, subIssueId: childId } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const removeSubIssue = (
      repo: RepoId,
      parentId: string,
      childId: string
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        yield* graphql(
          `
          mutation($input: RemoveSubIssueInput!) {
            removeSubIssue(input: $input) {
              issue { id }
            }
          }
        `,
          { input: { issueId: parentId, subIssueId: childId } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const batchAddBlockedBy = (
      repo: RepoId,
      edges: ReadonlyArray<{ readonly issueId: string; readonly blockingIssueId: string }>
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        if (edges.length === 0) return
        const CHUNK = 20
        for (let start = 0; start < edges.length; start += CHUNK) {
          const chunk = edges.slice(start, start + CHUNK)
          const mutations = chunk
            .map(
              (e, idx) =>
                `e${idx}: addBlockedBy(input: { issueId: ${gqStr(e.issueId)}, blockingIssueId: ${gqStr(e.blockingIssueId)} }) { issue { id } }`
            )
            .join("\n")
          yield* graphql(`mutation {\n${mutations}\n}`)
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const removeBlockedBy = (
      repo: RepoId,
      issueId: string,
      blockingIssueId: string
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        yield* graphql(
          `
          mutation($input: RemoveBlockedByInput!) {
            removeBlockedBy(input: $input) {
              issue { id }
            }
          }
        `,
          { input: { issueId, blockingIssueId } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const updateIssueComment = (
      repo: RepoId,
      commentId: string,
      body: string
    ): Effect.Effect<{ readonly id: string; readonly url: string }, GitHubClientError> =>
      Effect.gen(function* () {
        const { data } = yield* graphql<{ updateIssueComment: { issueComment: { id: string; url: string } } }>(
          `
          mutation($input: UpdateIssueCommentInput!) {
            updateIssueComment(input: $input) {
              issueComment { id url }
            }
          }
        `,
          { input: { id: commentId, body } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return data.updateIssueComment.issueComment
      })

    const upsertCommentByMarker = (
      repo: RepoId,
      number: number,
      marker: string | undefined,
      body: string,
      options?: UpsertCommentOptions
    ): Effect.Effect<UpsertCommentResult, GitHubClientError | SyncConflictError> =>
      Effect.gen(function* () {
        const [item] = yield* batchGetItems([{ repo, number, hintKind: "unknown" }], {
          includeBodies: false,
          comments: "all",
          cacheTtlSeconds: 0
        })
        if (!item || item.kind === "not_found") {
          return yield* new GitHubNotFoundError({
            resource: `${formatRepo(repo)}#${number}`,
            hint: "Verify the issue/PR number exists."
          })
        }

        // If the item has more than 100 comments, fetch all paginated comments so we never miss a marker!
        let allComments: ReadonlyArray<{ readonly id: string; readonly body: string; readonly url: string }> =
          item.comments
        if (item.commentCount > item.comments.length) {
          const full = yield* getComments(repo, number, 0)
          allComments = full.comments
        }

        const finalBody = marker && !body.includes(marker) ? `${marker}\n${body}` : body

        if (options?.commentId) {
          const pinned = allComments.find((c) => c.id === options.commentId)
          if (!pinned) {
            return yield* new GitHubNotFoundError({
              resource: `${formatRepo(repo)}#${number} comment ${options.commentId}`,
              hint: "Verify --comment-id belongs to this issue/PR, or omit --comment-id to match by --marker."
            })
          }
          if (
            options.ifChanged &&
            normalizeMarkdownForCompare(pinned.body) === normalizeMarkdownForCompare(finalBody)
          ) {
            return {
              id: pinned.id,
              url: pinned.url,
              updated: false,
              unchanged: true,
              action: "unchanged" as const
            }
          }
          const updated = yield* updateIssueComment(repo, pinned.id, finalBody)
          return { ...updated, updated: true, unchanged: false, action: "updated" as const }
        }

        const matches = marker ? allComments.filter((c) => c.body.includes(marker)) : []
        if (options?.strictMarker && matches.length > 1) {
          return yield* new SyncConflictError({
            code: "AMBIGUOUS_MARKER",
            message: `Found ${matches.length} comments matching marker "${marker}" on ${formatRepo(repo)}#${number}: ${matches.map((m) => m.id).join(", ")}.`,
            hint: "Pass --comment-id <IC_...> to pin a specific comment, or remove duplicate marker comments.",
            details: {
              repo: formatRepo(repo),
              number,
              marker,
              matchingCommentIds: matches.map((m) => m.id)
            }
          })
        }

        const existing = matches.length > 0 ? matches[matches.length - 1] : undefined
        if (existing) {
          if (
            options?.ifChanged &&
            normalizeMarkdownForCompare(existing.body) === normalizeMarkdownForCompare(finalBody)
          ) {
            return {
              id: existing.id,
              url: existing.url,
              updated: false,
              unchanged: true,
              action: "unchanged" as const
            }
          }
          const updated = yield* updateIssueComment(repo, existing.id, finalBody)
          return { ...updated, updated: true, unchanged: false, action: "updated" as const }
        }

        const created = yield* addComment(repo, item.id, finalBody)
        return { ...created, updated: false, unchanged: false, action: "created" as const }
      })

    const reopenIssue = (
      repo: RepoId,
      issueId: string,
      comment?: string
    ): Effect.Effect<{ readonly commented: boolean; readonly commentUrl?: string }, GitHubClientError> =>
      Effect.gen(function* () {
        let commented = false
        let commentUrl: string | undefined
        if (comment && comment.trim().length > 0) {
          const posted = yield* addComment(repo, issueId, comment)
          commented = true
          commentUrl = posted.url
        }
        yield* graphql(
          `
          mutation($input: ReopenIssueInput!) {
            reopenIssue(input: $input) {
              issue { id state }
            }
          }
        `,
          { input: { issueId } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return { commented, commentUrl }
      })

    const addLabels = (
      repo: RepoId,
      labelableId: string,
      labelIds: ReadonlyArray<string>
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        if (labelIds.length === 0) return
        yield* graphql(
          `
          mutation($input: AddLabelsToLabelableInput!) {
            addLabelsToLabelable(input: $input) { clientMutationId }
          }
        `,
          { input: { labelableId, labelIds } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const removeLabels = (
      repo: RepoId,
      labelableId: string,
      labelIds: ReadonlyArray<string>
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        if (labelIds.length === 0) return
        yield* graphql(
          `
          mutation($input: RemoveLabelsFromLabelableInput!) {
            removeLabelsFromLabelable(input: $input) { clientMutationId }
          }
        `,
          { input: { labelableId, labelIds } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const resolveUserIds = (
      logins: ReadonlyArray<string>
    ): Effect.Effect<Readonly<Record<string, string>>, GitHubClientError> =>
      Effect.gen(function* () {
        const result: Record<string, string> = {}
        const external: Array<string> = []
        for (const raw of logins) {
          const clean = raw.trim().replace(/^@/, "")
          if (!clean) continue
          if (clean.toLowerCase() === "me") {
            const v = yield* getViewer
            result[clean.toLowerCase()] = v.id
            result[v.login.toLowerCase()] = v.id
          } else {
            external.push(clean)
          }
        }
        if (external.length > 0) {
          const unique = [...new Set(external)]
          const fields = unique
            .map((login, idx) => `u${idx}: user(login: ${gqStr(login)}) { id login }`)
            .join("\n")
          const { data } = yield* graphql<Record<string, any>>(
            `query {\n${fields}\nrateLimit { remaining cost resetAt }\n}`,
            undefined,
            { allowPartialNotFound: true }
          )
          for (let i = 0; i < unique.length; i++) {
            const u = data[`u${i}`]
            if (u?.id && u?.login) {
              result[String(u.login).toLowerCase()] = String(u.id)
              result[unique[i]!.toLowerCase()] = String(u.id)
            }
          }
        }
        return result
      })

    const getPRChecks = (
      repo: RepoId,
      prNumber: number,
      cacheTtlSeconds?: number
    ): Effect.Effect<PRChecksResult, GitHubClientError> => {
      const slug = formatRepo(repo)
      const cacheKey = `prChecks:${slug.toLowerCase()}#${prNumber}`
      return withReadCache(
        cacheKey,
        slug,
        cacheTtlSeconds,
        Effect.gen(function* () {
          let cursor: string | null = null
          let hasNext = true
          let title = ""
          let url = ""
          let headOid: string | null = null
          let rollupState: string | null = null
          let totalCount: number | undefined
          let serverCounts:
            | {
                readonly checkRunCountsByState?: ReadonlyArray<RawStateCount>
                readonly statusContextCountsByState?: ReadonlyArray<RawStateCount>
              }
            | undefined
          const allChecks: Array<CheckItem> = []
          let pages = 0

          while (hasNext && pages < 10) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $num: Int!, $after: String) {
                repository(owner: $owner, name: $name) {
                  pullRequest(number: $num) {
                    number
                    title
                    url
                    commits(last: 1) {
                      nodes {
                        commit {
                          oid
                          statusCheckRollup {
                            state
                            contexts(first: 100, after: $after) {
                              totalCount
                              checkRunCountsByState { state count }
                              statusContextCountsByState { state count }
                              pageInfo { hasNextPage endCursor }
                              nodes {
                                __typename
                                ... on CheckRun {
                                  name status conclusion detailsUrl startedAt completedAt
                                  checkSuite {
                                    workflowRun {
                                      event
                                      runNumber
                                      workflow { name }
                                    }
                                  }
                                }
                                ... on StatusContext { context state description targetUrl }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              { owner: repo.owner, name: repo.name, num: prNumber, after: afterArg }
            )

            const pr = res.data.repository?.pullRequest
            if (!pr) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${prNumber}`,
                hint: "Verify the pull request number exists."
              })
            }
            title = String(pr.title ?? "")
            url = String(pr.url ?? "")
            const commit = pr.commits?.nodes?.[0]?.commit
            headOid = commit?.oid ? String(commit.oid) : null
            const rollup = commit?.statusCheckRollup
            if (!rollup) {
              return { number: prNumber, title, url, headOid, rollup: null }
            }
            rollupState = rollup.state ? String(rollup.state) : null
            const ctx = rollup.contexts
            if (typeof ctx?.totalCount === "number") totalCount = ctx.totalCount
            if (ctx?.checkRunCountsByState || ctx?.statusContextCountsByState) {
              serverCounts = {
                checkRunCountsByState: ctx.checkRunCountsByState,
                statusContextCountsByState: ctx.statusContextCountsByState
              }
            }
            allChecks.push(...parseCheckContextNodes(ctx?.nodes ?? []))
            hasNext = Boolean(ctx?.pageInfo?.hasNextPage)
            cursor = ctx?.pageInfo?.endCursor ? String(ctx.pageInfo.endCursor) : null
          }

          return {
            number: prNumber,
            title,
            url,
            headOid,
            rollup: buildChecksRollup(rollupState, allChecks, totalCount, serverCounts)
          }
        })
      )
    }

    const getBranchChecks = (
      repo: RepoId,
      branchName: string,
      cacheTtlSeconds?: number
    ): Effect.Effect<
      { readonly branch: string; readonly oid: string | null; readonly rollup: ChecksRollup | null },
      GitHubClientError
    > => {
      const slug = formatRepo(repo)
      return withReadCache(
        `branchChecks:v1:${slug.toLowerCase()}:${branchName}`,
        slug,
        cacheTtlSeconds,
        Effect.gen(function* () {
          let cursor: string | null = null
          let hasNext = true
          let oid: string | null = null
          let rollupState: string | null = null
          let totalCount: number | undefined
          let serverCounts:
            | {
                readonly checkRunCountsByState?: ReadonlyArray<RawStateCount>
                readonly statusContextCountsByState?: ReadonlyArray<RawStateCount>
              }
            | undefined
          const allChecks: Array<CheckItem> = []
          let pages = 0

          while (hasNext && pages < 5) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $ref: String!, $after: String) {
                repository(owner: $owner, name: $name) {
                  ref(qualifiedName: $ref) {
                    target {
                      ... on Commit {
                        oid
                        statusCheckRollup {
                          state
                          contexts(first: 100, after: $after) {
                            totalCount
                            checkRunCountsByState { state count }
                            statusContextCountsByState { state count }
                            pageInfo { hasNextPage endCursor }
                            nodes {
                              __typename
                              ... on CheckRun {
                                name status conclusion detailsUrl startedAt completedAt
                                checkSuite { workflowRun { event runNumber workflow { name } } }
                              }
                              ... on StatusContext { context state description targetUrl }
                            }
                          }
                        }
                      }
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              { owner: repo.owner, name: repo.name, ref: `refs/heads/${branchName}`, after: afterArg }
            )
            const target = res.data.repository?.ref?.target
            if (!target) {
              return { branch: branchName, oid: null, rollup: null }
            }
            oid = target.oid ? String(target.oid) : null
            const rollup = target.statusCheckRollup
            if (!rollup) {
              return { branch: branchName, oid, rollup: null }
            }
            rollupState = rollup.state ? String(rollup.state) : null
            const ctx = rollup.contexts
            if (typeof ctx?.totalCount === "number") totalCount = ctx.totalCount
            if (ctx?.checkRunCountsByState || ctx?.statusContextCountsByState) {
              serverCounts = {
                checkRunCountsByState: ctx.checkRunCountsByState,
                statusContextCountsByState: ctx.statusContextCountsByState
              }
            }
            allChecks.push(...parseCheckContextNodes(ctx?.nodes ?? []))
            hasNext = Boolean(ctx?.pageInfo?.hasNextPage)
            cursor = ctx?.pageInfo?.endCursor ? String(ctx.pageInfo.endCursor) : null
          }

          return {
            branch: branchName,
            oid,
            rollup: buildChecksRollup(rollupState, allChecks, totalCount, serverCounts)
          }
        })
      )
    }

    const getPRFiles = (
      repo: RepoId,
      prNumber: number,
      cacheTtlSeconds?: number
    ): Effect.Effect<{ readonly number: number; readonly title: string; readonly totalCount: number; readonly truncated: boolean; readonly files: ReadonlyArray<PRFileItem> }, GitHubClientError> => {
      const slug = formatRepo(repo)
      return withReadCache(
        `prFiles:v2:${slug.toLowerCase()}#${prNumber}`,
        slug,
        cacheTtlSeconds,
        Effect.gen(function* () {
          let cursor: string | null = null
          let hasNext = true
          let title = ""
          let totalCount = 0
          const files: Array<PRFileItem> = []
          let pages = 0

          while (hasNext && pages < 30) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $num: Int!, $after: String) {
                repository(owner: $owner, name: $name) {
                  pullRequest(number: $num) {
                    title
                    files(first: 100, after: $after) {
                      totalCount
                      pageInfo { hasNextPage endCursor }
                      nodes { path additions deletions changeType }
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              { owner: repo.owner, name: repo.name, num: prNumber, after: afterArg }
            )
            const pr = res.data.repository?.pullRequest
            if (!pr) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${prNumber}`,
                hint: "Verify the pull request number exists."
              })
            }
            title = String(pr.title ?? "")
            const conn = pr.files
            totalCount = Number(conn?.totalCount ?? 0)
            for (const f of conn?.nodes ?? []) {
              if (!f) continue
              files.push({
                path: String(f.path ?? ""),
                additions: Number(f.additions ?? 0),
                deletions: Number(f.deletions ?? 0),
                changeType: String(f.changeType ?? "MODIFIED")
              })
            }
            hasNext = Boolean(conn?.pageInfo?.hasNextPage)
            cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
          }

          return { number: prNumber, title, totalCount, truncated: files.length < totalCount, files }
        })
      )
    }

    const getPRCommits = (
      repo: RepoId,
      prNumber: number,
      cacheTtlSeconds?: number
    ): Effect.Effect<{ readonly number: number; readonly title: string; readonly totalCount: number; readonly truncated: boolean; readonly startPosition: number; readonly commits: ReadonlyArray<PRCommitItem> }, GitHubClientError> => {
      const slug = formatRepo(repo)
      return withReadCache(
        `prCommits:v2:${slug.toLowerCase()}#${prNumber}`,
        slug,
        cacheTtlSeconds,
        Effect.gen(function* () {
          let cursor: string | null = null
          let hasNext = true
          let title = ""
          let totalCount = 0
          const commits: Array<PRCommitItem> = []
          let pages = 0

          while (hasNext && pages < 10) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: { repository: any } } = yield* graphql<{ repository: any }>(
              `
              query($owner: String!, $name: String!, $num: Int!, $after: String) {
                repository(owner: $owner, name: $name) {
                  pullRequest(number: $num) {
                    title
                    commits(first: 100, after: $after) {
                      totalCount
                      pageInfo { hasNextPage endCursor }
                      nodes {
                        commit {
                          oid
                          abbreviatedOid
                          message
                          authoredDate
                          committedDate
                          author { name user { login } }
                          statusCheckRollup { state }
                        }
                      }
                    }
                  }
                }
                rateLimit { remaining cost resetAt }
              }
            `,
              { owner: repo.owner, name: repo.name, num: prNumber, after: afterArg }
            )
            const pr = res.data.repository?.pullRequest
            if (!pr) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${prNumber}`,
                hint: "Verify the pull request number exists."
              })
            }
            title = String(pr.title ?? "")
            const conn = pr.commits
            totalCount = Number(conn?.totalCount ?? 0)
            for (const n of conn?.nodes ?? []) {
              const c = n?.commit
              if (!c) continue
              const fullMsg = String(c.message ?? "").replace(/\r\n/g, "\n")
              const nl = fullMsg.indexOf("\n")
              const subject = (nl === -1 ? fullMsg : fullMsg.slice(0, nl)).trim()
              const body = nl === -1 ? "" : fullMsg.slice(nl + 1).trim()
              commits.push({
                oid: String(c.oid ?? ""),
                abbreviatedOid: String(c.abbreviatedOid ?? String(c.oid ?? "").slice(0, 7)),
                subject,
                messageHeadline: subject,
                body,
                authoredDate: String(c.authoredDate ?? ""),
                committedDate: String(c.committedDate ?? c.authoredDate ?? ""),
                author: String(c.author?.user?.login ?? c.author?.name ?? "unknown"),
                checksState: c.statusCheckRollup?.state ? String(c.statusCheckRollup.state) : null
              })
            }
            hasNext = Boolean(conn?.pageInfo?.hasNextPage)
            cursor = conn?.pageInfo?.endCursor ? String(conn.pageInfo.endCursor) : null
          }

          const truncated = commits.length < totalCount
          // GitHub GraphQL pullRequest.commits returns the LAST 250 commits when totalCount > 250!
          const startPosition = truncated ? Math.max(1, totalCount - commits.length + 1) : 1
          return { number: prNumber, title, totalCount, truncated, startPosition, commits }
        })
      )
    }

    const fetchPRFilesRestPatches = (
      repo: RepoId,
      prNumber: number
    ): Effect.Effect<{ readonly diff: string; readonly truncated: boolean }, GitHubClientError> =>
      Effect.gen(function* () {
        const chunks: Array<string> = []
        let truncated = false
        for (let page = 1; page <= 30; page++) {
          const text = yield* restText(
            `/repos/${repo.owner}/${repo.name}/pulls/${prNumber}/files?per_page=100&page=${page}`
          )
          let files: ReadonlyArray<any>
          try {
            files = JSON.parse(text) as ReadonlyArray<any>
          } catch {
            break
          }
          if (!Array.isArray(files) || files.length === 0) break
          for (const f of files) {
            const filename = String(f.filename ?? "")
            const prevName = String(f.previous_filename ?? filename)
            const patch = typeof f.patch === "string" ? f.patch : null
            const header = `diff --git a/${prevName} b/${filename}\n--- a/${prevName}\n+++ b/${filename}`
            chunks.push(
              patch
                ? `${header}\n${patch}`
                : `${header}\n@@ (patch omitted by GitHub REST API — binary or >file limit; status=${f.status}, +${f.additions}/-${f.deletions}) @@`
            )
          }
          if (files.length < 100) break
          if (page === 30 && files.length === 100) {
            truncated = true
          }
        }
        return { diff: chunks.join("\n"), truncated }
      })

    const getPRDiff = (
      repo: RepoId,
      prNumber: number,
      cacheTtlSeconds?: number
    ): Effect.Effect<
      { readonly diff: string; readonly source: "monolithic" | "files_fallback"; readonly truncated: boolean },
      GitHubClientError
    > => {
      const slug = formatRepo(repo)
      return withReadCache(
        `prDiff:v3:${slug.toLowerCase()}#${prNumber}`,
        slug,
        cacheTtlSeconds,
        restText(
          `/repos/${repo.owner}/${repo.name}/pulls/${prNumber}`,
          "application/vnd.github.v3.diff"
        ).pipe(
          Effect.map((diff) => ({ diff, source: "monolithic" as const, truncated: false })),
          Effect.catchTag("GitHubHttpError", (err) => {
            if (err.status === 406) {
              // Transparently fall back to paginated REST `/pulls/{n}/files` when >20,000-line diff cap triggers!
              return fetchPRFilesRestPatches(repo, prNumber).pipe(
                Effect.map(({ diff, truncated }) => ({
                  diff,
                  source: "files_fallback" as const,
                  truncated
                }))
              )
            }
            return Effect.fail(err)
          })
        )
      )
    }

    const getJobDetail = (
      repo: RepoId,
      jobId: number
    ): Effect.Effect<JobDetail, GitHubClientError> =>
      Effect.gen(function* () {
        const text = yield* restText(`/repos/${repo.owner}/${repo.name}/actions/jobs/${jobId}`)
        let raw: any
        try {
          raw = JSON.parse(text)
        } catch {
          return yield* new GitHubHttpError({
            message: "Invalid JSON returned from Actions job endpoint.",
            status: 200,
            endpoint: `/repos/${repo.owner}/${repo.name}/actions/jobs/${jobId}`,
            retryable: false,
            body: text.slice(0, 200)
          })
        }
        return {
          id: Number(raw.id ?? jobId),
          runId: typeof raw.run_id === "number" ? raw.run_id : null,
          name: String(raw.name ?? ""),
          status: String(raw.status ?? ""),
          conclusion: raw.conclusion ? String(raw.conclusion) : null,
          startedAt: raw.started_at ? String(raw.started_at) : null,
          completedAt: raw.completed_at ? String(raw.completed_at) : null,
          url: raw.html_url ? String(raw.html_url) : null,
          steps: (raw.steps ?? []).filter(Boolean).map((s: any) => ({
            number: Number(s.number ?? 0),
            name: String(s.name ?? ""),
            status: String(s.status ?? ""),
            conclusion: s.conclusion ? String(s.conclusion) : null
          }))
        }
      })

    const getJobLog = (
      repo: RepoId,
      jobId: number
    ): Effect.Effect<string, GitHubClientError> =>
      restText(`/repos/${repo.owner}/${repo.name}/actions/jobs/${jobId}/logs`, "application/vnd.github+json")

    const createPullRequest = (
      repo: RepoId,
      input: CreatePullRequestInput
    ): Effect.Effect<CreatedPRResult, GitHubClientError> =>
      Effect.gen(function* () {
        const meta = yield* getRepoMeta(repo, 60)
        const { data } = yield* graphql<{ createPullRequest: { pullRequest: CreatedPRResult } }>(
          `
          mutation($input: CreatePullRequestInput!) {
            createPullRequest(input: $input) {
              pullRequest { id number title url isDraft }
            }
          }
        `,
          {
            input: {
              repositoryId: meta.id,
              baseRefName: input.baseRefName,
              headRefName: input.headRefName,
              title: input.title,
              body: input.body,
              draft: input.draft ?? false
            }
          }
        )
        const pr = data.createPullRequest.pullRequest
        if (input.labelNames && input.labelNames.length > 0) {
          const freshMeta = yield* getRepoMeta(repo, 0)
          const labelIds = input.labelNames
            .map((l) => freshMeta.labels[l.toLowerCase()])
            .filter((id): id is string => Boolean(id))
          if (labelIds.length > 0) {
            yield* addLabels(repo, pr.id, labelIds)
          }
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return pr
      })

    const updatePullRequest = (
      repo: RepoId,
      prId: string,
      patch: { readonly title?: string; readonly body?: string; readonly baseRefName?: string }
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        const input: Record<string, unknown> = { pullRequestId: prId }
        if (patch.title !== undefined) input.title = patch.title
        if (patch.body !== undefined) input.body = patch.body
        if (patch.baseRefName !== undefined) input.baseRefName = patch.baseRefName
        yield* graphql(
          `
          mutation($input: UpdatePullRequestInput!) {
            updatePullRequest(input: $input) { pullRequest { id } }
          }
        `,
          { input }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const setPullRequestDraft = (
      repo: RepoId,
      prId: string,
      draft: boolean
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        if (draft) {
          yield* graphql(
            `
            mutation($input: ConvertPullRequestToDraftInput!) {
              convertPullRequestToDraft(input: $input) { pullRequest { id isDraft } }
            }
          `,
            { input: { pullRequestId: prId } }
          )
        } else {
          yield* graphql(
            `
            mutation($input: MarkPullRequestReadyForReviewInput!) {
              markPullRequestReadyForReview(input: $input) { pullRequest { id isDraft } }
            }
          `,
            { input: { pullRequestId: prId } }
          )
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const addPullRequestReview = (
      repo: RepoId,
      prId: string,
      input: { readonly event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; readonly body?: string }
    ): Effect.Effect<{ readonly id: string; readonly state: string; readonly url: string }, GitHubClientError> =>
      Effect.gen(function* () {
        const payload: Record<string, unknown> = {
          pullRequestId: prId,
          event: input.event
        }
        if (input.body !== undefined) payload.body = input.body
        const { data } = yield* graphql<{
          addPullRequestReview: { pullRequestReview: { id: string; state: string; url: string } }
        }>(
          `
          mutation($input: AddPullRequestReviewInput!) {
            addPullRequestReview(input: $input) {
              pullRequestReview { id state url }
            }
          }
        `,
          { input: payload }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return data.addPullRequestReview.pullRequestReview
      })

    const setReviewThreadResolved = (
      repo: RepoId,
      threadId: string,
      resolved: boolean
    ): Effect.Effect<{ readonly id: string; readonly isResolved: boolean }, GitHubClientError> =>
      Effect.gen(function* () {
        if (resolved) {
          const { data } = yield* graphql<{
            resolveReviewThread: { thread: { id: string; isResolved: boolean } }
          }>(
            `
            mutation($input: ResolveReviewThreadInput!) {
              resolveReviewThread(input: $input) { thread { id isResolved } }
            }
          `,
            { input: { threadId } }
          )
          yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
          return data.resolveReviewThread.thread
        }
        const { data } = yield* graphql<{
          unresolveReviewThread: { thread: { id: string; isResolved: boolean } }
        }>(
          `
          mutation($input: UnresolveReviewThreadInput!) {
            unresolveReviewThread(input: $input) { thread { id isResolved } }
          }
        `,
          { input: { threadId } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return data.unresolveReviewThread.thread
      })

    return {
      getTelemetry,
      getViewer,
      getAuthStatus,
      rawGraphql,
      getRepoMeta,
      batchGetItems,
      batchGetSyncTargets,
      loadMapTree,
      listIssues,
      listPullRequests,
      getComments,
      search,
      ensureLabels,
      createIssue,
      updateIssue,
      addComment,
      updateIssueComment,
      upsertCommentByMarker,
      closeIssueSafely,
      reopenIssue,
      addLabels,
      removeLabels,
      resolveUserIds,
      addAssignees,
      removeAssignees,
      addSubIssue,
      removeSubIssue,
      batchAddBlockedBy,
      removeBlockedBy,
      getPRChecks,
      getBranchChecks,
      getPRFiles,
      getPRCommits,
      getPRDiff,
      getJobDetail,
      getJobLog,
      createPullRequest,
      updatePullRequest,
      setPullRequestDraft,
      addPullRequestReview,
      setReviewThreadResolved
    }
  })
)
