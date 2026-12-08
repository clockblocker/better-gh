import { Command } from "effect/cli"
import { apiCommand } from "./commands/api.ts"
import { authCommand } from "./commands/auth.ts"
import { commentsCommand } from "./commands/comments.ts"
import { getCommand } from "./commands/get.ts"
import { cacheCommand, guideCommand } from "./commands/guide.ts"
import { issueCommand } from "./commands/issue.ts"
import { jobCommand } from "./commands/job.ts"
import { mapCommand } from "./commands/map.ts"
import { prCommand } from "./commands/pr.ts"
import { searchCommand } from "./commands/search.ts"
import { syncCommand } from "./commands/sync.ts"
import { rootBase } from "./shared.ts"

export const rootCommand = rootBase.pipe(
  Command.withSubcommands([
    getCommand,
    commentsCommand,
    mapCommand,
    issueCommand,
    prCommand,
    syncCommand,
    jobCommand,
    searchCommand,
    authCommand,
    apiCommand,
    guideCommand,
    cacheCommand
  ])
)
