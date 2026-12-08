# `bgh` (`better-gh`)

An **Effect v4 + Bun** agent-first GitHub CLI (`v0.4.0`) designed to make agentic workflows—especially **Matt Pocock's `/wayfinder` skill**, mega-PR inspection, 100+ PR fleet triage, and full PR shipping loops—provably faster, drastically cheaper on LLM context tokens, and immune to `gh` CLI failure modes.

## Why `bgh`?

| Agentic Pain Point with `gh` | How `bgh` Solves It |
|---|---|
| **N+1 subprocess & HTTP explosion** (`for n in 275..286: gh issue view`) | Single batched aliased GraphQL query across ranges (`275..286`), lists, sticky cross-repo `owner/repo#a,b`, and mixed issues/PRs (`issueOrPullRequest`) |
| **100+ PR fleet CI chaos** (`rollup:FAILURE` hides 50+ cancelled-only false alarms & shared root compiler errors) | `bgh pr fleet` uses GitHub's server-aggregated `checkRunCountsByState` to triage all open PRs in 1–4 calls, separating real failures vs cancelled false alarms, conflicts, and green PRs — plus `--cluster-errors` (normalized cross-PR error clustering) and `--compare-base` |
| **Mid-body truncation & mega-comment walls** (190 KB generated comments, 65 KB sections) | Progressive disclosure (`--detail index\|summary\|full`), fence-aware `--section` extraction (with H2/H3 deduplication), dedicated `bgh comments` (index, `--marker`, `--section`, `--grep`), and `--max-chars`/`--page` pagination everywhere (including `pr threads` & `pr list`) |
| **Mega-PR `HTTP 406 too_large` (>20k-line diffs) & silent API truncation** | `bgh pr diff` transparently falls back to paginated `/pulls/{n}/files` on HTTP 406; `pr files`, `pr commits`, and `pr diff` emit explicit `⚠️ TRUNCATED` warnings & honest commit indexing (`[360]..[609]`) when GitHub API caps trigger; `pr list --draft/--author` uses fast server-side search |
| **Truncated commit headlines & noisy CI matrices / external CI** | `bgh pr commits` fetches full untruncated `Commit.message` + `committedDate` (`--grep`, `--stats-by-type`); `bgh pr checks` paginates ALL checks, separates `failed`/`cancelled`/`in_progress`/`queued`/`waiting`/`neutral`, surfaces external `StatusContext` descriptions (Buildkite/Codecov/Vercel), supports `--dedupe`, `--logs`, `--grep` (even leading `-` patterns like `--- FAIL:`), and `bgh job <id>` |
| **Multi-agent swarm races, `SQLITE_BUSY`, & secondary rate limits** | Collision-safe `bgh map frontier --next --claim` (atomic SQLite local leases + remote post-`addAssignees` tie-break fallback), `PRAGMA busy_timeout = 5000`, `Retry-After`-honoring backoff, fork/external-repo safety on BOTH `--dry-run` and live, graceful `EPIPE`, and `--stats` on `stderr` |
| **Repeated slicing burns API calls & latency** | Built-in `bun:sqlite` read cache (`--cache 5m`), opportunistically warmed by `map view`, with automatic write-through invalidation |

## Provable Live Benchmark Results

Measured live (read-only) against `clockblocker/reflect-cpp` and `effect-ts/effect` via [`bench/run.ts`](bench/run.ts) (raw data in [`bench/results.json`](bench/results.json)):

| Scenario | `gh` latency | `bgh` latency | Speedup | API calls (`gh` → `bgh`) | Est. tokens (`gh` → `bgh`) | Token savings |
|---|---:|---:|---:|---:|---:|---:|
| Map `#275` + 11 sub-issues overview | 9,157 ms | **719 ms** | **12.74×** | 12 → 1 (-91.7%) | 13,040 → **1,839** | **85.9%** |
| Wayfinder frontier query (`#275`) | 9,562 ms | **1,341 ms** | **7.13×** | 12 → 1 (-91.7%) | 30,482 → **53** | **99.8%** |
| Nested 2-level map tree (`#84`, 23 issues) | 18,069 ms | **1,512 ms** | **11.95×** | 23 → 2 (-91.3%) | 60,695 → **1,025** | **98.3%** |
| Extract `'Empirical Evidence'` across 11 tickets (cold) | 7,775 ms | **728 ms** | **10.68×** | 11 → 1 (-90.9%) | 5,823 → **2,932** | **49.6%** |
| Follow-up `'Verified Locations'` slice across 11 tickets (cached) | 7,775 ms | **127 ms** | **61.22×** | 11 → 0 (-100%) | 5,823 → **2,751** | **52.8%** |
| Deep PR view (`#274` + checks + review threads) | 3,745 ms | **714 ms** | **5.25×** | 2 → 1 (-50.0%) | 26,885 → **1,476** | **94.5%** |
| Mega-PR `#209` `<!-- for-agents -->` section slice | 899 ms | **606 ms** | **1.48×** | 1 → 1 (0%) | 70,074 → **6,632** | **90.5%** |
| Mega-PR `#209` `Tuple.hpp` diff (past 20k-line HTTP 406) | 3,051 ms | **2,037 ms** | **1.50×** | 5 → 5 (0%) | 378,721 → **3,681** | **99.0%** |
| 20-PR fleet triage (real failures vs cancelled alarms) | 72,973 ms | **3,537 ms** | **20.63×** | 21 → 1 (-95.2%) | 125,725 → **517** | **99.6%** |
| Draft PRs + CI summary (`effect-ts/effect`) | 3,241 ms | **3,183 ms** | **1.02×** | 1 → 1 (0%) | 20,925 → **959** | **95.4%** |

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

