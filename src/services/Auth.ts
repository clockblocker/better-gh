import { Context, Effect, Layer, Ref } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { GitHubAuthError } from "../errors.ts"

export type AuthSource =
  | "env:BETTER_GH_TOKEN"
  | "env:GH_TOKEN"
  | "env:GITHUB_TOKEN"
  | "bgh-hosts"
  | "gh-hosts"
  | "gh-cli"
  | "static"

export interface BghHostEntry {
  readonly token: string
  readonly user?: string
  readonly updatedAt?: string
}

export const getBghConfigDir = (): string =>
  process.env.BGH_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "bgh")

export const getBghHostsPath = (): string => path.join(getBghConfigDir(), "hosts.json")

export const readBghHosts = (): Record<string, BghHostEntry> => {
  try {
    const hostsPath = getBghHostsPath()
    if (!fs.existsSync(hostsPath)) return {}
    const parsed = JSON.parse(fs.readFileSync(hostsPath, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return parsed as Record<string, BghHostEntry>
  } catch {
    return {}
  }
}

export const readBghHostEntry = (host = "github.com"): BghHostEntry | undefined => {
  const hosts = readBghHosts()
  const entry = hosts[host.toLowerCase()] ?? hosts[host]
  if (entry && typeof entry.token === "string" && entry.token.trim().length > 0) {
    return {
      token: entry.token.trim(),
      user: typeof entry.user === "string" && entry.user.trim() ? entry.user.trim() : undefined,
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : undefined
    }
  }
  return undefined
}

export const writeBghHostToken = (
  token: string,
  options?: { readonly host?: string; readonly user?: string }
): string => {
  const host = (options?.host ?? "github.com").toLowerCase()
  const dir = getBghConfigDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const hostsPath = getBghHostsPath()
  const current = readBghHosts()
  const next: Record<string, BghHostEntry> = {
    ...current,
    [host]: {
      token: token.trim(),
      ...(options?.user ? { user: options.user } : {}),
      updatedAt: new Date().toISOString()
    }
  }
  const tmpPath = `${hostsPath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    fs.chmodSync(tmpPath, 0o600)
  } catch {
    // Windows does not enforce POSIX chmod bits
  }
  fs.renameSync(tmpPath, hostsPath)
  try {
    fs.chmodSync(hostsPath, 0o600)
  } catch {
    // Best-effort
  }
  return hostsPath
}

export const deleteBghHostToken = (host = "github.com"): boolean => {
  const hostsPath = getBghHostsPath()
  if (!fs.existsSync(hostsPath)) return false
  const current = readBghHosts()
  const key = host.toLowerCase()
  if (!(key in current) && !(host in current)) return false
  delete current[key]
  delete current[host]
  fs.writeFileSync(hostsPath, `${JSON.stringify(current, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  })
  return true
}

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

      const fromBghHosts = readBghHostEntry("github.com")
      if (fromBghHosts) {
        const resolved: ResolvedAuth = { token: fromBghHosts.token, source: "bgh-hosts" }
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
        hint: "Run `bgh auth login --with-token`, set BETTER_GH_TOKEN / GH_TOKEN / GITHUB_TOKEN, or authenticate with `gh auth login`."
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
