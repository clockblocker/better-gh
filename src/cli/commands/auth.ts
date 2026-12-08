import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import * as fs from "node:fs"
import * as path from "node:path"
import { GitHubAuthError, RefParseError } from "../../errors.ts"
import {
  AuthService,
  deleteBghHostToken,
  getBghHostsPath,
  readBghHostEntry,
  readBghHosts,
  writeBghHostToken
} from "../../services/Auth.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { emitOutput, readSharedConfig } from "../shared.ts"

const readStdinAll = (): Effect.Effect<string, never> =>
  Effect.tryPromise({
    try: async () => await new Response(Bun.stdin.stream()).text(),
    catch: () => ""
  }).pipe(Effect.catch(() => Effect.succeed("")))

const verifyTokenWithGitHub = (token: string): Effect.Effect<string, GitHubAuthError> =>
  Effect.tryPromise({
    try: async () => {
      const endpoint = process.env.BETTER_GH_GRAPHQL_URL ?? "https://api.github.com/graphql"
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "better-gh/cli"
        },
        body: JSON.stringify({ query: "query { viewer { login } }" })
      })
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`)
      }
      const parsed = (await resp.json()) as {
        readonly data?: { readonly viewer?: { readonly login?: string } }
        readonly errors?: ReadonlyArray<{ readonly message?: string }>
      }
      const login = parsed.data?.viewer?.login
      if (!login) {
        const msg = parsed.errors?.[0]?.message ?? "GraphQL viewer query returned no login"
        throw new Error(msg)
      }
      return login
    },
    catch: (cause) =>
      new GitHubAuthError({
        message: `Token validation failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        hint: "Verify the GitHub token is valid and not expired (or pass --no-verify to save offline)."
      })
  })

const resolveBghExecutableForGit = (): string => {
  const execBase = path.basename(process.execPath).toLowerCase()
  const isStandaloneBgh =
    execBase === "bgh" || execBase === "bgh.exe" || execBase === "better-gh" || execBase === "better-gh.exe"
  const raw = isStandaloneBgh ? process.execPath : (Bun.which("bgh") ?? process.execPath)
  return raw.replace(/\\/g, "/")
}

const quoteForGitShell = (exe: string): string =>
  /\s/.test(exe) ? `"${exe}"` : exe

const configureGitCredentialHelper = (
  bghExe: string,
  hosts: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<{ readonly url: string; readonly helper: string }>, RefParseError> =>
  Effect.tryPromise({
    try: async () => {
      const helperValue = `!${quoteForGitShell(bghExe)} auth git-credential`
      const configured: Array<{ readonly url: string; readonly helper: string }> = []
      for (const host of hosts) {
        const url = `https://${host}`
        const key = `credential.${url}.helper`
        // Clear any existing per-host helpers (exit 5 means key did not exist, which is fine)
        await Bun.spawn(["git", "config", "--global", "--unset-all", key], {
          stdout: "pipe",
          stderr: "pipe"
        }).exited
        // Empty entry resets inherited system helpers (e.g. interactive GCM modal) before adding bgh
        for (const val of ["", helperValue]) {
          const proc = Bun.spawn(["git", "config", "--global", "--add", key, val], {
            stdout: "pipe",
            stderr: "pipe"
          })
          const [stderr, exitCode] = await Promise.all([
            new Response(proc.stderr).text(),
            proc.exited
          ])
          if (exitCode !== 0) {
            throw new Error(`git config failed for ${key}: ${stderr.trim()}`)
          }
        }
        configured.push({ url, helper: helperValue })
      }
      return configured
    },
    catch: (cause) =>
      new RefParseError({
        input: "setup-git",
        message: cause instanceof Error ? cause.message : String(cause),
        hint: "Verify `git` is installed and your global ~/.gitconfig is writable."
      })
  })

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

const authLoginCommand = Command.make(
  "login",
  {
    withToken: Flag.Boolean("with-token").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Read the GitHub token from stdin.")
    ),
    tokenFile: Flag.String("token-file").pipe(
      Flag.optional,
      Flag.withDescription("Read the GitHub token from a local file path.")
    ),
    hostname: Flag.String("hostname").pipe(
      Flag.withDefault("github.com"),
      Flag.withDescription("GitHub hostname to store credentials for (default: github.com).")
    ),
    noVerify: Flag.Boolean("no-verify").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Skip live GraphQL viewer check before saving.")
    ),
    setupGit: Flag.Boolean("setup-git").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Also register `bgh auth git-credential` as the global git helper for github.com.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const tokenFile = Option.getOrUndefined(config.tokenFile)
      let rawToken = ""

      if (tokenFile) {
        rawToken = yield* Effect.try({
          try: () => fs.readFileSync(tokenFile, "utf8"),
          catch: (cause) =>
            new RefParseError({
              input: tokenFile,
              message: `Could not read --token-file "${tokenFile}": ${cause instanceof Error ? cause.message : String(cause)}`,
              hint: "Check the file path and permissions."
            })
        })
      } else if (config.withToken) {
        rawToken = yield* readStdinAll()
      } else {
        return yield* new RefParseError({
          input: "login",
          message: "Specify --with-token (reads token from stdin) or --token-file <path>.",
          hint: "Example: echo $TOKEN | bgh auth login --with-token --setup-git"
        })
      }

      const token = rawToken.trim()
      if (!token) {
        return yield* new GitHubAuthError({
          message: "Empty GitHub token provided.",
          hint: "Pipe a valid personal access token to `bgh auth login --with-token`."
        })
      }

      const login = config.noVerify ? undefined : yield* verifyTokenWithGitHub(token)
      const hostsPath = writeBghHostToken(token, { host: config.hostname, user: login })

      let gitConfigured: ReadonlyArray<{ readonly url: string; readonly helper: string }> = []
      if (config.setupGit) {
        const bghExe = resolveBghExecutableForGit()
        gitConfigured = yield* configureGitCredentialHelper(bghExe, [
          config.hostname,
          ...(config.hostname.toLowerCase() === "github.com" ? ["gist.github.com"] : [])
        ])
      }

      const payload = {
        authenticated: true,
        host: config.hostname.toLowerCase(),
        login: login ?? null,
        storedAt: hostsPath,
        gitConfigured
      }

      if (shared.format === "json" || shared.format === "jsonl") {
        yield* emitOutput(JSON.stringify(payload, null, 2), shared)
        return
      }

      const who = login ? ` as @${login}` : ""
      const gitNote = gitConfigured.length > 0 ? " + configured git credential helper" : ""
      yield* emitOutput(`Logged in to ${payload.host}${who} (saved to ${hostsPath})${gitNote}.`, shared)
    })
).pipe(
  Command.withDescription(
    "Persist a GitHub token to ~/.config/bgh/hosts.json (--with-token or --token-file, optional --setup-git)."
  )
)

