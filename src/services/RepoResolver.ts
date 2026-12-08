import { Context, Effect, Layer } from "effect"
import {
  formatRepo,
  parseRepoSlug,
  type ParsedItemRef,
  type RepoId,
  type ResolvedItemRef
} from "../domain/ref.ts"
import { ForkSafetyError, RepoResolutionError } from "../errors.ts"

export interface GitRemotesInfo {
  readonly origin: RepoId | undefined
  readonly upstream: RepoId | undefined
  readonly all: Readonly<Record<string, RepoId>>
}

export interface RepoResolverShape {
  readonly getGitRemotes: Effect.Effect<GitRemotesInfo>
  readonly getCurrentBranch: Effect.Effect<string | undefined>
  readonly resolveRepo: (override?: string) => Effect.Effect<RepoId, RepoResolutionError>
  readonly resolveRefs: (
    refs: ReadonlyArray<ParsedItemRef>,
    override?: string
  ) => Effect.Effect<ReadonlyArray<ResolvedItemRef>, RepoResolutionError>
  readonly assertWriteSafe: (options: {
    readonly target: RepoId
    readonly viewerLogin: string
    readonly allowExternal: boolean
  }) => Effect.Effect<void, ForkSafetyError>
}

export class RepoResolver extends Context.Service<RepoResolver, RepoResolverShape>()(
  "better-gh/RepoResolver"
) {}

const PROTECTED_SKILL_REPOS = new Set(["mattpocock/skills"])

const readGitRemotesFromCwd = (): Effect.Effect<GitRemotesInfo> =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn(["git", "remote", "-v"], {
        stdout: "pipe",
        stderr: "pipe"
      })
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited
      ])
      if (exitCode !== 0) {
        return { origin: undefined, upstream: undefined, all: {} }
      }
      const all: Record<string, RepoId> = {}
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 2) continue
        const remoteName = parts[0]!
        const remoteUrl = parts[1]!
        if (!all[remoteName]) {
          const parsed = parseRepoSlug(remoteUrl)
          if (parsed) all[remoteName] = parsed
        }
      }
      return {
        origin: all["origin"],
        upstream: all["upstream"],
        all
      }
    },
    catch: () => ({ origin: undefined, upstream: undefined, all: {} })
  }).pipe(
    Effect.catch(() => Effect.succeed({ origin: undefined, upstream: undefined, all: {} }))
  )

const readCurrentBranchFromCwd = (): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
        stdout: "pipe",
        stderr: "pipe"
      })
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited
      ])
      if (exitCode !== 0) return undefined
      const b = stdout.trim()
      return b && b !== "HEAD" ? b : undefined
    },
    catch: () => undefined
  }).pipe(Effect.catch(() => Effect.succeed(undefined)))

export const makeRepoResolver = (
  getRemotes: Effect.Effect<GitRemotesInfo>,
  getCurrentBranch: Effect.Effect<string | undefined> = Effect.succeed(undefined)
): RepoResolverShape => {
  const resolveRepo = (override?: string): Effect.Effect<RepoId, RepoResolutionError> =>
    Effect.gen(function* () {
      const candidate = override?.trim() || process.env.BETTER_GH_REPO?.trim() || process.env.GH_REPO?.trim()
      if (candidate) {
        const parsed = parseRepoSlug(candidate)
        if (!parsed) {
          return yield* new RepoResolutionError({
            message: `Invalid repository specifier "${candidate}".`,
            hint: "Pass --repo owner/name (e.g. --repo clockblocker/reflect-cpp)."
          })
        }
        return parsed
      }

      const remotes = yield* getRemotes
      if (remotes.origin) return remotes.origin
      const firstRemote = Object.values(remotes.all)[0]
      if (firstRemote) return firstRemote

      return yield* new RepoResolutionError({
        message: "Could not infer GitHub repository from current directory.",
        hint: "Pass --repo owner/name (or set BETTER_GH_REPO / GH_REPO), or pass full GitHub URLs / owner/repo#123."
      })
    })

  const resolveRefs = (
    refs: ReadonlyArray<ParsedItemRef>,
    override?: string
  ): Effect.Effect<ReadonlyArray<ResolvedItemRef>, RepoResolutionError> =>
    Effect.gen(function* () {
      const needsDefault = refs.some((r) => r.repo === undefined)
      const defaultRepo = needsDefault ? yield* resolveRepo(override) : undefined
      return refs.map((r) => ({
        repo: r.repo ?? defaultRepo!,
        number: r.number,
        hintKind: r.hintKind
      }))
    })

  const assertWriteSafe = (options: {
    readonly target: RepoId
    readonly viewerLogin: string
    readonly allowExternal: boolean
  }): Effect.Effect<void, ForkSafetyError> =>
    Effect.gen(function* () {
      if (options.allowExternal) return

      const targetSlug = formatRepo(options.target)
      const lowerSlug = targetSlug.toLowerCase()
      const viewerLower = options.viewerLogin.toLowerCase()
      const ownerMatchesViewer = options.target.owner.toLowerCase() === viewerLower

      if (PROTECTED_SKILL_REPOS.has(lowerSlug) && !ownerMatchesViewer) {
        return yield* new ForkSafetyError({
          targetRepo: targetSlug,
          viewerLogin: options.viewerLogin,
          originRepo: undefined,
          message: `Refusing to write to upstream skills repository "${targetSlug}" as @${options.viewerLogin}.`,
          hint: "Target your own repo with --repo <owner>/<repo>, or pass --allow-external if truly intentional."
        })
      }

      const remotes = yield* getRemotes
      const originSlug = remotes.origin ? formatRepo(remotes.origin) : undefined
      const upstreamSlug = remotes.upstream ? formatRepo(remotes.upstream) : undefined

      // Fork trap: origin belongs to viewer, target is upstream owned by someone else
      if (
        !ownerMatchesViewer &&
        upstreamSlug &&
        upstreamSlug.toLowerCase() === lowerSlug &&
        originSlug &&
        originSlug.toLowerCase() !== lowerSlug
      ) {
        return yield* new ForkSafetyError({
          targetRepo: targetSlug,
          viewerLogin: options.viewerLogin,
          originRepo: originSlug,
          message: `Fork safety check: target "${targetSlug}" matches git remote 'upstream', while 'origin' is "${originSlug}".`,
          hint: `Use --repo ${originSlug} to write to your fork, or pass --allow-external to explicitly target upstream.`
        })
      }

      // General external repo guard if neither owned by viewer nor matching origin
      if (
        !ownerMatchesViewer &&
        (!originSlug || originSlug.toLowerCase() !== lowerSlug)
      ) {
        return yield* new ForkSafetyError({
          targetRepo: targetSlug,
          viewerLogin: options.viewerLogin,
          originRepo: originSlug,
          message: `Safety check: target repo "${targetSlug}" is not owned by @${options.viewerLogin} and is not your git 'origin'.`,
          hint: "Pass --allow-external to confirm writing to an external repository."
        })
      }
    })

  return {
    getGitRemotes: getRemotes,
    getCurrentBranch,
    resolveRepo,
    resolveRefs,
    assertWriteSafe
  }
}

export const RepoResolverLive: Layer.Layer<RepoResolver> = Layer.succeed(
  RepoResolver,
  makeRepoResolver(readGitRemotesFromCwd(), readCurrentBranchFromCwd())
)

export const makeMockRepoResolverLayer = (
  remotes: GitRemotesInfo,
  currentBranch?: string
): Layer.Layer<RepoResolver> =>
  Layer.succeed(
    RepoResolver,
    makeRepoResolver(Effect.succeed(remotes), Effect.succeed(currentBranch))
  )
