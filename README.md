# better-gh (`bgh`)

An **Effect v4 + Bun** agent-first GitHub CLI (`v0.2.0`) designed to make agentic workflows—especially **Matt Pocock's `/wayfinder` skill** and full PR shipping loops—provably faster, drastically cheaper on LLM context tokens, and immune to `gh` CLI failure modes.

## Why `better-gh`?

Agents driving `gh` CLI repeatedly hit the same structural traps:

| Agentic Pain Point with `gh` | How `better-gh` Solves It |
|---|---|
| **N+1 subprocess & HTTP explosion** (`for n in 275..286: gh issue view`) | Single batched aliased GraphQL query across ranges (`275..286`), lists, mixed issues/PRs (`issueOrPullRequest`), and multiple repos |
| **Mid-body output truncation** forcing scratch JSON files + Python slicing | Progressive disclosure (`--detail index\|summary\|full`), heading extraction (`--section "Question,Empirical Evidence"`), and whole-item budget pagination (`--max-chars 6000 --page 1`) with explicit continuation hints |
| **Non-TTY output divergence** (`gh pr view --comments` drops body off-TTY) | 100% deterministic output regardless of `isatty` (`compact`, `json`, `jsonl`) |
| **Painful Wayfinder frontier & nested maps** (`blockedBy` includes CLOSED blockers, manual `sub_issues` + database IDs) | First-class `map view`, `map frontier --next --claim`, `map graph`, `map audit`, `map claim`, `map resolve`, `map chart` with accurate open-only blocker filtering + body `Blocked by:` fallback |
| **Silent comment drop on close** (`gh issue close --comment` drops comment on already-closed issues) | `issue close` & `map resolve` ALWAYS post `addComment` first, then close |
| **Concurrent session collisions & unasked remote writes** | Optimistic concurrency check on `map claim`; `map chart` is dry-run by default (`--apply` to write); fork/upstream write safety guard (`--allow-external` to override) |
| **Repeated slicing burns API calls & latency** | Built-in `bun:sqlite` read cache (`--cache 60s`), opportunistically warmed by `map view`, with automatic write-through repo invalidation |

## Provable Live Benchmark Results

Measured live (read-only) against `clockblocker/reflect-cpp` via [`bench/run.ts`](bench/run.ts) (raw data in [`bench/results.json`](bench/results.json)):

| Scenario | `gh` latency | `better-gh` latency | Speedup | API calls (`gh` → `better-gh`) | Est. tokens (`gh` → `better-gh`) | Token savings |
|---|---:|---:|---:|---:|---:|---:|
| Map `#275` + 11 sub-issues overview | 8,618 ms | **754 ms** | **11.43×** | 12 → 1 (-91.7%) | 7,259 → **687** | **90.5%** |
| Wayfinder frontier query (`#275`) | 8,531 ms | **687 ms** | **12.42×** | 12 → 1 (-91.7%) | 30,405 → **429** | **98.6%** |
| Nested 2-level map tree (`#84`, 23 issues) | 16,877 ms | **1,394 ms** | **12.11×** | 23 → 2 (-91.3%) | 60,695 → **1,025** | **98.3%** |
| Extract `'Empirical Evidence'` across 11 tickets (cold) | 7,214 ms | **998 ms** | **7.23×** | 11 → 1 (-90.9%) | 5,823 → **2,670** | **54.1%** |
| Follow-up `'Verified Locations'` slice across 11 tickets (cached) | 7,214 ms | **65 ms** | **110.98×** | 11 → 0 (-100%) | 5,823 → **2,488** | **57.3%** |
| Deep PR view (`#274` + checks + review threads) | 3,576 ms | **696 ms** | **5.14×** | 2 → 1 (-50.0%) | 26,850 → **2,858** | **89.4%** |

Re-run anytime:

```bash
bun run bench
```

## Install

