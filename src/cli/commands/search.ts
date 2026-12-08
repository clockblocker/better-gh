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
      Flag.withDescription("Maximum results to return (up to 50).")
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
        limit: config.limit,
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
              items: result.items,
              ...(shared.stats ? { _stats: stats } : {})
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

      const header = `# Search (${result.items.length} of ${result.totalCount}): \`${fullQuery}\``
      yield* emitOutput(
        result.items.length > 0 ? `${header}\n\n${renderedItems}` : `${header}\n\n_(no matches)_`,
        shared
      )
    })
).pipe(Command.withDescription("Search GitHub issues and PRs with clean flat output and auto repo scoping."))
