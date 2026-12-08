import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { CacheStore } from "../../services/CacheStore.ts"
import { emitOutput, readSharedConfig } from "../shared.ts"

const AGENT_GUIDE = `# better-gh (alias: bgh) — Agentic GitHub CLI Quick Reference

Use \`bgh\` / \`better-gh\` instead of shell/python loops over \`gh\` to eliminate N+1 API calls,
TTY output divergence, mid-body truncation, 50-check caps, and fragile sub-issue/blocker wiring.

## Core Patterns

1. **Load a Wayfinder map at low resolution (1 GraphQL call):**
   \`bgh map view 275 -R owner/repo\`
   Add \`--depth 2\` for nested lane maps, \`--detail summary\` for previews, or \`--detail full --section "Question,Verified Locations"\` (smart H2/H3 deduplication; add \`--shallow\` for direct text only).

2. **Get the actionable frontier (open, unassigned, 0 open blockers):**
   \`bgh map frontier 275 -R owner/repo\`
   \`bgh map frontier 275 -R owner/repo --next --claim\`  # atomically pick + claim

3. **Batch-read ranges, lists, cross-repo \`owner/repo#a,b\`, or mixed issue/PR URLs in 1 call:**
   \`bgh get 275..286 -R owner/repo --detail summary\`
   \`bgh get owner/repo-a#33,36,61 owner/repo-b#209,274 --detail index\`  # multi-repo prefixed!
   \`bgh get 275..286 -R owner/repo --detail full --max-chars 8000 --page 1\`  # whole-item paging!

4. **Safe Wayfinder lifecycle mutations (fork/upstream safety fires on BOTH \`--dry-run\` and live!):**
   - Claim / Unclaim: \`bgh map claim 276\` / \`bgh map unclaim 276\`
   - Resolve single: \`bgh map resolve 276 --gist "Decision summary" --answer-file answer.md\` (add \`--no-map-update\` for parallel workers)
   - Resolve wave atomically: \`bgh map resolve-batch 275 --from decisions.json\` (single atomic map edit!)
   - Audit / Graph: \`bgh map audit 275\` / \`bgh map graph 275 --graph-format mermaid\`
   - Declarative chart (dry-run by default): \`bgh map chart --from plan.json --apply\`

5. **Full PR shipping & review loop (zero \`gh\` fallback):**
   - Inspect: \`bgh pr view 274\` (mega-PR comment safe; pass \`--comments latest|all\`), \`bgh pr files 274\`, \`bgh pr commits 274\`, \`bgh pr diff 274 --file Reader.hpp\`
   - CI & failure logs (all jobs paginated, never capped at 50): \`bgh pr checks 274 --failed-only --logs\`
   - Review threads: \`bgh pr threads 274\` / \`bgh pr thread-resolve <thread-id>\`
   - Create / Edit / Review: \`bgh pr create\`, \`bgh pr edit 274 --body-file desc.md --ready\`, \`bgh pr review 274 --event approve\`

6. **Issues & idempotent marker comments:**
   - \`bgh issue edit 36 --remove-label needs-triage --add-label ready-for-agent\`
   - \`bgh issue reopen 36 --comment "Re-opening for Wave 2"\`
   - \`bgh issue comment 209 --marker "<!-- queue-sync -->" --upsert --body-file sync.md\`

7. **Instant repeated zooms/slices with SQLite read cache:**
   Add \`--cache 60s\` to slice sections/pages locally in ~12ms with 0 extra API calls.
   Inspect/clear cache with \`bgh cache stats\` / \`bgh cache clear\`.
`

const WAYFINDER_TRACKER_SNIPPET = `## Wayfinding operations (better-gh / bgh)

Use \`bgh\` (\`better-gh\`) for all Wayfinder map, issue-graph, and PR operations:

- **List maps**: \`bgh map list\`
- **Load map (low-res index + live status)**: \`bgh map view <map-number>\` (add \`--depth 2\` for nested lane maps)
- **Frontier query**: \`bgh map frontier <map-number>\` (open, unassigned, unblocked children in map order; add \`--next --claim\` to atomically claim)
- **Zoom into tickets (batched, 1 API call)**: \`bgh get <n1>,<n2> --detail full\` (or \`--section "Question,Verified Locations"\`, or \`--max-chars 8000 --page 1\`; add \`--cache 60s\` for 12ms local follow-ups)
- **Claim / Unclaim**: \`bgh map claim <n>\` / \`bgh map unclaim <n>\`
- **Resolve**: \`bgh map resolve <n> --gist "<one-liner>" --answer-file <path>\` (comment-before-close, auto-detects parent map, idempotent \`Decisions so far\` update — add \`--out-of-scope\`, \`--clear-fog "substring"\`, or \`--no-map-update\`)
- **Batch resolve a parallel wave**: \`bgh map resolve-batch <map-number> --from decisions.json\`
- **Chart map + tickets + DAG**: \`bgh map chart --from plan.json\` (preview), then \`--apply\`
- **Audit map health**: \`bgh map audit <map-number>\`
- **Edit / Link / Reopen**: \`bgh issue edit <n> --add-label ... --remove-label ...\`, \`bgh issue link <child> --parent <map> --blocked-by <b1>,<b2>\`, \`bgh issue reopen <n>\`
- **PRs & CI**: \`bgh pr create\`, \`bgh pr edit <n>\`, \`bgh pr files <n>\`, \`bgh pr commits <n>\`, \`bgh pr diff <n>\`, \`bgh pr checks <n> --failed-only --logs\`, \`bgh pr threads <n>\`
`

const CHART_PLAN_EXAMPLE = JSON.stringify(
  {
    title: "Map: Example Effort",
    destination: "Clear architectural decision ready for implementation PRs.",
    notes: "Target owner/repo. Follow wayfinder skill.",
    notYetSpecified: ["Follow-up area still in fog"],
    outOfScope: ["Items explicitly beyond this effort"],
    tickets: [
      {
        key: "bench",
        title: "Gather baseline compile-time numbers",
        type: "research",
        question: "What are the top 5 exclusive frontend hot spots?"
      },
      {
        key: "design",
        title: "Decide pack-free layout strategy",
        type: "prototype",
        question: "Given [@bench], which layout avoids O(N^2) symbol blowup?",
        details: "### Related\n- Depends on @bench",
        blockedBy: ["bench"]
      }
    ]
  },
  null,
  2
)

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
        yield* emitOutput(CHART_PLAN_EXAMPLE, shared)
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
