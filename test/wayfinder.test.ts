import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import type { NormalizedIssue } from "../src/domain/issue.ts"
import {
  auditMap,
  buildWayfinderMapTree,
  CHART_PLAN_EXAMPLE_JSON,
  ChartMapPlanSchema,
  computeFrontier,
  detectDependencyCycles,
  interpolateTicketRefs,
  MINIMAL_CHART_PLAN_EXAMPLE_JSON,
  validateChartPlan,
  type ChartMapPlan
} from "../src/domain/wayfinder.ts"

const makeIssue = (overrides: Partial<NormalizedIssue> & { number: number; title: string }): NormalizedIssue => ({
  kind: "issue",
  id: `I_${overrides.number}`,
  databaseId: overrides.number * 10,
  repo: { owner: "clockblocker", name: "reflect-cpp" },
  state: "OPEN",
  stateReason: null,
  url: `https://github.com/clockblocker/reflect-cpp/issues/${overrides.number}`,
  author: "clockblocker",
  body: "## Question\nDecide something.",
  labels: ["wayfinder:prototype"],
  assignees: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-07T00:00:00Z",
  closedAt: null,
  commentCount: 0,
  comments: [],
  parent: null,
  subIssuesSummary: null,
  subIssues: [],
  blockedBy: [],
  blocking: [],
  ...overrides
})

describe("wayfinder domain", () => {
  test("frontier accurately ignores CLOSED native blockers and handles OPEN blockers + claims", () => {
    const t1 = makeIssue({ number: 101, title: "Closed prereq", state: "CLOSED", labels: ["wayfinder:research"] })
    const t2 = makeIssue({
      number: 102,
      title: "Unblocked now that #101 is closed",
      labels: ["wayfinder:prototype"],
      blockedBy: [{ number: 101, title: "Closed prereq", state: "CLOSED", url: t1.url }]
    })
    const t3 = makeIssue({
      number: 103,
      title: "Still blocked by #102",
      labels: ["wayfinder:prototype"],
      blockedBy: [{ number: 102, title: t2.title, state: "OPEN", url: t2.url }]
    })
    const t4 = makeIssue({
      number: 104,
      title: "Claimed by someone",
      labels: ["wayfinder:grilling"],
      assignees: ["alice"]
    })
    const t5 = makeIssue({
      number: 105,
      title: "Blocked via body convention",
      labels: ["wayfinder:task"],
      body: "Blocked by: #102\n\n## Question\nWait for #102."
    })

    const map = makeIssue({
      number: 100,
      title: "Map: Test",
      labels: ["wayfinder:map"],
      body: "## Destination\nShip it.\n\n## Decisions so far\n- [Closed prereq](https://github.com/clockblocker/reflect-cpp/issues/101): done\n",
      subIssues: [t1, t2, t3, t4, t5]
    })

    const tree = buildWayfinderMapTree(map)
    expect(tree.counts).toEqual({
      total: 5,
      frontier: 1,
      claimed: 1,
      blocked: 2,
      closed: 1,
      submaps: 0
    })

    const frontier = computeFrontier(tree)
    expect(frontier.map((t) => t.issue.number)).toEqual([102])
    expect(frontier[0]?.closedBlockers.map((b) => b.number)).toEqual([101])
  })

  test("auditMap detects cycles, unindexed closed tickets, duplicates, and label drift", () => {
    const a = makeIssue({
      number: 201,
      title: "Cycle A",
      blockedBy: [{ number: 202, title: "Cycle B", state: "OPEN", url: "" }]
    })
    const b = makeIssue({
      number: 202,
      title: "Cycle B",
      blockedBy: [{ number: 201, title: "Cycle A", state: "OPEN", url: "" }]
    })
    const closedUnindexed = makeIssue({
      number: 203,
      title: "Duplicate title",
      state: "CLOSED",
      labels: ["ready-for-agent"] // missing wayfinder:* AND non-wayfinder label
    })
    const dupOpen = makeIssue({
      number: 204,
      title: "Duplicate title",
      state: "OPEN",
      labels: ["wayfinder:task"]
    })

    const map = makeIssue({
      number: 200,
      title: "Map: Drift",
      labels: ["wayfinder:map"],
      body: "## Destination\nTest.\n\n## Decisions so far\n- [Duplicate title](https://github.com/clockblocker/reflect-cpp/issues/204): listed while open!\n",
      subIssues: [a, b, closedUnindexed, dupOpen]
    })

    const tree = buildWayfinderMapTree(map)
    const cycles = detectDependencyCycles(tree.tickets)
    expect(cycles.length).toBe(1)

    const report = auditMap(tree)
    expect(report.healthy).toBe(false)
    const codes = new Set(report.findings.map((f) => f.code))
    expect(codes.has("CYCLE")).toBe(true)
    expect(codes.has("UNINDEXED_CLOSED")).toBe(true)
    expect(codes.has("OPEN_IN_DECISIONS")).toBe(true)
    expect(codes.has("MISSING_WAYFINDER_LABEL")).toBe(true)
    expect(codes.has("NON_WAYFINDER_LABEL")).toBe(true)
    expect(codes.has("DUPLICATE_TITLE")).toBe(true)
  })

  test("validateChartPlan rejects cycles and unknown keys; interpolateTicketRefs rewrites @key", async () => {
    const cyclic: ChartMapPlan = {
      title: "Map: Bad",
      destination: "Nowhere",
      tickets: [
        { key: "a", title: "A", type: "research", question: "Q?", blockedBy: ["b"] },
        { key: "b", title: "B", type: "prototype", question: "Q?", blockedBy: ["a"] }
      ]
    }
    const exit = await Effect.runPromiseExit(validateChartPlan(cyclic))
    expect(exit._tag).toBe("Failure")

    const valid: ChartMapPlan = {
      title: "Map: Good",
      destination: "Ship",
      tickets: [
        { key: "bench", title: "Baseline", type: "research", question: "Measure?" },
        {
          key: "fix",
          title: "Fix inline",
          type: "prototype",
          question: "Given [@bench], fix @bench and #42?",
          blockedBy: ["bench", "#42"]
        }
      ]
    }
    expect(await Effect.runPromise(validateChartPlan(valid))).toEqual(valid)

    const resolved = new Map([
      ["bench", { number: 301, title: "Baseline", url: "https://github.com/o/r/issues/301" }]
    ])
    expect(interpolateTicketRefs("Given [@bench], fix @bench and #42?", resolved)).toBe(
      "Given [Baseline](https://github.com/o/r/issues/301), fix #301 and #42?"
    )
  })

  test("MINIMAL_CHART_PLAN_EXAMPLE_JSON and CHART_PLAN_EXAMPLE_JSON validate cleanly against ChartMapPlanSchema and validateChartPlan", async () => {
    for (const jsonStr of [MINIMAL_CHART_PLAN_EXAMPLE_JSON, CHART_PLAN_EXAMPLE_JSON]) {
      const parsed = JSON.parse(jsonStr) as unknown
      const decoded = Schema.decodeUnknownSync(ChartMapPlanSchema)(parsed)
      const validated = await Effect.runPromise(validateChartPlan(decoded))
      expect(validated.tickets.length).toBeGreaterThanOrEqual(2)
      expect(typeof validated.notes).toBe("string")
    }
  })
})
