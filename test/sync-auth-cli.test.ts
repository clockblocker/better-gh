import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

let server: ReturnType<typeof Bun.serve>
let mockGraphqlUrl: string
let mockRestUrl: string
let tmpDir: string
let lastApiGraphqlReq: { query?: string; variables?: Record<string, unknown> } = {}
const mutationLog: Array<{ kind: string; input: Record<string, unknown> }> = []
let currentIssue36Body =
  "Human intro.\n\n<!-- bench-start -->\nold bench\n<!-- bench-end -->\n\nHuman footer.\n"
let currentPR209Body = "PR 209 body\n"
let currentComment1Body = "<!-- for-agents -->\nAgent v1\n"

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bgh-e2e-new-"))
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/graphql") {
        const body = (await req.json()) as { query?: string; variables?: Record<string, any> }
        const query = String(body?.query ?? "")

        if (query.includes("customEscapeHatch")) {
          lastApiGraphqlReq = body
          return Response.json({
            data: {
              customEscapeHatch: { ok: true, vars: body.variables ?? null },
              rateLimit: { remaining: 4990, cost: 1, resetAt: "2026-12-08T01:00:00Z" }
            }
          })
        }

        if (/\bviewer\s*\{/.test(query)) {
          return Response.json({
            data: {
              viewer: { id: "U_ME", login: "clockblocker" },
              rateLimit: {
                remaining: 4950,
                limit: 5000,
                cost: 1,
                resetAt: "2026-12-08T01:00:00Z"
              }
            }
          })
        }

        if (query.includes("issues(first:")) {
          const after = body.variables?.after
          if (!after) {
            return Response.json({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: true, endCursor: "page2" },
                    nodes: [
                      {
                        id: "I_1",
                        databaseId: 1,
                        number: 1,
                        title: "Unrelated ticket",
                        state: "OPEN",
                        stateReason: null,
                        url: "https://github.com/clockblocker/refl-cpp-workbench/issues/1",
                        author: { login: "clockblocker" },
                        body: "No marker here",
                        labels: { nodes: [] },
                        assignees: { nodes: [] },
                        createdAt: "2026-12-01T00:00:00Z",
                        updatedAt: "2026-12-07T00:00:00Z",
                        closedAt: null,
                        comments: { totalCount: 0 },
                        parent: null,
                        subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                        blockedBy: { nodes: [] },
                        blocking: { nodes: [] }
                      }
                    ]
                  }
                },
                rateLimit: { remaining: 4949, cost: 1, resetAt: "2026-12-08T01:00:00Z" }
              }
            })
          }
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "I_105",
                      databaseId: 105,
                      number: 105,
                      title: "Sqlgen bench tracker",
                      state: "OPEN",
                      stateReason: null,
                      url: "https://github.com/clockblocker/refl-cpp-workbench/issues/105",
                      author: { login: "clockblocker" },
                      body: "<!-- tracked-bench-consumer: sqlgen -->\nTracking table",
                      labels: { nodes: [{ name: "bench" }] },
                      assignees: { nodes: [] },
                      createdAt: "2026-12-01T00:00:00Z",
                      updatedAt: "2026-12-07T00:00:00Z",
                      closedAt: null,
                      comments: { totalCount: 0 },
                      parent: null,
                      subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                      blockedBy: { nodes: [] },
                      blocking: { nodes: [] }
                    }
                  ]
                }
              },
              rateLimit: { remaining: 4948, cost: 1, resetAt: "2026-12-08T01:00:00Z" }
            }
          })
        }

        if (query.includes("updateIssue(")) {
          mutationLog.push({ kind: "updateIssue", input: body.variables?.input ?? {} })
          if (typeof body.variables?.input?.body === "string") {
            currentIssue36Body = body.variables.input.body
          }
          return Response.json({ data: { updateIssue: { issue: { id: "I_36" } } } })
        }

        if (query.includes("updatePullRequest(")) {
          mutationLog.push({ kind: "updatePullRequest", input: body.variables?.input ?? {} })
          if (typeof body.variables?.input?.body === "string") {
            currentPR209Body = body.variables.input.body
          }
          return Response.json({ data: { updatePullRequest: { pullRequest: { id: "PR_209" } } } })
        }

        if (query.includes("updateIssueComment(")) {
          mutationLog.push({ kind: "updateIssueComment", input: body.variables?.input ?? {} })
          if (typeof body.variables?.input?.body === "string") {
            currentComment1Body = body.variables.input.body
          }
          return Response.json({
            data: {
              updateIssueComment: {
                issueComment: {
                  id: body.variables?.input?.id ?? "IC_1",
                  url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-1"
                }
              }
            }
          })
        }

        if (query.includes("addComment(")) {
          mutationLog.push({ kind: "addComment", input: body.variables?.input ?? {} })
          return Response.json({
            data: {
              addComment: {
                commentEdge: {
                  node: {
                    id: "IC_CREATED",
                    url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-new"
                  }
                }
              }
            }
          })
        }

        if (query.includes("issueOrPullRequest(number:")) {
          const r0: Record<string, unknown> = {}
          const matches = [...query.matchAll(/(i\d+):\s*issueOrPullRequest\(number:\s*(\d+)\)/g)]
          for (const m of matches) {
            const alias = m[1]!
            const num = Number(m[2]!)
            if (num === 36) {
              r0[alias] = {
                __typename: "Issue",
                id: "I_36",
                databaseId: 3600,
                number: 36,
                title: "Tracking issue #36",
                state: "OPEN",
                stateReason: null,
                url: "https://github.com/clockblocker/refl-cpp-workbench/issues/36",
                author: { login: "clockblocker" },
                body: currentIssue36Body,
                labels: { nodes: [] },
                assignees: { nodes: [] },
                createdAt: "2026-12-01T00:00:00Z",
                updatedAt: "2026-12-07T00:00:00Z",
                closedAt: null,
                comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                parent: null,
                subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                blockedBy: { nodes: [] },
                blocking: { nodes: [] }
              }
            } else if (num === 209) {
              r0[alias] = {
                __typename: "PullRequest",
                id: "PR_209",
                fullDatabaseId: "2090",
                number: 209,
                title: "Mega PR #209",
                prState: "OPEN",
                isDraft: false,
                url: "https://github.com/clockblocker/reflect-cpp/pull/209",
                author: { login: "clockblocker" },
                body: currentPR209Body,
                labels: { nodes: [] },
                assignees: { nodes: [] },
                headRefName: "upstream-queue",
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
                comments: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "IC_1",
                      author: { login: "clockblocker" },
                      body: currentComment1Body,
                      createdAt: "2026-12-01T00:00:00Z",
                      updatedAt: "2026-12-07T00:00:00Z",
                      url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-1"
                    }
                  ]
                },
                reviews: { totalCount: 0, nodes: [] },
                reviewRequests: { totalCount: 0, nodes: [] },
                reviewThreads: { totalCount: 0, nodes: [] },
                closingIssuesReferences: { nodes: [] },
                commits: { nodes: [] }
              }
            }
          }
          return Response.json({
            data: {
              r0,
              rateLimit: { remaining: 4940, cost: 1, resetAt: "2026-12-08T01:00:00Z" }
            }
          })
        }

        return Response.json({ data: {} })
      }
      return new Response("Not Found", { status: 404 })
    }
  })
  mockGraphqlUrl = `http://127.0.0.1:${server.port}/graphql`
  mockRestUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

