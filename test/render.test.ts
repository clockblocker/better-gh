import { describe, expect, test } from "bun:test"
import type { NormalizedIssue, NormalizedPullRequest } from "../src/domain/issue.ts"
import { paginateBlocks, renderBatchItems } from "../src/format/render.ts"

describe("budget-aware pagination renderer", () => {
  test("groups whole items into pages without slicing mid-item and emits continuation hints", () => {
    const blocks = ["A".repeat(400), "B".repeat(400), "C".repeat(400), "D".repeat(400)]

    const p1 = paginateBlocks(blocks, 900, 1)
    expect(p1.totalPages).toBe(2)
    expect(p1.shownStart).toBe(1)
    expect(p1.shownEnd).toBe(2)
    expect(p1.output).toContain("A".repeat(400))
    expect(p1.output).toContain("B".repeat(400))
    expect(p1.output).not.toContain("CCCC")
    expect(p1.output).toContain("Page 1/2 | items 1-2 of 4")
    expect(p1.output).toContain("Next: --page 2 --max-chars 900")

    const p2 = paginateBlocks(blocks, 900, 2)
    expect(p2.shownStart).toBe(3)
    expect(p2.shownEnd).toBe(4)
    expect(p2.output).toContain("C".repeat(400))
    expect(p2.output).toContain("D".repeat(400))
    expect(p2.output).toContain("Page 2/2 | items 3-4 of 4")
    expect(p2.output).toContain("| End]")
  })

  test("splits a single oversized mega-item across sequential pages instead of repeating Page 1", () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => `Paragraph ${i}: ` + "x".repeat(180))
    const huge = [paragraphs.join("\n\n")]

    const p1 = paginateBlocks(huge, 500, 1)
    const p2 = paginateBlocks(huge, 500, 2)
    expect(p1.totalPages).toBeGreaterThan(2)
    expect(p1.output).toContain("Paragraph 0:")
    expect(p1.output).toContain("part 1/")
    expect(p2.output).not.toBe(p1.output)
    expect(p2.output).toContain("part 2/")

    const oob = paginateBlocks(huge, 500, 99)
    expect(oob.outOfRange).toBe(true)
    expect(oob.output).toContain("out of range")
  })

  test("prefixes owner/repo#N on multi-repo --detail index, separates cancelled checks, keeps JSON schema stable with --stats, and hints reviews/comments", () => {
    const issueA: NormalizedIssue = {
      kind: "issue",
      id: "I_33",
      databaseId: 33,
      repo: { owner: "clockblocker", name: "refl-cpp-workbench" },
      number: 33,
      title: "Workbench audit",
      state: "CLOSED",
      stateReason: "COMPLETED",
      url: "https://github.com/clockblocker/refl-cpp-workbench/issues/33",
      author: "clockblocker",
      body: "Body",
      labels: [],
      assignees: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      closedAt: "2026-12-02T00:00:00Z",
      commentCount: 2,
      comments: [],
      parent: null,
      subIssuesSummary: null,
      subIssues: [],
      blockedBy: [],
      blocking: []
    }
    const prB: NormalizedPullRequest = {
      kind: "pull_request",
      id: "PR_209",
      databaseId: 209,
      repo: { owner: "clockblocker", name: "reflect-cpp" },
      number: 209,
      title: "Upstream Queue",
      state: "OPEN",
      isDraft: true,
      url: "https://github.com/clockblocker/reflect-cpp/pull/209",
      author: "clockblocker",
      body: "Queue manifest",
      labels: [],
      assignees: [],
      headRefName: "upstream-queue",
      baseRefName: "main",
      headOid: "abc1234",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      reviewCount: 0,
      reviewRequests: [],
      totalThreadCount: 0,
      unresolvedThreadCount: 0,
      additions: 100,
      deletions: 10,
      changedFiles: 5,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      mergedAt: null,
      commentCount: 4,
      comments: [],
      reviews: [],
      reviewThreads: [],
      checks: {
        state: "FAILURE",
        total: 352,
        fetched: 100,
        truncated: true,
        passed: 2,
        failed: 0,
        cancelled: 98,
        inProgress: 0,
        queued: 0,
        pending: 0,
        skipped: 0,
        uniqueJobs: 100,
        events: ["pull_request"],
        checks: []
      },
      closingIssues: []
    }

    const indexOut = renderBatchItems([issueA, prB], { format: "compact", detail: "index" })
    expect(indexOut).toContain("- clockblocker/refl-cpp-workbench#33 [")
    expect(indexOut).toContain("- PR clockblocker/reflect-cpp#209 [")
    expect(indexOut).toContain("checks:FAILURE(✓2/✗0/⊘98/⏳0 | 100/352)")
    expect(indexOut).toContain("reviews:0")

    const prFull = renderBatchItems([prB], {
      format: "compact",
      detail: "full",
      includeComments: false
    })
    expect(prFull).toContain("reviews=0 (decision=NONE, pending_requests=0)")
    expect(prFull).toContain("threads=0 unresolved/0 total")
    expect(prFull).toContain("bgh comments clockblocker/reflect-cpp#209")

    // --stats MUST NOT wrap JSON stdout in an envelope!
    const jsonOut = renderBatchItems([prB], {
      format: "json",
      detail: "full",
      showStats: true,
      stats: {
        apiCalls: 1,
        cacheHits: 0,
        durationMs: 100,
        rateLimitRemaining: 4999,
        rateLimitCost: 1
      }
    })
    const parsed = JSON.parse(jsonOut)
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed[0].number).toBe(209)
  })
})
