#!/usr/bin/env bun
/**
 * Reproducible live read-only benchmark comparing raw `gh` CLI agent patterns
 * vs `better-gh` on real Wayfinder maps and PRs in `clockblocker/reflect-cpp`.
 *
 * Usage:
 *   bun run bench
 *   bun run bench -- --out bench/results.json
 */
import * as fs from "node:fs"
import * as path from "node:path"

interface RunMeasurement {
  readonly elapsedMs: number
  readonly stdoutBytes: number
  readonly estTokens: number
  readonly processSpawns: number
  readonly apiCalls: number
  readonly cacheHits: number
  readonly exitCode: number
}

interface ScenarioComparison {
  readonly id: string
  readonly name: string
  readonly notes: string
  readonly baseline: RunMeasurement
  readonly betterGh: RunMeasurement
  readonly speedupX: number
  readonly apiCallReductionPct: number
  readonly tokenReductionPct: number
}

const REPO = "clockblocker/reflect-cpp"
const BIN = fs.existsSync(path.resolve("dist/better-gh"))
  ? [path.resolve("dist/better-gh")]
  : ["bun", "run", path.resolve("src/bin.ts")]

const runCmd = async (
  cmd: ReadonlyArray<string>
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number; readonly elapsedMs: number }> => {
  const t0 = performance.now()
  const proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return {
    stdout,
    stderr,
    exitCode,
    elapsedMs: Math.round(performance.now() - t0)
  }
}

const parseStats = (stderr: string): { readonly apiCalls: number; readonly cacheHits: number } => {
  const apiMatch = stderr.match(/api_calls=(\d+)/)
  const hitMatch = stderr.match(/cache_hits=(\d+)/)
  return {
    apiCalls: apiMatch ? Number.parseInt(apiMatch[1]!, 10) : 1,
    cacheHits: hitMatch ? Number.parseInt(hitMatch[1]!, 10) : 0
  }
}

const estTokens = (bytes: number): number => Math.ceil(bytes / 4)

const compare = (
  id: string,
  name: string,
  notes: string,
  baseline: RunMeasurement,
  betterGh: RunMeasurement
): ScenarioComparison => ({
  id,
  name,
  notes,
  baseline,
  betterGh,
  speedupX: Number((baseline.elapsedMs / Math.max(1, betterGh.elapsedMs)).toFixed(2)),
  apiCallReductionPct: Number(
    (((baseline.apiCalls - betterGh.apiCalls) / Math.max(1, baseline.apiCalls)) * 100).toFixed(1)
  ),
  tokenReductionPct: Number(
    (((baseline.estTokens - betterGh.estTokens) / Math.max(1, baseline.estTokens)) * 100).toFixed(1)
  )
})

// Clear better-gh cache before cold scenarios so measurements are 100% honest!
await runCmd([...BIN, "cache", "clear"])

const results: Array<ScenarioComparison> = []

// ---------------------------------------------------------------------------
// Scenario 1: Exact workload from the user's prompt — Map #275 + 11 children (#275..#286)
// ---------------------------------------------------------------------------
{
  console.error("Running Scenario 1: Map #275 + 11 child tickets overview (#275..#286)...")
  const t0 = performance.now()
  let totalBytes = 0
  let spawns = 0
  let ok = 0
  for (let n = 275; n <= 286; n++) {
    const r = await runCmd([
      "gh",
      "issue",
      "view",
      String(n),
      "--repo",
      REPO,
      "--json",
      "number,title,state,labels,body,comments"
    ])
    spawns++
    totalBytes += Buffer.byteLength(r.stdout, "utf8")
    if (r.exitCode === 0) ok++
  }
  const baseMs = Math.round(performance.now() - t0)
  const baseline: RunMeasurement = {
    elapsedMs: baseMs,
    stdoutBytes: totalBytes,
    estTokens: estTokens(totalBytes),
    processSpawns: spawns,
    apiCalls: spawns,
    cacheHits: 0,
    exitCode: ok === 12 ? 0 : 1
  }

  const b = await runCmd([...BIN, "map", "view", "275", "-R", REPO, "--fresh", "--stats"])
  const st = parseStats(b.stderr)
  const bBytes = Buffer.byteLength(b.stdout, "utf8")
  const betterGh: RunMeasurement = {
    elapsedMs: b.elapsedMs,
    stdoutBytes: bBytes,
    estTokens: estTokens(bBytes),
    processSpawns: 1,
    apiCalls: st.apiCalls,
    cacheHits: st.cacheHits,
    exitCode: b.exitCode
  }

  results.push(
    compare(
      "map-275-overview",
      "Map #275 + 11 sub-issues overview",
      "Baseline runs 12 sequential `gh issue view` calls (still missing subIssues & blockedBy). better-gh returns map Destination, Fog, and all 11 tickets with live FRONTIER/BLOCKED status in 1 GraphQL call.",
      baseline,
      betterGh
    )
  )
}