const runCli = async (
  args: ReadonlyArray<string>,
  options?: {
    readonly cwd?: string
    readonly stdin?: string
    readonly env?: Record<string, string | undefined>
  }
) => {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    BETTER_GH_TOKEN: "ghp_test_secret_token_123",
    BETTER_GH_GRAPHQL_URL: mockGraphqlUrl,
    BETTER_GH_REST_URL: mockRestUrl,
    BETTER_GH_CACHE_DIR: path.join(tmpDir, "cache"),
    BGH_CONFIG_DIR: path.join(tmpDir, "user-cfg")
  }
  if (options?.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }
  const proc = Bun.spawn(["bun", "run", path.resolve("src/bin.ts"), ...args], {
    cwd: options?.cwd ?? process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: options?.stdin !== undefined ? new TextEncoder().encode(options.stdin) : undefined,
    env
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { stdout, stderr, exitCode }
}

describe("CLI end-to-end: sync, issue list --all/--marker, auth, api graphql, replace-between, .bgh.json", () => {
  test("bgh auth token prints raw single line and bgh auth status emits structured JSON & compact output", async () => {
    const tok = await runCli(["auth", "token"])
    expect(tok.exitCode).toBe(0)
    expect(tok.stdout).toBe("ghp_test_secret_token_123\n")

    const statusJson = await runCli(["auth", "status", "--format", "json"])
    expect(statusJson.exitCode).toBe(0)
    const parsed = JSON.parse(statusJson.stdout)
    expect(parsed).toEqual({
      authenticated: true,
      login: "clockblocker",
      source: "env:BETTER_GH_TOKEN",
      rateLimit: {
        remaining: 4950,
        limit: 5000,
        resetAt: "2026-12-08T01:00:00Z"
      }
    })

    const statusCompact = await runCli(["auth", "status"])
    expect(statusCompact.exitCode).toBe(0)
    expect(statusCompact.stdout).toContain("Authenticated as @clockblocker (source: env:BETTER_GH_TOKEN)")
    expect(statusCompact.stdout).toContain("4950/5000")

    const emptyGhDir = path.join(tmpDir, "empty-gh-cfg")
    fs.mkdirSync(emptyGhDir, { recursive: true })
    const missingTok = await runCli(["auth", "token"], {
      env: {
        BETTER_GH_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        GH_CONFIG_DIR: emptyGhDir
      }
    })
    expect(missingTok.exitCode).toBe(1)
    expect(missingTok.stderr).toContain("GitHubAuthError")
  })

  test("bgh api graphql parses -f string fields and -F typed ints/bools without colliding with --format, keeping --stats on stderr", async () => {
    const res = await runCli([
      "api",
      "graphql",
      "-f",
      "query=query($owner: String!, $num: Int!, $flag: Boolean!) { customEscapeHatch }",
      "-f",
      "owner=clockblocker",
      "-F",
      "num=209",
      "-F",
      "flag=true",
      "--stats"
    ])
    expect(res.exitCode).toBe(0)
    const parsed = JSON.parse(res.stdout)
    expect(parsed.data.customEscapeHatch.ok).toBe(true)
    expect(lastApiGraphqlReq.variables).toEqual({
      owner: "clockblocker",
      num: 209,
      flag: true
    })
    expect(res.stderr).toContain("[bgh] api_calls=1")
  })

  test("bgh issue list --all --marker paginates across pages and filters by body marker", async () => {
    const res = await runCli([
      "issue",
      "list",
      "-R",
      "clockblocker/refl-cpp-workbench",
      "--all",
      "--marker",
      "<!-- tracked-bench-consumer: sqlgen -->",
      "--format",
      "json"
    ])
    expect(res.exitCode).toBe(0)
    const items = JSON.parse(res.stdout)
    expect(items).toHaveLength(1)
    expect(items[0].number).toBe(105)
    expect(items[0].title).toBe("Sqlgen bench tracker")
  })

  test("bgh issue edit --replace-between updates only delimited block and skips write when unchanged", async () => {
    mutationLog.length = 0
    const first = await runCli([
      "issue",
      "edit",
      "36",
      "-R",
      "clockblocker/refl-cpp-workbench",
      "--replace-between",
      "<!-- bench-start -->",
      "<!-- bench-end -->",
      "--body",
      "new bench 42ms",
      "--format",
      "json"
    ])
    expect(first.exitCode).toBe(0)
    const firstJson = JSON.parse(first.stdout)
    expect(firstJson.action).toBe("updated")
    expect(firstJson.replaceMode).toBe("replaced")
    expect(mutationLog).toHaveLength(1)
    expect(currentIssue36Body).toContain("Human intro.")
    expect(currentIssue36Body).toContain("<!-- bench-start -->\nnew bench 42ms\n<!-- bench-end -->")
    expect(currentIssue36Body).toContain("Human footer.")

    // Re-running with same block content skips the GraphQL mutation!
    const second = await runCli([
      "issue",
      "edit",
      "36",
      "-R",
      "clockblocker/refl-cpp-workbench",
      "--replace-between",
      "<!-- bench-start -->",
      "<!-- bench-end -->",
      "--body",
      "new bench 42ms\r\n",
      "--format",
      "json"
    ])
    expect(second.exitCode).toBe(0)
    const secondJson = JSON.parse(second.stdout)
    expect(secondJson.action).toBe("unchanged")
    expect(secondJson.unchanged).toBe(true)
    expect(mutationLog).toHaveLength(1) // Still 1: no second mutation!
  })

  test("bgh pr edit --if-changed and bgh issue comment --upsert --if-changed skip no-op mutations", async () => {
    mutationLog.length = 0
    const prNoop = await runCli([
      "pr",
      "edit",
      "209",
      "-R",
      "clockblocker/reflect-cpp",
      "--body",
      "PR 209 body\r\n",
      "--if-changed",
      "--format",
      "json"
    ])
    expect(prNoop.exitCode).toBe(0)
    expect(JSON.parse(prNoop.stdout).action).toBe("unchanged")
    expect(mutationLog).toHaveLength(0)

    const commentNoop = await runCli([
      "issue",
      "comment",
      "209",
      "-R",
      "clockblocker/reflect-cpp",
      "--marker",
      "<!-- for-agents -->",
      "--upsert",
      "--if-changed",
      "--strict-marker",
      "--comment-id",
      "IC_1",
      "--body",
      "<!-- for-agents -->\r\nAgent v1",
      "--format",
      "json"
    ])
    expect(commentNoop.exitCode).toBe(0)
    expect(JSON.parse(commentNoop.stdout).action).toBe("unchanged")
    expect(mutationLog).toHaveLength(0)
  })

  test("bgh sync --check exits 1 on drift with unified diff, live sync updates/creates, and .bgh.json allows external repo without --allow-external", async () => {
    mutationLog.length = 0
    const plan = {
      repo: "clockblocker/reflect-cpp",
      items: [
        {
          number: 209,
          kind: "pr",
          body: "PR 209 body updated\n",
          comments: [
            {
              label: "agents",
              marker: "<!-- for-agents -->",
              strictMarker: true,
              body: "<!-- for-agents -->\nAgent v2\n"
            },
            {
              label: "merged",
              marker: "<!-- merged-upstream -->",
              body: "<!-- merged-upstream -->\nNew merged list\n"
            }
          ]
        }
      ]
    }
    const planPath = path.join(tmpDir, "sync-plan.json")
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2))

    // 1. --check exits 1 on drift with unified diffs and 0 mutations
    const check = await runCli(["sync", "--from", planPath, "--check", "--format", "json"])
    expect(check.exitCode).toBe(1)
    const checkJson = JSON.parse(check.stdout)
    expect(checkJson.check).toBe(true)
    expect(checkJson.hasDrift).toBe(true)
    expect(checkJson.results).toHaveLength(3)
    expect(checkJson.results[0].action).toBe("drifted")
    expect(checkJson.results[0].diff).toContain("-PR 209 body")
    expect(checkJson.results[0].diff).toContain("+PR 209 body updated")
    expect(mutationLog).toHaveLength(0)

    // 2. Live sync via stdin (`--from -`) applies updates and creates
    const live = await runCli(["sync", "--from", "-", "--format", "json"], {
      stdin: JSON.stringify(plan)
    })
    expect(live.exitCode).toBe(0)
    const liveJson = JSON.parse(live.stdout)
    expect(liveJson.hasDrift).toBe(false)
    expect(liveJson.results.map((r: any) => r.action)).toEqual(["updated", "updated", "created"])
    expect(mutationLog.map((m) => m.kind)).toEqual([
      "updatePullRequest",
      "updateIssueComment",
      "addComment"
    ])

    // 3. Subsequent --check on synced body + comment returns exit 0 and hasDrift: false
    const cleanPlan = {
      repo: "clockblocker/reflect-cpp",
      items: [
        {
          number: 209,
          kind: "pr",
          body: "PR 209 body updated\r\n",
          comments: [
            {
              label: "agents",
              marker: "<!-- for-agents -->",
              body: "<!-- for-agents -->\nAgent v2"
            }
          ]
        }
      ]
    }
    const cleanCheck = await runCli(["sync", "--from", "-", "--check", "--format", "json"], {
      stdin: JSON.stringify(cleanPlan)
    })
    expect(cleanCheck.exitCode).toBe(0)
    const cleanJson = JSON.parse(cleanCheck.stdout)
    expect(cleanJson.hasDrift).toBe(false)
    expect(cleanJson.results.every((r: any) => r.action === "unchanged")).toBe(true)

    // 4. Repo-local .bgh.json permits external repo write on --dry-run without --allow-external
    const workRepo = path.join(tmpDir, "allowed-work")
    const workSub = path.join(workRepo, "sub")
    fs.mkdirSync(path.join(workRepo, ".git"), { recursive: true })
    fs.mkdirSync(workSub, { recursive: true })
    fs.writeFileSync(
      path.join(workRepo, ".bgh.json"),
      JSON.stringify({ allowedWriteRepos: ["external-org/team-repo"] })
    )

    const allowedDryRun = await runCli(
      [
        "issue",
        "create",
        "-R",
        "external-org/team-repo",
        "--title",
        "Allowed via .bgh.json",
        "--dry-run"
      ],
      { cwd: workSub }
    )
    expect(allowedDryRun.exitCode).toBe(0)
    expect(allowedDryRun.stdout).toContain("[DRY-RUN] Create issue in external-org/team-repo")

    const blockedDryRun = await runCli(
      [
        "issue",
        "create",
        "-R",
        "other-external/unlisted-repo",
        "--title",
        "Still blocked",
        "--dry-run"
      ],
      { cwd: workSub }
    )
    expect(blockedDryRun.exitCode).toBe(1)
    expect(blockedDryRun.stderr).toContain("ForkSafetyError")
  })

  test("bgh auth login persists token to BGH_CONFIG_DIR/hosts.json, powers git-credential, and logout removes it", async () => {
    const authCfgDir = path.join(tmpDir, "bgh-auth-store")
    const emptyGhDir = path.join(tmpDir, "empty-gh-cfg-2")
    fs.mkdirSync(emptyGhDir, { recursive: true })
    const cleanEnv = {
      BETTER_GH_TOKEN: undefined,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GH_CONFIG_DIR: emptyGhDir,
      BGH_CONFIG_DIR: authCfgDir
    }

    // 1. Login via --with-token verifies via mock GraphQL and persists to hosts.json
    const loginRes = await runCli(["auth", "login", "--with-token", "--format", "json"], {
      stdin: "ghp_persisted_bgh_token_999\n",
      env: cleanEnv
    })
    expect(loginRes.exitCode).toBe(0)
    const loginJson = JSON.parse(loginRes.stdout)
    expect(loginJson.authenticated).toBe(true)
    expect(loginJson.login).toBe("clockblocker")
    expect(loginJson.storedAt).toBe(path.join(authCfgDir, "hosts.json"))
    expect(loginRes.stdout).not.toContain("ghp_persisted_bgh_token_999")

    // 2. Subsequent auth token & auth status succeed with ZERO env tokens (source = bgh-hosts)
    const tokRes = await runCli(["auth", "token"], { env: cleanEnv })
    expect(tokRes.exitCode).toBe(0)
    expect(tokRes.stdout).toBe("ghp_persisted_bgh_token_999\n")

    const statusRes = await runCli(["auth", "status", "--format", "json"], { env: cleanEnv })
    expect(statusRes.exitCode).toBe(0)
    const statusJson = JSON.parse(statusRes.stdout)
    expect(statusJson.source).toBe("bgh-hosts")
    expect(statusJson.login).toBe("clockblocker")

    // 3. git-credential get returns stored user + token for github.com, ignores other hosts
    const credRes = await runCli(["auth", "git-credential", "get"], {
      stdin: "protocol=https\nhost=github.com\n\n",
      env: cleanEnv
    })
    expect(credRes.exitCode).toBe(0)
    expect(credRes.stdout).toContain("username=clockblocker\n")
    expect(credRes.stdout).toContain("password=ghp_persisted_bgh_token_999\n")

    const otherHostRes = await runCli(["auth", "git-credential", "get"], {
      stdin: "protocol=https\nhost=gitlab.com\n\n",
      env: cleanEnv
    })
    expect(otherHostRes.exitCode).toBe(0)
    expect(otherHostRes.stdout).toBe("")

    const storeRes = await runCli(["auth", "git-credential", "store"], {
      stdin: "protocol=https\nhost=github.com\n\n",
      env: cleanEnv
    })
    expect(storeRes.exitCode).toBe(0)

    // 4. setup-git --dry-run previews git credential helper configuration
    const setupDry = await runCli(["auth", "setup-git", "--dry-run", "--format", "json"], {
      env: cleanEnv
    })
    expect(setupDry.exitCode).toBe(0)
    const setupJson = JSON.parse(setupDry.stdout)
    expect(setupJson.dryRun).toBe(true)
    expect(setupJson.entries.some((e: any) => e.url === "https://github.com")).toBe(true)

    // 5. logout removes persisted token cleanly
    const logoutRes = await runCli(["auth", "logout", "--format", "json"], { env: cleanEnv })
    expect(logoutRes.exitCode).toBe(0)
    expect(JSON.parse(logoutRes.stdout).loggedOut).toBe(true)

    const afterLogout = await runCli(["auth", "token"], { env: cleanEnv })
    expect(afterLogout.exitCode).toBe(1)
  })
})
