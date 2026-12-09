import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { CHART_PLAN_EXAMPLE_JSON } from "../../domain/wayfinder.ts"
import { CacheStore } from "../../services/CacheStore.ts"
import { emitOutput, readSharedConfig } from "../shared.ts"

const AGENT_GUIDE = `# bgh (better-gh) — Agentic GitHub CLI Quick Reference

Use \`bgh\` instead of shell/python loops over \`gh\` to eliminate N+1 API calls,
TTY output divergence, mid-body truncation, 20k-line diff 406s, 50-check caps, and fragile sub-issue/blocker wiring.

## Core Patterns

1. **Wayfinder maps (1 GraphQL call):**
   \`bgh map view 275 -R owner/repo\` (add \`--depth 2\` for nested lane maps)
   \`bgh map frontier 275 -R owner/repo --next --claim\`
   \`bgh map audit 275\` / \`bgh map graph 275 --graph-format mermaid\`

2. **Batch-fetch ranges, lists, sticky \`owner/repo#a,b\`, or URLs in 1 call (with optional \`--json f1,f2\` projection):**
   \`bgh get clockblocker/refl-cpp-workbench#33,36,61 clockblocker/reflect-cpp#209,274 --detail index\`
   \`bgh get 275..286 -R owner/repo --section "Question,Verified Locations" --max-chars 8000 --page 1\`
   \`bgh pr view 209 -R owner/repo --json number,title,headRefOid,baseRefName,updatedAt\`
   \`bgh issue view 34 -R owner/repo --comments --json comments\`

3. **Mega-PR & Issue comments (\`index\` is the compact default; pass \`--detail full\` or \`--last N --preview-chars N\` for bodies — no python pipe needed!):**
   \`bgh issue comments 209 -R owner/repo\`                              # compact index (IDs, sizes, markers, headings) — alias: \`bgh comments 209\`
   \`bgh issue comments 209 -R owner/repo --detail full\`                # full comment bodies (add \`--max-chars 8000 --page 1\` to budget-page)
   \`bgh issue comments 34 -R owner/repo --last 3 --preview-chars 600\`  # last 3 comments clipped to 600 chars (also \`--tail\`, \`--head\`, \`--reverse\`)
   \`bgh comments 209 --marker "<!-- for-agents -->" --section "Full Queue Index"\`
   \`bgh comments 209 --index 2 --grep "Score" --max-chars 8000 --page 1\`

4. **PR inspection, fleet triage, CI matrices, failure logs & shipping (zero \`gh\` fallback):**
   - Fleet triage (all open PRs in 1-4 batched calls, separates real failures vs cancelled false alarms):
     \`bgh pr fleet -R owner/repo --cluster-errors --compare-base\`
   - Inspect: \`bgh pr view 209\`, \`bgh pr list --all --stack\`, \`bgh pr list --draft\`, \`bgh pr files 209 --group-by dir --sort churn --exclude-tests\`, \`bgh pr commits 209 --grep "tuple" --stats-by-type\`
   - Diff (auto-falls back past GitHub's 20k-line HTTP 406 cap!): \`bgh pr diff 209 --file Tuple.hpp\`
   - CI & Logs (all jobs paginated, separates failed vs cancelled vs in_progress vs queued):
     \`bgh pr checks 209,210,211 --failed-only --dedupe --logs\`
     \`bgh job 146906632611 -R owner/repo --logs --grep "fatal error"\`
   - Create / Edit / Review / Threads: \`bgh pr create\`, \`bgh pr edit\`, \`bgh pr review\`, \`bgh pr threads\`, \`bgh pr thread-resolve\`

5. **Safe Wayfinder, Issue & Batch Sync mutations (fork/external safety fires on BOTH \`--dry-run\` and live!):**
   - \`bgh map claim 276\` / \`bgh map unclaim 276\`
   - \`bgh map resolve 276 --gist "..." --answer-file ans.md\` (add \`--append-out-of-scope "..."\` for deferred sub-items)
   - \`bgh map resolve-batch 275 --from wave.json\` (\`[{ ticket: number, gist: string, answer?: string, outOfScope?: boolean, appendOutOfScope?: string[], clearFog?: string[] }]\`)
   - \`bgh map chart --example\` / \`bgh map chart --from plan.json\` (dry-run preview; see \`bgh map chart --help\` for JSON schema), then \`--apply\`
   - \`bgh issue list --all --marker "<!-- tracked-bench-consumer: sqlgen -->"\` (auto-paginates up to 500)
   - \`bgh issue edit 36 --remove-label needs-triage --add-label ready-for-agent --if-changed\`
   - \`bgh issue edit 36 --replace-between "<!-- start -->" "<!-- end -->" --body-file block.md\`
   - \`bgh issue comment 209 --marker "<!-- queue-sync -->" --upsert --if-changed --strict-marker --body-file sync.md\`
   - \`bgh sync --from plan.json --check\` (unified diff + exit 1 on drift), \`--dry-run\` (fork safety + preview), or live batch sync
   - Configure scoped write allowlist via \`.bgh.json\` (git root) or \`~/.config/bgh/config.json\` (\`{ "allowedWriteRepos": ["owner/repo"] }\`)

6. **Auth, raw GraphQL escape hatch, Search & SQLite read cache:**
   - \`bgh auth login --with-token --setup-git\` (persists to \`~/.config/bgh/hosts.json\` & registers \`bgh auth git-credential\` for \`git push/pull\`), \`bgh auth logout\`, \`bgh auth setup-git\`
   - \`bgh auth token\` (raw token) & \`bgh auth status --format json\` (login, source, rate limit)
   - \`bgh api graphql -f query='query($n:Int!){...}' -F n=209 --stats\` (reuses AuthService + retry/backoff)
   - \`bgh search "moqx" -R owner/repo --type issue --state open --label perf\`
   - Pass \`--cache 5m\` (~12ms, 0 API calls); inspect with \`bgh cache stats\`, clear with \`bgh cache clear\`.
   - \`--stats\` ALWAYS writes to \`stderr\`, keeping \`--format json\` stdout schema stable.
`

