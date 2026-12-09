import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Schema } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { buildSearchQuery } from "../src/cli/commands/search.ts"
import { buildCliParseHint, levenshtein } from "../src/cli/hints.ts"
import { ChartMapPlanSchema } from "../src/domain/wayfinder.ts"

let server: ReturnType<typeof Bun.serve>
let mockGraphqlUrl: string
let mockRestUrl: string
let tmpCacheDir: string
let lastSearchQuery = ""

beforeAll(() => {
  tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "bgh-cli-cache-"))
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/graphql") {
        const body = (await req.json()) as { query?: string; variables?: Record<string, any> }
        const query = String(body?.query ?? "")
        if (/\bviewer\s*\{/.test(query)) {
          return Response.json({
            data: {
              viewer: { id: "U_ME", login: "clockblocker" },
              rateLimit: { remaining: 5000, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        if (query.includes("search(query: $q")) {
          lastSearchQuery = String(body?.variables?.q ?? "")
          return Response.json({
            data: {
              search: {
                issueCount: 1,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    __typename: "Issue",
                    id: "I_900",
                    databaseId: 900,
                    number: 900,
                    title: "Investigate moqx parser speedup",
                    state: "OPEN",
                    stateReason: null,
                    url: "https://github.com/clockblocker/reflect-cpp/issues/900",
                    createdAt: "2026-12-01T00:00:00Z",
                    updatedAt: "2026-12-07T00:00:00Z",
                    closedAt: null,
                    author: { login: "clockblocker" },
                    repository: { owner: { login: "clockblocker" }, name: "reflect-cpp" },
                    labels: { nodes: [{ name: "perf" }] },
                    assignees: { nodes: [] },
                    comments: { totalCount: 2 },
                    parent: null,
                    subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                    blockedBy: { nodes: [] },
                    blocking: { nodes: [] }
                  }
                ]
              },
              rateLimit: { remaining: 4997, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        if (query.includes("comments(first: 100")) {
          return Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  __typename: "PullRequest",
                  title: "Upstream PR Queue",
                  url: "https://github.com/clockblocker/reflect-cpp/pull/209",
                  comments: {
                    totalCount: 2,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "IC_1",
                        author: { login: "clockblocker" },
                        body: "<!-- pr-descriptions -->\n## PR Descriptions\nSome description text.",
                        createdAt: "2026-11-30T20:00:00Z",
                        updatedAt: "2026-12-06T20:00:00Z",
                        url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-1"
                      },
                      {
                        id: "IC_2",
                        author: { login: "clockblocker" },
                        body: "<!-- for-agents -->\n## For Agents\n### Full Queue Index\nRank 1: #211 Score 95\n### Other\nNoise",
                        createdAt: "2026-11-30T20:01:00Z",
                        updatedAt: "2026-12-07T19:31:00Z",
                        url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-2"
                      }
                    ]
                  }
                }
              },
              rateLimit: { remaining: 4999, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        if (query.includes("pullRequests(first:")) {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  totalCount: 3,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PR_301",
                      fullDatabaseId: 301,
                      number: 301,
                      title: "Fix A",
                      state: "OPEN",
                      isDraft: false,
                      url: "https://github.com/clockblocker/reflect-cpp/pull/301",
                      author: { login: "clockblocker" },
                      labels: { nodes: [] },
                      assignees: { nodes: [] },
                      headRefName: "fix-a",
                      baseRefName: "main",
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: null,
                      additions: 10,
                      deletions: 2,
                      changedFiles: 1,
                      createdAt: "2026-12-01T00:00:00Z",
                      updatedAt: "2026-12-07T00:00:00Z",
                      mergedAt: null,
                      comments: { totalCount: 0 },
                      reviews: { totalCount: 0 },
                      reviewThreads: { totalCount: 0, nodes: [] },
                      reviewRequests: { totalCount: 0, nodes: [] },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              oid: "aaa1111",
                              statusCheckRollup: {
                                state: "FAILURE",
                                contexts: {
                                  totalCount: 10,
                                  checkRunCountsByState: [
                                    { state: "FAILURE", count: 1 },
                                    { state: "SUCCESS", count: 9 }
                                  ],
                                  statusContextCountsByState: []
                                }
                              }
                            }
                          }
                        ]
                      }
                    },
                    {
                      id: "PR_302",
                      fullDatabaseId: 302,
                      number: 302,
                      title: "Cancelled false alarm PR",
                      state: "OPEN",
                      isDraft: false,
                      url: "https://github.com/clockblocker/reflect-cpp/pull/302",
                      author: { login: "clockblocker" },
                      labels: { nodes: [] },
                      assignees: { nodes: [] },
                      headRefName: "fix-b",
                      baseRefName: "main",
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: null,
                      additions: 5,
                      deletions: 1,
                      changedFiles: 1,
                      createdAt: "2026-12-01T00:00:00Z",
                      updatedAt: "2026-12-07T00:00:00Z",
                      mergedAt: null,
                      comments: { totalCount: 0 },
                      reviews: { totalCount: 0 },
                      reviewThreads: { totalCount: 0, nodes: [] },
                      reviewRequests: { totalCount: 0, nodes: [] },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              oid: "bbb2222",
                              statusCheckRollup: {
                                state: "FAILURE",
                                contexts: {
                                  totalCount: 10,
                                  checkRunCountsByState: [
                                    { state: "CANCELLED", count: 9 },
                                    { state: "SUCCESS", count: 1 },
                                    { state: "FAILURE", count: 0 }
                                  ],
                                  statusContextCountsByState: []
                                }
                              }
                            }
                          }
                        ]
                      }
                    },
                    {
                      id: "PR_303",
                      fullDatabaseId: 303,
                      number: 303,
                      title: "Green ready PR",
                      state: "OPEN",
                      isDraft: false,
                      url: "https://github.com/clockblocker/reflect-cpp/pull/303",
                      author: { login: "clockblocker" },
                      labels: { nodes: [] },
                      assignees: { nodes: [] },
                      headRefName: "fix-c",
                      baseRefName: "main",
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: null,
                      additions: 8,
                      deletions: 0,
                      changedFiles: 1,
                      createdAt: "2026-12-01T00:00:00Z",
                      updatedAt: "2026-12-07T00:00:00Z",
                      mergedAt: null,
                      comments: { totalCount: 0 },
                      reviews: { totalCount: 0 },
                      reviewThreads: { totalCount: 0, nodes: [] },
                      reviewRequests: { totalCount: 0, nodes: [] },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              oid: "ccc3333",
                              statusCheckRollup: {
                                state: "SUCCESS",
                                contexts: {
                                  totalCount: 10,
                                  checkRunCountsByState: [{ state: "SUCCESS", count: 10 }],
                                  statusContextCountsByState: []
                                }
                              }
                            }
                          }
                        ]
                      }
                    }
                  ]
                }
              },
              rateLimit: { remaining: 4996, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        if (query.includes("pullRequest(number: $num)") && query.includes("statusCheckRollup")) {
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  number: 301,
                  title: "Fix A",
                  url: "https://github.com/clockblocker/reflect-cpp/pull/301",
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: "aaa1111",
                          statusCheckRollup: {
                            state: "FAILURE",
                            contexts: {
                              totalCount: 1,
                              checkRunCountsByState: null,
                              statusContextCountsByState: null,
                              pageInfo: { hasNextPage: false, endCursor: null },
                              nodes: [
                                {
                                  __typename: "CheckRun",
                                  name: "macos-15 (tests)",
                                  status: "COMPLETED",
                                  conclusion: "FAILURE",
                                  detailsUrl: "https://github.com/clockblocker/reflect-cpp/actions/runs/999/job/12345",
                                  startedAt: "2026-12-07T19:00:00Z",
                                  completedAt: "2026-12-07T19:10:00Z",
                                  checkSuite: { workflowRun: { event: "pull_request", runNumber: 1, workflow: { name: "macos" } } }
                                }
                              ]
                            }
                          }
                        }
                      }
                    ]
                  }
                }
              },
              rateLimit: { remaining: 4995, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        if (query.includes("files(first: 100")) {
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  title: "Upstream PR Queue",
                  files: {
                    totalCount: 3,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      { path: "include/rfl/Tuple.hpp", additions: 200, deletions: 80, changeType: "MODIFIED" },
                      { path: "include/rfl/parsing/ViewReader.hpp", additions: 300, deletions: 100, changeType: "MODIFIED" },
                      { path: "tests/json/test_tuple.cpp", additions: 50, deletions: 10, changeType: "MODIFIED" }
                    ]
                  }
                }
              },
              rateLimit: { remaining: 4998, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        return Response.json({ data: {} })
      }
      if (url.pathname.includes("/actions/jobs/12345/logs")) {
        return new Response(
          "2026-12-07T19:00:00.000Z Building...\n2026-12-07T19:00:01.000Z --- FAIL: TestDemo (0.01s)\n2026-12-07T19:00:01.500Z ##[error]include/rfl/avro/Reader.hpp:4:10: fatal error: 'avro.h' file not found\n2026-12-07T19:00:02.000Z Post job cleanup.\n",
          { status: 200, headers: { "content-type": "text/plain" } }
        )
      }
      if (url.pathname.includes("/actions/jobs/12345")) {
        return Response.json({
          id: 12345,
          run_id: 999,
          name: "macos-15 (tests)",
          status: "completed",
          conclusion: "failure",
          started_at: "2026-12-07T19:00:00Z",
          completed_at: "2026-12-07T19:10:00Z",
          html_url: "https://github.com/clockblocker/reflect-cpp/actions/runs/999/job/12345",
          steps: [
            { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
            { number: 2, name: "Compile", status: "completed", conclusion: "failure" },
            { number: 3, name: "Run tests", status: "completed", conclusion: "skipped" }
          ]
        })
      }
      return new Response("Not Found", { status: 404 })
    }
  })
  mockGraphqlUrl = `http://127.0.0.1:${server.port}/graphql`
  mockRestUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  fs.rmSync(tmpCacheDir, { recursive: true, force: true })
})

