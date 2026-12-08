import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AuthService, makeStaticAuthLayer } from "../src/services/Auth.ts"
import { CacheStore, makeSqliteCacheLayer } from "../src/services/CacheStore.ts"
import {
  buildChecksRollup,
  GitHubClient,
  GitHubClientLive,
  isCheckCancelled,
  isCheckFailed,
  isCheckInProgress,
  isCheckPending,
  isCheckQueued
} from "../src/services/GitHubClient.ts"
import { extractErrorSignature } from "../src/cli/commands/job.ts"
import { executeSyncPlan } from "../src/cli/commands/sync.ts"
import {
  loadAllowedWriteRepos,
  makeMockRepoResolverLayer,
  RepoResolver
} from "../src/services/RepoResolver.ts"
import { WayfinderService, WayfinderServiceLive } from "../src/services/WayfinderService.ts"

type MockHandler = (
  body: { query: string; variables?: Record<string, any> },
  callIdx: number,
  meta?: { readonly url: string; readonly method: string; readonly headers: Record<string, string> }
) => {
  readonly status?: number
  readonly headers?: Record<string, string>
  readonly json?: unknown
  readonly text?: string
}

const makeTestLayer = (
  handler: MockHandler,
  remotes?: {
    origin?: { owner: string; name: string }
    upstream?: { owner: string; name: string }
    allowedWriteRepos?: ReadonlyArray<string>
  }
) => {
  let callCount = 0
  const calls: Array<{ query: string; variables?: Record<string, any>; url: string }> = []

  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        callCount++
        const rawBody =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : "{}"
        let parsed: { query: string; variables?: Record<string, any> } = { query: "" }
        try {
          parsed = JSON.parse(rawBody) as { query: string; variables?: Record<string, any> }
        } catch {
          parsed = { query: "" }
        }
        calls.push({ ...parsed, url: request.url })
        const reply = handler(parsed, callCount, {
          url: request.url,
          method: request.method,
          headers: request.headers as Record<string, string>
        })
        const respBody = reply.text !== undefined ? reply.text : JSON.stringify(reply.json ?? {})
        const webResp = new Response(respBody, {
          status: reply.status ?? 200,
          headers: {
            "content-type": reply.text !== undefined ? "text/plain" : "application/json",
            "x-ratelimit-remaining": "4999",
            ...(reply.headers ?? {})
          }
        })
        return HttpClientResponse.fromWeb(request, webResp)
      })
    )
  )

  const repoLayer = makeMockRepoResolverLayer(
    {
      origin: remotes?.origin ?? { owner: "clockblocker", name: "reflect-cpp" },
      upstream: remotes?.upstream,
      all: {
        ...(remotes?.origin ? { origin: remotes.origin } : { origin: { owner: "clockblocker", name: "reflect-cpp" } }),
        ...(remotes?.upstream ? { upstream: remotes.upstream } : {})
      }
    },
    undefined,
    remotes?.allowedWriteRepos
  )

  const cacheLayer = makeSqliteCacheLayer(":memory:").pipe(Layer.orDie)
  const base = Layer.mergeAll(httpLayer, makeStaticAuthLayer("test-token"), cacheLayer, repoLayer)
  const ghLayer = GitHubClientLive.pipe(Layer.provide(base))
  const wfLayer = WayfinderServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ghLayer, repoLayer, cacheLayer))
  )
  const fullLayer = Layer.mergeAll(base, ghLayer, wfLayer)

  return { fullLayer, calls }
}

const rawIssueNode = (n: number, extra?: Record<string, unknown>) => ({
  __typename: "Issue",
  id: `I_${n}`,
  databaseId: n * 100,
  number: n,
  title: `Ticket #${n}`,
  state: "OPEN",
  stateReason: null,
  url: `https://github.com/clockblocker/reflect-cpp/issues/${n}`,
  author: { login: "clockblocker" },
  body: `## Question\nQuestion for #${n}`,
  labels: { nodes: [{ name: "wayfinder:prototype" }] },
  assignees: { nodes: [] },
  createdAt: "2026-12-07T00:00:00Z",
  updatedAt: "2026-12-07T00:00:00Z",
  closedAt: null,
  comments: { totalCount: 0, nodes: [] },
  parent: null,
  subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
  blockedBy: { nodes: [] },
  blocking: { nodes: [] },
  ...extra
})