const authLogoutCommand = Command.make(
  "logout",
  {
    hostname: Flag.String("hostname").pipe(
      Flag.withDefault("github.com"),
      Flag.withDescription("GitHub hostname to remove from ~/.config/bgh/hosts.json.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const removed = deleteBghHostToken(config.hostname)
      const payload = {
        loggedOut: removed,
        host: config.hostname.toLowerCase(),
        hostsPath: getBghHostsPath()
      }
      if (shared.format === "json" || shared.format === "jsonl") {
        yield* emitOutput(JSON.stringify(payload, null, 2), shared)
        return
      }
      yield* emitOutput(
        removed
          ? `Removed stored credentials for ${payload.host} from ${payload.hostsPath}.`
          : `No stored credentials found for ${payload.host} in ${payload.hostsPath}.`,
        shared
      )
    })
).pipe(Command.withDescription("Remove stored GitHub credentials from ~/.config/bgh/hosts.json."))

const authSetupGitCommand = Command.make(
  "setup-git",
  {
    hostname: Flag.String("hostname").pipe(
      Flag.withDefault("github.com"),
      Flag.withDescription("GitHub hostname to configure (default: github.com + gist.github.com).")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Preview git config changes without writing ~/.gitconfig.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const bghExe = resolveBghExecutableForGit()
      const hosts = [
        config.hostname,
        ...(config.hostname.toLowerCase() === "github.com" ? ["gist.github.com"] : [])
      ]
      const helperValue = `!${quoteForGitShell(bghExe)} auth git-credential`

      if (config.dryRun) {
        const preview = {
          dryRun: true,
          bghExecutable: bghExe,
          entries: hosts.map((h) => ({ url: `https://${h}`, helper: helperValue }))
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Configure global git credential helper: ${helperValue} for ${hosts.join(", ")}`
            : JSON.stringify(preview, null, 2),
          shared
        )
        return
      }

      const configured = yield* configureGitCredentialHelper(bghExe, hosts)
      const payload = { configured: true, bghExecutable: bghExe, entries: configured }
      yield* emitOutput(
        shared.format === "compact"
          ? `Configured global git credential helper (${helperValue}) for ${hosts.join(", ")}.`
          : JSON.stringify(payload, null, 2),
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Configure git globally to authenticate github.com HTTPS operations via `bgh auth git-credential`."
  )
)

const authGitCredentialCommand = Command.make(
  "git-credential",
  {
    operation: Argument.Literals("operation", ["get", "store", "erase"]).pipe(
      Argument.withDescription("Git credential helper operation: get, store, or erase.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      if (config.operation !== "get") {
        // Store and erase are intentional no-ops (matching `gh auth git-credential`)
        return
      }

      const stdinText = yield* readStdinAll()
      const attrs: Record<string, string> = {}
      for (const rawLine of stdinText.split(/\r?\n/)) {
        const eq = rawLine.indexOf("=")
        if (eq > 0) {
          const k = rawLine.slice(0, eq).trim()
          const v = rawLine.slice(eq + 1).trim()
          if (k) attrs[k] = v
        }
      }

      const protocol = (attrs["protocol"] ?? "").toLowerCase()
      const host = (attrs["host"] ?? "").toLowerCase()
      if (protocol !== "https" || !host) return

      const knownHosts = new Set(["github.com", "gist.github.com", ...Object.keys(readBghHosts())])
      if (!knownHosts.has(host)) return

      const auth = yield* AuthService
      const tokenOpt = yield* auth.getToken.pipe(Effect.option)
      if (Option.isNone(tokenOpt)) return

      const stored = readBghHostEntry(host) ?? readBghHostEntry("github.com")
      const username = stored?.user ?? "x-access-token"

      const out = [
        `protocol=https`,
        `host=${host}`,
        `username=${username}`,
        `password=${tokenOpt.value}`,
        ""
      ].join("\n")
      process.stdout.write(out)
    })
).pipe(
  Command.withDescription(
    "Git credential helper protocol handler (`get`, `store`, `erase`) backed by bgh AuthService."
  )
)

export const authCommand = Command.make("auth").pipe(
  Command.withDescription(
    "Manage GitHub authentication and git credential helper (login, logout, token, status, setup-git, git-credential)."
  ),
  Command.withSubcommands([
    authLoginCommand,
    authLogoutCommand,
    authTokenCommand,
    authStatusCommand,
    authSetupGitCommand,
    authGitCredentialCommand
  ])
)