const runCli = async (args: ReadonlyArray<string>, stdin?: string) => {
  const proc = Bun.spawn(["bun", "run", "src/bin.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : undefined,
    env: {
      ...process.env,
      BETTER_GH_TOKEN: "test-token",
      BETTER_GH_GRAPHQL_URL: mockGraphqlUrl,
      BETTER_GH_REST_URL: mockRestUrl,
      BETTER_GH_CACHE_DIR: tmpCacheDir
    }
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { stdout, stderr, exitCode }
}

describe("CLI end-to-end (bgh v0.4.0)", () => {
  test("uses bgh as default CLI name and prints version, guide, and wayfinder snippet", async () => {
    const ver = await runCli(["--version"])
    expect(ver.exitCode).toBe(0)
    expect(ver.stdout).toContain("bgh")
    expect(ver.stdout).toContain("0.4.0")

    const guide = await runCli(["guide"])
    expect(guide.exitCode).toBe(0)
    expect(guide.stdout).toContain("# bgh (better-gh)")
    expect(guide.stdout).toContain("bgh comments 209")

    const wfDoc = await runCli(["guide", "--wayfinder-doc"])
    expect(wfDoc.exitCode).toBe(0)
    expect(wfDoc.stdout).toContain("Wayfinding operations")

    const schema = await runCli(["guide", "--chart-schema"])
    expect(schema.exitCode).toBe(0)
    const parsed = JSON.parse(schema.stdout)
    expect(parsed.tickets.length).toBeGreaterThan(0)
  })

  test("bgh comments indexes markers/updatedAt and slices by --marker + --section", async () => {
    const idx = await runCli(["comments", "209", "-R", "clockblocker/reflect-cpp"])
    expect(idx.exitCode).toBe(0)
    expect(idx.stdout).toContain("<!-- pr-descriptions -->")
    expect(idx.stdout).toContain("<!-- for-agents -->")
    expect(idx.stdout).toContain("upd 2026-12-07")

    const sliced = await runCli([
      "comments",
      "209",
      "-R",
      "clockblocker/reflect-cpp",
      "--marker",
      "<!-- for-agents -->",
      "--section",
      "Full Queue Index"
    ])
    expect(sliced.exitCode).toBe(0)
    expect(sliced.stdout).toContain("Rank 1: #211 Score 95")
    expect(sliced.stdout).not.toContain("Noise")
    expect(sliced.stdout).not.toContain("PR Descriptions")
  })

  test("bgh pr files aggregates by dir, sorts by churn, excludes tests, and keeps --stats on stderr with --format json", async () => {
    const grouped = await runCli([
      "pr",
      "files",
      "209",
      "-R",
      "clockblocker/reflect-cpp",
      "--group-by",
      "dir",
      "--sort",
      "churn",
      "--exclude-tests",
      "--format",
      "json",
      "--stats"
    ])
    expect(grouped.exitCode).toBe(0)
    const json = JSON.parse(grouped.stdout)
    expect(json.totalFiles).toBe(2) // test file excluded!
    expect(json.groups[0].dir).toBe("include/rfl/parsing/")
    expect(json.groups[0].churn).toBe(400)
    expect(json._stats).toBeUndefined()
    expect(grouped.stderr).toContain("[bgh] api_calls=")
  })

  test("bgh job inspects steps and greps full logs", async () => {
    const res = await runCli([
      "job",
      "12345",
      "-R",
      "clockblocker/reflect-cpp",
      "--grep",
      "avro.h"
    ])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain("# Job 12345 [failure] macos-15 (tests)")
    expect(res.stdout).toContain("2. [failure] Compile")
    expect(res.stdout).toContain("fatal error: 'avro.h' file not found")
  })

  test("map chart dry-run validates plan, enforces fork safety, and rejects cycles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bgh-test-"))
    const goodPath = path.join(tmpDir, "good.json")
    const badPath = path.join(tmpDir, "cyclic.json")

    fs.writeFileSync(
      goodPath,
      JSON.stringify({
        title: "Map: CLI Test",
        destination: "Verify dry-run",
        tickets: [
          { key: "t1", title: "Step 1", type: "research", question: "Q1?" },
          { key: "t2", title: "Step 2", type: "prototype", question: "Q2?", blockedBy: ["t1"] }
        ]
      })
    )

    fs.writeFileSync(
      badPath,
      JSON.stringify({
        title: "Map: Cycle Test",
        destination: "Should fail",
        tickets: [
          { key: "a", title: "A", type: "research", question: "Q?", blockedBy: ["b"] },
          { key: "b", title: "B", type: "prototype", question: "Q?", blockedBy: ["a"] }
        ]
      })
    )

    try {
      const ok = await runCli(["map", "chart", "--from", goodPath, "-R", "clockblocker/reflect-cpp"])
      expect(ok.exitCode).toBe(0)
      expect(ok.stdout).toContain("[DRY-RUN")

      const bad = await runCli([
        "map",
        "chart",
        "--from",
        badPath,
        "-R",
        "clockblocker/reflect-cpp",
        "--format",
        "json"
      ])
      expect(bad.exitCode).toBe(1)
      const errJson = JSON.parse(bad.stderr)
      expect(errJson.error).toBe("WayfinderConflictError:CYCLE_DETECTED")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("external-repo safety guard fires on --dry-run, issue link compact dry-run, concise parse errors, and cache stats", async () => {
    const ext = await runCli([
      "issue",
      "comment",
      "798",
      "-R",
      "munich-data-engineering/reflect-cpp",
      "--body",
      "test",
      "--dry-run",
      "--format",
      "json"
    ])
    expect(ext.exitCode).toBe(1)
    expect(JSON.parse(ext.stderr).error).toBe("ForkSafetyError")

    const link = await runCli([
      "issue",
      "link",
      "276",
      "-R",
      "clockblocker/reflect-cpp",
      "--parent",
      "275",
      "--blocked-by",
      "282",
      "--dry-run"
    ])
    expect(link.exitCode).toBe(0)
    expect(link.stdout).toContain("[DRY-RUN] Link clockblocker/reflect-cpp#276")

    const parseErr = await runCli(["issue", "link", "--child", "276"])
    expect(parseErr.exitCode).toBe(1)
    expect((parseErr.stdout + parseErr.stderr).trim().split("\n").length).toBeLessThanOrEqual(4)
    expect(parseErr.stderr).toContain("Usage: bgh issue link")

    const stats = await runCli(["cache", "stats"])
    expect(stats.exitCode).toBe(0)
    expect(stats.stdout).toContain("# Cache Status")
  })

  test("bgh map resolve-batch --help documents inline field types including appendOutOfScope", async () => {
    const help = await runCli(["map", "resolve-batch", "--help"])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain("ticket: number")
    expect(help.stdout).toContain("outOfScope?: boolean")
    expect(help.stdout).toContain("appendOutOfScope?: string[]")
  })

  test("bgh search supports --type, --state, and --label without duplicating existing qualifiers", async () => {
    expect(
      buildSearchQuery("moqx", {
        repo: { owner: "clockblocker", name: "reflect-cpp" },
        type: "issue",
        state: "open",
        labels: ["perf", "needs triage"]
      })
    ).toBe('repo:clockblocker/reflect-cpp is:issue is:open label:perf label:"needs triage" moqx')

    expect(
      buildSearchQuery("is:pr is:merged foo", {
        repo: { owner: "clockblocker", name: "reflect-cpp" },
        type: "issue",
        state: "open"
      })
    ).toBe("repo:clockblocker/reflect-cpp is:pr is:merged foo")

    const res = await runCli([
      "search",
      "moqx",
      "-R",
      "clockblocker/reflect-cpp",
      "--type",
      "issue",
      "--state",
      "open",
      "--label",
      "perf"
    ])
    expect(res.exitCode).toBe(0)
    expect(lastSearchQuery).toBe("repo:clockblocker/reflect-cpp is:issue is:open label:perf moqx")
    expect(res.stdout).toContain("#900")
    expect(res.stdout).toContain("Investigate moqx parser speedup")

    // Positional query may also be omitted when filters are supplied
    const filterOnly = await runCli([
      "search",
      "-R",
      "clockblocker/reflect-cpp",
      "--type",
      "pr",
      "--state",
      "merged"
    ])
    expect(filterOnly.exitCode).toBe(0)
    expect(lastSearchQuery).toBe("repo:clockblocker/reflect-cpp is:pr is:merged")
  })

  test("handles leading-dash --grep patterns and runs bgh pr fleet --cluster-errors cleanly", async () => {
    const dashGrep = await runCli([
      "job",
      "12345",
      "-R",
      "clockblocker/reflect-cpp",
      "--grep",
      "--- FAIL:"
    ])
    expect(dashGrep.exitCode).toBe(0)
    expect(dashGrep.stdout).toContain("--- FAIL: TestDemo")

    const fleet = await runCli([
      "pr",
      "fleet",
      "-R",
      "clockblocker/reflect-cpp",
      "--cluster-errors"
    ])
    expect(fleet.exitCode).toBe(0)
    expect(fleet.stdout).toContain("real_failures: 1 | cancelled_false_alarms: 1")
    expect(fleet.stdout).toContain("green_ready: 1")
    expect(fleet.stdout).toContain("Cluster 1 (1 PR)")
    expect(fleet.stdout).toContain("fatal error: 'avro.h' file not found")
    expect(fleet.stdout).toContain("Cancelled-Only Rollup False Alarms (1)")
    expect(fleet.stdout).toContain("#302")
  })

  test("bgh map chart --help embeds schema + minimal JSON example, and --example emits a valid template that dry-runs cleanly", async () => {
    const help = await runCli(["map", "chart", "--help"])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain("Plan JSON schema")
    expect(help.stdout).toContain("notes?: string")
    expect(help.stdout).toContain('"destination"')
    expect(help.stdout).toContain('"tickets"')
    expect(help.stdout).toContain('"blockedBy"')
    expect(help.stdout).toContain("--example")

    const ex = await runCli(["map", "chart", "--example"])
    expect(ex.exitCode).toBe(0)
    const parsed = Schema.decodeUnknownSync(ChartMapPlanSchema)(JSON.parse(ex.stdout))
    expect(parsed.tickets.length).toBeGreaterThanOrEqual(2)

    // Piping --example directly into `bgh map chart --from -` works out of the box (dry-run preview)!
    const dryRun = await runCli(["map", "chart", "--from", "-", "-R", "clockblocker/reflect-cpp"], ex.stdout)
    expect(dryRun.exitCode).toBe(0)
    expect(dryRun.stdout).toContain("DRY-RUN")

    // Missing both --from and --example gives a crisp hint pointing at --example
    const missing = await runCli(["map", "chart"])
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain("bgh map chart --example")
  })

  test("unknown-subcommand hints point --help at parent command and give gh-transition + Levenshtein suggestions", async () => {
    // Pure unit checks for hint builder & Levenshtein
    expect(levenshtein("edti", "edit")).toBe(2)
    expect(
      buildCliParseHint({
        commandPath: ["bgh", "issue"],
        unknownSubcommand: "view",
        validSubcommands: [{ name: "list" }, { name: "edit" }]
      })
    ).toBe("Did you mean `bgh get <number>`? Run `bgh issue --help` to inspect valid subcommands and usage.")
    expect(
      buildCliParseHint({
        commandPath: ["bgh", "map"],
        unknownSubcommand: "show",
        validSubcommands: [{ name: "view" }, { name: "list" }]
      })
    ).toBe("Did you mean `bgh map view <number>`? Run `bgh map --help` to inspect valid subcommands and usage.")
    expect(
      buildCliParseHint({
        commandPath: ["bgh", "issue"],
        unknownSubcommand: "edti",
        validSubcommands: [{ name: "list" }, { name: "edit" }, { name: "close" }]
      })
    ).toBe("Did you mean `bgh issue edit`? Run `bgh issue --help` to inspect valid subcommands and usage.")
    expect(
      buildCliParseHint({
        commandPath: ["bgh", "issue"],
        unknownSubcommand: "zzz",
        validSubcommands: [{ name: "list" }, { name: "edit" }]
      })
    ).toBe("Run `bgh issue --help` to inspect valid subcommands (list, edit).")

    // CLI end-to-end checks
    const issueView = await runCli(["issue", "view", "1"])
    expect(issueView.exitCode).toBe(1)
    expect(issueView.stderr).toContain("Did you mean `bgh get <number>`?")
    expect(issueView.stderr).toContain("Run `bgh issue --help`")
    expect(issueView.stderr).not.toContain("bgh issue view --help")

    const mapShow = await runCli(["map", "show", "1"])
    expect(mapShow.exitCode).toBe(1)
    expect(mapShow.stderr).toContain("Did you mean `bgh map view <number>`?")
    expect(mapShow.stderr).toContain("Run `bgh map --help`")
    expect(mapShow.stderr).not.toContain("bgh map show --help")

    const typo = await runCli(["issue", "edti", "1"])
    expect(typo.exitCode).toBe(1)
    expect(typo.stderr).toContain("Did you mean `bgh issue edit`?")
    expect(typo.stderr).toContain("Run `bgh issue --help`")
    expect(typo.stderr).not.toContain("bgh issue edti --help")
  })

  test("bgh issue comments index output hints --detail full and bgh guide highlights --detail full", async () => {
    const idx = await runCli(["issue", "comments", "209", "-R", "clockblocker/reflect-cpp"])
    expect(idx.exitCode).toBe(0)
    expect(idx.stdout).toContain("showing index; pass `--detail full` for full comment bodies")

    const full = await runCli([
      "issue",
      "comments",
      "209",
      "-R",
      "clockblocker/reflect-cpp",
      "--detail",
      "full"
    ])
    expect(full.exitCode).toBe(0)
    expect(full.stdout).toContain("Some description text.")
    expect(full.stdout).toContain("Rank 1: #211 Score 95")

    const guide = await runCli(["guide"])
    expect(guide.exitCode).toBe(0)
    expect(guide.stdout).toContain("bgh issue comments 209 -R owner/repo --detail full")
    expect(guide.stdout).toContain("`index` is the compact default")
  })
})