const WAYFINDER_TRACKER_SNIPPET = `## Wayfinding operations (better-gh / bgh)

Use \`bgh\` (\`better-gh\`) for all Wayfinder map, issue-graph, and PR operations:

- **List maps**: \`bgh map list\`
- **Load map (low-res index + live status)**: \`bgh map view <map-number>\` (add \`--depth 2\` for nested lane maps)
- **Frontier query**: \`bgh map frontier <map-number>\` (open, unassigned, unblocked children in map order; add \`--next --claim\` to atomically claim)
- **Zoom into tickets (batched, 1 API call)**: \`bgh get <n1>,<n2> --detail full\` (or \`--section "Question,Verified Locations"\`, or \`--max-chars 8000 --page 1\`; add \`--cache 60s\` for 12ms local follow-ups)
- **Read issue/PR comments**: \`bgh issue comments <n>\` (compact index by default) or \`bgh issue comments <n> --detail full\` (full bodies; also supports \`--index N\`, \`--marker\`, \`--section\`, \`--grep\`)
- **Claim / Unclaim**: \`bgh map claim <n>\` / \`bgh map unclaim <n>\`
- **Resolve**: \`bgh map resolve <n> --gist "<one-liner>" --answer-file <path>\` (comment-before-close, auto-detects parent map, idempotent \`Decisions so far\` update — add \`--out-of-scope\`, \`--clear-fog "substring"\`, or \`--no-map-update\`)
- **Batch resolve a parallel wave**: \`bgh map resolve-batch <map-number> --from decisions.json\`
- **Chart map + tickets + DAG**: \`bgh map chart --from plan.json\` (preview), then \`--apply\`
- **Audit map health**: \`bgh map audit <map-number>\`
- **Edit / Link / Reopen**: \`bgh issue edit <n> --add-label ... --remove-label ...\`, \`bgh issue link <child> --parent <map> --blocked-by <b1>,<b2>\`, \`bgh issue reopen <n>\`
- **PRs & CI**: \`bgh pr create\`, \`bgh pr edit <n>\`, \`bgh pr files <n>\`, \`bgh pr commits <n>\`, \`bgh pr diff <n>\`, \`bgh pr checks <n> --failed-only --logs\`, \`bgh pr threads <n>\`
`

export const guideCommand = Command.make(
  "guide",
  {
    wayfinderDoc: Flag.Boolean("wayfinder-doc").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Output a drop-in docs/agents/issue-tracker.md Wayfinding section.")
    ),
    chartSchema: Flag.Boolean("chart-schema").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Output an example declarative JSON plan for `bgh map chart`.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      if (config.chartSchema) {
        yield* emitOutput(CHART_PLAN_EXAMPLE_JSON, shared)
        return
      }
      if (config.wayfinderDoc) {
        yield* emitOutput(WAYFINDER_TRACKER_SNIPPET, shared)
        return
      }
      yield* emitOutput(AGENT_GUIDE, shared)
    })
).pipe(
  Command.withDescription(
    "Print agent quick-reference (bgh / better-gh), Wayfinder issue-tracker.md snippet (--wayfinder-doc), or chart JSON schema (--chart-schema)."
  )
)

const cacheClearCommand = Command.make("clear", {}, () =>
  Effect.gen(function* () {
    const shared = yield* readSharedConfig
    const cache = yield* CacheStore
    yield* cache.clear
    yield* emitOutput(
      shared.format === "compact"
        ? "Cleared better-gh local SQLite read cache."
        : JSON.stringify({ cleared: true }),
      shared
    )
  })
).pipe(Command.withDescription("Clear all cached GitHub read entries."))

const cacheStatsCommand = Command.make("stats", {}, () =>
  Effect.gen(function* () {
    const shared = yield* readSharedConfig
    const cache = yield* CacheStore
    const st = yield* cache.stats
    if (shared.format === "json" || shared.format === "jsonl") {
      yield* emitOutput(JSON.stringify(st, null, 2), shared)
      return
    }
    const sizeKib = (st.sizeBytes / 1024).toFixed(1)
    const lines = [
      `# Cache Status`,
      `path: ${st.path} | size: ${sizeKib} KiB | entries: ${st.entryCount}`,
      `age: newest=${st.newestAgeSeconds !== null ? `${st.newestAgeSeconds}s` : "-"}, oldest=${st.oldestAgeSeconds !== null ? `${st.oldestAgeSeconds}s` : "-"}`
    ]
    const repos = Object.entries(st.byRepo)
    if (repos.length > 0) {
      lines.push("", "## Entries by Scope")
      for (const [scope, count] of repos) {
        lines.push(`- ${scope}: ${count}`)
      }
    }
    yield* emitOutput(lines.join("\n"), shared)
  })
).pipe(
  Command.withAlias("status"),
  Command.withDescription("Show local SQLite read cache path, size, entry counts, and age.")
)

export const cacheCommand = Command.make("cache").pipe(
  Command.withDescription("Manage local SQLite read cache (stats, clear)."),
  Command.withSubcommands([cacheStatsCommand, cacheClearCommand])
)
