import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { formatRepo, type RepoId } from "../../domain/ref.ts"
import { RefParseError } from "../../errors.ts"
import { renderBatchItems, type DetailLevel } from "../../format/render.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { detailFlag, emitOutput, parseCommaList, readSharedConfig } from "../shared.ts"

export interface SearchQueryOptions {
  readonly repo?: RepoId
  readonly allRepos?: boolean
  readonly type?: "all" | "issue" | "pr"
  readonly state?: "all" | "open" | "closed" | "merged"
  readonly labels?: ReadonlyArray<string>
}

export const buildSearchQuery = (rawQuery: string, options: SearchQueryOptions): string => {
  const trimmed = rawQuery.trim()
  const qualifiers: Array<string> = []

  const hasRepoQualifier = /\brepo:\S+/i.test(trimmed) || /\borg:\S+/i.test(trimmed)
  if (!options.allRepos && !hasRepoQualifier && options.repo) {
    qualifiers.push(`repo:${formatRepo(options.repo)}`)
  }

  const hasTypeQualifier = /\b(?:is|type):(?:issue|pr)\b/i.test(trimmed)
  if (options.type && options.type !== "all" && !hasTypeQualifier) {
    qualifiers.push(`is:${options.type}`)
  }

  const hasStateQualifier = /\bis:(?:open|closed|merged)\b/i.test(trimmed)
  if (options.state && options.state !== "all" && !hasStateQualifier) {
    qualifiers.push(`is:${options.state}`)
  }

  if (options.labels && options.labels.length > 0) {
    const lowerQuery = trimmed.toLowerCase()
    for (const rawLabel of options.labels) {
      const lbl = rawLabel.trim()
      if (!lbl) continue
      const escaped = lbl.replace(/"/g, '\\"')
      const token = /[\s"]/.test(lbl) ? `label:"${escaped}"` : `label:${escaped}`
      if (
        !lowerQuery.includes(`label:${lbl.toLowerCase()}`) &&
        !lowerQuery.includes(`label:"${lbl.toLowerCase()}"`)
      ) {
        qualifiers.push(token)
      }
    }
  }

  if (trimmed.length > 0) {
    qualifiers.push(trimmed)
  }

  return qualifiers.join(" ")
}

export const searchCommand = Command.make(
  "search",
  {
    query: Argument.String("query").pipe(
      Argument.optional,
      Argument.withDescription("GitHub search query (e.g. 'moqx' or 'is:open label:wayfinder:prototype').")
    ),
    type: Flag.Literals("type", ["all", "issue", "pr"]).pipe(
      Flag.withAlias("t"),
      Flag.withDefault("all" as const),
      Flag.withDescription("Filter by kind: issue, pr, or all (auto-injects is:issue / is:pr).")
    ),
    state: Flag.Literals("state", ["all", "open", "closed", "merged"]).pipe(
      Flag.withDefault("all" as const),
      Flag.withDescription("Filter by state: open, closed, merged, or all (auto-injects is:<state>).")
    ),
    label: Flag.String("label").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Comma-separated label filter(s) (auto-injects label:... qualifiers).")
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("L"),
      Flag.withDefault(20),
      Flag.withDescription("Maximum results to return (auto-paginates cleanly up to 500).")
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fetch all results (up to 500, auto-paginated in lightweight batches).")
    ),
    allRepos: Flag.Boolean("all-repos").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not auto-scope query to the resolved repository.")
    ),
    detail: detailFlag("index")
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const rawQuery = Option.getOrElse(config.query, () => "")
      const hasRepoQualifier = /\brepo:\S+/i.test(rawQuery) || /\borg:\S+/i.test(rawQuery)
      const repoOpt =
        !config.allRepos && !hasRepoQualifier
          ? yield* resolver.resolveRepo(shared.repo).pipe(Effect.option)
          : Option.none<RepoId>()

      const fullQuery = buildSearchQuery(rawQuery, {
        repo: Option.getOrUndefined(repoOpt),
        allRepos: config.allRepos,
        type: config.type,
        state: config.state,
        labels: parseCommaList(config.label)
      })

      if (fullQuery.trim().length === 0) {
        return yield* new RefParseError({
          input: rawQuery,
          message: "Search query is empty.",
          hint: "Pass a query string or at least one filter such as --type issue, --state open, or --label <name>."
        })
      }

      const result = yield* gh.search(fullQuery, {
        limit: config.all ? 500 : config.limit,
        includeBodies: config.detail !== "index" || shared.format !== "compact",
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              query: fullQuery,
              totalCount: result.totalCount,
              count: result.items.length,
              items: result.items
            },
            null,
            2
          ),
          shared
        )
        return
      }

      const renderedItems = renderBatchItems(result.items, {
        format: shared.format,
        detail: config.detail as DetailLevel,
        maxChars: shared.maxChars,
        page: shared.page,
        omitCommentsFlagHint: true,
        forceRepoPrefix: config.allRepos,
        stats,
        showStats: shared.stats
      })

      if (shared.format === "jsonl") {
        yield* emitOutput(renderedItems, shared)
        return
      }

      const moreHint =
        result.totalCount > result.items.length
          ? ` (pass --limit ${Math.min(500, result.totalCount)} or --all)`
          : ""
      const header = `# Search (${result.items.length} of ${result.totalCount}): \`${fullQuery}\`${moreHint}`
      yield* emitOutput(
        result.items.length > 0 ? `${header}\n\n${renderedItems}` : `${header}\n\n_(no matches)_`,
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Search GitHub issues and PRs with --type/--state/--label filters, auto repo scoping, and lightweight pagination (up to 500)."
  )
)
