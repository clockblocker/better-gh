import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { parseRefSpecs } from "../../domain/ref.ts"
import { renderBatchItems, type DetailLevel } from "../../format/render.ts"
import { GitHubClient, type CommentsMode } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { emitOutput, parseCommaList, readSharedConfig } from "../shared.ts"

export const getCommand = Command.make(
  "get",
  {
    refs: Argument.String("refs").pipe(
      Argument.atLeast(1),
      Argument.withDescription(
        "Issue/PR refs: 275, 275..286, 275,277, owner/repo#209,274, or GitHub URLs."
      )
    ),
    detail: Flag.Literals("detail", ["index", "summary", "full"]).pipe(
      Flag.withAlias("d"),
      Flag.optional,
      Flag.withDescription(
        "Detail level: index, summary, or full (default: full for 1 item, summary for batches)."
      )
    ),
    section: Flag.String("section").pipe(
      Flag.withAlias("s"),
      Flag.optional,
      Flag.withDescription(
        "Extract specific markdown heading sections only (comma-separated, e.g. 'Question,Verified Locations')."
      )
    ),
    shallow: Flag.Boolean("shallow").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "When used with --section, emit only each matched heading's direct text (exclude child subheadings)."
      )
    ),
    comments: Flag.Literals("comments", ["none", "latest", "all"]).pipe(
      Flag.withDefault("none" as CommentsMode),
      Flag.withDescription(
        "Comments to include: none (default, shows count + hint), latest (last 5, clipped at 1.5k chars), or all."
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsedRefs = yield* parseRefSpecs(config.refs)
      const resolvedRefs = yield* resolver.resolveRefs(parsedRefs, shared.repo)

      const sections = parseCommaList(config.section)
      const defaultDetail: DetailLevel =
        sections.length > 0 ? "full" : resolvedRefs.length === 1 ? "full" : "summary"
      const detail = Option.getOrElse(config.detail, () => defaultDetail) as DetailLevel
      const commentsMode: CommentsMode =
        config.comments === "none" && shared.jsonFields?.includes("comments")
          ? "all"
          : config.comments

      const items = yield* gh.batchGetItems(resolvedRefs, {
        includeBodies: detail !== "index" || shared.format !== "compact",
        comments: commentsMode,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })

      const stats = yield* gh.getTelemetry
      const rendered = renderBatchItems(items, {
        format: shared.format,
        detail,
        sections: sections.length > 0 ? sections : undefined,
        shallowSections: config.shallow,
        maxChars: shared.maxChars,
        page: shared.page,
        includeComments: commentsMode !== "none",
        commentsMode,
        stats,
        showStats: shared.stats
      })

      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withAlias("view"),
  Command.withDescription(
    "Batch-fetch 1 or many issues/PRs (ranges, lists, owner/repo#a,b, URLs) in a single GraphQL call."
  )
)
