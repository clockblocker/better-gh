import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { parse, validate } from "graphql"
import {
  DEFAULT_OUTPUT_PATH,
  generateGitHubEffectSchemas,
  loadGitHubSchema
} from "../scripts/codegen-effect-schema.ts"
import {
  AddPullRequestReviewInputSchema,
  CreateIssueInputSchema,
  GetItemDataSchema,
  GetPRChecksDataSchema,
  ListPullRequestsDataSchema,
  LoadMapTreeDataSchema,
  SearchItemsDataSchema
} from "../src/generated/github-schemas.ts"
import {
  composeOperation,
  GITHUB_FRAGMENTS,
  GITHUB_OPERATIONS,
  type GitHubOperationName
} from "../src/graphql/operations.ts"
import { makeStaticAuthLayer } from "../src/services/Auth.ts"
import { makeSqliteCacheLayer } from "../src/services/CacheStore.ts"
import { GitHubClient, GitHubClientLive } from "../src/services/GitHubClient.ts"

const makeMockClientLayer = (payload: unknown) => {
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const webResp = new Response(JSON.stringify(payload), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "4999"
          }
        })
        return HttpClientResponse.fromWeb(request, webResp)
      })
    )
  )
  const cacheLayer = makeSqliteCacheLayer(":memory:").pipe(Layer.orDie)
  const base = Layer.mergeAll(httpLayer, makeStaticAuthLayer("test-token"), cacheLayer)
  return GitHubClientLive.pipe(Layer.provide(base))
}

