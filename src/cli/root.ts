import { Command } from "effect/cli"
import { commentsCommand } from "./commands/comments.ts"
import { getCommand } from "./commands/get.ts"
import { cacheCommand, guideCommand } from "./commands/guide.ts"
import { issueCommand } from "./commands/issue.ts"
import { jobCommand } from "./commands/job.ts"
import { mapCommand } from "./commands/map.ts"
import { prCommand } from "./commands/pr.ts"
import { searchCommand } from "./commands/search.ts"
import { rootBase } from "./shared.ts"

export const rootCommand = rootBase.pipe(
  Command.withSubcommands([
    getCommand,
    commentsCommand,
    mapCommand,
    issueCommand,
    prCommand,
    jobCommand,
    searchCommand,
    guideCommand,
    cacheCommand
  ])
)