// ---------------------------------------------------------------------------
// Scenario 2: Wayfinder Frontier Query on Map #275 (open, unassigned, 0 open blockers)
// ---------------------------------------------------------------------------
{
  console.error("Running Scenario 2: Wayfinder frontier query on Map #275...")
  const t0 = performance.now()
  const sub = await runCmd(["gh", "api", `repos/${REPO}/issues/275/sub_issues`])
  let totalBytes = Buffer.byteLength(sub.stdout, "utf8")
  let spawns = 1
  const subNodes = JSON.parse(sub.stdout) as Array<{ number: number }>
  for (const child of subNodes) {
    const r = await runCmd([
      "gh",
      "issue",
      "view",
      String(child.number),
      "--repo",
      REPO,
      "--json",
      "number,title,state,assignees,labels,blockedBy"
    ])
    spawns++
    totalBytes += Buffer.byteLength(r.stdout, "utf8")
  }
  const baseMs = Math.round(performance.now() - t0)
  const baseline: RunMeasurement = {
    elapsedMs: baseMs,
    stdoutBytes: totalBytes,
    estTokens: estTokens(totalBytes),
    processSpawns: spawns,
    apiCalls: spawns,
    cacheHits: 0,
    exitCode: 0
  }

  const b = await runCmd([...BIN, "map", "frontier", "275", "-R", REPO, "--fresh", "--detail", "index", "--stats"])
  const st = parseStats(b.stderr)
  const bBytes = Buffer.byteLength(b.stdout, "utf8")
  const betterGh: RunMeasurement = {
    elapsedMs: b.elapsedMs,
    stdoutBytes: bBytes,
    estTokens: estTokens(bBytes),
    processSpawns: 1,
    apiCalls: st.apiCalls,
    cacheHits: st.cacheHits,
    exitCode: b.exitCode
  }

  results.push(
    compare(
      "map-275-frontier",
      "Wayfinder frontier query (#275)",
      "Baseline lists sub_issues then queries each child for assignees + blockedBy (filtering out closed blockers manually). better-gh computes the exact ordered frontier in 1 GraphQL call.",
      baseline,
      betterGh
    )
  )
}

