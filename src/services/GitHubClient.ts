import { Context, Duration, Effect, Layer, Option, Ref, Result, Schema } from "effect"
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
import {
  AddAssigneesDataSchema,
  AddCommentDataSchema,
  AddLabelsDataSchema,
  AddPullRequestReviewDataSchema,
  AddSubIssueDataSchema,
  CloseIssueDataSchema,
  ConvertPullRequestToDraftDataSchema,
  CreateIssueDataSchema,
  CreateLabelDataSchema,
  CreatePullRequestDataSchema,
  FetchSubIssuesPageDataSchema,
  FetchSyncCommentsTailDataSchema,
  GetAuthStatusDataSchema,
  GetBranchChecksDataSchema,
  GetCommentsDataSchema,
  GetItemIssueOrPullRequestSchema,
  GetPRChecksDataSchema,
  GetPRCommitsDataSchema,
  GetPRFilesDataSchema,
  GetRepoMetaDataSchema,
  GetSyncTargetIssueOrPullRequestSchema,
  GetViewerDataSchema,
  ListIssuesDataSchema,
  ListPullRequestsDataSchema,
  ListPullRequestsSearchDataSchema,
  LoadMapTreeDataSchema,
  MarkPullRequestReadyForReviewDataSchema,
  RemoveAssigneesDataSchema,
  RemoveBlockedByDataSchema,
  RemoveLabelsDataSchema,
  RemoveSubIssueDataSchema,
  ReopenIssueDataSchema,
  ResolveReviewThreadDataSchema,
  SearchItemsDataSchema,
  SubIssuesPageFieldsSchema,
  UnresolveReviewThreadDataSchema,
  UpdateIssueCommentDataSchema,
  UpdateIssueDataSchema,
  UpdatePullRequestDataSchema,
  UserNodeFieldsSchema,
  type CheckRunStateCount,
  type DetailedStatusCheckRollupContext,
  type FetchSyncCommentsTailData,
  type GetBranchChecksData,
  type GetCommentsData,
  type GetItemPullRequest,
  type GetPRChecksData,
  type GetPRCommitsData,
  type GetPRFilesData,
  type GitHubBigInt,
  type GitHubOperationDataSchemas,
  type IssueCommentConnection,
  type IssueCoreFields,
  type IssueParent,
  type LinkedIssueFields,
  type ListIssuesData,
  type ListPullRequestsData,
  type ListPullRequestsSearchData,
  type LiteStatusCheckRollupContext,
  type LiteStatusCheckRollupContexts,
  type PRCoreFields,
  type PRListFields,
  type RequestedReviewer,
  type ReviewThreadFields,
  type SearchItemsData,
  type SearchItemsPullRequest,
  type StatusCheckRollup,
  type StatusCheckRollupSummaryFields,
  type StatusContextStateCount,
  type StatusState
} from "../generated/github-schemas.ts"
import {
  assembleGraphQLDocument,
  getOperationDocument,
  type GitHubOperationName
} from "../graphql/operations.ts"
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
  readonly labels: { readonly [key: string]: string } // lowercased label name -> node id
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
  ) => Effect.Effect<{ readonly [key: string]: string }, GitHubClientError>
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
  ) => Effect.Effect<{ readonly [key: string]: string }, GitHubClientError>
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

interface GraphQLErrorItem {
  readonly message: string
  readonly type?: string
  readonly path?: ReadonlyArray<string | number>
}

