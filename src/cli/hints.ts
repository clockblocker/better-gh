/**
 * Smart CLI parse-error hint builder for `bgh`.
 *
 * Always points `--help` at the valid parent command (never an invalid subcommand)
 * and surfaces `gh`-transition aliases + Levenshtein closest-match suggestions.
 */

export interface SubcommandDescriptor {
  readonly name: string
  readonly alias?: string | undefined
}

export interface CliParseHintInput {
  readonly commandPath: ReadonlyArray<string>
  readonly unknownSubcommand?: string | undefined
  readonly validSubcommands?: ReadonlyArray<SubcommandDescriptor> | undefined
  readonly cliSuggestions?: ReadonlyArray<string> | undefined
}

/**
 * Curated `gh` / agent-intuition transition suggestions keyed by `<parent path>:<bad subcommand>`.
 */
const TRANSITION_SUGGESTIONS: Readonly<Record<string, string>> = {
  // gh issue -> bgh
  "bgh issue:show": "Did you mean `bgh issue view <number>` (or `bgh get <number>`)?",
  "bgh issue:get": "Did you mean `bgh issue view <number>` (or `bgh get <number>`)?",
  "bgh issue:status": "Did you mean `bgh issue list`?",

  // bgh map intuitive aliases
  "bgh map:show": "Did you mean `bgh map view <number>`?",
  "bgh map:get": "Did you mean `bgh map view <number>`?",
  "bgh map:inspect": "Did you mean `bgh map view <number>`?",
  "bgh map:create": "Did you mean `bgh map chart --from <plan.json>` (or `bgh map chart --example`)?",
  "bgh map:new": "Did you mean `bgh map chart --from <plan.json>` (or `bgh map chart --example`)?",
  "bgh map:plan": "Did you mean `bgh map chart --from <plan.json>` (or `bgh map chart --example`)?",
  "bgh map:next": "Did you mean `bgh map frontier <number>` (add `--next --claim` to claim)?",
  "bgh map:ready": "Did you mean `bgh map frontier <number>`?",
  "bgh map:todo": "Did you mean `bgh map frontier <number>`?",
  "bgh map:close": "Did you mean `bgh map resolve <ticket-number>`?",
  "bgh map:done": "Did you mean `bgh map resolve <ticket-number>`?",
  "bgh map:complete": "Did you mean `bgh map resolve <ticket-number>`?",
  "bgh map:check": "Did you mean `bgh map audit <number>`?",
  "bgh map:lint": "Did you mean `bgh map audit <number>`?",
  "bgh map:validate": "Did you mean `bgh map audit <number>`?",

  // gh pr -> bgh pr
  "bgh pr:show": "Did you mean `bgh pr view <number>`?",
  "bgh pr:get": "Did you mean `bgh pr view <number>`?",
  "bgh pr:status": "Did you mean `bgh pr fleet` or `bgh pr list`?",
  "bgh pr:comment": "Did you mean `bgh issue comment <pr-number>` (or `bgh pr comments <pr-number>` to read comments)?",
  "bgh pr:log": "Did you mean `bgh pr checks <number> --logs`?",
  "bgh pr:logs": "Did you mean `bgh pr checks <number> --logs`?",
  "bgh pr:ci": "Did you mean `bgh pr checks <number>` (or `bgh pr fleet`)?",

  // root-level transitions
  "bgh:show": "Did you mean `bgh get <number>`?",
  "bgh:status": "Did you mean `bgh auth status` or `bgh pr fleet`?",
  "bgh:run": "Did you mean `bgh job <job-id>` or `bgh pr checks <pr-number>`?",
  "bgh:runs": "Did you mean `bgh job <job-id>` or `bgh pr checks <pr-number>`?",
  "bgh:jobs": "Did you mean `bgh job <job-id>`?",
  "bgh:graphql": "Did you mean `bgh api graphql`?",
  "bgh:issues": "Did you mean `bgh issue list`?",
  "bgh:prs": "Did you mean `bgh pr list`?",

  // auth & cache transitions
  "bgh auth:whoami": "Did you mean `bgh auth status`?",
  "bgh auth:check": "Did you mean `bgh auth status`?",
  "bgh cache:clean": "Did you mean `bgh cache clear`?",
  "bgh cache:purge": "Did you mean `bgh cache clear`?",
  "bgh cache:reset": "Did you mean `bgh cache clear`?",
  "bgh cache:info": "Did you mean `bgh cache stats`?"
}

export const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length

  const prev = new Array<number>(b.length + 1)
  const curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!
  }
  return prev[b.length]!
}

const findClosestSubcommands = (
  unknown: string,
  valid: ReadonlyArray<SubcommandDescriptor>,
  cliSuggestions: ReadonlyArray<string>
): ReadonlyArray<string> => {
  const target = unknown.toLowerCase()
  const candidates = new Set<string>()
  for (const s of cliSuggestions) {
    if (s.trim().length > 0) candidates.add(s.trim())
  }
  for (const sub of valid) {
    candidates.add(sub.name)
    if (sub.alias) candidates.add(sub.alias)
  }

  const scored: Array<{ readonly name: string; readonly score: number }> = []
  const maxDist = target.length <= 3 ? 1 : 2

  for (const cand of candidates) {
    const low = cand.toLowerCase()
    const dist = levenshtein(target, low)
    const isPrefix =
      target.length >= 2 && (low.startsWith(target) || target.startsWith(low))
    if (dist <= maxDist) {
      scored.push({ name: cand, score: dist })
    } else if (isPrefix) {
      scored.push({ name: cand, score: maxDist + 0.5 })
    }
  }

  scored.sort((a, b) => a.score - b.score || a.name.length - b.name.length || a.name.localeCompare(b.name))
  return scored.slice(0, 2).map((s) => s.name)
}

export const buildCliParseHint = (input: CliParseHintInput): string => {
  const pathParts = input.commandPath.length > 0 ? input.commandPath : ["bgh"]
  const parentCmd = pathParts.join(" ")
  const validSubs = input.validSubcommands ?? []

  if (input.unknownSubcommand) {
    const unknown = input.unknownSubcommand
    const transitionKey = `${parentCmd.toLowerCase()}:${unknown.toLowerCase()}`
    const transition = TRANSITION_SUGGESTIONS[transitionKey]
    const helpTail =
      pathParts.length > 1
        ? `Run \`${parentCmd} --help\` to inspect valid subcommands and usage.`
        : "Run `bgh --help` or `bgh guide` for commands and usage."

    if (transition) {
      return `${transition} ${helpTail}`
    }

    const closest = findClosestSubcommands(unknown, validSubs, input.cliSuggestions ?? [])
    if (closest.length > 0) {
      const formatted = closest.map((c) => `\`${parentCmd} ${c}\``).join(" or ")
      return `Did you mean ${formatted}? ${helpTail}`
    }

    if (validSubs.length > 0 && pathParts.length > 1) {
      const names = validSubs.map((s) => s.name).join(", ")
      return `Run \`${parentCmd} --help\` to inspect valid subcommands (${names}).`
    }

    return helpTail
  }

  return pathParts.length > 1
    ? `Run \`${parentCmd} --help\` to inspect valid flags and usage.`
    : "Run `bgh --help` or `bgh guide` for commands and usage."
}