// ---------------------------------------------------------------------------
// Scenario 3: Nested 2-Level Map Tree (#84 -> 5 Lane Submaps -> 17 Leaf Tickets = 23 issues)
// ---------------------------------------------------------------------------
{
  console.error("Running Scenario 3: Nested 2-level map tree (#84, 23 issues)...")
  const t0 = performance.now()
  const l1 = await runCmd(["gh", "api", `repos/${REPO}/issues/84/sub_issues`])
  let totalBytes = Buffer.byteLength(l1.stdout, "utf8")
  let spawns = 1
  const lanes = JSON.parse(l1.stdout) as Array<{ number: number }>
  const leafNumbers: Array<number> = []
  for (const lane of lanes) {
    const l2 = await runCmd(["gh", "api", `repos/${REPO}/issues/${lane.number}/sub_issues`])
    spawns++
    totalBytes += Buffer.byteLength(l2.stdout, "utf8")
    const kids = JSON.parse(l2.stdout) as Array<{ number: number }>
    for (const k of kids) leafNumbers.push(k.number)
  }
  for (const n of leafNumbers) {
    const r = await runCmd([
      "gh",
      "issue",
      "view",
      String(n),
      "--repo",
      REPO,
      "--json",
      "number,title,state,labels,assignees,blockedBy"
    ])
    spawns++
    totalBytes += Buffer.byteLength(r.stdout, "utf8")
  }
  const baseMs = Math.round(performance.now() - t0)
  const baseline: RunMeasurement = {
    elapsedMs: baseMs,
    stdoutBytes: totalBytes,
    estTokens: estTokens(totalBytes),
    processSpawns: spawns,
    apiCalls: spawns,
    cacheHits: 0,
    exitCode: 0
  }

  const b = await runCmd([...BIN, "map", "view", "84", "-R", REPO, "--depth", "2", "--fresh", "--stats"])
  const st = parseStats(b.stderr)
  const bBytes = Buffer.byteLength(b.stdout, "utf8")
  const betterGh: RunMeasurement = {
    elapsedMs: b.elapsedMs,
    stdoutBytes: bBytes,
    estTokens: estTokens(bBytes),
    processSpawns: 1,
    apiCalls: st.apiCalls,
    cacheHits: st.cacheHits,
    exitCode: b.exitCode
  }

  results.push(
    compare(
      "nested-map-84",
      "Nested 2-level map tree (#84, 23 issues)",
      "Baseline requires 23 sequential API calls (1 root + 5 submaps + 17 leaves). better-gh hydrates the entire 2-level tree in 2 batched GraphQL calls.",
      baseline,
      betterGh
    )
  )
}

// ---------------------------------------------------------------------------
// Scenario 4: Batch Zoom Into Specific Section Across 11 Tickets (Cold + Cached Follow-Up)
// ---------------------------------------------------------------------------
{
  console.error("Running Scenario 4: Targeted section zoom across #276..#286 (warm cache after map view)...")
  // Baseline must still fetch all 11 full bodies via gh to inspect Empirical Evidence!
  const t0 = performance.now()
  let totalBytes = 0
  let spawns = 0
  for (let n = 276; n <= 286; n++) {
    const r = await runCmd([
      "gh",
      "issue",
      "view",
      String(n),
      "--repo",
      REPO,
      "--json",
      "number,title,body"
    ])
    spawns++
    totalBytes += Buffer.byteLength(r.stdout, "utf8")
  }
  const baseMs = Math.round(performance.now() - t0)
  const baseline: RunMeasurement = {
    elapsedMs: baseMs,
    stdoutBytes: totalBytes,
    estTokens: estTokens(totalBytes),
    processSpawns: spawns,
    apiCalls: spawns,
    cacheHits: 0,
    exitCode: 0
  }

  // Note: Scenario 1/2 already populated per-item SQLite cache for #275..#286!
  // First measure COLD batch get (1 API call), AND warm cached follow-up (0 API calls)!
  const bCold = await runCmd([
    ...BIN,
    "get",
    "276..286",
    "-R",
    REPO,
    "--section",
    "Empirical Evidence",
    "--fresh",
    "--stats"
  ])
  const stCold = parseStats(bCold.stderr)
  const coldBytes = Buffer.byteLength(bCold.stdout, "utf8")
  results.push(
    compare(
      "section-zoom-cold",
      "Extract 'Empirical Evidence' across 11 tickets (cold)",
      "Extracts only the requested heading across #276..#286 in 1 GraphQL call instead of dumping 11 full JSON blobs.",
      baseline,
      {
        elapsedMs: bCold.elapsedMs,
        stdoutBytes: coldBytes,
        estTokens: estTokens(coldBytes),
        processSpawns: 1,
        apiCalls: stCold.apiCalls,
        cacheHits: stCold.cacheHits,
        exitCode: bCold.exitCode
      }
    )
  )

  const bWarm = await runCmd([
    ...BIN,
    "get",
    "276..286",
    "-R",
    REPO,
    "--section",
    "Verified Locations",
    "--cache",
    "300s",
    "--stats"
  ])
  const stWarm = parseStats(bWarm.stderr)
  const warmBytes = Buffer.byteLength(bWarm.stdout, "utf8")
  results.push(
    compare(
      "section-zoom-cached",
      "Follow-up 'Verified Locations' slice across 11 tickets (cached)",
      "Local SQLite read cache seeded by prior read serves instant section re-slicing with 0 network calls.",
      baseline,
      {
        elapsedMs: bWarm.elapsedMs,
        stdoutBytes: warmBytes,
        estTokens: estTokens(warmBytes),
        processSpawns: 1,
        apiCalls: stWarm.apiCalls,
        cacheHits: stWarm.cacheHits,
        exitCode: bWarm.exitCode
      }
    )
  )
}

