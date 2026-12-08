import { Command } from "effect/cli"
import { getCommand } from "./commands/get.ts"
import { cacheCommand, guideCommand } from "./commands/guide.ts"
import { issueCommand } from "./commands/issue.ts"
import { mapCommand } from "./commands/map.ts"
import { prCommand } from "./commands/pr.ts"
import { searchCommand } from "./commands/search.ts"
import { rootBase } from "./shared.ts"

export const rootCommand = rootBase.pipe(
  Command.withSubcommands([
    getCommand,
    mapCommand,
    issueCommand,
    prCommand,
    searchCommand,
    guideCommand,
    cacheCommand
  ])
)
