import { Context, Effect, Layer, Ref } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { GitHubAuthError } from "../errors.ts"

export interface AuthServiceShape {
  readonly getToken: Effect.Effect<string, GitHubAuthError>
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
    const cachedToken = yield* Ref.make<string | undefined>(undefined)

    const resolveToken: Effect.Effect<string, GitHubAuthError> = Effect.gen(function* () {
      const existing = yield* Ref.get(cachedToken)
      if (existing) return existing

      const fromEnv =
        process.env.BETTER_GH_TOKEN?.trim() ||
        process.env.GH_TOKEN?.trim() ||
        process.env.GITHUB_TOKEN?.trim()

      if (fromEnv) {
        yield* Ref.set(cachedToken, fromEnv)
        return fromEnv
      }

      const fromHosts = readGhHostsToken()
      if (fromHosts) {
        yield* Ref.set(cachedToken, fromHosts)
        return fromHosts
      }

      const fromGhCli = yield* runGhAuthToken()
      if (fromGhCli) {
        yield* Ref.set(cachedToken, fromGhCli)
        return fromGhCli
      }

      return yield* new GitHubAuthError({
        message: "No GitHub authentication token found.",
        hint: "Set GH_TOKEN / GITHUB_TOKEN or authenticate with `gh auth login`."
      })
    })

    return { getToken: resolveToken }
  })
)

export const makeStaticAuthLayer = (token: string): Layer.Layer<AuthService> =>
  Layer.succeed(AuthService, { getToken: Effect.succeed(token) })