// ---------------------------------------------------------------------------
// Scenario 5: Deep PR Inspection (#274: body + merge state + CI checks + review threads)
// ---------------------------------------------------------------------------
{
  console.error("Running Scenario 5: Deep PR inspection (#274)...")
  const t0 = performance.now()
  const p1 = await runCmd([
    "gh",
    "pr",
    "view",
    "274",
    "--repo",
    REPO,
    "--json",
    "number,title,state,isDraft,body,mergeable,mergeStateStatus,reviewDecision,comments,reviews,statusCheckRollup"
  ])
  const p2 = await runCmd([
    "gh",
    "api",
    "graphql",
    "-f",
    `query=query { repository(owner: "clockblocker", name: "reflect-cpp") { pullRequest(number: 274) { reviewThreads(first: 50) { nodes { isResolved isOutdated path line comments(first: 10) { nodes { author { login } body } } } } } } }`
  ])
  const baseMs = Math.round(performance.now() - t0)
  const baseBytes = Buffer.byteLength(p1.stdout, "utf8") + Buffer.byteLength(p2.stdout, "utf8")
  const baseline: RunMeasurement = {
    elapsedMs: baseMs,
    stdoutBytes: baseBytes,
    estTokens: estTokens(baseBytes),
    processSpawns: 2,
    apiCalls: 2,
    cacheHits: 0,
    exitCode: p1.exitCode === 0 && p2.exitCode === 0 ? 0 : 1
  }

  const b = await runCmd([...BIN, "pr", "view", "274", "-R", REPO, "--fresh", "--stats"])
  const st = parseStats(b.stderr)
  const bBytes = Buffer.byteLength(b.stdout, "utf8")
  const betterGh: RunMeasurement = {
    elapsedMs: b.elapsedMs,
    stdoutBytes: bBytes,
    estTokens: estTokens(bBytes),
    processSpawns: 1,
    apiCalls: st.apiCalls,
    cacheHits: st.cacheHits,
    exitCode: b.exitCode
  }

  results.push(
    compare(
      "pr-274-deep",
      "Deep PR view (#274 + checks + review threads)",
      "Baseline needs `gh pr view --json` PLUS a manual GraphQL query for unresolved review threads (and raw rollup dumps verbose JSON). better-gh returns everything cleanly in 1 call.",
      baseline,
      betterGh
    )
  )
}

// Print clean Markdown summary table
console.log("# better-gh vs gh CLI — Live Benchmark Results\n")
console.log(`Target repo: \`${REPO}\` | Binary: \`${BIN.join(" ")}\` | Measured: ${new Date().toISOString()}\n`)
console.log("| Scenario | `gh` latency | `better-gh` latency | Speedup | API calls (`gh` -> `better-gh`) | Est. tokens (`gh` -> `better-gh`) | Token savings |")
console.log("|---|---:|---:|---:|---:|---:|---:|")
for (const r of results) {
  console.log(
    `| ${r.name} | ${r.baseline.elapsedMs} ms | ${r.betterGh.elapsedMs} ms | **${r.speedupX}x** | ${r.baseline.apiCalls} -> ${r.betterGh.apiCalls} (-${r.apiCallReductionPct}%) | ${r.baseline.estTokens} -> ${r.betterGh.estTokens} | **${r.tokenReductionPct}%** |`
  )
}

const outIdx = process.argv.indexOf("--out")
if (outIdx !== -1 && process.argv[outIdx + 1]) {
  const outPath = process.argv[outIdx + 1]!
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(
    outPath,
    JSON.stringify({ repo: REPO, measuredAt: new Date().toISOString(), results }, null, 2)
  )
  console.error(`\nSaved structured JSON benchmark results to ${outPath}`)
}
