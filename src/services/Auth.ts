import { Context, Effect, Layer, Ref } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { GitHubAuthError } from "../errors.ts"

export type AuthSource =
  | "env:BETTER_GH_TOKEN"
  | "env:GH_TOKEN"
  | "env:GITHUB_TOKEN"
  | "gh-hosts"
  | "gh-cli"
  | "static"

export interface ResolvedAuth {
  readonly token: string
  readonly source: AuthSource
}

export interface AuthServiceShape {
  readonly getToken: Effect.Effect<string, GitHubAuthError>
  readonly resolveAuth: Effect.Effect<ResolvedAuth, GitHubAuthError>
}

export class AuthService extends Context.Service<AuthService, AuthServiceShape>()(
  "better-gh/AuthService"
) {}

const readGhHostsToken = (): string | undefined => {
  try {
    const configDir = process.env.GH_CONFIG_DIR ?? path.join(os.homedir(), ".config", "gh")
    const hostsPath = path.join(configDir, "hosts.yml")
    if (!fs.existsSync(hostsPath)) return undefined
    const raw = fs.readFileSync(hostsPath, "utf8")
    // Lightweight YAML extraction for github.com oauth_token
    const lines = raw.split(/\r?\n/)
    let inGithub = false
    for (const line of lines) {
      if (/^github\.com\s*:/.test(line)) {
        inGithub = true
        continue
      }
      if (inGithub && /^\S/.test(line)) {
        inGithub = false
      }
      if (inGithub) {
        const m = line.match(/^\s+oauth_token\s*:\s*["']?([^"'\s#]+)["']?/)
        if (m && m[1]) return m[1]
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

const runGhAuthToken = (): Effect.Effect<string | undefined, never> =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn(["gh", "auth", "token"], {
        stdout: "pipe",
        stderr: "pipe"
      })
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited
      ])
      if (exitCode !== 0) return undefined
      const token = stdout.trim()
      return token.length > 0 ? token : undefined
    },
    catch: () => undefined
  }).pipe(Effect.catch(() => Effect.succeed(undefined)))

export const AuthLive: Layer.Layer<AuthService> = Layer.effect(
  AuthService,
  Effect.gen(function* () {
    const cachedAuth = yield* Ref.make<ResolvedAuth | undefined>(undefined)

    const resolveAuth: Effect.Effect<ResolvedAuth, GitHubAuthError> = Effect.gen(function* () {
      const existing = yield* Ref.get(cachedAuth)
      if (existing) return existing

      const betterGhToken = process.env.BETTER_GH_TOKEN?.trim()
      if (betterGhToken) {
        const resolved: ResolvedAuth = { token: betterGhToken, source: "env:BETTER_GH_TOKEN" }
        yield* Ref.set(cachedAuth, resolved)
        return resolved
      }

      const ghToken = process.env.GH_TOKEN?.trim()
      if (ghToken) {
        const resolved: ResolvedAuth = { token: ghToken, source: "env:GH_TOKEN" }
        yield* Ref.set(cachedAuth, resolved)
        return resolved
      }

      const githubToken = process.env.GITHUB_TOKEN?.trim()
      if (githubToken) {
        const resolved: ResolvedAuth = { token: githubToken, source: "env:GITHUB_TOKEN" }
        yield* Ref.set(cachedAuth, resolved)
        return resolved
      }

      const fromHosts = readGhHostsToken()
      if (fromHosts) {
        const resolved: ResolvedAuth = { token: fromHosts, source: "gh-hosts" }
        yield* Ref.set(cachedAuth, resolved)
        return resolved
      }

      const fromGhCli = yield* runGhAuthToken()
      if (fromGhCli) {
        const resolved: ResolvedAuth = { token: fromGhCli, source: "gh-cli" }
        yield* Ref.set(cachedAuth, resolved)
        return resolved
      }

      return yield* new GitHubAuthError({
        message: "No GitHub authentication token found.",
        hint: "Set BETTER_GH_TOKEN / GH_TOKEN / GITHUB_TOKEN, configure ~/.config/gh/hosts.yml, or authenticate with `gh auth login`."
      })
    })

    const getToken: Effect.Effect<string, GitHubAuthError> = resolveAuth.pipe(
      Effect.map((r) => r.token)
    )

    return { getToken, resolveAuth }
  })
)

export const makeStaticAuthLayer = (
  token: string,
  source: AuthSource = "static"
): Layer.Layer<AuthService> =>
  Layer.succeed(AuthService, {
    getToken: Effect.succeed(token),
    resolveAuth: Effect.succeed({ token, source })
  })