interface RawGraphQLResponse {
  readonly data?: Record<string, unknown> | null
  readonly errors?: ReadonlyArray<GraphQLErrorItem>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isNonNull = <T>(value: T | null | undefined): value is T =>
  value !== null && value !== undefined

const parseFullDatabaseId = (raw: GitHubBigInt | null): number | null => {
  if (typeof raw === "number") return Number.isSafeInteger(raw) ? raw : null
  if (typeof raw === "string") {
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

const decodeGraphQLData = <A>(
  schema: Schema.Decoder<A>,
  data: unknown,
  operation: string
): Effect.Effect<A, GitHubGraphQLError> =>
  Schema.decodeUnknownEffect(schema)(data).pipe(
    Effect.mapError((err) =>
      new GitHubGraphQLError({
        message: `Failed to decode GitHub GraphQL response for ${operation}: ${err.message}`,
        errors: [{ message: err.message, type: "SCHEMA_DECODE_ERROR" }],
        hint: "GitHub may have changed the GraphQL payload shape. Run `bun run schema:pull && bun run schema:codegen` or inspect with `bgh api graphql`."
      })
    )
  )

const RestPRFileSchema = Schema.Struct({
  filename: Schema.optional(Schema.String),
  previous_filename: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.String),
  additions: Schema.optional(Schema.Number),
  deletions: Schema.optional(Schema.Number),
  patch: Schema.optional(Schema.NullOr(Schema.String))
})
const RestPRFilesSchema = Schema.Array(RestPRFileSchema)

const RestJobStepSchema = Schema.Struct({
  number: Schema.optional(Schema.Number),
  name: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  conclusion: Schema.optional(Schema.NullOr(Schema.String))
})
const RestJobDetailSchema = Schema.Struct({
  id: Schema.optional(Schema.Number),
  run_id: Schema.optional(Schema.NullOr(Schema.Number)),
  name: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  started_at: Schema.optional(Schema.NullOr(Schema.String)),
  completed_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  steps: Schema.optional(Schema.NullOr(Schema.Array(Schema.NullOr(RestJobStepSchema))))
})

const gqStr = (s: string): string => JSON.stringify(s)

const commentVars = (
  mode: CommentsMode
): { readonly includeComments: boolean; readonly commentLimit: number } => ({
  includeComments: mode !== "none",
  commentLimit: mode === "all" ? 100 : 5
})

const normalizeLinked = (raw: LinkedIssueFields | IssueParent): LinkedIssueRef => ({
  number: raw.number,
  title: raw.title,
  state: raw.state,
  url: raw.url,
  ...("repository" in raw && raw.repository.nameWithOwner
    ? { repo: raw.repository.nameWithOwner }
    : {})
})

const normalizeComments = (
  rawComments: IssueCommentConnection | { readonly totalCount: number } | null | undefined
): { readonly count: number; readonly items: ReadonlyArray<CommentItem> } => {
  if (!rawComments) return { count: 0, items: [] }
  const nodes = "nodes" in rawComments ? (rawComments.nodes ?? []) : []
  const items: Array<CommentItem> = nodes.filter(isNonNull).map((c) => ({
    id: c.id,
    author: c.author?.login ?? "ghost",
    body: c.body,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    url: c.url
  }))
  return { count: rawComments.totalCount, items }
}

const normalizeIssue = (
  raw: IssueCoreFields,
  repo: RepoId,
  subIssues: ReadonlyArray<NormalizedIssue> = []
): NormalizedIssue => {
  const { count, items } = normalizeComments(raw.comments)
  return {
    kind: "issue",
    id: raw.id,
    databaseId: raw.databaseId,
    repo,
    number: raw.number,
    title: raw.title,
    state: raw.state === "CLOSED" ? "CLOSED" : "OPEN",
    stateReason: raw.stateReason,
    url: raw.url,
    author: raw.author?.login ?? "ghost",
    body: raw.body ?? "",
    labels: (raw.labels?.nodes ?? []).filter(isNonNull).map((l) => l.name),
    assignees: (raw.assignees.nodes ?? []).filter(isNonNull).map((a) => a.login),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    closedAt: raw.closedAt,
    commentCount: count,
    comments: items,
    parent: raw.parent ? normalizeLinked(raw.parent) : null,
    subIssuesSummary: {
      total: raw.subIssuesSummary.total,
      completed: raw.subIssuesSummary.completed,
      percentCompleted: raw.subIssuesSummary.percentCompleted
    },
    subIssues,
    blockedBy: (raw.blockedBy.nodes ?? []).filter(isNonNull).map(normalizeLinked),
    blocking: (raw.blocking.nodes ?? []).filter(isNonNull).map(normalizeLinked)
  }
}

type CheckContextNode = LiteStatusCheckRollupContext | DetailedStatusCheckRollupContext

const parseCheckContextNodes = (
  nodes: ReadonlyArray<CheckContextNode | null>
): ReadonlyArray<CheckItem> => {
  const checks: Array<CheckItem> = []
  for (const n of nodes) {
    if (!n) continue
    if (n.__typename === "CheckRun") {
      const url = n.detailsUrl
      const wfRun = "checkSuite" in n ? n.checkSuite.workflowRun : null
      checks.push({
        kind: "check_run",
        name: n.name,
        status: n.status,
        conclusion: n.conclusion,
        description: null,
        url,
        jobId: extractJobIdFromUrl(url),
        workflow: wfRun?.workflow.name ?? null,
        event: wfRun?.event ?? null,
        runNumber: wfRun?.runNumber ?? null,
        startedAt: "startedAt" in n ? n.startedAt : null,
        completedAt: "completedAt" in n ? n.completedAt : null
      })
    } else if (n.__typename === "StatusContext") {
      const state = n.state.toUpperCase()
      const isPendingStatus = state === "PENDING" || state === "EXPECTED"
      checks.push({
        kind: "status_context",
        name: n.context,
        status: isPendingStatus ? "PENDING" : "COMPLETED",
        conclusion: isPendingStatus ? null : state,
        description: n.description,
        url: n.targetUrl,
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

interface ServerCheckCounts {
  readonly checkRunCountsByState?: ReadonlyArray<RawStateCount>
  readonly statusContextCountsByState?: ReadonlyArray<RawStateCount>
}

const toServerCheckCounts = (
  checkRunCountsByState: ReadonlyArray<CheckRunStateCount> | null,
  statusContextCountsByState: ReadonlyArray<StatusContextStateCount> | null
): ServerCheckCounts => ({
  checkRunCountsByState: checkRunCountsByState ?? undefined,
  statusContextCountsByState: statusContextCountsByState ?? undefined
})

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

type GeneratedStatusCheckRollup =
  | StatusCheckRollupSummaryFields
  | { readonly state: StatusState; readonly contexts: LiteStatusCheckRollupContexts }
  | StatusCheckRollup

const normalizeChecks = (rollup: GeneratedStatusCheckRollup | null | undefined): ChecksRollup | null => {
  if (!rollup) return null
  const checks =
    "nodes" in rollup.contexts ? parseCheckContextNodes(rollup.contexts.nodes ?? []) : []
  return buildChecksRollup(
    rollup.state,
    checks,
    rollup.contexts.totalCount,
    toServerCheckCounts(
      rollup.contexts.checkRunCountsByState,
      rollup.contexts.statusContextCountsByState
    )
  )
}

const formatRequestedReviewer = (rev: RequestedReviewer | null): string => {
  if (!rev) return ""
  switch (rev.__typename) {
    case "User":
      return `@${rev.login}`
    case "Team":
      return `team:${rev.name}`
    default:
      return ""
  }
}

type NormalizablePullRequest =
  | PRListFields
  | PRCoreFields
  | GetItemPullRequest
  | SearchItemsPullRequest

const normalizePR = (raw: NormalizablePullRequest, repo: RepoId): NormalizedPullRequest => {
  const { count, items } = normalizeComments(raw.comments)
  const lastCommit = raw.commits.nodes?.[0]?.commit
  const reviews: Array<ReviewItem> =
    raw.reviews && "nodes" in raw.reviews
      ? (raw.reviews.nodes ?? []).filter(isNonNull).map((r) => ({
          author: r.author?.login ?? "ghost",
          state: r.state,
          body: r.body,
          submittedAt: r.submittedAt
        }))
      : []

  const threadNodes = (raw.reviewThreads.nodes ?? []).filter(isNonNull)
  const unresolvedThreadCount = threadNodes.filter((t) => !t.isResolved).length
  const reviewThreads: Array<ReviewThreadItem> = threadNodes
    .filter((th): th is ReviewThreadFields => "id" in th)
    .map((th) => ({
      id: th.id,
      isResolved: th.isResolved,
      isOutdated: th.isOutdated,
      path: th.path,
      line: th.line,
      originalLine: th.originalLine,
      comments: (th.comments.nodes ?? []).filter(isNonNull).map((c) => ({
        author: c.author?.login ?? "ghost",
        body: c.body,
        createdAt: c.createdAt,
        url: c.url
      }))
    }))

  const reviewRequests: Array<string> = (raw.reviewRequests?.nodes ?? [])
    .filter(isNonNull)
    .map((rr) => formatRequestedReviewer(rr.requestedReviewer))
    .filter((s) => s.length > 0)

  const reviewCount = raw.reviews ? raw.reviews.totalCount : reviews.length
  const totalThreadCount = raw.reviewThreads.totalCount
  const rawState = "state" in raw ? raw.state : raw.prState
  const state: "OPEN" | "CLOSED" | "MERGED" =
    rawState === "MERGED" ? "MERGED" : rawState === "CLOSED" ? "CLOSED" : "OPEN"

  const closingIssues =
    "closingIssuesReferences" in raw
      ? (raw.closingIssuesReferences?.nodes ?? []).filter(isNonNull).map(normalizeLinked)
      : []

  return {
    kind: "pull_request",
    id: raw.id,
    databaseId: parseFullDatabaseId(raw.fullDatabaseId),
    repo,
    number: raw.number,
    title: raw.title,
    state,
    isDraft: raw.isDraft,
    url: raw.url,
    author: raw.author?.login ?? "ghost",
    body: raw.body ?? "",
    labels: (raw.labels?.nodes ?? []).filter(isNonNull).map((l) => l.name),
    assignees: (raw.assignees.nodes ?? []).filter(isNonNull).map((a) => a.login),
    headRefName: raw.headRefName,
    baseRefName: raw.baseRefName,
    headOid: lastCommit?.oid ?? null,
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
    reviewDecision: raw.reviewDecision,
    reviewCount,
    reviewRequests,
    totalThreadCount,
    unresolvedThreadCount,
    additions: raw.additions,
    deletions: raw.deletions,
    changedFiles: raw.changedFiles,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    mergedAt: raw.mergedAt,
    commentCount: count,
    comments: items,
    reviews,
    reviewThreads,
    checks: normalizeChecks(lastCommit?.statusCheckRollup),
    closingIssues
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

    const graphqlRaw = (
      query: string,
      variables?: Record<string, unknown>,
      options?: { readonly allowPartialNotFound?: boolean }
    ): Effect.Effect<
      { readonly data: Record<string, unknown>; readonly errors: ReadonlyArray<GraphQLErrorItem> },
      GitHubClientError
    > => {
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

        const rawData = isRecord(parsed.data) ? parsed.data : {}
        const rl = isRecord(rawData.rateLimit) ? rawData.rateLimit : null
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

        return { data: rawData, errors }
      })

      return retryWithRateLimitBackoff(attempt)
    }

    const graphqlOperation = <K extends GitHubOperationName, A>(
      operation: K,
      schema: GitHubOperationDataSchemas[K] & Schema.Decoder<A>,
      variables?: Record<string, unknown>,
      options?: { readonly allowPartialNotFound?: boolean }
    ): Effect.Effect<{ readonly data: A; readonly errors: ReadonlyArray<GraphQLErrorItem> }, GitHubClientError> =>
      Effect.gen(function* () {
        const res = yield* graphqlRaw(getOperationDocument(operation), variables, options)
        const data = yield* decodeGraphQLData(schema, res.data, operation)
        return { data, errors: res.errors }
      })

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
      const { data } = yield* graphqlOperation("GetViewer", GetViewerDataSchema)
      const info: ViewerInfo = { id: data.viewer.id, login: data.viewer.login }
      yield* Ref.set(viewerCacheRef, info)
      return info
    })

    const getAuthStatus: Effect.Effect<ViewerAuthStatus, GitHubClientError> = Effect.gen(
      function* () {
        const { data } = yield* graphqlOperation("GetAuthStatus", GetAuthStatusDataSchema)
        const info: ViewerInfo = { id: data.viewer.id, login: data.viewer.login }
        yield* Ref.set(viewerCacheRef, info)
        const rl = data.rateLimit
        return {
          id: info.id,
          login: info.login,
          rateLimit: rl
            ? {
                remaining: rl.remaining,
                limit: rl.limit,
                resetAt: rl.resetAt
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
    > => graphqlRaw(query, variables)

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
          const { data } = yield* graphqlOperation(
            "GetRepoMeta",
            GetRepoMetaDataSchema,
            { owner: repo.owner, name: repo.name }
          )
          const repository = data.repository
          if (!repository) {
            return yield* new GitHubNotFoundError({
              resource: slug,
              hint: "Verify the repository exists and your token has read access."
            })
          }
          const labels: Record<string, string> = {}
          for (const node of (repository.labels?.nodes ?? []).filter(isNonNull)) {
            labels[node.name.toLowerCase()] = node.id
          }
          return {
            id: repository.id,
            nameWithOwner: repository.nameWithOwner,
            defaultBranch: repository.defaultBranchRef?.name ?? "main",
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
                    ... on Issue { ...IssueCoreFields }
                    ... on PullRequest { ...PRCoreBaseFields prState: state }
                  }`
                )
                .join("\n")
              return `r${rIdx}: repository(owner: ${gqStr(bucket.repo.owner)}, name: ${gqStr(bucket.repo.name)}) {\n${itemFragments}\n}`
            })

            const query = assembleGraphQLDocument(
              `query BatchGetItems($includeBody: Boolean!, $includeComments: Boolean!, $commentLimit: Int = 5) {\n${repoFragments.join("\n")}\nrateLimit { ...RateLimitFields }\n}`
            )
            const { data } = yield* graphqlRaw(
              query,
              {
                includeBody: includeBodies,
                ...commentVars(commentsMode)
              },
              { allowPartialNotFound: true }
            )

            for (let rIdx = 0; rIdx < repoBuckets.length; rIdx++) {
              const bucket = repoBuckets[rIdx]!
              const repoRaw = data[`r${rIdx}`]
              const repoData = isRecord(repoRaw) ? repoRaw : null
              const repoSlug = formatRepo(bucket.repo)
              for (let iIdx = 0; iIdx < bucket.entries.length; iIdx++) {
                const entry = bucket.entries[iIdx]!
                const rawItem = repoData?.[`i${iIdx}`]
                let item: BatchItem
                if (rawItem === null || rawItem === undefined) {
                  item = {
                    kind: "not_found",
                    repo: bucket.repo,
                    number: entry.ref.number,
                    reason: `Issue or PR #${entry.ref.number} not found in ${repoSlug}.`
                  }
                } else {
                  const decoded = yield* decodeGraphQLData(
                    GetItemIssueOrPullRequestSchema,
                    rawItem,
                    "BatchGetItems"
                  )
                  item =
                    decoded.__typename === "PullRequest"
                      ? normalizePR(decoded, bucket.repo)
                      : normalizeIssue(decoded, bucket.repo)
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
          const res: { readonly data: FetchSyncCommentsTailData } = yield* graphqlOperation(
            "FetchSyncCommentsTail",
            FetchSyncCommentsTailDataSchema,
            { owner: repo.owner, name: repo.name, num: number, after: afterArg }
          )
          const conn = res.data.repository?.issueOrPullRequest?.comments
          for (const c of (conn?.nodes ?? []).filter(isNonNull)) {
            extra.push({
              id: c.id,
              body: c.body,
              url: c.url
            })
          }
          cursor = conn?.pageInfo.hasNextPage && conn.pageInfo.endCursor
            ? conn.pageInfo.endCursor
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
                  ? `comments(first: 100) { totalCount pageInfo { ...PageInfoFields } nodes { ...SyncCommentNodeFields } }`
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

          const query = assembleGraphQLDocument(
            `query {\n${repoFragments.join("\n")}\nrateLimit { ...RateLimitFields }\n}`
          )
          const { data } = yield* graphqlRaw(query, undefined, {
            allowPartialNotFound: true
          })

          for (let rIdx = 0; rIdx < repoBuckets.length; rIdx++) {
            const bucket = repoBuckets[rIdx]!
            const repoRaw = data[`r${rIdx}`]
            const repoData = isRecord(repoRaw) ? repoRaw : null
            const repoSlug = formatRepo(bucket.repo)
            for (let iIdx = 0; iIdx < bucket.entries.length; iIdx++) {
              const entry = bucket.entries[iIdx]!
              const rawItem = repoData?.[`i${iIdx}`]
              if (rawItem === null || rawItem === undefined) {
                resultsByIndex.set(entry.index, {
                  kind: "not_found",
                  repo: bucket.repo,
                  number: entry.spec.number,
                  reason: `Issue or PR #${entry.spec.number} not found in ${repoSlug}.`
                })
                continue
              }

              const decoded = yield* decodeGraphQLData(
                GetSyncTargetIssueOrPullRequestSchema,
                rawItem,
                "BatchGetSyncTargets"
              )

              const comments: Array<SyncCommentNode> = []
              if (entry.spec.needComments && decoded.comments) {
                for (const c of (decoded.comments.nodes ?? []).filter(isNonNull)) {
                  comments.push({
                    id: c.id,
                    body: c.body,
                    url: c.url
                  })
                }
                if (decoded.comments.pageInfo.hasNextPage && decoded.comments.pageInfo.endCursor) {
                  const tail = yield* fetchSyncCommentsTail(
                    bucket.repo,
                    entry.spec.number,
                    decoded.comments.pageInfo.endCursor
                  )
                  comments.push(...tail)
                }
              }

              resultsByIndex.set(entry.index, {
                kind: decoded.__typename === "PullRequest" ? "pull_request" : "issue",
                repo: bucket.repo,
                number: decoded.number,
                id: decoded.id,
                url: decoded.url,
                body: decoded.body ?? "",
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
        const { data } = yield* graphqlOperation(
          "FetchSubIssuesPage",
          FetchSubIssuesPageDataSchema,
          {
            owner: repo.owner,
            name: repo.name,
            num: issueNumber,
            after: afterCursor,
            includeBody: includeChildBodies,
            ...commentVars(commentsMode)
          }
        )
        const conn = data.repository?.issue?.subIssues
        const nodes = (conn?.nodes ?? []).filter(isNonNull).map((n) => normalizeIssue(n, repo))
        const nextCursor = conn?.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null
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
            .map((p, idx) => `p${idx}: issue(number: ${p.number}) { ...SubIssuesPageFields }`)
            .join("\n")

          const query = assembleGraphQLDocument(`
            query HydrateChildren($includeBody: Boolean!, $includeComments: Boolean!, $commentLimit: Int = 5) {
              repository(owner: ${gqStr(repo.owner)}, name: ${gqStr(repo.name)}) {
                ${fields}
              }
              rateLimit { ...RateLimitFields }
            }
          `)
          const { data } = yield* graphqlRaw(query, {
            includeBody: includeChildBodies,
            ...commentVars(commentsMode)
          })
          const repoData = isRecord(data.repository) ? data.repository : null

          for (let idx = 0; idx < chunk.length; idx++) {
            const parent = chunk[idx]!
            const rawSlot = repoData?.[`p${idx}`]
            const decoded =
              rawSlot !== null && rawSlot !== undefined
                ? yield* decodeGraphQLData(SubIssuesPageFieldsSchema, rawSlot, "HydrateChildrenBatch")
                : null
            const conn = decoded?.subIssues
            const collected: Array<NormalizedIssue> = (conn?.nodes ?? [])
              .filter(isNonNull)
              .map((n) => normalizeIssue(n, repo))
            let cursor: string | null = conn?.pageInfo.hasNextPage
              ? conn.pageInfo.endCursor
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
          const { data } = yield* graphqlOperation(
            "LoadMapTree",
            LoadMapTreeDataSchema,
            {
              owner: repo.owner,
              name: repo.name,
              num: mapNumber,
              includeBody: includeChildBodies,
              ...commentVars(commentsMode)
            }
          )

          const rawMap = data.repository?.issue
          if (!rawMap) {
            return yield* new GitHubNotFoundError({
              resource: `${slug}#${mapNumber}`,
              hint: "Check that the map issue number exists in the target repository."
            })
          }

          const conn = rawMap.subIssues
          const children: Array<NormalizedIssue> = (conn.nodes ?? [])
            .filter(isNonNull)
            .map((n) => normalizeIssue(n, repo))

          let cursor: string | null = conn.pageInfo.hasNextPage
            ? conn.pageInfo.endCursor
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
            const res: { readonly data: ListIssuesData } = yield* graphqlOperation(
              "ListIssues",
              ListIssuesDataSchema,
              {
                owner: repo.owner,
                name: repo.name,
                first: pageSize,
                after: afterArg,
                states,
                labels: labels ?? null,
                filterBy: Object.keys(filterBy).length > 0 ? filterBy : null,
                includeBody: includeBodies,
                ...commentVars("none")
              }
            )
            if (!res.data.repository) {
              return yield* new GitHubNotFoundError({
                resource: slug,
                hint: "Verify repository owner/name."
              })
            }
            const conn = res.data.repository.issues
            const nodes = (conn.nodes ?? []).filter(isNonNull)
            for (const n of nodes) {
              scanned++
              const issue = normalizeIssue(n, repo)
              if (!marker || issue.body.includes(marker)) {
                collected.push(issue)
              }
            }
            hasNext = conn.pageInfo.hasNextPage
            cursor = conn.pageInfo.endCursor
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
              const res: { readonly data: ListPullRequestsSearchData } = yield* graphqlOperation(
                "ListPullRequestsSearch",
                ListPullRequestsSearchDataSchema,
                { q: qStr, first: pageSize, after: afterArg, includeBody: includeBodies }
              )
              const conn = res.data.search
              totalCount = conn.issueCount
              for (const n of (conn.nodes ?? []).filter(isNonNull)) {
                if (n.__typename === "PullRequest") {
                  collected.push(normalizePR(n, repo))
                }
              }
              hasNext = conn.pageInfo.hasNextPage
              cursor = conn.pageInfo.endCursor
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
            const res: { readonly data: ListPullRequestsData } = yield* graphqlOperation(
              "ListPullRequests",
              ListPullRequestsDataSchema,
              {
                owner: repo.owner,
                name: repo.name,
                first: pageSize,
                after: afterArg,
                states,
                baseRefName: options?.base ?? null,
                headRefName: options?.head ?? null,
                labels: labels ?? null,
                includeBody: includeBodies
              }
            )
            if (!res.data.repository) {
              return yield* new GitHubNotFoundError({
                resource: slug,
                hint: "Verify repository owner/name."
              })
            }
            const conn = res.data.repository.pullRequests
            totalCount = conn.totalCount
            const batch: Array<NormalizedPullRequest> = (conn.nodes ?? [])
              .filter(isNonNull)
              .map((n) => normalizePR(n, repo))

            collected.push(...batch)
            hasNext = conn.pageInfo.hasNextPage
            cursor = conn.pageInfo.endCursor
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
            const res: { readonly data: SearchItemsData } = yield* graphqlOperation(
              "SearchItems",
              SearchItemsDataSchema,
              {
                q: queryStr,
                first: pageSize,
                after: afterArg,
                includeBody: includeBodies,
                ...commentVars("none")
              }
            )
            const conn = res.data.search
            totalCount = conn.issueCount
            for (const n of (conn.nodes ?? []).filter(isNonNull)) {
              if (n.__typename === "PullRequest") {
                const r: RepoId = { owner: n.repository.owner.login, name: n.repository.name }
                items.push(normalizePR(n, r))
              } else if (n.__typename === "Issue") {
                const r: RepoId = { owner: n.repository.owner.login, name: n.repository.name }
                items.push(normalizeIssue(n, r))
              }
            }
            hasNext = conn.pageInfo.hasNextPage
            cursor = conn.pageInfo.endCursor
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
            const res: { readonly data: GetCommentsData } = yield* graphqlOperation(
              "GetComments",
              GetCommentsDataSchema,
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
            title = item.title
            url = item.url
            const conn = item.comments
            totalCount = conn.totalCount
            for (const c of (conn.nodes ?? []).filter(isNonNull)) {
              comments.push({
                id: c.id,
                author: c.author?.login ?? "ghost",
                body: c.body,
                createdAt: c.createdAt,
                updatedAt: c.updatedAt,
                url: c.url
              })
            }
            hasNext = conn.pageInfo.hasNextPage
            cursor = conn.pageInfo.endCursor
          }

          return { kind, number, title, url, totalCount, comments }
        })
      )
    }

    const ensureLabels = (
      repo: RepoId,
      labels: ReadonlyArray<{ readonly name: string; readonly color: string; readonly description: string }>
    ): Effect.Effect<{ readonly [key: string]: string }, GitHubClientError> =>
      Effect.gen(function* () {
        const meta = yield* getRepoMeta(repo, 0)
        const map: Record<string, string> = { ...meta.labels }
        const missing = labels.filter((l) => !map[l.name.toLowerCase()])

        if (missing.length > 0) {
          yield* Effect.forEach(
            missing,
            (lbl) =>
              Effect.gen(function* () {
                const { data } = yield* graphqlOperation(
                  "CreateLabel",
                  CreateLabelDataSchema,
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

        const { data } = yield* graphqlOperation(
          "CreateIssue",
          CreateIssueDataSchema,
          { input: mutationInput }
        )
        const issue = data.createIssue?.issue
        if (!issue) {
          return yield* new GitHubGraphQLError({
            message: "GitHub CreateIssue mutation returned no issue payload.",
            errors: [{ message: "createIssue.issue was null" }],
            hint: undefined
          })
        }

        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return issue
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
        yield* graphqlOperation("UpdateIssue", UpdateIssueDataSchema, { input })
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const addComment = (
      repo: RepoId,
      subjectId: string,
      body: string
    ): Effect.Effect<{ readonly id: string; readonly url: string }, GitHubClientError> =>
      Effect.gen(function* () {
        const { data } = yield* graphqlOperation(
          "AddComment",
          AddCommentDataSchema,
          { input: { subjectId, body } }
        )
        const node = data.addComment?.commentEdge?.node
        if (!node) {
          return yield* new GitHubGraphQLError({
            message: "GitHub AddComment mutation returned no comment node.",
            errors: [{ message: "addComment.commentEdge.node was null" }],
            hint: undefined
          })
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return node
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
          yield* graphqlOperation("CloseIssue", CloseIssueDataSchema, { input })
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
        const { data } = yield* graphqlOperation(
          "AddAssignees",
          AddAssigneesDataSchema,
          { input: { assignableId, assigneeIds } }
        )
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return (data.addAssigneesToAssignable?.assignable?.assignees.nodes ?? [])
          .filter(isNonNull)
          .map((n) => n.login)
      })

    const removeAssignees = (
      repo: RepoId,
      assignableId: string,
      assigneeIds: ReadonlyArray<string>
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        yield* graphqlOperation(
          "RemoveAssignees",
          RemoveAssigneesDataSchema,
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
        yield* graphqlOperation(
          "AddSubIssue",
          AddSubIssueDataSchema,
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
        yield* graphqlOperation(
          "RemoveSubIssue",
          RemoveSubIssueDataSchema,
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
          yield* graphqlRaw(`mutation {\n${mutations}\n}`)
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const removeBlockedBy = (
      repo: RepoId,
      issueId: string,
      blockingIssueId: string
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        yield* graphqlOperation(
          "RemoveBlockedBy",
          RemoveBlockedByDataSchema,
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
        const { data } = yield* graphqlOperation(
          "UpdateIssueComment",
          UpdateIssueCommentDataSchema,
          { input: { id: commentId, body } }
        )
        const issueComment = data.updateIssueComment?.issueComment
        if (!issueComment) {
          return yield* new GitHubGraphQLError({
            message: "GitHub UpdateIssueComment mutation returned no comment.",
            errors: [{ message: "updateIssueComment.issueComment was null" }],
            hint: undefined
          })
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return issueComment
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
        yield* graphqlOperation("ReopenIssue", ReopenIssueDataSchema, { input: { issueId } })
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
        yield* graphqlOperation("AddLabels", AddLabelsDataSchema, { input: { labelableId, labelIds } })
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const removeLabels = (
      repo: RepoId,
      labelableId: string,
      labelIds: ReadonlyArray<string>
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        if (labelIds.length === 0) return
        yield* graphqlOperation("RemoveLabels", RemoveLabelsDataSchema, { input: { labelableId, labelIds } })
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const resolveUserIds = (
      logins: ReadonlyArray<string>
    ): Effect.Effect<{ readonly [key: string]: string }, GitHubClientError> =>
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
            .map((login, idx) => `u${idx}: user(login: ${gqStr(login)}) { ...UserNodeFields }`)
            .join("\n")
          const query = assembleGraphQLDocument(
            `query {\n${fields}\nrateLimit { ...RateLimitFields }\n}`
          )
          const { data } = yield* graphqlRaw(query, undefined, { allowPartialNotFound: true })
          for (let i = 0; i < unique.length; i++) {
            const rawUser = data[`u${i}`]
            if (rawUser === null || rawUser === undefined) continue
            const u = yield* decodeGraphQLData(UserNodeFieldsSchema, rawUser, "ResolveUserIds")
            result[u.login.toLowerCase()] = u.id
            result[unique[i]!.toLowerCase()] = u.id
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
          let serverCounts: ServerCheckCounts | undefined
          const allChecks: Array<CheckItem> = []
          let pages = 0

          while (hasNext && pages < 10) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: GetPRChecksData } = yield* graphqlOperation(
              "GetPRChecks",
              GetPRChecksDataSchema,
              { owner: repo.owner, name: repo.name, num: prNumber, after: afterArg }
            )

            const pr = res.data.repository?.pullRequest
            if (!pr) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${prNumber}`,
                hint: "Verify the pull request number exists."
              })
            }
            title = pr.title
            url = pr.url
            const commit = pr.commits.nodes?.[0]?.commit
            headOid = commit?.oid ?? null
            const rollup = commit?.statusCheckRollup
            if (!rollup) {
              return { number: prNumber, title, url, headOid, rollup: null }
            }
            rollupState = rollup.state
            const ctx = rollup.contexts
            totalCount = ctx.totalCount
            if (ctx.checkRunCountsByState || ctx.statusContextCountsByState) {
              serverCounts = toServerCheckCounts(
                ctx.checkRunCountsByState,
                ctx.statusContextCountsByState
              )
            }
            allChecks.push(...parseCheckContextNodes(ctx.nodes ?? []))
            hasNext = ctx.pageInfo.hasNextPage
            cursor = ctx.pageInfo.endCursor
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
          let serverCounts: ServerCheckCounts | undefined
          const allChecks: Array<CheckItem> = []
          let pages = 0

          while (hasNext && pages < 5) {
            pages++
            const afterArg: string | null = cursor
            const res: { readonly data: GetBranchChecksData } = yield* graphqlOperation(
              "GetBranchChecks",
              GetBranchChecksDataSchema,
              { owner: repo.owner, name: repo.name, ref: `refs/heads/${branchName}`, after: afterArg }
            )
            const target = res.data.repository?.ref?.target
            if (!target || target.__typename !== "Commit") {
              return { branch: branchName, oid: null, rollup: null }
            }
            oid = target.oid
            const rollup = target.statusCheckRollup
            if (!rollup) {
              return { branch: branchName, oid, rollup: null }
            }
            rollupState = rollup.state
            const ctx = rollup.contexts
            totalCount = ctx.totalCount
            if (ctx.checkRunCountsByState || ctx.statusContextCountsByState) {
              serverCounts = toServerCheckCounts(
                ctx.checkRunCountsByState,
                ctx.statusContextCountsByState
              )
            }
            allChecks.push(...parseCheckContextNodes(ctx.nodes ?? []))
            hasNext = ctx.pageInfo.hasNextPage
            cursor = ctx.pageInfo.endCursor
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
            const res: { readonly data: GetPRFilesData } = yield* graphqlOperation(
              "GetPRFiles",
              GetPRFilesDataSchema,
              { owner: repo.owner, name: repo.name, num: prNumber, after: afterArg }
            )
            const pr = res.data.repository?.pullRequest
            if (!pr) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${prNumber}`,
                hint: "Verify the pull request number exists."
              })
            }
            title = pr.title
            const conn = pr.files
            totalCount = conn?.totalCount ?? 0
            for (const f of (conn?.nodes ?? []).filter(isNonNull)) {
              files.push({
                path: f.path,
                additions: f.additions,
                deletions: f.deletions,
                changeType: f.changeType
              })
            }
            hasNext = conn?.pageInfo.hasNextPage ?? false
            cursor = conn?.pageInfo.endCursor ?? null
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
            const res: { readonly data: GetPRCommitsData } = yield* graphqlOperation(
              "GetPRCommits",
              GetPRCommitsDataSchema,
              { owner: repo.owner, name: repo.name, num: prNumber, after: afterArg }
            )
            const pr = res.data.repository?.pullRequest
            if (!pr) {
              return yield* new GitHubNotFoundError({
                resource: `${slug}#${prNumber}`,
                hint: "Verify the pull request number exists."
              })
            }
            title = pr.title
            const conn = pr.commits
            totalCount = conn.totalCount
            for (const n of (conn.nodes ?? []).filter(isNonNull)) {
              const c = n.commit
              const fullMsg = c.message.replace(/\r\n/g, "\n")
              const nl = fullMsg.indexOf("\n")
              const subject = (nl === -1 ? fullMsg : fullMsg.slice(0, nl)).trim()
              const body = nl === -1 ? "" : fullMsg.slice(nl + 1).trim()
              commits.push({
                oid: c.oid,
                abbreviatedOid: c.abbreviatedOid || c.oid.slice(0, 7),
                subject,
                messageHeadline: subject,
                body,
                authoredDate: c.authoredDate,
                committedDate: c.committedDate || c.authoredDate,
                author: c.author?.user?.login ?? c.author?.name ?? "unknown",
                checksState: c.statusCheckRollup?.state ?? null
              })
            }
            hasNext = conn.pageInfo.hasNextPage
            cursor = conn.pageInfo.endCursor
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
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(text)
          } catch {
            break
          }
          const decoded = Schema.decodeUnknownOption(RestPRFilesSchema)(parsedJson)
          if (Option.isNone(decoded) || decoded.value.length === 0) break
          const files = decoded.value
          for (const f of files) {
            const filename = f.filename ?? ""
            const prevName = f.previous_filename ?? filename
            const patch = f.patch ?? null
            const header = `diff --git a/${prevName} b/${filename}\n--- a/${prevName}\n+++ b/${filename}`
            chunks.push(
              patch
                ? `${header}\n${patch}`
                : `${header}\n@@ (patch omitted by GitHub REST API — binary or >file limit; status=${f.status ?? "unknown"}, +${f.additions ?? 0}/-${f.deletions ?? 0}) @@`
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
        const endpoint = `/repos/${repo.owner}/${repo.name}/actions/jobs/${jobId}`
        const text = yield* restText(endpoint)
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(text)
        } catch {
          return yield* new GitHubHttpError({
            message: "Invalid JSON returned from Actions job endpoint.",
            status: 200,
            endpoint,
            retryable: false,
            body: text.slice(0, 200)
          })
        }
        const raw = yield* Schema.decodeUnknownEffect(RestJobDetailSchema)(parsedJson).pipe(
          Effect.mapError((err) =>
            new GitHubHttpError({
              message: `Unexpected Actions job JSON payload: ${err.message}`,
              status: 200,
              endpoint,
              retryable: false,
              body: text.slice(0, 200)
            })
          )
        )
        return {
          id: raw.id ?? jobId,
          runId: raw.run_id ?? null,
          name: raw.name ?? "",
          status: raw.status ?? "",
          conclusion: raw.conclusion ?? null,
          startedAt: raw.started_at ?? null,
          completedAt: raw.completed_at ?? null,
          url: raw.html_url ?? null,
          steps: (raw.steps ?? []).filter(isNonNull).map((s) => ({
            number: s.number ?? 0,
            name: s.name ?? "",
            status: s.status ?? "",
            conclusion: s.conclusion ?? null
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
        const { data } = yield* graphqlOperation(
          "CreatePullRequest",
          CreatePullRequestDataSchema,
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
        const pr = data.createPullRequest?.pullRequest
        if (!pr) {
          return yield* new GitHubGraphQLError({
            message: "GitHub CreatePullRequest mutation returned no pull request.",
            errors: [{ message: "createPullRequest.pullRequest was null" }],
            hint: undefined
          })
        }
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
        yield* graphqlOperation("UpdatePullRequest", UpdatePullRequestDataSchema, { input })
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
      })

    const setPullRequestDraft = (
      repo: RepoId,
      prId: string,
      draft: boolean
    ): Effect.Effect<void, GitHubClientError> =>
      Effect.gen(function* () {
        if (draft) {
          yield* graphqlOperation(
            "ConvertPullRequestToDraft",
            ConvertPullRequestToDraftDataSchema,
            { input: { pullRequestId: prId } }
          )
        } else {
          yield* graphqlOperation(
            "MarkPullRequestReadyForReview",
            MarkPullRequestReadyForReviewDataSchema,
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
        const { data } = yield* graphqlOperation(
          "AddPullRequestReview",
          AddPullRequestReviewDataSchema,
          { input: payload }
        )
        const review = data.addPullRequestReview?.pullRequestReview
        if (!review) {
          return yield* new GitHubGraphQLError({
            message: "GitHub AddPullRequestReview mutation returned no review.",
            errors: [{ message: "addPullRequestReview.pullRequestReview was null" }],
            hint: undefined
          })
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return review
      })

    const setReviewThreadResolved = (
      repo: RepoId,
      threadId: string,
      resolved: boolean
    ): Effect.Effect<{ readonly id: string; readonly isResolved: boolean }, GitHubClientError> =>
      Effect.gen(function* () {
        if (resolved) {
          const { data } = yield* graphqlOperation(
            "ResolveReviewThread",
            ResolveReviewThreadDataSchema,
            { input: { threadId } }
          )
          const thread = data.resolveReviewThread?.thread
          if (!thread) {
            return yield* new GitHubGraphQLError({
              message: "GitHub ResolveReviewThread mutation returned no thread.",
              errors: [{ message: "resolveReviewThread.thread was null" }],
              hint: undefined
            })
          }
          yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
          return thread
        }
        const { data } = yield* graphqlOperation(
          "UnresolveReviewThread",
          UnresolveReviewThreadDataSchema,
          { input: { threadId } }
        )
        const thread = data.unresolveReviewThread?.thread
        if (!thread) {
          return yield* new GitHubGraphQLError({
            message: "GitHub UnresolveReviewThread mutation returned no thread.",
            errors: [{ message: "unresolveReviewThread.thread was null" }],
            hint: undefined
          })
        }
        yield* cache.invalidateRepo(formatRepo(repo)).pipe(Effect.catch(() => Effect.void))
        return thread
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