describe("GitHub GraphQL schema validation & Effect v4 Schema codegen", () => {
  test("every bgh operation, composed document, & dynamic batch pattern validates cleanly with 0 deprecated fields", () => {
    const schema = loadGitHubSchema()
    const { stats } = generateGitHubEffectSchemas()

    expect(stats.operationsValidated).toBe(Object.keys(GITHUB_OPERATIONS).length)
    expect(stats.schemaTypes).toBeGreaterThan(1500)
    expect(stats.deprecatedUsages).toEqual([])

    // Verify composeOperation produces self-contained, zero-unused-fragment documents for every operation
    for (const opName of Object.keys(GITHUB_OPERATIONS) as Array<GitHubOperationName>) {
      const errors = validate(schema, parse(composeOperation(opName)))
      expect(errors).toEqual([])
    }

    // Also validate bgh's dynamic aliased batch queries (multi-repo get, hydrateChildren, resolveUserIds, batchAddBlockedBy)
    const dynamicDocs = [
      `
        query BatchGet($includeBody: Boolean!, $includeComments: Boolean!) {
          r0: repository(owner: "clockblocker", name: "refl-cpp-workbench") {
            i0: issueOrPullRequest(number: 37) {
              __typename
              ... on Issue { ...IssueCoreFields }
              ... on PullRequest { ...PRCoreBaseFields prState: state }
            }
          }
          r1: repository(owner: "clockblocker", name: "reflect-cpp") {
            i0: issueOrPullRequest(number: 209) {
              __typename
              ... on Issue { ...IssueCoreFields }
              ... on PullRequest { ...PRCoreBaseFields prState: state }
            }
          }
          rateLimit { ...RateLimitFields }
        }
        ${GITHUB_FRAGMENTS}
      `,
      `
        query HydrateChildren($includeBody: Boolean!, $includeComments: Boolean!) {
          repository(owner: "clockblocker", name: "reflect-cpp") {
            p0: issue(number: 84) {
              subIssues(first: 50) {
                ...SubIssuesConnectionFields
              }
            }
          }
          rateLimit { ...RateLimitFields }
        }
        ${GITHUB_FRAGMENTS}
      `,
      `
        query ResolveUsers {
          u0: user(login: "clockblocker") { ...UserRefFields }
          rateLimit { ...RateLimitFields }
        }
        ${GITHUB_FRAGMENTS}
      `,
      `
        mutation BatchBlockedBy {
          e0: addBlockedBy(input: { issueId: "I_1", blockingIssueId: "I_2" }) {
            issue { id }
          }
        }
      `
    ]

    for (const src of dynamicDocs) {
      const doc = parse(src)
      // Drop unused fragments when validating ad-hoc batches that spread GITHUB_FRAGMENTS
      const errors = validate(schema, doc).filter(
        (e) => !e.message.includes("is never used.")
      )
      expect(errors).toEqual([])
    }
  })

  test("generated src/generated/github-schemas.ts is up to date (zero codegen drift) and imports zero graphql runtime code", () => {
    const { code } = generateGitHubEffectSchemas()
    const onDisk = fs.readFileSync(DEFAULT_OUTPUT_PATH, "utf8").replace(/\r\n/g, "\n")
    expect(onDisk).toBe(code.replace(/\r\n/g, "\n"))

    const runtimeFiles = [
      DEFAULT_OUTPUT_PATH,
      path.resolve(import.meta.dir, "../src/graphql/operations.ts"),
      path.resolve(import.meta.dir, "../src/services/GitHubClient.ts")
    ]
    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, "utf8")
      expect(src).not.toMatch(/from\s+["']graphql["']/)
    }
  })

  test("decodes LoadMapTree payload with @include optional fields omitted and subIssues/blockedBy present", () => {
    const decode = Schema.decodeUnknownSync(LoadMapTreeDataSchema)
    const parsed = decode({
      repository: {
        issue: {
          id: "I_map37",
          databaseId: 123456,
          number: 37,
          title: "Map: Cap'n Proto Exploration",
          state: "OPEN",
          stateReason: null,
          url: "https://github.com/clockblocker/refl-cpp-workbench/issues/37",
          author: { login: "clockblocker" },
          body: "## Notes\nMap body",
          labels: { nodes: [{ name: "wayfinder:map" }] },
          assignees: { nodes: [] },
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-08T00:00:00Z",
          closedAt: null,
          parent: null,
          subIssuesSummary: { total: 1, completed: 0, percentCompleted: 0 },
          blockedBy: { nodes: [] },
          blocking: { nodes: [] },
          subIssues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "I_child38",
                databaseId: 123457,
                number: 38,
                title: "Child ticket without body/comments",
                state: "OPEN",
                stateReason: null,
                url: "https://github.com/clockblocker/refl-cpp-workbench/issues/38",
                author: null, // deleted GitHub user ("ghost")
                labels: { nodes: [{ name: "wayfinder:research" }] },
                assignees: { nodes: [{ login: "clockblocker" }] },
                createdAt: "2026-12-01T00:00:00Z",
                updatedAt: "2026-12-08T00:00:00Z",
                closedAt: null,
                parent: {
                  number: 37,
                  title: "Map: Cap'n Proto Exploration",
                  state: "OPEN",
                  url: "https://github.com/clockblocker/refl-cpp-workbench/issues/37"
                },
                subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                blockedBy: {
                  nodes: [
                    {
                      number: 36,
                      title: "Blocker",
                      state: "CLOSED",
                      url: "https://github.com/clockblocker/refl-cpp-workbench/issues/36",
                      repository: { nameWithOwner: "clockblocker/refl-cpp-workbench" }
                    }
                  ]
                },
                blocking: { nodes: [] }
              }
            ]
          }
        }
      },
      rateLimit: { remaining: 4999, cost: 1, resetAt: "2026-12-08T17:00:00Z" }
    })

    expect(parsed.repository?.issue?.number).toBe(37)
    expect(parsed.repository?.issue?.subIssues.nodes?.[0]?.author).toBeNull()
    expect(parsed.repository?.issue?.subIssues.nodes?.[0]?.body).toBeUndefined()
  })

  test("discriminates CheckRun vs StatusContext vs __Unknown, tolerates open enums, and rejects malformed matched CheckRun", () => {
    const decode = Schema.decodeUnknownSync(GetPRChecksDataSchema)
    const makeChecksPayload = (nodes: ReadonlyArray<unknown>) => ({
      repository: {
        pullRequest: {
          number: 209,
          title: "Upstream queue",
          url: "https://github.com/clockblocker/reflect-cpp/pull/209",
          commits: {
            nodes: [
              {
                commit: {
                  oid: "dc8fa1e0",
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      totalCount: nodes.length,
                      checkRunCountsByState: [{ state: "SUCCESS", count: 1 }],
                      statusContextCountsByState: [{ state: "FAILURE", count: 1 }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes
                    }
                  }
                }
              }
            ]
          }
        }
      },
      rateLimit: { remaining: 4990, cost: 1, resetAt: "2026-12-08T17:00:00Z" }
    })

    const parsed = decode(
      makeChecksPayload([
        {
          __typename: "CheckRun",
          name: "windows-msvc",
          status: "COMPLETED",
          conclusion: "FUTURE_GITHUB_CONCLUSION", // forward-compatible open enum!
          detailsUrl: "https://github.com/clockblocker/reflect-cpp/actions/runs/1/job/2",
          startedAt: "2026-12-08T10:00:00Z",
          completedAt: "2026-12-08T10:05:00Z",
          checkSuite: {
            workflowRun: {
              event: "pull_request",
              runNumber: 42,
              workflow: { name: "CI" }
            }
          }
        },
        {
          __typename: "StatusContext",
          context: "ci/external",
          state: "FAILURE",
          description: "Lint failed",
          targetUrl: null
        },
        {
          __typename: "FutureDeploymentCheck",
          customField: true
        }
      ])
    )

    const nodes =
      parsed.repository?.pullRequest?.commits.nodes?.[0]?.commit.statusCheckRollup?.contexts.nodes ?? []
    expect(nodes[0]?.__typename).toBe("CheckRun")
    if (nodes[0]?.__typename === "CheckRun") {
      expect(nodes[0].conclusion).toBe("FUTURE_GITHUB_CONCLUSION")
      expect(nodes[0].checkSuite.workflowRun?.workflow.name).toBe("CI")
    }
    expect(nodes[1]?.__typename).toBe("StatusContext")
    expect(nodes[2]?.__typename).toBe("__Unknown")
    if (nodes[2]?.__typename === "__Unknown") {
      expect(nodes[2].rawTypename).toBe("FutureDeploymentCheck")
    }

    // Malformed matched CheckRun must NOT fall through to __Unknown
    expect(() =>
      decode(makeChecksPayload([{ __typename: "CheckRun", name: 12345, status: "COMPLETED" }]))
    ).toThrow()
  })

  test("handles uncovered union variants (Bot reviewer) and fullDatabaseId while rejecting malformed matched variants (User)", () => {
    const decode = Schema.decodeUnknownSync(ListPullRequestsDataSchema)
    const makePayload = (requestedReviewer: unknown, fullDatabaseId: unknown = "999") => ({
      repository: {
        pullRequests: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "PR_1",
              fullDatabaseId,
              number: 209,
              title: "PR",
              state: "OPEN",
              isDraft: false,
              url: "https://github.com/o/r/pull/209",
              author: { login: "alice" },
              labels: { nodes: [] },
              assignees: { nodes: [] },
              headRefName: "feat",
              baseRefName: "main",
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              reviewDecision: null,
              additions: 10,
              deletions: 2,
              changedFiles: 1,
              createdAt: "2026-12-08T00:00:00Z",
              updatedAt: "2026-12-08T00:00:00Z",
              mergedAt: null,
              comments: { totalCount: 0 },
              reviews: { totalCount: 0 },
              reviewThreads: { totalCount: 0, nodes: [] },
              reviewRequests: { totalCount: 1, nodes: [{ requestedReviewer }] },
              commits: { nodes: [] }
            }
          ]
        }
      },
      rateLimit: null
    })

    // Known uncovered union member (Bot) decodes with exact literal __typename
    const okBot = decode(makePayload({ __typename: "Bot" }, 999))
    expect(
      okBot.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer?.__typename
    ).toBe("Bot")
    expect(okBot.repository?.pullRequests.nodes?.[0]?.fullDatabaseId).toBe(999)

    // Future unknown GitHub concrete union member decodes cleanly into __Unknown without breaking narrowing
    const okFuture = decode(makePayload({ __typename: "FutureReviewAgent" }))
    const futureReviewer =
      okFuture.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer
    expect(futureReviewer?.__typename).toBe("__Unknown")
    if (futureReviewer && futureReviewer.__typename === "__Unknown") {
      expect(futureReviewer.rawTypename).toBe("FutureReviewAgent")
    }

    // Valid User and Team decode cleanly with narrowed fields
    const okUser = decode(makePayload({ __typename: "User", login: "bob" }))
    const reviewer = okUser.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer
    expect(reviewer?.__typename).toBe("User")
    if (reviewer && reviewer.__typename === "User") {
      expect(reviewer.login).toBe("bob")
    }

    const okTeam = decode(makePayload({ __typename: "Team", name: "core" }))
    const teamReviewer =
      okTeam.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer
    expect(teamReviewer?.__typename).toBe("Team")
    if (teamReviewer && teamReviewer.__typename === "Team") {
      expect(teamReviewer.name).toBe("core")
    }

    // Malformed User (wrong login type) must NOT silently fall through to fallback!
    expect(() => decode(makePayload({ __typename: "User", login: 12345 }))).toThrow()
  })

  test("discriminates IssueOrPullRequest and SearchResultItem variants and rejects malformed matched items", () => {
    const decodeItem = Schema.decodeUnknownSync(GetItemDataSchema)
    const decodeSearch = Schema.decodeUnknownSync(SearchItemsDataSchema)

    const unknownItem = decodeItem({
      repository: {
        issueOrPullRequest: { __typename: "FutureWorkItem" }
      },
      rateLimit: null
    })
    expect(unknownItem.repository?.issueOrPullRequest?.__typename).toBe("__Unknown")
    if (unknownItem.repository?.issueOrPullRequest?.__typename === "__Unknown") {
      expect(unknownItem.repository.issueOrPullRequest.rawTypename).toBe("FutureWorkItem")
    }

    // Malformed matched PullRequest must throw rather than falling through to __Unknown
    expect(() =>
      decodeItem({
        repository: {
          issueOrPullRequest: { __typename: "PullRequest", id: 123 }
        },
        rateLimit: null
      })
    ).toThrow()

    const searchMixed = decodeSearch({
      search: {
        issueCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { __typename: "Discussion" },
          { __typename: "FutureSearchItem" }
        ]
      },
      rateLimit: null
    })
    expect(searchMixed.search.nodes?.[0]?.__typename).toBe("Discussion")
    expect(searchMixed.search.nodes?.[1]?.__typename).toBe("__Unknown")

    // Malformed matched Issue inside SearchResultItem must throw
    expect(() =>
      decodeSearch({
        search: {
          issueCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ __typename: "Issue", number: "not-an-int" }]
        },
        rateLimit: null
      })
    ).toThrow()
  })

  test("validates & encodes mutation inputs bidirectionally via Codec and rejects invalid scalar types", () => {
    const decodeCreateIssue = Schema.decodeUnknownSync(CreateIssueInputSchema)
    const encodeCreateIssue = Schema.encodeSync(CreateIssueInputSchema)
    const decodeReview = Schema.decodeUnknownSync(AddPullRequestReviewInputSchema)

    const decoded = decodeCreateIssue({
      repositoryId: "R_123",
      title: "Track schema codegen",
      parentIssueId: "I_1"
    })
    expect(decoded.title).toBe("Track schema codegen")
    expect(encodeCreateIssue(decoded)).toEqual({
      repositoryId: "R_123",
      title: "Track schema codegen",
      parentIssueId: "I_1"
    })

    expect(() => decodeCreateIssue({ repositoryId: "R_123" })).toThrow() // missing required title

    expect(
      decodeReview({
        pullRequestId: "PR_1",
        event: "APPROVE",
        body: "LGTM"
      }).event
    ).toBe("APPROVE")

    expect(() => Schema.decodeUnknownSync(GetItemDataSchema)({ repository: "bad" })).toThrow()
    expect(() => Schema.decodeUnknownSync(SearchItemsDataSchema)({ search: { issueCount: "nope" } })).toThrow()
  })

  test("GitHubClient decodes fullDatabaseId BigInt, narrows RequestedReviewer unions, and surfaces SchemaError as GitHubGraphQLError", async () => {
    const repo = { owner: "clockblocker", name: "reflect-cpp" }

    // 1. Valid PR with 64-bit string fullDatabaseId & mixed RequestedReviewer union
    const okLayer = makeMockClientLayer({
      data: {
        repository: {
          pullRequests: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "PR_42",
                fullDatabaseId: "9876543210",
                number: 42,
                title: "Typed normalizer",
                state: "OPEN",
                isDraft: false,
                url: "https://github.com/clockblocker/reflect-cpp/pull/42",
                author: { login: "alice" },
                labels: { nodes: [{ name: "typed" }] },
                assignees: { nodes: [] },
                headRefName: "typed",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: "APPROVED",
                additions: 12,
                deletions: 4,
                changedFiles: 2,
                createdAt: "2026-12-08T00:00:00Z",
                updatedAt: "2026-12-08T00:00:00Z",
                mergedAt: null,
                comments: { totalCount: 0 },
                reviews: { totalCount: 1 },
                reviewThreads: { totalCount: 1, nodes: [{ isResolved: false }] },
                reviewRequests: {
                  totalCount: 4,
                  nodes: [
                    { requestedReviewer: { __typename: "User", login: "bob" } },
                    { requestedReviewer: { __typename: "Team", name: "reviewers" } },
                    { requestedReviewer: { __typename: "Bot" } },
                    { requestedReviewer: { __typename: "FutureReviewer" } }
                  ]
                },
                commits: { nodes: [] }
              }
            ]
          }
        },
        rateLimit: null
      }
    })

    const listed = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.listPullRequests(repo)
      }).pipe(Effect.provide(okLayer))
    )

    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]?.databaseId).toBe(9876543210)
    expect(listed.items[0]?.reviewRequests).toEqual(["@bob", "team:reviewers"])
    expect(listed.items[0]?.unresolvedThreadCount).toBe(1)

    // 2. Malformed GraphQL payload fails cleanly with GitHubGraphQLError (SCHEMA_DECODE_ERROR)
    const badLayer = makeMockClientLayer({
      data: {
        viewer: { id: 12345, login: null },
        rateLimit: null
      }
    })

    const badErr = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.getViewer
      }).pipe(Effect.flip, Effect.provide(badLayer))
    )
    expect(badErr._tag).toBe("GitHubGraphQLError")
    if (badErr._tag === "GitHubGraphQLError") {
      expect(badErr.errors[0]?.type).toBe("SCHEMA_DECODE_ERROR")
      expect(badErr.message).toContain("GetViewer")
    }
  })
})
