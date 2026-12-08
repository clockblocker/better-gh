# `bgh` (`better-gh`)

An **Effect v4 + Bun** agent-first GitHub CLI (`v0.3.1`) designed to make agentic workflows—especially **Matt Pocock's `/wayfinder` skill**, mega-PR inspection, and full PR shipping loops—provably faster, drastically cheaper on LLM context tokens, and immune to `gh` CLI failure modes.

## Why `bgh`?

| Agentic Pain Point with `gh` | How `bgh` Solves It |
|---|---|
| **N+1 subprocess & HTTP explosion** (`for n in 275..286: gh issue view`) | Single batched aliased GraphQL query across ranges (`275..286`), lists, sticky cross-repo `owner/repo#a,b`, and mixed issues/PRs (`issueOrPullRequest`) |
| **Mid-body truncation & mega-comment walls** (190 KB generated comments, 65 KB sections) | Progressive disclosure (`--detail index\|summary\|full`), fence-aware `--section` extraction (with H2/H3 deduplication), dedicated `bgh comments` (index, `--marker`, `--section`, `--grep`), and `--max-chars`/`--page` pagination that cleanly slices even single oversized items |
| **Mega-PR `HTTP 406 too_large` (>20k-line diffs) & 502/504 timeouts** | `bgh pr diff` transparently falls back to paginated `/pulls/{n}/files` on HTTP 406 (and `--stat-only` uses GraphQL); `bgh pr list --all` & `bgh search --all` auto-paginate lightweight selections without 502/504 timeouts |
| **Truncated commit headlines (`messageHeadline`) & noisy CI matrices** | `bgh pr commits` fetches full untruncated `Commit.message` + `committedDate` (`--grep`, `--stats-by-type`); `bgh pr checks` paginates ALL checks (352+), separates `failed` vs `cancelled` vs `in_progress` vs `queued`, supports `--dedupe`, `--event`, `--workflow`, `--logs`, and `bgh job <id> --grep` |
| **Painful Wayfinder frontier & nested maps** (`blockedBy` includes CLOSED blockers, manual database IDs) | First-class `bgh map view/frontier/graph/audit/claim/unclaim/resolve/resolve-batch/chart` with open-only blocker filtering + body `Blocked by:` fallback |
| **Silent comment drop on close, unasked writes & broken pipes** | Always posts `addComment` before `closeIssue`; fork/external-repo safety guard fires on BOTH `--dry-run` and live; `map chart` is dry-run by default (`--apply`); graceful `EPIPE` handling; `--stats` always writes to `stderr` |
| **Repeated slicing burns API calls & latency** | Built-in `bun:sqlite` read cache (`--cache 5m`), opportunistically warmed by `map view`, with automatic write-through invalidation |

## Provable Live Benchmark Results

Measured live (read-only) against `clockblocker/reflect-cpp` via [`bench/run.ts`](bench/run.ts) (raw data in [`bench/results.json`](bench/results.json)):

| Scenario | `gh` latency | `bgh` latency | Speedup | API calls (`gh` → `bgh`) | Est. tokens (`gh` → `bgh`) | Token savings |
|---|---:|---:|---:|---:|---:|---:|
| Map `#275` + 11 sub-issues overview | 8,618 ms | **754 ms** | **11.43×** | 12 → 1 (-91.7%) | 7,259 → **687** | **90.5%** |
| Wayfinder frontier query (`#275`) | 8,531 ms | **687 ms** | **12.42×** | 12 → 1 (-91.7%) | 30,405 → **429** | **98.6%** |
| Nested 2-level map tree (`#84`, 23 issues) | 16,877 ms | **1,394 ms** | **12.11×** | 23 → 2 (-91.3%) | 60,695 → **1,025** | **98.3%** |
| Extract `'Empirical Evidence'` across 11 tickets (cold) | 7,214 ms | **998 ms** | **7.23×** | 11 → 1 (-90.9%) | 5,823 → **2,670** | **54.1%** |
| Follow-up `'Verified Locations'` slice across 11 tickets (cached) | 7,214 ms | **65 ms** | **110.98×** | 11 → 0 (-100%) | 5,823 → **2,488** | **57.3%** |
| Deep PR view (`#274` + checks + review threads) | 3,576 ms | **696 ms** | **5.14×** | 2 → 1 (-50.0%) | 26,850 → **2,858** | **89.4%** |

## Install