describe("Effect services integration (mocked HttpClient + in-memory SQLite)", () => {
  test("batches cross-repo refs in 1 GraphQL call and handles partial NOT_FOUND gracefully", async () => {
    const { fullLayer, calls } = makeTestLayer(() => ({
      json: {
        data: {
          r0: { i0: rawIssueNode(275), i1: null },
          r1: { i0: rawIssueNode(33, { url: "https://github.com/clockblocker/refl-cpp-workbench/issues/33" }) },
          rateLimit: { remaining: 4990, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
        },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve 999", path: ["r0", "i1"] }]
      }
    }))

    const program = Effect.gen(function* () {
      const gh = yield* GitHubClient
      const items = yield* gh.batchGetItems([
        { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 275, hintKind: "unknown" },
        { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 999, hintKind: "unknown" },
        { repo: { owner: "clockblocker", name: "refl-cpp-workbench" }, number: 33, hintKind: "unknown" }
      ])
      const stats = yield* gh.getTelemetry
      return { items, stats }
    })

    const { items, stats } = await Effect.runPromise(program.pipe(Effect.provide(fullLayer)))
    expect(calls).toHaveLength(1)
    expect(stats.apiCalls).toBe(1)
    expect(items[0]?.kind).toBe("issue")
    expect(items[1]?.kind).toBe("not_found")
    expect(items[2]?.kind).toBe("issue")
  })

  test("retries transient HTTP 503 automatically with backoff", async () => {
    const { fullLayer, calls } = makeTestLayer((_body, idx) => {
      if (idx <= 2) {
        return { status: 503, json: { message: "Service Unavailable" } }
      }
      return {
        json: {
          data: {
            viewer: { id: "U_1", login: "clockblocker" },
            rateLimit: { remaining: 4999, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
          }
        }
      }
    })

    const viewer = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getViewer
      }).pipe(Effect.provide(fullLayer))
    )
    expect(viewer.login).toBe("clockblocker")
    expect(calls.length).toBe(3)
  })

  test("SQLite read cache serves hits with 0 API calls and invalidates on write", async () => {
    const { fullLayer, calls } = makeTestLayer((body) => {
      if (body.query.includes("addComment")) {
        return {
          json: {
            data: {
              addComment: { commentEdge: { node: { id: "C_1", url: "https://github.com/c/1" } } }
            }
          }
        }
      }
      return {
        json: {
          data: {
            r0: { i0: rawIssueNode(276) },
            rateLimit: { remaining: 4990, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
          }
        }
      }
    })

    const repo = { owner: "clockblocker", name: "reflect-cpp" }
    const stats = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        // 1st call: live
        yield* gh.batchGetItems([{ repo, number: 276, hintKind: "issue" }], { cacheTtlSeconds: 60 })
        // 2nd call: cache hit!
        yield* gh.batchGetItems([{ repo, number: 276, hintKind: "issue" }], { cacheTtlSeconds: 60 })
        // Write invalidates repo cache!
        yield* gh.addComment(repo, "I_276", "Resolution note")
        // 3rd read: cache miss -> live!
        yield* gh.batchGetItems([{ repo, number: 276, hintKind: "issue" }], { cacheTtlSeconds: 60 })
        return yield* gh.getTelemetry
      }).pipe(Effect.provide(fullLayer))
    )

    expect(calls).toHaveLength(3) // read 1 + addComment + read 3
    expect(stats.cacheHits).toBe(1)
    expect(stats.apiCalls).toBe(3)
  })

  test("closeIssueSafely posts comment even on ALREADY-CLOSED issues (never silently drops)", async () => {
    const mutations: Array<string> = []
    const { fullLayer } = makeTestLayer((body) => {
      if (body.query.includes("addComment")) {
        mutations.push("addComment")
        return {
          json: {
            data: {
              addComment: { commentEdge: { node: { id: "C_9", url: "https://github.com/c/9" } } }
            }
          }
        }
      }
      if (body.query.includes("closeIssue")) {
        mutations.push("closeIssue")
        return { json: { data: { closeIssue: { issue: { id: "I_5", state: "CLOSED" } } } } }
      }
      return { json: { data: {} } }
    })

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.closeIssueSafely(
          { owner: "clockblocker", name: "reflect-cpp" },
          { id: "I_5", state: "CLOSED" },
          { comment: "Post-close explanation that gh CLI would drop!" }
        )
      }).pipe(Effect.provide(fullLayer))
    )

    expect(res.commented).toBe(true)
    expect(res.closedNow).toBe(false)
    expect(mutations).toEqual(["addComment"])
  })

  test("RepoResolver fork safety blocks writing to upstream or mattpocock/skills unless --allow-external", async () => {
    const { fullLayer } = makeTestLayer(() => ({ json: { data: {} } }), {
      origin: { owner: "clockblocker", name: "reflect-cpp" },
      upstream: { owner: "munich-data-engineering", name: "reflect-cpp" }
    })

    const exitUpstream = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const r = yield* RepoResolver
        yield* r.assertWriteSafe({
          target: { owner: "munich-data-engineering", name: "reflect-cpp" },
          viewerLogin: "clockblocker",
          allowExternal: false
        })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(exitUpstream._tag).toBe("Failure")

    const exitSkills = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const r = yield* RepoResolver
        yield* r.assertWriteSafe({
          target: { owner: "mattpocock", name: "skills" },
          viewerLogin: "clockblocker",
          allowExternal: false
        })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(exitSkills._tag).toBe("Failure")

    // Allowed on viewer's own fork or with allowExternal: true
    await Effect.runPromise(
      Effect.gen(function* () {
        const r = yield* RepoResolver
        yield* r.assertWriteSafe({
          target: { owner: "clockblocker", name: "reflect-cpp" },
          viewerLogin: "clockblocker",
          allowExternal: false
        })
        yield* r.assertWriteSafe({
          target: { owner: "munich-data-engineering", name: "reflect-cpp" },
          viewerLogin: "clockblocker",
          allowExternal: true
        })
      }).pipe(Effect.provide(fullLayer))
    )
  })

  test("WayfinderService claim rejects already-claimed & blocked tickets and resolve updates parent map automatically", async () => {
    const updatedBodies: Array<string> = []
    const { fullLayer } = makeTestLayer((body) => {
      if (/\bviewer\s*\{/.test(body.query)) {
        return { json: { data: { viewer: { id: "U_ME", login: "clockblocker" }, rateLimit: null } } }
      }
      if (body.query.includes("issueOrPullRequest(number: 276)")) {
        return {
          json: {
            data: {
              r0: {
                i0: rawIssueNode(276, {
                  assignees: { nodes: [{ login: "teammate" }] },
                  parent: {
                    number: 275,
                    title: "Map #275",
                    state: "OPEN",
                    url: "https://github.com/clockblocker/reflect-cpp/issues/275"
                  }
                })
              }
            }
          }
        }
      }
      if (body.query.includes("issueOrPullRequest(number: 275)")) {
        return {
          json: {
            data: {
              r0: {
                i0: rawIssueNode(275, {
                  title: "Map #275",
                  body: "## Destination\nShip.\n\n## Decisions so far\n<!-- index -->\n\n## Not yet specified\n- inline policy\n"
                })
              }
            }
          }
        }
      }
      if (body.query.includes("addComment")) {
        return { json: { data: { addComment: { commentEdge: { node: { id: "C_1", url: "u" } } } } } }
      }
      if (body.query.includes("closeIssue")) {
        return { json: { data: { closeIssue: { issue: { id: "I_276", state: "CLOSED" } } } } }
      }
      if (body.query.includes("updateIssue")) {
        updatedBodies.push(String(body.variables?.input?.body ?? ""))
        return { json: { data: { updateIssue: { issue: { id: "I_275" } } } } }
      }
      return { json: { data: {} } }
    })

    const repo = { owner: "clockblocker", name: "reflect-cpp" }

    // Claiming ticket assigned to teammate fails with ALREADY_CLAIMED
    const claimExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        return yield* wf.claim(repo, 276)
      }).pipe(Effect.provide(fullLayer))
    )
    expect(claimExit._tag).toBe("Failure")

    // Resolve auto-detects parent map #275, posts comment, closes, and patches map body!
    const resolveRes = await Effect.runPromise(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        return yield* wf.resolve(repo, 276, {
          answer: "Detailed benchmark decision.",
          gist: "Gate RFL_ALWAYS_INLINE at N<=4.",
          clearFog: ["inline policy"]
        })
      }).pipe(Effect.provide(fullLayer))
    )

    expect(resolveRes.mapNumber).toBe(275)
    expect(resolveRes.commented).toBe(true)
    expect(resolveRes.closedNow).toBe(true)
    expect(resolveRes.mapUpdated).toBe(true)
    expect(resolveRes.removedFogCount).toBe(1)
    expect(updatedBodies[0]).toContain(
      "- [Ticket #276](https://github.com/clockblocker/reflect-cpp/issues/276): Gate RFL_ALWAYS_INLINE at N<=4."
    )
    expect(updatedBodies[0]).not.toContain("- inline policy")
  })

  test("WayfinderService chart: dry-run performs 0 API calls; --apply ensures labels, creates sub-issues with parentIssueId, rewrites @key refs, and batch-wires blockedBy", async () => {
    let nextNum = 500
    const createdInputs: Array<any> = []
    const updatedBodies: Array<{ id: string; body: string }> = []
    const blockedQueries: Array<string> = []
    const createdLabels: Array<string> = []

    const { fullLayer, calls } = makeTestLayer((body) => {
      if (/\bviewer\s*\{/.test(body.query)) {
        return { json: { data: { viewer: { id: "U_ME", login: "clockblocker" }, rateLimit: null } } }
      }
      if (body.query.includes("nameWithOwner")) {
        return {
          json: {
            data: {
              repository: {
                id: "R_1",
                nameWithOwner: "clockblocker/reflect-cpp",
                defaultBranchRef: { name: "main" },
                labels: { nodes: [{ id: "L_MAP", name: "wayfinder:map" }] }
              },
              rateLimit: null
            }
          }
        }
      }
      if (body.query.includes("createLabel")) {
        const name = String(body.variables?.input?.name)
        createdLabels.push(name)
        return {
          json: {
            data: { createLabel: { label: { id: `L_${name}`, name } } }
          }
        }
      }
      if (body.query.includes("createIssue")) {
        const num = nextNum++
        createdInputs.push(body.variables?.input)
        return {
          json: {
            data: {
              createIssue: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  title: body.variables?.input?.title,
                  url: `https://github.com/clockblocker/reflect-cpp/issues/${num}`
                }
              }
            }
          }
        }
      }
      if (body.query.includes("updateIssue")) {
        updatedBodies.push({
          id: String(body.variables?.input?.id),
          body: String(body.variables?.input?.body)
        })
        return { json: { data: { updateIssue: { issue: { id: body.variables?.input?.id } } } } }
      }
      if (body.query.includes("addBlockedBy")) {
        blockedQueries.push(body.query)
        return { json: { data: { e0: { issue: { id: "I_502" } } } } }
      }
      return { json: { data: {} } }
    })

    const repo = { owner: "clockblocker", name: "reflect-cpp" }
    const plan = {
      title: "Map: Wave 3",
      destination: "Finalize Wave 3",
      tickets: [
        { key: "audit", title: "Audit bottlenecks", type: "research" as const, question: "Where is time spent?" },
        {
          key: "proto",
          title: "Prototype fix",
          type: "prototype" as const,
          question: "Using [@audit] (@audit), how fast is the fix?",
          blockedBy: ["audit"]
        }
      ]
    }

    // Dry-run enforces fork safety (only viewer query, 0 write mutations!)
    const dryRes = await Effect.runPromise(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        return yield* wf.chart(repo, plan, { apply: false })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(dryRes.dryRun).toBe(true)
    expect(createdInputs).toHaveLength(0)

    // Dry-run on external upstream repo fails with ForkSafetyError!
    const dryExternalExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        return yield* wf.chart({ owner: "munich-data-engineering", name: "reflect-cpp" }, plan, {
          apply: false
        })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(dryExternalExit._tag).toBe("Failure")

    // Apply writes map + sub-issues + cross-ref rewrite + blockedBy edge!
    const applyRes = await Effect.runPromise(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        return yield* wf.chart(repo, plan, { apply: true })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(applyRes.dryRun).toBe(false)
    expect(applyRes.map.number).toBe(500)
    expect(applyRes.tickets.map((t) => t.number)).toEqual([501, 502])
    expect(applyRes.edgesWired).toBe(1)
    expect(createdLabels.sort()).toEqual(["wayfinder:prototype", "wayfinder:research"])
    // Child issues were created directly with native parentIssueId = map node id!
    expect(createdInputs[1]?.parentIssueId).toBe("I_500")
    expect(createdInputs[2]?.parentIssueId).toBe("I_500")
    // Symbolic [@audit] and @audit were rewritten to real markdown link & #501!
    expect(updatedBodies).toHaveLength(1)
    expect(updatedBodies[0]?.body).toContain(
      "[Audit bottlenecks](https://github.com/clockblocker/reflect-cpp/issues/501) (#501)"
    )
    expect(blockedQueries).toHaveLength(1)
    expect(blockedQueries[0]).toContain(`issueId: "I_502", blockingIssueId: "I_501"`)
  })

  test("loadMapTree opportunistically seeds per-item SQLite cache for zero-API-call child zooms", async () => {
    const { fullLayer, calls } = makeTestLayer(() => ({
      json: {
        data: {
          repository: {
            issue: {
              ...rawIssueNode(275, { title: "Map #275", labels: { nodes: [{ name: "wayfinder:map" }] } }),
              subIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [rawIssueNode(276), rawIssueNode(277)]
              }
            }
          },
          rateLimit: { remaining: 4990, cost: 2, resetAt: "2026-12-08T00:00:00Z" }
        }
      }
    }))

    const repo = { owner: "clockblocker", name: "reflect-cpp" }
    const { items, stats } = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        yield* gh.loadMapTree(repo, 275, { depth: 1, includeChildBodies: true, comments: "none" })
        // Follow-up batchGetItems for #276 & #277 with cacheTtlSeconds=60 should hit SQLite!
        const items = yield* gh.batchGetItems(
          [
            { repo, number: 276, hintKind: "issue" },
            { repo, number: 277, hintKind: "issue" }
          ],
          { includeBodies: true, comments: "none", cacheTtlSeconds: 60 }
        )
        const stats = yield* gh.getTelemetry
        return { items, stats }
      }).pipe(Effect.provide(fullLayer))
    )

    expect(calls).toHaveLength(1)
    expect(stats.apiCalls).toBe(1)
    expect(stats.cacheHits).toBe(2)
    expect(items.map((i) => i.number)).toEqual([276, 277])
  })

  test("getPRChecks paginates past 100 contexts and isCheckFailed excludes QUEUED/IN_PROGRESS", async () => {
    const { fullLayer, calls } = makeTestLayer((body) => {
      const after = body.variables?.after
      if (!after) {
        return {
          json: {
            data: {
              repository: {
                pullRequest: {
                  number: 274,
                  title: "Big CI PR",
                  url: "https://github.com/clockblocker/reflect-cpp/pull/274",
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: "4138f1bb",
                          statusCheckRollup: {
                            state: "FAILURE",
                            contexts: {
                              totalCount: 3,
                              checkRunCountsByState: null,
                              statusContextCountsByState: null,
                              pageInfo: { hasNextPage: true, endCursor: "c1" },
                              nodes: [
                                {
                                  __typename: "CheckRun",
                                  name: "queued-job",
                                  status: "QUEUED",
                                  conclusion: null,
                                  detailsUrl: null,
                                  startedAt: null,
                                  completedAt: null,
                                  checkSuite: { workflowRun: null }
                                },
                                {
                                  __typename: "CheckRun",
                                  name: "passed-job",
                                  status: "COMPLETED",
                                  conclusion: "SUCCESS",
                                  detailsUrl: null,
                                  startedAt: null,
                                  completedAt: null,
                                  checkSuite: { workflowRun: null }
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
              rateLimit: null
            }
          }
        }
      }
      return {
        json: {
          data: {
            repository: {
              pullRequest: {
                number: 274,
                title: "Big CI PR",
                url: "https://github.com/clockblocker/reflect-cpp/pull/274",
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: "4138f1bb",
                        statusCheckRollup: {
                          state: "FAILURE",
                          contexts: {
                            totalCount: 3,
                            checkRunCountsByState: null,
                            statusContextCountsByState: null,
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [
                              {
                                __typename: "CheckRun",
                                name: "macos-15-intel (tests)",
                                status: "COMPLETED",
                                conclusion: "FAILURE",
                                detailsUrl: "https://github.com/clockblocker/reflect-cpp/actions/runs/100/job/987654",
                                startedAt: null,
                                completedAt: null,
                                checkSuite: { workflowRun: null }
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
            rateLimit: null
          }
        }
      }
    })

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getPRChecks({ owner: "clockblocker", name: "reflect-cpp" }, 274)
      }).pipe(Effect.provide(fullLayer))
    )

    expect(calls).toHaveLength(2)
    expect(res.rollup?.total).toBe(3)
    expect(res.rollup?.fetched).toBe(3)
    expect(res.rollup?.truncated).toBe(false)
    expect(res.rollup?.failed).toBe(1)
    expect(res.rollup?.pending).toBe(1)
    const strictlyFailed = (res.rollup?.checks ?? []).filter(isCheckFailed)
    const pending = (res.rollup?.checks ?? []).filter(isCheckPending)
    expect(strictlyFailed.map((c) => c.name)).toEqual(["macos-15-intel (tests)"])
    expect(strictlyFailed[0]?.jobId).toBe(987654)
    expect(pending.map((c) => c.name)).toEqual(["queued-job"])
  })

  test("upsertCommentByMarker updates existing marker comment in-place instead of duplicating", async () => {
    const ops: Array<string> = []
    const { fullLayer } = makeTestLayer((body) => {
      if (body.query.includes("issueOrPullRequest")) {
        return {
          json: {
            data: {
              r0: {
                i0: rawIssueNode(209, {
                  comments: {
                    totalCount: 1,
                    nodes: [
                      {
                        id: "IC_EXISTING",
                        author: { login: "clockblocker" },
                        body: "<!-- queue-sync -->\nOld content",
                        createdAt: "2026-12-01T00:00:00Z",
                        updatedAt: "2026-12-01T00:00:00Z",
                        url: "https://github.com/clockblocker/reflect-cpp/issues/209#issuecomment-1"
                      }
                    ]
                  }
                })
              }
            }
          }
        }
      }
      if (body.query.includes("updateIssueComment")) {
        ops.push(`update:${body.variables?.input?.id}`)
        return {
          json: {
            data: {
              updateIssueComment: {
                issueComment: {
                  id: "IC_EXISTING",
                  url: "https://github.com/clockblocker/reflect-cpp/issues/209#issuecomment-1"
                }
              }
            }
          }
        }
      }
      if (body.query.includes("addComment")) {
        ops.push("add")
        return { json: { data: { addComment: { commentEdge: { node: { id: "IC_NEW", url: "u" } } } } } }
      }
      return { json: { data: {} } }
    })

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.upsertCommentByMarker(
          { owner: "clockblocker", name: "reflect-cpp" },
          209,
          "<!-- queue-sync -->",
          "Updated manifest body"
        )
      }).pipe(Effect.provide(fullLayer))
    )

    expect(res.updated).toBe(true)
    expect(res.id).toBe("IC_EXISTING")
    expect(ops).toEqual(["update:IC_EXISTING"])
  })

  test("WayfinderService.resolveBatch resolves multiple tickets and updates map ONCE atomically + CacheStore.stats works", async () => {
    const mapUpdates: Array<string> = []
    const closedIds: Array<string> = []
    const { fullLayer } = makeTestLayer((body) => {
      if (/\bviewer\s*\{/.test(body.query)) {
        return { json: { data: { viewer: { id: "U_ME", login: "clockblocker" }, rateLimit: null } } }
      }
      if (body.query.includes("issueOrPullRequest")) {
        return {
          json: {
            data: {
              r0: {
                i0: rawIssueNode(275, {
                  title: "Map #275",
                  body: "## Destination\nWave 2\n\n## Decisions so far\n<!-- idx -->\n\n## Out of scope\n<!-- oos -->\n"
                }),
                i1: rawIssueNode(276, { title: "Inline policy" }),
                i2: rawIssueNode(286, { title: "Format cliffs" })
              }
            }
          }
        }
      }
      if (body.query.includes("addComment")) {
        return { json: { data: { addComment: { commentEdge: { node: { id: "C_1", url: "u" } } } } } }
      }
      if (body.query.includes("closeIssue")) {
        closedIds.push(String(body.variables?.input?.issueId))
        return { json: { data: { closeIssue: { issue: { id: body.variables?.input?.issueId, state: "CLOSED" } } } } }
      }
      if (body.query.includes("updateIssue")) {
        mapUpdates.push(String(body.variables?.input?.body ?? ""))
        return { json: { data: { updateIssue: { issue: { id: "I_275" } } } } }
      }
      return { json: { data: {} } }
    })

    const { res, cacheStats } = await Effect.runPromise(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        const cache = yield* CacheStore
        yield* cache.set("k1", "clockblocker/reflect-cpp", { ok: true })
        const cacheStats = yield* cache.stats
        const res = yield* wf.resolveBatch(
          { owner: "clockblocker", name: "reflect-cpp" },
          275,
          [
            {
              ticket: 276,
              gist: "Gate RFL_ALWAYS_INLINE",
              answer: "Benchmarked",
              appendOutOfScope: ["MSVC /Ob3 tuning deferred to Wave 3"]
            },
            { ticket: 286, gist: "Deferred to Wave 3", outOfScope: true }
          ]
        )
        return { res, cacheStats }
      }).pipe(Effect.provide(fullLayer))
    )

    expect(cacheStats.entryCount).toBe(1)
    expect(cacheStats.byRepo["clockblocker/reflect-cpp"]).toBe(1)
    expect(closedIds.sort()).toEqual(["I_276", "I_286"])
    expect(mapUpdates).toHaveLength(1) // ONE single atomic map edit!
    expect(mapUpdates[0]).toContain("Gate RFL_ALWAYS_INLINE")
    expect(mapUpdates[0]).toContain("Deferred to Wave 3")
    expect(mapUpdates[0]).toContain("- MSVC /Ob3 tuning deferred to Wave 3")
    expect(res.mapUpdated).toBe(true)
    expect(res.appendedOutOfScopeCount).toBe(1)
    expect(res.ticketsResolved).toHaveLength(2)
  })

  test("separates CANCELLED vs FAILURE and IN_PROGRESS vs QUEUED, and captures workflow/event metadata", async () => {
    const { fullLayer } = makeTestLayer(() => ({
      json: {
        data: {
          repository: {
            pullRequest: {
              number: 132,
              title: "Cancelled CI PR",
              url: "https://github.com/clockblocker/reflect-cpp/pull/132",
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: "1111111",
                      statusCheckRollup: {
                        state: "FAILURE",
                        contexts: {
                          totalCount: 4,
                          checkRunCountsByState: null,
                          statusContextCountsByState: null,
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "job-cancelled",
                              status: "COMPLETED",
                              conclusion: "CANCELLED",
                              detailsUrl: "https://github.com/clockblocker/reflect-cpp/actions/runs/1/job/10",
                              startedAt: null,
                              completedAt: null,
                              checkSuite: { workflowRun: { event: "push", runNumber: 5, workflow: { name: "linux" } } }
                            },
                            {
                              __typename: "CheckRun",
                              name: "job-running",
                              status: "IN_PROGRESS",
                              conclusion: null,
                              detailsUrl: "https://github.com/clockblocker/reflect-cpp/actions/runs/1/job/11",
                              startedAt: null,
                              completedAt: null,
                              checkSuite: { workflowRun: { event: "pull_request", runNumber: 6, workflow: { name: "macos" } } }
                            },
                            {
                              __typename: "CheckRun",
                              name: "job-queued",
                              status: "QUEUED",
                              conclusion: null,
                              detailsUrl: null,
                              startedAt: null,
                              completedAt: null,
                              checkSuite: { workflowRun: { event: "pull_request", runNumber: 6, workflow: { name: "macos" } } }
                            },
                            {
                              __typename: "CheckRun",
                              name: "job-ok",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                              detailsUrl: null,
                              startedAt: null,
                              completedAt: null,
                              checkSuite: { workflowRun: { event: "pull_request", runNumber: 6, workflow: { name: "code-checks" } } }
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
          rateLimit: null
        }
      }
    }))

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getPRChecks({ owner: "clockblocker", name: "reflect-cpp" }, 132)
      }).pipe(Effect.provide(fullLayer))
    )

    expect(res.rollup?.failed).toBe(0)
    expect(res.rollup?.cancelled).toBe(1)
    expect(res.rollup?.inProgress).toBe(1)
    expect(res.rollup?.queued).toBe(1)
    expect(res.rollup?.pending).toBe(2)
    expect(res.rollup?.events).toEqual(["pull_request", "push"])
    expect((res.rollup?.checks ?? []).filter(isCheckFailed)).toHaveLength(0)
    expect((res.rollup?.checks ?? []).filter(isCheckCancelled).map((c) => c.name)).toEqual(["job-cancelled"])
    expect((res.rollup?.checks ?? []).filter(isCheckInProgress).map((c) => c.name)).toEqual(["job-running"])
    expect((res.rollup?.checks ?? []).filter(isCheckQueued).map((c) => c.name)).toEqual(["job-queued"])
  })

  test("getPRDiff transparently falls back to paginated REST /pulls/N/files on HTTP 406 too_large", async () => {
    const { fullLayer, calls } = makeTestLayer((_body, _idx, meta) => {
      if (meta?.url.endsWith("/pulls/209")) {
        return {
          status: 406,
          json: {
            message: "Sorry, the diff exceeded the maximum number of lines (20000)",
            errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }]
          }
        }
      }
      if (meta?.url.includes("/pulls/209/files")) {
        return {
          json: [
            {
              filename: "include/rfl/Tuple.hpp",
              status: "modified",
              additions: 10,
              deletions: 2,
              patch: "@@ -1,3 +1,5 @@\n-old\n+new"
            }
          ]
        }
      }
      return { json: {} }
    })

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getPRDiff({ owner: "clockblocker", name: "reflect-cpp" }, 209)
      }).pipe(Effect.provide(fullLayer))
    )

    expect(res.source).toBe("files_fallback")
    expect(res.diff).toContain("diff --git a/include/rfl/Tuple.hpp b/include/rfl/Tuple.hpp")
    expect(res.diff).toContain("+new")
    expect(calls).toHaveLength(2)
  })

  test("getPRCommits returns full untruncated subject, body, and committedDate", async () => {
    const longSubject =
      "fix(error): preserve structured Error::details() paths in FieldVariantReader and ParserTaggedUnion without truncation"
    const { fullLayer } = makeTestLayer(() => ({
      json: {
        data: {
          repository: {
            pullRequest: {
              title: "Queue",
              commits: {
                totalCount: 1,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    commit: {
                      oid: "d83aefd123456",
                      abbreviatedOid: "d83aefd",
                      message: `${longSubject}\n\nDetailed compile-time rationale in commit body.`,
                      authoredDate: "2026-11-28T10:00:00Z",
                      committedDate: "2026-12-01T12:00:00Z",
                      author: { name: "Denis", user: { login: "clockblocker" } },
                      statusCheckRollup: { state: "SUCCESS" }
                    }
                  }
                ]
              }
            }
          },
          rateLimit: null
        }
      }
    }))

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getPRCommits({ owner: "clockblocker", name: "reflect-cpp" }, 209)
      }).pipe(Effect.provide(fullLayer))
    )

    expect(res.commits[0]?.subject).toBe(longSubject)
    expect(res.commits[0]?.body).toContain("compile-time rationale")
    expect(res.commits[0]?.committedDate).toBe("2026-12-01T12:00:00Z")
  })

  test("honors Retry-After header on HTTP 403 secondary rate limit and succeeds on retry", async () => {
    let attempts = 0
    const { fullLayer } = makeTestLayer(() => {
      attempts++
      if (attempts === 1) {
        return {
          status: 403,
          headers: { "retry-after": "1" },
          json: { message: "You have exceeded a secondary rate limit." }
        }
      }
      return {
        json: {
          data: {
            viewer: { id: "U_ME", login: "clockblocker" },
            rateLimit: { remaining: 4999, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
          }
        }
      }
    })

    const t0 = performance.now()
    const viewer = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getViewer
      }).pipe(Effect.provide(fullLayer))
    )
    const elapsedMs = performance.now() - t0
    expect(viewer.login).toBe("clockblocker")
    expect(attempts).toBe(2)
    expect(elapsedMs).toBeGreaterThanOrEqual(950)
  })

  test("buildChecksRollup uses server-aggregated countsByState and extractErrorSignature normalizes paths & line numbers", () => {
    const rollup = buildChecksRollup("FAILURE", [], 352, {
      checkRunCountsByState: [
        { state: "SUCCESS", count: 2 },
        { state: "CANCELLED", count: 350 },
        { state: "FAILURE", count: 0 }
      ],
      statusContextCountsByState: []
    })
    expect(rollup.total).toBe(352)
    expect(rollup.passed).toBe(2)
    expect(rollup.failed).toBe(0)
    expect(rollup.cancelled).toBe(350)

    const sigA = extractErrorSignature(
      "2026-12-08T10:00:00.000Z /home/runner/work/reflect-cpp/reflect-cpp/include/rfl/Literal.hpp:427:31: error: cannot take address of consteval function 'foo'"
    )
    const sigB = extractErrorSignature(
      "2026-12-08T10:01:00.000Z /Users/runner/work/reflect-cpp/reflect-cpp/include/rfl/Literal.hpp:408:12: error: cannot take address of consteval function 'foo'"
    )
    expect(sigA).toBe(sigB)
    expect(sigA).toContain("include/rfl/Literal.hpp: error: cannot take address of consteval function 'foo'")
  })

  test("CacheStore atomic claim leases prevent local collisions & WayfinderService.claim backs off on multi-identity race", async () => {
    let removedCalled = false
    const { fullLayer } = makeTestLayer((body) => {
      if (/\bviewer\s*\{/.test(body.query)) {
        return { json: { data: { viewer: { id: "U_AGENT2", login: "agent-2" }, rateLimit: null } } }
      }
      if (body.query.includes("issueOrPullRequest(number: 276)")) {
        return {
          json: {
            data: {
              r0: { i0: rawIssueNode(276, { assignees: { nodes: [] } }) }
            }
          }
        }
      }
      if (body.query.includes("addAssigneesToAssignable")) {
        // Simulate agent-1 arriving first right before agent-2
        return {
          json: {
            data: {
              addAssigneesToAssignable: {
                assignable: {
                  __typename: "Issue",
                  assignees: { nodes: [{ login: "agent-1" }, { login: "agent-2" }] }
                }
              }
            }
          }
        }
      }
      if (body.query.includes("removeAssigneesFromAssignable")) {
        removedCalled = true
        return { json: { data: { removeAssigneesFromAssignable: { clientMutationId: null } } } }
      }
      return { json: { data: {} } }
    })

    // Atomic local lease: first owner wins, second owner blocked until release
    const [lease1, lease2, lease3] = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* CacheStore
        const a = yield* cache.tryAcquireClaimLease("clockblocker/reflect-cpp#276", "owner-A", 60_000)
        const b = yield* cache.tryAcquireClaimLease("clockblocker/reflect-cpp#276", "owner-B", 60_000)
        yield* cache.releaseClaimLease("clockblocker/reflect-cpp#276", "owner-A")
        const c = yield* cache.tryAcquireClaimLease("clockblocker/reflect-cpp#276", "owner-B", 60_000)
        return [a, b, c] as const
      }).pipe(Effect.provide(fullLayer))
    )
    expect([lease1, lease2, lease3]).toEqual([true, false, true])

    // Multi-identity race: agent-2 detects agent-1 won first, calls removeAssignees, fails with ALREADY_CLAIMED
    const claimExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const wf = yield* WayfinderService
        return yield* wf.claim({ owner: "clockblocker", name: "reflect-cpp" }, 276, { allowExternal: true })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(claimExit._tag).toBe("Failure")
    expect(removedCalled).toBe(true)
  })

  test("loadAllowedWriteRepos walks up to git root and merges user config; assertWriteSafe respects allowlist except PROTECTED_SKILL_REPOS", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "bgh-allowlist-"))
    try {
      // Parent above git root should NOT be loaded once .git boundary is crossed
      fs.writeFileSync(
        path.join(tmpBase, ".bgh.json"),
        JSON.stringify({ allowedWriteRepos: ["should-not/be-loaded"] })
      )
      const repoRoot = path.join(tmpBase, "repo")
      const nestedDir = path.join(repoRoot, "a", "b")
      const userCfgDir = path.join(tmpBase, "user-bgh-cfg")
      fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true })
      fs.mkdirSync(nestedDir, { recursive: true })
      fs.mkdirSync(userCfgDir, { recursive: true })

      fs.writeFileSync(
        path.join(repoRoot, ".bgh.json"),
        JSON.stringify({
          allowedWriteRepos: ["OtherOrg/allowed-local", "mattpocock/skills"]
        })
      )
      fs.writeFileSync(
        path.join(userCfgDir, "config.json"),
        JSON.stringify({
          allowedWriteRepos: ["AnotherOrg/allowed-user"]
        })
      )

      const loaded = loadAllowedWriteRepos({ cwd: nestedDir, userConfigDir: userCfgDir })
      expect(loaded.has("otherorg/allowed-local")).toBe(true)
      expect(loaded.has("anotherorg/allowed-user")).toBe(true)
      expect(loaded.has("should-not/be-loaded")).toBe(false)

      const { fullLayer } = makeTestLayer(() => ({ json: { data: {} } }), {
        origin: { owner: "clockblocker", name: "reflect-cpp" },
        upstream: { owner: "munich-data-engineering", name: "reflect-cpp" },
        allowedWriteRepos: [...loaded]
      })

      // Allowed via allowlist without --allow-external
      await Effect.runPromise(
        Effect.gen(function* () {
          const r = yield* RepoResolver
          yield* r.assertWriteSafe({
            target: { owner: "OtherOrg", name: "allowed-local" },
            viewerLogin: "clockblocker",
            allowExternal: false
          })
          yield* r.assertWriteSafe({
            target: { owner: "AnotherOrg", name: "allowed-user" },
            viewerLogin: "clockblocker",
            allowExternal: false
          })
        }).pipe(Effect.provide(fullLayer))
      )

      // Unlisted upstream/external repo stays blocked
      const blockedUpstream = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const r = yield* RepoResolver
          yield* r.assertWriteSafe({
            target: { owner: "munich-data-engineering", name: "reflect-cpp" },
            viewerLogin: "clockblocker",
            allowExternal: false
          })
        }).pipe(Effect.provide(fullLayer))
      )
      expect(blockedUpstream._tag).toBe("Failure")

      // PROTECTED_SKILL_REPOS remains blocked even if listed in allowedWriteRepos!
      const blockedSkills = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const r = yield* RepoResolver
          yield* r.assertWriteSafe({
            target: { owner: "mattpocock", name: "skills" },
            viewerLogin: "clockblocker",
            allowExternal: false
          })
        }).pipe(Effect.provide(fullLayer))
      )
      expect(blockedSkills._tag).toBe("Failure")
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true })
    }
  })

  test("listIssues paginates past 100 issues up to 500 and filters by --marker body substring", async () => {
    const { fullLayer, calls } = makeTestLayer((body) => {
      const after = body.variables?.after
      if (!after) {
        return {
          json: {
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: true, endCursor: "cursor-p2" },
                  nodes: Array.from({ length: 100 }, (_, idx) =>
                    rawIssueNode(idx + 1, {
                      body: idx === 10 ? "<!-- tracked-bench-consumer: sqlgen -->\nBody 11" : `Body ${idx + 1}`
                    })
                  )
                }
              },
              rateLimit: { remaining: 4990, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          }
        }
      }
      return {
        json: {
          data: {
            repository: {
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: Array.from({ length: 30 }, (_, idx) =>
                  rawIssueNode(101 + idx, {
                    body: idx === 25 ? "<!-- tracked-bench-consumer: sqlgen -->\nBody 126" : `Body ${101 + idx}`
                  })
                )
              }
            },
            rateLimit: { remaining: 4989, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
          }
        }
      }
    })

    const repo = { owner: "clockblocker", name: "refl-cpp-workbench" }
    const allIssues = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.listIssues(repo, { limit: 500 })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(allIssues).toHaveLength(130)
    expect(calls).toHaveLength(2)

    const marked = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.listIssues(repo, {
          limit: 500,
          marker: "<!-- tracked-bench-consumer: sqlgen -->"
        })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(marked.map((i) => i.number)).toEqual([11, 126])
  })

  test("upsertCommentByMarker supports --if-changed, --strict-marker, and --comment-id", async () => {
    const mutations: Array<string> = []
    const { fullLayer } = makeTestLayer((body) => {
      if (body.query.includes("issueOrPullRequest")) {
        return {
          json: {
            data: {
              r0: {
                i0: rawIssueNode(209, {
                  comments: {
                    totalCount: 2,
                    nodes: [
                      {
                        id: "IC_1",
                        author: { login: "clockblocker" },
                        body: "<!-- dup -->\nSame body\n",
                        createdAt: "2026-12-01T00:00:00Z",
                        updatedAt: "2026-12-01T00:00:00Z",
                        url: "https://github.com/clockblocker/reflect-cpp/issues/209#issuecomment-1"
                      },
                      {
                        id: "IC_2",
                        author: { login: "clockblocker" },
                        body: "<!-- dup -->\nOther body\n",
                        createdAt: "2026-12-02T00:00:00Z",
                        updatedAt: "2026-12-02T00:00:00Z",
                        url: "https://github.com/clockblocker/reflect-cpp/issues/209#issuecomment-2"
                      }
                    ]
                  }
                })
              }
            }
          }
        }
      }
      if (body.query.includes("updateIssueComment")) {
        mutations.push(`update:${body.variables?.input?.id}`)
        return {
          json: {
            data: {
              updateIssueComment: {
                issueComment: {
                  id: body.variables?.input?.id,
                  url: `https://github.com/clockblocker/reflect-cpp/issues/209#${body.variables?.input?.id}`
                }
              }
            }
          }
        }
      }
      return { json: { data: {} } }
    })

    const repo = { owner: "clockblocker", name: "reflect-cpp" }

    // 1. strictMarker fails when >1 comment matches and no commentId is given
    const dupExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.upsertCommentByMarker(repo, 209, "<!-- dup -->", "New text", {
          strictMarker: true
        })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(dupExit._tag).toBe("Failure")
    expect(mutations).toHaveLength(0)

    // 2. commentId pins IC_1 and ifChanged skips write when normalized body matches (CRLF vs LF)
    const unchanged = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.upsertCommentByMarker(
          repo,
          209,
          "<!-- dup -->",
          "<!-- dup -->\r\nSame body",
          { commentId: "IC_1", ifChanged: true, strictMarker: true }
        )
      }).pipe(Effect.provide(fullLayer))
    )
    expect(unchanged.action).toBe("unchanged")
    expect(unchanged.unchanged).toBe(true)
    expect(unchanged.id).toBe("IC_1")
    expect(mutations).toHaveLength(0)

    // 3. commentId updates IC_1 when body actually changed
    const updated = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.upsertCommentByMarker(repo, 209, "<!-- dup -->", "Changed body", {
          commentId: "IC_1",
          ifChanged: true,
          strictMarker: true
        })
      }).pipe(Effect.provide(fullLayer))
    )
    expect(updated.action).toBe("updated")
    expect(updated.id).toBe("IC_1")
    expect(mutations).toEqual(["update:IC_1"])
  })

  test("executeSyncPlan batches 30 items, paginates >100 comments, enforces fork safety on --dry-run, and skips unchanged", async () => {
    const mutations: Array<string> = []
    let readQueries = 0

    const { fullLayer } = makeTestLayer(
      (body) => {
        if (/\bviewer\s*\{/.test(body.query)) {
          return {
            json: {
              data: {
                viewer: { id: "U_ME", login: "clockblocker" },
                rateLimit: { remaining: 5000, limit: 5000, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
              }
            }
          }
        }
        if (body.query.includes("after: $after")) {
          readQueries++
          return {
            json: {
              data: {
                repository: {
                  issueOrPullRequest: {
                    __typename: "PullRequest",
                    comments: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "IC_AGENTS",
                          body: "<!-- for-agents -->\nOld agents body\n",
                          url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-2"
                        }
                      ]
                    }
                  }
                },
                rateLimit: null
              }
            }
          }
        }
        if (body.query.includes("issueOrPullRequest(number:")) {
          readQueries++
          const r0: Record<string, unknown> = {}
          const matches = [...body.query.matchAll(/(i\d+):\s*issueOrPullRequest\(number:\s*(\d+)\)/g)]
          for (const m of matches) {
            const alias = m[1]!
            const num = Number(m[2]!)
            if (num === 209) {
              r0[alias] = {
                __typename: "PullRequest",
                id: "PR_209",
                number: 209,
                url: "https://github.com/clockblocker/reflect-cpp/pull/209",
                body: "Mega PR body unchanged\r\n",
                comments: {
                  totalCount: 2,
                  pageInfo: { hasNextPage: true, endCursor: "c-page-2" },
                  nodes: [
                    {
                      id: "IC_DESC",
                      body: "<!-- pr-descriptions -->\nSame desc\n",
                      url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-1"
                    }
                  ]
                }
              }
            } else {
              r0[alias] = {
                __typename: "PullRequest",
                id: `PR_${num}`,
                number: num,
                url: `https://github.com/clockblocker/reflect-cpp/pull/${num}`,
                body: num === 301 ? "Old stacked body" : `Stacked PR #${num}`
              }
            }
          }
          return {
            json: {
              data: {
                r0,
                rateLimit: { remaining: 4980, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
              }
            }
          }
        }
        if (body.query.includes("updatePullRequest")) {
          mutations.push(`updatePR:${body.variables?.input?.pullRequestId}`)
          return { json: { data: { updatePullRequest: { pullRequest: { id: body.variables?.input?.pullRequestId } } } } }
        }
        if (body.query.includes("updateIssueComment")) {
          mutations.push(`updateComment:${body.variables?.input?.id}`)
          return {
            json: {
              data: {
                updateIssueComment: {
                  issueComment: {
                    id: body.variables?.input?.id,
                    url: `https://github.com/clockblocker/reflect-cpp/pull/209#${body.variables?.input?.id}`
                  }
                }
              }
            }
          }
        }
        if (body.query.includes("addComment")) {
          mutations.push(`addComment:${body.variables?.input?.subjectId}`)
          return {
            json: {
              data: {
                addComment: {
                  commentEdge: {
                    node: {
                      id: "IC_NEW_MERGED",
                      url: "https://github.com/clockblocker/reflect-cpp/pull/209#issuecomment-99"
                    }
                  }
                }
              }
            }
          }
        }
        return { json: { data: {} } }
      },
      {
        origin: { owner: "clockblocker", name: "reflect-cpp" },
        upstream: { owner: "munich-data-engineering", name: "reflect-cpp" }
      }
    )

    const stackedItems = Array.from({ length: 29 }, (_, idx) => ({
      number: 300 + idx,
      kind: "pr" as const,
      body: `Stacked PR #${300 + idx}`
    }))

    const plan = {
      repo: "clockblocker/reflect-cpp",
      items: [
        {
          number: 209,
          kind: "pr" as const,
          body: "Mega PR body unchanged",
          comments: [
            {
              label: "descriptions",
              marker: "<!-- pr-descriptions -->",
              body: "<!-- pr-descriptions -->\r\nSame desc"
            },
            {
              label: "agents",
              marker: "<!-- for-agents -->",
              body: "<!-- for-agents -->\nUpdated agents body\n"
            },
            {
              label: "merged",
              marker: "<!-- merged-upstream -->",
              body: "<!-- merged-upstream -->\nBrand new section\n"
            }
          ]
        },
        ...stackedItems
      ]
    }

    // 1. --dry-run enforces fork safety against upstream
    const unsafeExit = await Effect.runPromiseExit(
      executeSyncPlan(
        { repo: "munich-data-engineering/reflect-cpp", items: [{ number: 1, body: "x" }] },
        { dryRun: true, check: false, allowExternal: false }
      ).pipe(Effect.provide(fullLayer))
    )
    expect(unsafeExit._tag).toBe("Failure")

    // 2. --check detects drift with unified diffs and 0 mutations, using 3 read queries (2 batch chunks + 1 comment page)
    readQueries = 0
    const checkRes = await Effect.runPromise(
      executeSyncPlan(plan, { dryRun: false, check: true, allowExternal: false }).pipe(
        Effect.provide(fullLayer)
      )
    )
    expect(readQueries).toBe(3)
    expect(mutations).toHaveLength(0)
    expect(checkRes.check).toBe(true)
    expect(checkRes.hasDrift).toBe(true)
    const drifted = checkRes.results.filter((r) => r.action === "drifted")
    expect(drifted.map((d) => `${d.number}:${d.target}`)).toEqual([
      "209:comment:agents",
      "209:comment:merged",
      "301:body"
    ])
    expect(drifted[0]?.diff).toContain("-Old agents body")
    expect(drifted[0]?.diff).toContain("+Updated agents body")

    // 3. Live run mutates ONLY the 3 drifted targets (skips 30 unchanged targets!)
    const liveRes = await Effect.runPromise(
      executeSyncPlan(plan, { dryRun: false, check: false, allowExternal: false }).pipe(
        Effect.provide(fullLayer)
      )
    )
    expect(liveRes.hasDrift).toBe(false)
    expect(mutations).toEqual(["updateComment:IC_AGENTS", "addComment:PR_209", "updatePR:PR_301"])
    expect(liveRes.results.find((r) => r.target === "comment:merged")?.action).toBe("created")
    expect(liveRes.results.find((r) => r.target === "comment:agents")?.action).toBe("updated")
    expect(liveRes.results.find((r) => r.target === "comment:descriptions")?.action).toBe("unchanged")
    expect(liveRes.results.find((r) => r.number === 209 && r.target === "body")?.action).toBe("unchanged")
  })

  test("getAuthStatus and rawGraphql reuse AuthService and return viewer + rateLimit", async () => {
    const { fullLayer } = makeTestLayer((body) => {
      if (/\bviewer\s*\{/.test(body.query)) {
        return {
          json: {
            data: {
              viewer: { id: "U_ME", login: "clockblocker" },
              rateLimit: { remaining: 4888, limit: 5000, cost: 1, resetAt: "2026-12-08T01:00:00Z" }
            }
          }
        }
      }
      return {
        json: {
          data: { echo: body.variables ?? {} }
        }
      }
    })

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const auth = yield* AuthService
        const gh = yield* GitHubClient
        const resolved = yield* auth.resolveAuth
        const status = yield* gh.getAuthStatus
        const raw = yield* gh.rawGraphql("query($n: Int!) { node(id: $n) { id } }", { n: 42 })
        return { resolved, status, raw }
      }).pipe(Effect.provide(fullLayer))
    )

    expect(out.resolved).toEqual({ token: "test-token", source: "static" })
    expect(out.status.login).toBe("clockblocker")
    expect(out.status.rateLimit).toEqual({
      remaining: 4888,
      limit: 5000,
      resetAt: "2026-12-08T01:00:00Z"
    })
    expect(out.raw.data).toEqual({ echo: { n: 42 } })
  })
})
