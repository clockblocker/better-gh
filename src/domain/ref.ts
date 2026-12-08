import { Effect } from "effect"
import { RefParseError } from "../errors.ts"

export interface RepoId {
  readonly owner: string
  readonly name: string
}

export interface ParsedItemRef {
  readonly repo: RepoId | undefined
  readonly number: number
  readonly hintKind: "issue" | "pr" | "unknown"
}

export interface ResolvedItemRef {
  readonly repo: RepoId
  readonly number: number
  readonly hintKind: "issue" | "pr" | "unknown"
}

export const formatRepo = (repo: RepoId): string => `${repo.owner}/${repo.name}`

export const formatItemRef = (ref: ResolvedItemRef): string =>
  `${ref.repo.owner}/${ref.repo.name}#${ref.number}`

const REPO_SLUG_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/
const GH_URL_REPO_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/
const GH_SSH_REPO_RE =
  /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/
const GH_URL_ITEM_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull|pulls)\/(\d+)(?:[/?#].*)?$/
const REPO_PREFIXED_RANGE_RE =
  /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\.\.#?(\d+)$/
const REPO_PREFIXED_SINGLE_RE =
  /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/
const RANGE_RE = /^#?(\d+)\.\.#?(\d+)$/
const SINGLE_RE = /^#?(\d+)$/

const MAX_RANGE_SIZE = 200

export const parseRepoSlug = (input: string): RepoId | undefined => {
  const trimmed = input.trim().replace(/\.git$/, "")
  const slugMatch = trimmed.match(REPO_SLUG_RE)
  if (slugMatch) {
    return { owner: slugMatch[1]!, name: slugMatch[2]! }
  }
  const sshMatch = trimmed.match(GH_SSH_REPO_RE)
  if (sshMatch) {
    return { owner: sshMatch[1]!, name: sshMatch[2]! }
  }
  const urlMatch = trimmed.match(GH_URL_REPO_RE)
  if (urlMatch) {
    return { owner: urlMatch[1]!, name: urlMatch[2]! }
  }
  return undefined
}

const expandRange = (
  input: string,
  repo: RepoId | undefined,
  startStr: string,
  endStr: string
): Effect.Effect<ReadonlyArray<ParsedItemRef>, RefParseError> =>
  Effect.gen(function* () {
    const start = Number.parseInt(startStr, 10)
    const end = Number.parseInt(endStr, 10)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end <= 0) {
      return yield* new RefParseError({
        input,
        message: "Range endpoints must be positive issue/PR numbers.",
        hint: "Use e.g. 275..286 or owner/repo#275..286."
      })
    }
    const lo = Math.min(start, end)
    const hi = Math.max(start, end)
    const count = hi - lo + 1
    if (count > MAX_RANGE_SIZE) {
      return yield* new RefParseError({
        input,
        message: `Range ${lo}..${hi} expands to ${count} items (max ${MAX_RANGE_SIZE}).`,
        hint: "Split into smaller ranges or use `better-gh issue list` / `better-gh search`."
      })
    }
    const step = start <= end ? 1 : -1
    const out: Array<ParsedItemRef> = []
    for (let n = start; step > 0 ? n <= end : n >= end; n += step) {
      out.push({ repo, number: n, hintKind: "unknown" })
    }
    return out
  })

const parseSingleToken = (
  token: string
): Effect.Effect<ReadonlyArray<ParsedItemRef>, RefParseError> => {
  const trimmed = token.trim()
  if (trimmed.length === 0) {
    return Effect.succeed([])
  }

  const urlMatch = trimmed.match(GH_URL_ITEM_RE)
  if (urlMatch) {
    const owner = urlMatch[1]!
    const name = urlMatch[2]!
    const kindSeg = urlMatch[3]!
    const num = Number.parseInt(urlMatch[4]!, 10)
    return Effect.succeed([
      {
        repo: { owner, name },
        number: num,
        hintKind: kindSeg === "issues" ? "issue" : "pr"
      }
    ])
  }

  const repoRangeMatch = trimmed.match(REPO_PREFIXED_RANGE_RE)
  if (repoRangeMatch) {
    return expandRange(
      trimmed,
      { owner: repoRangeMatch[1]!, name: repoRangeMatch[2]! },
      repoRangeMatch[3]!,
      repoRangeMatch[4]!
    )
  }

  const repoSingleMatch = trimmed.match(REPO_PREFIXED_SINGLE_RE)
  if (repoSingleMatch) {
    return Effect.succeed([
      {
        repo: { owner: repoSingleMatch[1]!, name: repoSingleMatch[2]! },
        number: Number.parseInt(repoSingleMatch[3]!, 10),
        hintKind: "unknown"
      }
    ])
  }

  const rangeMatch = trimmed.match(RANGE_RE)
  if (rangeMatch) {
    return expandRange(trimmed, undefined, rangeMatch[1]!, rangeMatch[2]!)
  }

  const singleMatch = trimmed.match(SINGLE_RE)
  if (singleMatch) {
    const n = Number.parseInt(singleMatch[1]!, 10)
    if (n <= 0) {
      return Effect.fail(
        new RefParseError({
          input: trimmed,
          message: "Issue/PR number must be > 0.",
          hint: "Pass a positive number like 275, #275, 275..286, or a GitHub URL."
        })
      )
    }
    return Effect.succeed([{ repo: undefined, number: n, hintKind: "unknown" }])
  }

  return Effect.fail(
    new RefParseError({
      input: trimmed,
      message: "Unrecognized GitHub issue/PR reference.",
      hint: "Accepted forms: 275, #275, 275..286, 275,277, owner/repo#275, or https://github.com/owner/repo/issues/275."
    })
  )
}

const REPO_STICKY_PREFIX_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(.+)$/

export const parseRefSpecs = (
  inputs: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<ParsedItemRef>, RefParseError> =>
  Effect.gen(function* () {
    const expandedTokens: Array<{ readonly token: string; readonly stickyRepo?: RepoId }> = []

    for (const rawInput of inputs) {
      const trimmedInput = rawInput.trim()
      if (trimmedInput.length === 0) continue

      // Carry forward `owner/repo#` across comma-separated numbers/ranges inside an argument,
      // e.g. `clockblocker/reflect-cpp#209,274,275..277`
      const parts = trimmedInput.split(",").map((p) => p.trim()).filter((p) => p.length > 0)
      let stickyRepo: RepoId | undefined
      for (const part of parts) {
        const prefixMatch = part.match(REPO_STICKY_PREFIX_RE)
        if (prefixMatch) {
          stickyRepo = { owner: prefixMatch[1]!, name: prefixMatch[2]! }
          expandedTokens.push({ token: part })
        } else if (GH_URL_ITEM_RE.test(part)) {
          // Full URL overrides sticky prefix for this element
          expandedTokens.push({ token: part })
        } else if (stickyRepo) {
          expandedTokens.push({ token: part, stickyRepo })
        } else {
          expandedTokens.push({ token: part })
        }
      }
    }

    if (expandedTokens.length === 0) {
      return yield* new RefParseError({
        input: "",
        message: "At least one issue/PR reference is required.",
        hint: "Pass e.g. `275`, `275..286`, `owner/repo#209,274`, or a GitHub URL."
      })
    }

    const parsed: Array<ParsedItemRef> = []
    for (const entry of expandedTokens) {
      const items = yield* parseSingleToken(entry.token)
      for (const item of items) {
        parsed.push({
          ...item,
          repo: item.repo ?? entry.stickyRepo
        })
      }
    }

    // Deduplicate while preserving order
    const seen = new Set<string>()
    const deduped: Array<ParsedItemRef> = []
    for (const item of parsed) {
      const key = `${item.repo ? formatRepo(item.repo) : "@default"}#${item.number}`
      if (!seen.has(key)) {
        seen.add(key)
        deduped.push(item)
      }
    }
    return deduped
  })

export const parseSingleRef = (
  input: string
): Effect.Effect<ParsedItemRef, RefParseError> =>
  Effect.gen(function* () {
    const refs = yield* parseRefSpecs([input])
    if (refs.length !== 1) {
      return yield* new RefParseError({
        input,
        message: `Expected a single reference, got ${refs.length}.`,
        hint: "Pass a single number, owner/repo#number, or GitHub URL."
      })
    }
    return refs[0]!
  })

export const parseTtlSeconds = (input: string | undefined): Effect.Effect<number, RefParseError> => {
  if (!input) return Effect.succeed(0)
  const trimmed = input.trim().toLowerCase()
  if (trimmed === "0" || trimmed === "off" || trimmed === "false" || trimmed === "none") {
    return Effect.succeed(0)
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/)
  if (!match) {
    return Effect.fail(
      new RefParseError({
        input,
        message: "Invalid cache TTL duration.",
        hint: "Use e.g. 30s, 5m, 1h, or off."
      })
    )
  }
  const val = Number.parseFloat(match[1]!)
  const unit = match[2] ?? "s"
  const mult =
    unit === "ms" ? 0.001 : unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400
  return Effect.succeed(Math.max(0, Math.round(val * mult)))
}
