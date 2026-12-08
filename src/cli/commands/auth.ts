import { Effect } from "effect"
import { Command } from "effect/cli"
import { AuthService } from "../../services/Auth.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { emitOutput, readSharedConfig } from "../shared.ts"

const authTokenCommand = Command.make("token", {}, () =>
  Effect.gen(function* () {
    const shared = yield* readSharedConfig
    const auth = yield* AuthService
    const token = yield* auth.getToken
    yield* emitOutput(token, shared)
  })
).pipe(
  Command.withDescription(
    "Print the resolved GitHub auth token (raw, single line) via AuthService."
  )
)

const authStatusCommand = Command.make("status", {}, () =>
  Effect.gen(function* () {
    const shared = yield* readSharedConfig
    const auth = yield* AuthService
    const gh = yield* GitHubClient

    const resolved = yield* auth.resolveAuth
    const viewerStatus = yield* gh.getAuthStatus

    const payload = {
      authenticated: true,
      login: viewerStatus.login,
      source: resolved.source,
      rateLimit: viewerStatus.rateLimit
    }

    if (shared.format === "json" || shared.format === "jsonl") {
      yield* emitOutput(JSON.stringify(payload, null, 2), shared)
      return
    }

    const rl = viewerStatus.rateLimit
    const lines = [
      `Authenticated as @${viewerStatus.login} (source: ${resolved.source})`,
      rl
        ? `rate-limit: ${rl.remaining}/${rl.limit} remaining (resets ${rl.resetAt})`
        : `rate-limit: unavailable`
    ]
    yield* emitOutput(lines.join("\n"), shared)
  })
).pipe(
  Command.withDescription(
    "Verify GitHub authentication, token source, viewer login, and GraphQL rate limit."
  )
)

export const authCommand = Command.make("auth").pipe(
  Command.withDescription("Inspect GitHub authentication token and status (token, status)."),
  Command.withSubcommands([authTokenCommand, authStatusCommand])
)