# Fleet triage across all open PRs (real failures vs cancelled false alarms + error clustering + base comparison)
bgh pr fleet -R clockblocker/reflect-cpp --cluster-errors --compare-base

# Mega-PR inspection, diff (auto-406 fallback), file churn grouping, commits & branch stack trees
bgh pr view 209 -R clockblocker/reflect-cpp
bgh pr list -R clockblocker/reflect-cpp --all --stack
bgh pr list -R effect-ts/effect --draft --limit 20
bgh pr files 209 -R clockblocker/reflect-cpp --group-by dir --sort churn --exclude-tests --top 10
bgh pr commits 209 -R clockblocker/reflect-cpp --grep "tuple|variant" --stats-by-type
bgh pr diff 209 -R clockblocker/reflect-cpp --file include/rfl/Tuple.hpp --max-chars 8000 --page 1

# Multi-PR CI matrices, deduplication, failure logs & job step inspection
bgh pr checks clockblocker/reflect-cpp#209,210,274 --failed-only --dedupe --logs
bgh job 146906632611 -R clockblocker/reflect-cpp --logs --grep "fatal error"

# Safe Wayfinder, Issue, PR & Declarative Batch Sync mutations (fork/external safety fires on --dry-run AND live!)
bgh map claim 276 && bgh map unclaim 276
bgh map resolve 276 --gist "Gate RFL_ALWAYS_INLINE at size_ <= 4" --answer-file answer.md --dry-run
bgh map resolve-batch 275 --from decisions.json --dry-run
bgh map chart --from plan.json --apply
bgh issue list -R clockblocker/refl-cpp-workbench --all --marker "<!-- tracked-bench-consumer: sqlgen -->"
bgh issue edit 36 --remove-label needs-triage --add-label ready-for-agent --if-changed
bgh issue edit 36 --replace-between "<!-- bench-start -->" "<!-- bench-end -->" --body-file bench.md
bgh issue comment 209 --marker "<!-- queue-sync -->" --upsert --if-changed --strict-marker --body-file sync.md
bgh sync --from sync-plan.json --check           # unified diff + exit code 1 on drift
bgh sync --from sync-plan.json --dry-run         # fork safety + preview diffs
bgh sync --from sync-plan.json --format json     # batched GraphQL sync, skips unchanged
bgh pr create --title "..." --base main --head feat/x --body-file desc.md --draft
bgh pr edit 274 --body-file desc.md --if-changed --ready --add-label perf
bgh pr review 274 --event approve --body "LGTM"

# Auth, raw GraphQL escape hatch & Search
bgh auth token
bgh auth status --format json
bgh api graphql -f query='query($o:String!,$n:String!){repository(owner:$o,name:$n){stargazerCount}}' -f o=clockblocker -f n=better-gh
bgh search "moqx" -R clockblocker/reflect-cpp --type issue --state open

# Scoped write allowlist config (repo-local .bgh.json up to git root, or ~/.config/bgh/config.json):
# { "allowedWriteRepos": ["clockblocker/refl-cpp-workbench", "clockblocker/reflect-cpp"] }

# Cache status & Wayfinder docs/agents/issue-tracker.md generator
bgh cache stats
bgh guide --wayfinder-doc
```

## Architecture (Effect v4 + Bun)

- **`effect@4.2.1` + `@effect/platform-bun@4.2.1`**:
  - `effect/cli` (`Command`, `Flag`, `Argument`, `Command.withSharedFlags`, `CliOutput.layerPresenter`) for typed npm-style shared flags and concise agent-friendly parse errors.
  - `Context.Service` + `Layer` DI for `AuthService`, `RepoResolver`, `CacheStore` (`bun:sqlite`), `GitHubClient` (`effect/http` + `Schedule.exponential` + `Schedule.jittered` retries + `Ref` telemetry), and `WayfinderService`.
  - `Data.TaggedError` error algebra (`src/errors.ts`) with actionable recovery hints and stable JSON stdout.
  - **GraphQL SSOT + Effect v4 Schema codegen**: [`src/graphql/operations.ts`](src/graphql/operations.ts) is the single source of truth for all GitHub GraphQL fragments & operations (executed directly by `GitHubClient` via `getOperationDocument` / `assembleGraphQLDocument`, validated against `schema/github.docs.graphql`, and compiled to zero-runtime-`graphql` Effect v4 Schemas in `src/generated/github-schemas.ts`).
  - `Schema` validation for declarative `map chart`, `map resolve-batch`, and `sync` plans with pre-flight 3-color DFS cycle detection.

## Development & Verification

```bash
bun run schema:pull     # Refresh official GitHub GraphQL SDL into schema/github.docs.graphql
bun run schema:codegen  # Validate src/graphql/operations.ts & regenerate src/generated/github-schemas.ts
bun run schema:check    # Verify zero schema/codegen drift and zero deprecated GraphQL fields
bun run typecheck       # TypeScript 7 strict check (Windows-safe via bun)
bun test                # Hermetic unit, schema/type-budget, integration, and CLI E2E tests
bun run build           # Compile standalone native binary to dist/bgh (0 graphql runtime deps)
bun run bench           # Live benchmark against gh CLI
```