Requires [Bun](https://bun.sh). Auth reuses `BETTER_GH_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, `~/.config/gh/hosts.yml`, or `gh auth token` automatically.

```bash
git clone https://github.com/clockblocker/better-gh.git
cd better-gh
bun install
bun run build
ln -sf "$(pwd)/dist/bgh" /usr/local/bin/bgh
ln -sf "$(pwd)/dist/bgh" /usr/local/bin/better-gh
bgh --version
```

## Quick Start

```bash
# Wayfinder maps (1 GraphQL call; --depth 2 for nested lane maps)
bgh map view 275 -R clockblocker/reflect-cpp
bgh map view 84 -R clockblocker/reflect-cpp --depth 2
bgh map frontier 275 -R clockblocker/reflect-cpp --next --claim
bgh map audit 275 -R clockblocker/reflect-cpp
bgh map graph 275 -R clockblocker/reflect-cpp --graph-format mermaid

# Batch fetch ranges, lists, sticky cross-repo `owner/repo#a,b`, or mixed issue/PR URLs
bgh get clockblocker/refl-cpp-workbench#33,36,61 clockblocker/reflect-cpp#209,274 --detail index
bgh get 275..286 -R clockblocker/reflect-cpp --section "Question,Verified Locations" --max-chars 6000 --page 1

# Mega-PR & Issue comments (index, slice by marker/index/section, grep, page)
bgh comments 209 -R clockblocker/reflect-cpp
bgh comments 209 -R clockblocker/reflect-cpp --marker "<!-- for-agents -->" --section "Full Queue Index" --max-chars 4000 --page 1

# Mega-PR inspection, diff (auto-406 fallback), file churn grouping, commits & branch stacks
bgh pr view 209 -R clockblocker/reflect-cpp
bgh pr list -R clockblocker/reflect-cpp --all --stack
bgh pr files 209 -R clockblocker/reflect-cpp --group-by dir --sort churn --exclude-tests --top 10
bgh pr commits 209 -R clockblocker/reflect-cpp --grep "tuple|variant" --stats-by-type
bgh pr diff 209 -R clockblocker/reflect-cpp --file include/rfl/Tuple.hpp --max-chars 8000 --page 1

# Multi-PR CI matrices, deduplication, failure logs & job step inspection
bgh pr checks clockblocker/reflect-cpp#209,210,274 --failed-only --dedupe --logs
bgh job 146906632611 -R clockblocker/reflect-cpp --logs --grep "fatal error"

# Safe Wayfinder, Issue & PR mutations (fork/external safety fires on --dry-run AND live!)
bgh map claim 276 && bgh map unclaim 276
bgh map resolve 276 --gist "Gate RFL_ALWAYS_INLINE at size_ <= 4" --answer-file answer.md --dry-run
bgh map resolve-batch 275 --from decisions.json --dry-run
bgh map chart --from plan.json --apply
bgh issue edit 36 --remove-label needs-triage --add-label ready-for-agent
bgh issue comment 209 --marker "<!-- queue-sync -->" --upsert --body-file sync.md
bgh pr create --title "..." --base main --head feat/x --body-file desc.md --draft
bgh pr edit 274 --body-file desc.md --ready --add-label perf
bgh pr review 274 --event approve --body "LGTM"

# Search issues/PRs with --type, --state, --label filters & auto-pagination
bgh search "moqx" -R clockblocker/reflect-cpp --type issue --state open

# Cache status & Wayfinder docs/agents/issue-tracker.md generator
bgh cache stats
bgh guide --wayfinder-doc
```

## Architecture (Effect v4 + Bun)

- **`effect@4.2.1` + `@effect/platform-bun@4.2.1`**:
  - `effect/cli` (`Command`, `Flag`, `Argument`, `Command.withSharedFlags`, `CliOutput.layerPresenter`) for typed npm-style shared flags and concise agent-friendly parse errors.
  - `Context.Service` + `Layer` DI for `AuthService`, `RepoResolver`, `CacheStore` (`bun:sqlite`), `GitHubClient` (`effect/http` + `Schedule.exponential` + `Schedule.jittered` retries + `Ref` telemetry), and `WayfinderService`.
  - `Data.TaggedError` error algebra (`src/errors.ts`) with actionable recovery hints and stable JSON stdout.
  - `Schema` validation for declarative `map chart` and `map resolve-batch` plans with pre-flight 3-color DFS cycle detection.

## Development & Verification

```bash
bun run typecheck   # TypeScript 7 strict check
bun test            # 39 hermetic unit, integration (mock HttpClient + :memory: SQLite), and CLI E2E tests (219 assertions)
bun run build       # Compile standalone native binary to dist/bgh
bun run bench       # Live benchmark against gh CLI
```
