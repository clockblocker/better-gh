import { Data } from "effect"

export class GitHubAuthError extends Data.TaggedError("GitHubAuthError")<{
  readonly message: string
  readonly hint: string
}> {}

export class GitHubRateLimitError extends Data.TaggedError("GitHubRateLimitError")<{
  readonly message: string
  readonly status: number
  readonly retryAfterSeconds: number | undefined
  readonly resetAt: string | undefined
  readonly remaining: number | undefined
}> {}

export class GitHubHttpError extends Data.TaggedError("GitHubHttpError")<{
  readonly message: string
  readonly status: number
  readonly endpoint: string
  readonly retryable: boolean
  readonly body: string | undefined
}> {}

export class GitHubGraphQLError extends Data.TaggedError("GitHubGraphQLError")<{
  readonly message: string
  readonly errors: ReadonlyArray<{
    readonly message: string
    readonly type?: string
    readonly path?: ReadonlyArray<string | number>
  }>
  readonly hint: string | undefined
}> {}

export class GitHubNotFoundError extends Data.TaggedError("GitHubNotFoundError")<{
  readonly resource: string
  readonly hint: string
}> {}

export class RepoResolutionError extends Data.TaggedError("RepoResolutionError")<{
  readonly message: string
  readonly hint: string
}> {}

export class ForkSafetyError extends Data.TaggedError("ForkSafetyError")<{
  readonly targetRepo: string
  readonly viewerLogin: string
  readonly originRepo: string | undefined
  readonly message: string
  readonly hint: string
}> {}

export class RefParseError extends Data.TaggedError("RefParseError")<{
  readonly input: string
  readonly message: string
  readonly hint: string
}> {}

export class WayfinderConflictError extends Data.TaggedError("WayfinderConflictError")<{
  readonly code:
    | "ALREADY_CLAIMED"
    | "BLOCKED"
    | "ALREADY_CLOSED"
    | "CYCLE_DETECTED"
    | "INVALID_PLAN"
    | "EMPTY_FRONTIER"
    | "SECTION_MISSING"
    | "DUPLICATE_DECISION"
  readonly message: string
  readonly hint: string
  readonly details?: Record<string, unknown>
}> {}

export class SyncConflictError extends Data.TaggedError("SyncConflictError")<{
  readonly code:
    | "INVALID_PLAN"
    | "AMBIGUOUS_MARKER"
    | "UNCLOSED_MARKER"
    | "ORPHAN_END_MARKER"
    | "KIND_MISMATCH"
  readonly message: string
  readonly hint: string
  readonly details?: Record<string, unknown>
}> {}

export class CacheError extends Data.TaggedError("CacheError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export type BetterGhError =
  | GitHubAuthError
  | GitHubRateLimitError
  | GitHubHttpError
  | GitHubGraphQLError
  | GitHubNotFoundError
  | RepoResolutionError
  | ForkSafetyError
  | RefParseError
  | WayfinderConflictError
  | SyncConflictError
  | CacheError

export const formatAgentError = (error: BetterGhError): {
  readonly error: string
  readonly message: string
  readonly hint?: string
  readonly details?: Record<string, unknown>
} => {
  switch (error._tag) {
    case "GitHubAuthError":
      return { error: error._tag, message: error.message, hint: error.hint }
    case "GitHubRateLimitError":
      return {
        error: error._tag,
        message: error.message,
        hint: error.resetAt
          ? `GitHub rate limit hit. Resets at ${error.resetAt}. Use --cache <ttl> for repeated reads.`
          : "GitHub rate limit hit. Wait briefly and retry, or pass --cache 60s.",
        details: {
          status: error.status,
          retryAfterSeconds: error.retryAfterSeconds,
          resetAt: error.resetAt,
          remaining: error.remaining
        }
      }
    case "GitHubHttpError":
      return {
        error: error._tag,
        message: error.message,
        hint: error.retryable
          ? "Transient GitHub API failure after retries. Retry shortly."
          : error.status === 406
            ? "HTTP 406 (payload/diff too large or unsupported Accept header). Use --file filtering, --stat-only, or `bgh pr files`."
            : error.status === 404
              ? `HTTP 404 from ${error.endpoint}. Verify the repo, number, or job ID exists.`
              : `HTTP ${error.status} from ${error.endpoint}. Check repo access and token scopes.`,
        details: { status: error.status, endpoint: error.endpoint }
      }
    case "GitHubGraphQLError":
      return {
        error: error._tag,
        message: error.message,
        hint: error.hint ?? "Inspect GraphQL error list in details.",
        details: { errors: error.errors }
      }
    case "GitHubNotFoundError":
      return {
        error: error._tag,
        message: `Not found: ${error.resource}`,
        hint: error.hint
      }
    case "RepoResolutionError":
      return { error: error._tag, message: error.message, hint: error.hint }
    case "ForkSafetyError":
      return {
        error: error._tag,
        message: error.message,
        hint: error.hint,
        details: {
          targetRepo: error.targetRepo,
          viewerLogin: error.viewerLogin,
          originRepo: error.originRepo
        }
      }
    case "RefParseError":
      return {
        error: error._tag,
        message: `${error.message} (input: "${error.input}")`,
        hint: error.hint
      }
    case "WayfinderConflictError":
      return {
        error: `${error._tag}:${error.code}`,
        message: error.message,
        hint: error.hint,
        details: error.details
      }
    case "SyncConflictError":
      return {
        error: `${error._tag}:${error.code}`,
        message: error.message,
        hint: error.hint,
        details: error.details
      }
    case "CacheError":
      return {
        error: error._tag,
        message: error.message,
        hint: "Pass --no-cache to bypass the local cache."
      }
  }
}
