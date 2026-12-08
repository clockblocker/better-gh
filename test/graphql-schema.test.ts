import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { Schema } from "effect"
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
import { GITHUB_FRAGMENTS, GITHUB_OPERATIONS } from "../src/graphql/operations.ts"

describe("GitHub GraphQL schema validation & Effect v4 Schema codegen", () => {
  test("every bgh operation & dynamic batch pattern validates cleanly against schema/github.docs.graphql", () => {
    const schema = loadGitHubSchema()
    const { stats } = generateGitHubEffectSchemas()

    expect(stats.operationsValidated).toBe(Object.keys(GITHUB_OPERATIONS).length)
    expect(stats.schemaTypes).toBeGreaterThan(1500)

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
                pageInfo { ...PageInfoFields }
                nodes { ...IssueCoreFields }
              }
            }
          }
          rateLimit { ...RateLimitFields }
        }
        ${GITHUB_FRAGMENTS}
      `,
      `
        query ResolveUsers {
          u0: user(login: "clockblocker") { id login }
          rateLimit { remaining cost resetAt }
        }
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

  test("generated src/generated/github-schemas.ts is up to date (zero codegen drift)", () => {
    const { code } = generateGitHubEffectSchemas()
    const onDisk = fs.readFileSync(DEFAULT_OUTPUT_PATH, "utf8")
    expect(onDisk).toBe(code)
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

  test("discriminates CheckRun vs StatusContext and tolerates future GitHub enum additions", () => {
    const decode = Schema.decodeUnknownSync(GetPRChecksDataSchema)
    const parsed = decode({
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
                      totalCount: 2,
                      checkRunCountsByState: [{ state: "SUCCESS", count: 1 }],
                      statusContextCountsByState: [{ state: "FAILURE", count: 1 }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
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
      rateLimit: { remaining: 4990, cost: 1, resetAt: "2026-12-08T17:00:00Z" }
    })

    const nodes = parsed.repository?.pullRequest?.commits.nodes?.[0]?.commit.statusCheckRollup?.contexts.nodes ?? []
    expect(nodes[0]?.__typename).toBe("CheckRun")
    if (nodes[0]?.__typename === "CheckRun") {
      expect(nodes[0].conclusion).toBe("FUTURE_GITHUB_CONCLUSION")
    }
    expect(nodes[1]?.__typename).toBe("StatusContext")
  })

  test("handles uncovered union variants (Bot reviewer) while rejecting malformed matched variants (User)", () => {
    const decode = Schema.decodeUnknownSync(ListPullRequestsDataSchema)
    const makePayload = (requestedReviewer: unknown) => ({
      repository: {
        pullRequests: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "PR_1",
              databaseId: 999,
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
    const okBot = decode(makePayload({ __typename: "Bot" }))
    expect(okBot.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer?.__typename).toBe(
      "Bot"
    )

    // Future unknown GitHub concrete union member decodes cleanly into __Unknown without breaking narrowing
    const okFuture = decode(makePayload({ __typename: "FutureReviewAgent" }))
    const futureReviewer = okFuture.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer
    expect(futureReviewer?.__typename).toBe("__Unknown")
    if (futureReviewer && futureReviewer.__typename === "__Unknown") {
      expect(futureReviewer.rawTypename).toBe("FutureReviewAgent")
    }

    // Valid User decodes with login preserved and narrows cleanly on __typename
    const okUser = decode(makePayload({ __typename: "User", login: "bob" }))
    const reviewer = okUser.repository?.pullRequests.nodes?.[0]?.reviewRequests?.nodes?.[0]?.requestedReviewer
    expect(reviewer?.__typename).toBe("User")
    if (reviewer && reviewer.__typename === "User") {
      expect(reviewer.login).toBe("bob")
    }

    // Malformed User (wrong login type) must NOT silently fall through to fallback!
    expect(() => decode(makePayload({ __typename: "User", login: 12345 }))).toThrow()
  })

  test("validates mutation inputs and rejects invalid scalar types", () => {
    const decodeCreateIssue = Schema.decodeUnknownSync(CreateIssueInputSchema)
    const decodeReview = Schema.decodeUnknownSync(AddPullRequestReviewInputSchema)

    expect(
      decodeCreateIssue({
        repositoryId: "R_123",
        title: "Track schema codegen",
        parentIssueId: "I_1"
      }).title
    ).toBe("Track schema codegen")

    expect(() => decodeCreateIssue({ repositoryId: "R_123" })).toThrow() // missing required title

    expect(
      decodeReview({
        pullRequestId: "PR_1",
        event: "APPROVE",
        body: "LGTM"
      }).event
    ).toBe("APPROVE")

    // Verify GetItem and SearchItems schemas exist and reject wrong root shapes
    expect(() => Schema.decodeUnknownSync(GetItemDataSchema)({ repository: "bad" })).toThrow()
    expect(() => Schema.decodeUnknownSync(SearchItemsDataSchema)({ search: { issueCount: "nope" } })).toThrow()
  })
})
