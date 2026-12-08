import { describe, expect, test } from "bun:test"
import type { NormalizedIssue, NormalizedPullRequest } from "../src/domain/issue.ts"
import { paginateBlocks, renderBatchItems } from "../src/format/render.ts"

describe("budget-aware pagination renderer", () => {
  test("groups whole items into pages without slicing mid-item and emits continuation hints", () => {
    const blocks = [
      "A".repeat(400),
      "B".repeat(400),
      "C".repeat(400),
      "D".repeat(400)
    ]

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

  test("marks a single oversized block cleanly instead of blind truncation", () => {
    const huge = ["X".repeat(2000)]
    const p1 = paginateBlocks(huge, 500, 1)
    expect(p1.output).toContain("item body clipped at")
    expect(p1.output).toContain("--max-chars 0")
  })

  test("prefixes owner/repo#N on multi-repo --detail index and hints omitted comments on PRs", () => {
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
      checks: null,
      closingIssues: []
    }

    const indexOut = renderBatchItems([issueA, prB], { format: "compact", detail: "index" })
    expect(indexOut).toContain("- clockblocker/refl-cpp-workbench#33 [")
    expect(indexOut).toContain("- PR clockblocker/reflect-cpp#209 [")

    const prFull = renderBatchItems([prB], {
      format: "compact",
      detail: "full",
      includeComments: false
    })
    expect(prFull).toContain("comments: 4 (pass --comments latest|all")
  })
})
