import type { RepoId } from "./ref.ts"

export interface LinkedIssueRef {
  readonly number: number
  readonly title: string
  readonly state: "OPEN" | "CLOSED" | "MERGED" | string
  readonly url: string
  readonly repo?: string
}

export interface CommentItem {
  readonly id: string
  readonly author: string
  readonly body: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly url: string
}

export interface SubIssuesSummary {
  readonly total: number
  readonly completed: number
  readonly percentCompleted: number
}

export interface NormalizedIssue {
  readonly kind: "issue"
  readonly id: string
  readonly databaseId: number | null
  readonly repo: RepoId
  readonly number: number
  readonly title: string
  readonly state: "OPEN" | "CLOSED"
  readonly stateReason: string | null
  readonly url: string
  readonly author: string
  readonly body: string
  readonly labels: ReadonlyArray<string>
  readonly assignees: ReadonlyArray<string>
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt: string | null
  readonly commentCount: number
  readonly comments: ReadonlyArray<CommentItem>
  readonly parent: LinkedIssueRef | null
  readonly subIssuesSummary: SubIssuesSummary | null
  readonly subIssues: ReadonlyArray<NormalizedIssue>
  readonly blockedBy: ReadonlyArray<LinkedIssueRef>
  readonly blocking: ReadonlyArray<LinkedIssueRef>
}

export interface ReviewCommentItem {
  readonly author: string
  readonly body: string
  readonly createdAt: string
  readonly url: string
}

export interface ReviewThreadItem {
  readonly id: string
  readonly isResolved: boolean
  readonly isOutdated: boolean
  readonly path: string
  readonly line: number | null
  readonly originalLine?: number | null
  readonly comments: ReadonlyArray<ReviewCommentItem>
}

export interface ReviewItem {
  readonly author: string
  readonly state: string
  readonly body: string
  readonly submittedAt: string | null
}

export interface CheckItem {
  readonly kind?: "check_run" | "status_context"
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly description?: string | null
  readonly url: string | null
  readonly jobId?: number | null
  readonly workflow?: string | null
  readonly event?: string | null
  readonly runNumber?: number | null
  readonly startedAt?: string | null
  readonly completedAt?: string | null
}

export interface ChecksRollup {
  readonly state: string | null
  readonly total: number
  readonly fetched: number
  readonly truncated: boolean
  readonly passed: number
  readonly failed: number
  readonly cancelled: number
  readonly inProgress: number
  readonly queued: number
  readonly pending: number
  readonly skipped: number
  readonly neutral?: number
  readonly waiting?: number
  readonly uniqueJobs: number
  readonly events: ReadonlyArray<string>
  readonly checks: ReadonlyArray<CheckItem>
}

export interface PRFileItem {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly changeType: string
  readonly patch?: string | null
}

export interface PRCommitItem {
  readonly oid: string
  readonly abbreviatedOid: string
  readonly subject: string
  readonly messageHeadline: string
  readonly body: string
  readonly authoredDate: string
  readonly committedDate: string
  readonly author: string
  readonly checksState: string | null
}

export interface JobStepItem {
  readonly number: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
}

export interface JobDetail {
  readonly id: number
  readonly runId: number | null
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly url: string | null
  readonly steps: ReadonlyArray<JobStepItem>
}

export interface NormalizedPullRequest {
  readonly kind: "pull_request"
  readonly id: string
  readonly databaseId: number | null
  readonly repo: RepoId
  readonly number: number
  readonly title: string
  readonly state: "OPEN" | "CLOSED" | "MERGED"
  readonly isDraft: boolean
  readonly url: string
  readonly author: string
  readonly body: string
  readonly labels: ReadonlyArray<string>
  readonly assignees: ReadonlyArray<string>
  readonly headRefName: string
  readonly baseRefName: string
  readonly headOid: string | null
  readonly mergeable: string | null
  readonly mergeStateStatus: string | null
  readonly reviewDecision: string | null
  readonly reviewCount: number
  readonly reviewRequests: ReadonlyArray<string>
  readonly totalThreadCount: number
  readonly unresolvedThreadCount: number
  readonly additions: number
  readonly deletions: number
  readonly changedFiles: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly mergedAt: string | null
  readonly commentCount: number
  readonly comments: ReadonlyArray<CommentItem>
  readonly reviews: ReadonlyArray<ReviewItem>
  readonly reviewThreads: ReadonlyArray<ReviewThreadItem>
  readonly checks: ChecksRollup | null
  readonly closingIssues: ReadonlyArray<LinkedIssueRef>
}

export interface NotFoundBatchItem {
  readonly kind: "not_found"
  readonly repo: RepoId
  readonly number: number
  readonly reason: string
}

export type BatchItem = NormalizedIssue | NormalizedPullRequest | NotFoundBatchItem

export interface TelemetrySnapshot {
  readonly apiCalls: number
  readonly cacheHits: number
  readonly durationMs: number
  readonly rateLimitRemaining: number | null
  readonly rateLimitCost: number
}