Requires [Bun](https://bun.sh). Auth reuses `BETTER_GH_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, `~/.config/gh/hosts.yml`, or `gh auth token` automatically.

```bash
git clone https://github.com/clockblocker/better-gh.git
cd better-gh
bun install
bun run build
ln -sf "$(pwd)/dist/better-gh" /usr/local/bin/better-gh
ln -sf "$(pwd)/dist/better-gh" /usr/local/bin/bgh
bgh --version
```

## Quick Start

```bash
# 1. Low-res Wayfinder map overview + live FRONTIER/BLOCKED/CLAIMED status (1 API call)
bgh map view 275 -R clockblocker/reflect-cpp

# 2. Nested 2-level lane maps (2 batched GraphQL calls for 23 issues)
bgh map view 84 -R clockblocker/reflect-cpp --depth 2

# 3. Actionable frontier (open, unassigned, 0 open blockers), optionally pick + claim atomically
bgh map frontier 275 -R clockblocker/reflect-cpp
bgh map frontier 275 -R clockblocker/reflect-cpp --type prototype --next --claim

# 4. Batch fetch ranges, lists, sticky cross-repo `owner/repo#a,b`, or mixed issue/PR URLs in 1 call
bgh get clockblocker/refl-cpp-workbench#33,36,61 clockblocker/reflect-cpp#209,274 --detail index
bgh get 275..286 -R clockblocker/reflect-cpp --section "Question,Verified Locations" --max-chars 6000 --page 1
bgh get 275..286 -R clockblocker/reflect-cpp --section "Empirical Evidence" --cache 60s --page 1

# 5. Audit a map for drift (cycles, unindexed closed tickets, duplicate titles, label hygiene)
bgh map audit 275 -R clockblocker/reflect-cpp
bgh map graph 275 -R clockblocker/reflect-cpp --graph-format mermaid

# 6. Safe Wayfinder mutations (fork/external-repo safety fires on BOTH --dry-run and live!)
bgh map claim 276 -R clockblocker/reflect-cpp
bgh map unclaim 276 -R clockblocker/reflect-cpp
bgh map resolve 276 -R clockblocker/reflect-cpp --gist "Gate RFL_ALWAYS_INLINE at size_ <= 4" --answer-file answer.md --dry-run
bgh map resolve-batch 275 -R clockblocker/reflect-cpp --from decisions.json --dry-run
bgh map chart -R clockblocker/reflect-cpp --from plan.json          # dry-run preview by default
bgh map chart -R clockblocker/reflect-cpp --from plan.json --apply  # creates map + sub-issues + @key refs + blockedBy DAG

# 7. Full PR inspection & shipping loop (mega-PR comment safe, all CI jobs paginated past 50!)
bgh pr view 274 -R clockblocker/reflect-cpp
bgh pr checks 274 -R clockblocker/reflect-cpp --failed-only --logs --log-lines 40
bgh pr files 274 -R clockblocker/reflect-cpp
bgh pr commits 274 -R clockblocker/reflect-cpp
bgh pr diff 274 -R clockblocker/reflect-cpp --file Tuple --max-chars 8000 --page 1
bgh pr threads 274 -R clockblocker/reflect-cpp
bgh pr create -R clockblocker/reflect-cpp --title "..." --base main --head feat/x --body-file desc.md --draft
bgh pr edit 274 -R clockblocker/reflect-cpp --body-file desc.md --ready --add-label perf
bgh pr review 274 -R clockblocker/reflect-cpp --event approve --body "LGTM"

# 8. Issue editing, reopening & idempotent marker-comment upserts
bgh issue edit 36 -R clockblocker/refl-cpp-workbench --remove-label needs-triage --add-label ready-for-agent
bgh issue reopen 36 -R clockblocker/refl-cpp-workbench --comment "Re-opening for Wave 2"
bgh issue comment 209 -R clockblocker/reflect-cpp --marker "<!-- queue-sync -->" --upsert --body-file sync.md

# 9. Cache telemetry & Wayfinder issue-tracker.md generator
bgh cache stats
bgh guide --wayfinder-doc
```

## Architecture (Effect v4 + Bun)

- **`effect@4.2.1` + `@effect/platform-bun@4.2.1`**:
  - `effect/cli` (`Command`, `Flag`, `Argument`, `Command.withSharedFlags`) for typed npm-style shared flags (`--repo`, `--format`, `--cache`, `--fresh`, `--max-chars`, `--page`, `--stats`, `--allow-external`).
  - `Context.Service` + `Layer` DI for `AuthService`, `RepoResolver`, `CacheStore` (`bun:sqlite`), `GitHubClient` (`effect/http` + `Schedule.exponential` + `Schedule.jittered` retries + `Ref` request telemetry), and `WayfinderService`.
  - `Data.TaggedError` error algebra (`src/errors.ts`) with agent-actionable recovery hints and JSON error output.
  - `Schema` validation for declarative `map chart` plans (`ChartMapPlanSchema`) with pre-flight 3-color DFS cycle detection before any write touches GitHub.

## Development & Verification

```bash
bun run typecheck   # TypeScript 7 strict check
bun test            # 33 unit, integration (mock HttpClient + :memory: SQLite), and CLI E2E tests (157 assertions)
bun run build       # Compile standalone native binary to dist/better-gh
bun run bench       # Live benchmark against gh CLI
```
