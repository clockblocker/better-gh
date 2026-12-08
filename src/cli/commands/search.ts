import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { formatRepo } from "../../domain/ref.ts"
import { renderBatchItems, type DetailLevel } from "../../format/render.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { detailFlag, emitOutput, readSharedConfig } from "../shared.ts"

export const searchCommand = Command.make(
  "search",
  {
    query: Argument.String("query").pipe(
      Argument.withDescription("GitHub search query (e.g. 'is:open label:wayfinder:prototype').")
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

      let fullQuery = config.query.trim()
      const hasRepoQualifier = /\brepo:\S+/i.test(fullQuery) || /\borg:\S+/i.test(fullQuery)
      if (!config.allRepos && !hasRepoQualifier) {
        const repoOpt = yield* resolver.resolveRepo(shared.repo).pipe(Effect.option)
        if (Option.isSome(repoOpt)) {
          fullQuery = `repo:${formatRepo(repoOpt.value)} ${fullQuery}`
        }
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
    "Search GitHub issues and PRs with lightweight auto-pagination (up to 500, no 504 timeouts) and auto repo scoping."
  )
)
