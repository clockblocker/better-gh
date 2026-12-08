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
  GetBranchChecksDataSchema,
  GetItemDataSchema,
  GetPRChecksDataSchema,
  GitHubOperationDataSchemas,
  ListPullRequestsDataSchema,
  LoadMapTreeDataSchema,
  SearchItemsDataSchema,
  type CheckConclusionState,
  type DetailedStatusCheckRollupContext,
  type GetItemIssueOrPullRequest,
  type IssueState,
  type PullRequestState,
  type RequestedReviewer,
  type SearchItemsResultItem
} from "../src/generated/github-schemas.ts"
import {
  GITHUB_FRAGMENTS,
  GITHUB_OPERATIONS,
  getOperationDocument,
  type GitHubOperationName
} from "../src/graphql/operations.ts"
import { makeStaticAuthLayer } from "../src/services/Auth.ts"
import { makeSqliteCacheLayer } from "../src/services/CacheStore.ts"
import { GitHubClient, GitHubClientLive } from "../src/services/GitHubClient.ts"

// Fixtures for compile-time narrowing & open-enum IDE autocomplete probes
const _autocompleteIssueState: IssueState = ""
const _autocompletePrState: PullRequestState = ""
const _autocompleteConclusion: CheckConclusionState = ""
void [_autocompleteIssueState, _autocompletePrState, _autocompleteConclusion]

// Compile-time discriminated-union narrowing & open-enum soundness assertions
const _assertTypeNarrowing = (
  reviewer: RequestedReviewer,
  checkCtx: DetailedStatusCheckRollupContext,
  item: GetItemIssueOrPullRequest,
  searchNode: SearchItemsResultItem
): void => {
  // Open enums accept known literals and future strings, reject non-strings
  const openState: IssueState = "OPEN"
  const futureState: IssueState = "FUTURE_GITHUB_STATE"
  // @ts-expect-error non-string must be rejected by open enum
  const badState: IssueState = 42
  void [openState, futureState, badState]

  // RequestedReviewer narrowing
  // @ts-expect-error login is unavailable before narrowing RequestedReviewer to User
  void reviewer.login
  if (reviewer.__typename === "User") {
    const login: string = reviewer.login
    void login
  } else if (reviewer.__typename === "Team") {
    const name: string = reviewer.name
    void name
  } else if (reviewer.__typename === "__Unknown") {
    const raw: string = reviewer.rawTypename
    void raw
  }

  // StatusCheckRollupContext narrowing
  // @ts-expect-error context is unavailable before narrowing to StatusContext
  void checkCtx.context
  if (checkCtx.__typename === "CheckRun") {
    const conclusion: CheckConclusionState | null = checkCtx.conclusion
    const wfName: string | undefined = checkCtx.checkSuite.workflowRun?.workflow.name
    void [conclusion, wfName]
  } else {
    const ctx: string = checkCtx.context
    void ctx
  }

  // IssueOrPullRequest narrowing
  if (item.__typename === "Issue") {
    const st: IssueState = item.state
    // @ts-expect-error prState does not exist on Issue branch
    void item.prState
    void st
  } else {
    const prSt: PullRequestState = item.prState
    // @ts-expect-error blockedBy does not exist on PullRequest branch
    void item.blockedBy
    void prSt
  }

  // SearchResultItem narrowing
  if (searchNode.__typename === "Issue") {
    const repoName: string = searchNode.repository.name
    void repoName
  } else if (searchNode.__typename === "PullRequest") {
    const prSt: PullRequestState = searchNode.prState
    void prSt
  } else if (searchNode.__typename === "__Unknown") {
    const raw: string = searchNode.rawTypename
    void raw
  }
}
void _assertTypeNarrowing

const makeMockClientLayer = (replyJson: unknown) => {
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(replyJson), {
            status: 200,
            headers: { "content-type": "application/json", "x-ratelimit-remaining": "4999" }
          })
        )
      )
    )
  )
  const cacheLayer = makeSqliteCacheLayer(":memory:").pipe(Layer.orDie)
  const base = Layer.mergeAll(httpLayer, makeStaticAuthLayer("test-token"), cacheLayer)
  return GitHubClientLive.pipe(Layer.provide(base))
}

describe("GitHub GraphQL schema validation & Effect v4 Schema codegen", () => {
  test("every bgh operation & dynamic batch pattern validates cleanly against schema/github.docs.graphql with zero deprecations", () => {
    const schema = loadGitHubSchema()
    const { stats } = generateGitHubEffectSchemas()

    expect(stats.operationsValidated).toBe(Object.keys(GITHUB_OPERATIONS).length)
    expect(stats.schemaTypes).toBeGreaterThan(1500)
    expect(stats.deprecatedUsages).toEqual([])
    expect(Object.keys(GitHubOperationDataSchemas).sort()).toEqual(
      Object.keys(GITHUB_OPERATIONS).sort()
    )

    // Also validate every assembled SSOT operation document has zero unused fragments or errors
    for (const opName of Object.keys(GITHUB_OPERATIONS) as Array<GitHubOperationName>) {
      const assembled = getOperationDocument(opName)
      const errors = validate(schema, parse(assembled))
      expect(errors).toEqual([])
    }

    // Also validate bgh's dynamic aliased batch queries (multi-repo get, hydrateChildren, resolveUserIds, batchAddBlockedBy)
    const dynamicDocs = [
      `
        query BatchGet($includeBody: Boolean!, $includeComments: Boolean!, $commentLimit: Int = 5) {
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
        query HydrateChildren($includeBody: Boolean!, $includeComments: Boolean!, $commentLimit: Int = 5) {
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
      const errors = validate(schema, doc).filter(
        (e) => !e.message.includes("is never used.")
      )
      expect(errors).toEqual([])
    }
  })

  test("generated src/generated/github-schemas.ts is up to date (zero codegen drift) and keeps zero runtime graphql dep or raw: any", () => {
    const { code } = generateGitHubEffectSchemas()
    const onDisk = fs.readFileSync(DEFAULT_OUTPUT_PATH, "utf8").replace(/\r\n/g, "\n")
    expect(onDisk).toBe(code)

    // Generated schema ergonomics invariants
    expect(onDisk).not.toMatch(/export type \w+ = typeof \w+Schema\.Type/)
    expect(onDisk).toContain("export interface GitHubOperationDataSchemas {")
    expect(onDisk).toContain('export type IssueState = "CLOSED" | "OPEN" | (string & {})')

    // Zero runtime `graphql` imports anywhere in src/
    const walkTs = (dir: string): Array<string> => {
      const out: Array<string> = []
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) out.push(...walkTs(full))
        else if (entry.name.endsWith(".ts")) out.push(full)
      }
      return out
    }
    const srcFiles = walkTs(path.resolve("src"))
    for (const file of srcFiles) {
      const src = fs.readFileSync(file, "utf8")
      expect(src).not.toMatch(/from\s+["']graphql["']/)
    }

    // Zero untyped `any`, zero `as unknown`, and SSOT GraphQL guard in GitHubClient.ts:
    // static queries/mutations must come from src/graphql/operations.ts via getOperationDocument,
    // never duplicated inline outside the dynamic aliased batch builders.
    const clientSrc = fs.readFileSync(path.resolve("src/services/GitHubClient.ts"), "utf8")
    expect(clientSrc).not.toMatch(/\braw:\s*any\b/)
    expect(clientSrc).not.toMatch(/:\s*any\b/)
    expect(clientSrc).not.toMatch(/\bas\s+unknown\b/)
    expect(clientSrc).not.toMatch(/\b(query|mutation)\s*\(/)
    expect(clientSrc).not.toContain("issueCoreSelection")
    expect(clientSrc).not.toContain("prCoreSelection")
    expect(clientSrc).not.toContain("prListSelection")
    expect(clientSrc).not.toContain("commentsSelection")
    expect(clientSrc).toContain("getOperationDocument(")
    expect(clientSrc).toContain("assembleGraphQLDocument(")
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
          comments: { totalCount: 0 },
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
                author: null,
                labels: { nodes: [{ name: "wayfinder:research" }] },
                assignees: { nodes: [{ login: "clockblocker" }] },
                createdAt: "2026-12-01T00:00:00Z",
                updatedAt: "2026-12-08T00:00:00Z",
                closedAt: null,
                comments: { totalCount: 2 },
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
    expect(parsed.repository?.issue?.subIssues.nodes?.[0]?.comments.totalCount).toBe(2)
    expect(parsed.repository?.issue?.subIssues.nodes?.[0]?.comments.nodes).toBeUndefined()
  })

  test("batchGetItems sends $commentLimit=5 for latest, 100 for all, and preserves totalCount when comments=none", async () => {
    const captured: Array<{ query: string; variables?: Record<string, unknown> }> = []
    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const rawBody =
            request.body._tag === "Uint8Array"
              ? new TextDecoder().decode(request.body.body)
              : "{}"
          const parsed = JSON.parse(rawBody) as { query: string; variables?: Record<string, unknown> }
          captured.push(parsed)
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                data: {
                  r0: {
                    i0: {
                      __typename: "Issue",
                      id: "I_99",
                      databaseId: 99,
                      number: 99,
                      title: "Comment mode probe",
                      state: "OPEN",
                      stateReason: null,
                      url: "https://github.com/clockblocker/better-gh/issues/99",
                      author: { login: "alice" },
                      labels: { nodes: [] },
                      assignees: { nodes: [] },
                      createdAt: "2026-12-08T00:00:00Z",
                      updatedAt: "2026-12-08T00:00:00Z",
                      closedAt: null,
                      comments: { totalCount: 17 },
                      parent: null,
                      subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                      blockedBy: { nodes: [] },
                      blocking: { nodes: [] }
                    }
                  },
                  rateLimit: { remaining: 4999, cost: 1, resetAt: "2026-12-08T17:00:00Z" }
                }
              }),
              {
                status: 200,
                headers: { "content-type": "application/json", "x-ratelimit-remaining": "4999" }
              }
            )
          )
        })
      )
    )
    const cacheLayer = makeSqliteCacheLayer(":memory:").pipe(Layer.orDie)
    const base = Layer.mergeAll(httpLayer, makeStaticAuthLayer("test-token"), cacheLayer)
    const layer = GitHubClientLive.pipe(Layer.provide(base))

    const ref = { repo: { owner: "clockblocker", name: "better-gh" }, number: 99, hintKind: "issue" as const }
    const [noneRes, latestRes, allRes] = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        const rNone = yield* gh.batchGetItems([ref], { includeBodies: false, comments: "none" })
        const rLatest = yield* gh.batchGetItems([ref], { includeBodies: false, comments: "latest" })
        const rAll = yield* gh.batchGetItems([ref], { includeBodies: true, comments: "all" })
        return [rNone[0], rLatest[0], rAll[0]] as const
      }).pipe(Effect.provide(layer))
    )

    expect(noneRes?.kind).toBe("issue")
    if (noneRes?.kind === "issue") {
      expect(noneRes.commentCount).toBe(17)
      expect(noneRes.comments).toEqual([])
    }
    expect(latestRes?.kind).toBe("issue")
    expect(allRes?.kind).toBe("issue")

    expect(captured).toHaveLength(3)
    expect(captured[0]!.query).toContain("comments(last: $commentLimit)")
    expect(captured[0]!.query).toContain("nodes @include(if: $includeComments)")
    expect(captured[0]!.variables).toEqual({
      includeBody: false,
      includeComments: false,
      commentLimit: 5
    })
    expect(captured[1]!.variables).toEqual({
      includeBody: false,
      includeComments: true,
      commentLimit: 5
    })
    expect(captured[2]!.variables).toEqual({
      includeBody: true,
      includeComments: true,
      commentLimit: 100
    })
  })

  test("discriminates CheckRun vs StatusContext, tolerates future enum additions, and rejects malformed matched variants", () => {
    const decode = Schema.decodeUnknownSync(GetPRChecksDataSchema)
    const makePayload = (nodes: ReadonlyArray<unknown>) => ({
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
      makePayload([
        {
          __typename: "CheckRun",
          name: "windows-msvc",
          status: "COMPLETED",
          conclusion: "FUTURE_GITHUB_CONCLUSION",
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
      ])
    )

    const nodes = parsed.repository?.pullRequest?.commits.nodes?.[0]?.commit.statusCheckRollup?.contexts.nodes ?? []
    expect(nodes[0]?.__typename).toBe("CheckRun")
    if (nodes[0]?.__typename === "CheckRun") {
      expect(nodes[0].conclusion).toBe("FUTURE_GITHUB_CONCLUSION")
      expect(nodes[0].checkSuite.workflowRun?.workflow.name).toBe("CI")
    }
    expect(nodes[1]?.__typename).toBe("StatusContext")

    // Malformed CheckRun (wrong workflow.name type) must throw instead of silently passing as `any`
    expect(() =>
      decode(
        makePayload([
          {
            __typename: "CheckRun",
            name: "bad-workflow",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            detailsUrl: null,
            startedAt: null,
            completedAt: null,
            checkSuite: {
              workflowRun: {
                event: "push",
                runNumber: 1,
                workflow: { name: 999 }
              }
            }
          }
        ])
      )
    ).toThrow()

    // BranchChecks discriminates Commit vs Tag/Blob/Tree vs __Unknown
    const decodeBranch = Schema.decodeUnknownSync(GetBranchChecksDataSchema)
    const unknownTarget = decodeBranch({
      repository: { ref: { target: { __typename: "FutureGitObj" } } },
      rateLimit: null
    })
    expect(unknownTarget.repository?.ref?.target?.__typename).toBe("__Unknown")
    if (unknownTarget.repository?.ref?.target?.__typename === "__Unknown") {
      expect(unknownTarget.repository.ref.target.rawTypename).toBe("FutureGitObj")
    }
  })

  test("handles uncovered union variants (Bot reviewer, SearchResultItem) while rejecting malformed matched variants", () => {
    const decode = Schema.decodeUnknownSync(ListPullRequestsDataSchema)
    const makePayload = (requestedReviewer: unknown, fullDatabaseId: unknown = 999) => ({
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

    // 64-bit BigInt string fullDatabaseId decodes cleanly
    const okBigInt = decode(makePayload({ __typename: "User", login: "bob" }, "2147483648001"))
    expect(okBigInt.repository?.pullRequests.nodes?.[0]?.fullDatabaseId).toBe("2147483648001")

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

    // SearchItemsDataSchema decodes uncovered known (Discussion) + future (__Unknown) while rejecting malformed Issue
    const decodeSearch = Schema.decodeUnknownSync(SearchItemsDataSchema)
    const searchOk = decodeSearch({
      search: {
        issueCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ __typename: "Discussion" }, { __typename: "FutureSearchObject" }]
      },
      rateLimit: null
    })
    expect(searchOk.search.nodes?.[0]?.__typename).toBe("Discussion")
    expect(searchOk.search.nodes?.[1]?.__typename).toBe("__Unknown")
    expect(() =>
      decodeSearch({
        search: {
          issueCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ __typename: "Issue", number: "not-a-number" }]
        },
        rateLimit: null
      })
    ).toThrow()
  })

  test("validates & encodes mutation inputs and rejects invalid scalar types", () => {
    const decodeCreateIssue = Schema.decodeUnknownSync(CreateIssueInputSchema)
    const encodeCreateIssue = Schema.encodeSync(CreateIssueInputSchema)
    const decodeReview = Schema.decodeUnknownSync(AddPullRequestReviewInputSchema)

    const created = decodeCreateIssue({
      repositoryId: "R_123",
      title: "Track schema codegen",
      parentIssueId: "I_1"
    })
    expect(created.title).toBe("Track schema codegen")
    expect(encodeCreateIssue(created)).toEqual(created)

    expect(() => decodeCreateIssue({ repositoryId: "R_123" })).toThrow()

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

  test("GitHubClient decodes typed PR payloads (fullDatabaseId, RequestedReviewer, checks) and fails cleanly with SCHEMA_DECODE_ERROR on malformed payloads", async () => {
    const okLayer = makeMockClientLayer({
      data: {
        r0: {
          i0: {
            __typename: "PullRequest",
            id: "PR_42",
            fullDatabaseId: "9007199254740001",
            number: 42,
            title: "Typed PR normalizer",
            prState: "OPEN",
            isDraft: false,
            url: "https://github.com/clockblocker/better-gh/pull/42",
            author: { login: "alice" },
            body: "Body text",
            labels: { nodes: [{ name: "schema" }] },
            assignees: { nodes: [{ login: "bob" }] },
            headRefName: "feat/typed",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "APPROVED",
            additions: 120,
            deletions: 30,
            changedFiles: 4,
            createdAt: "2026-12-08T00:00:00Z",
            updatedAt: "2026-12-08T01:00:00Z",
            mergedAt: null,
            comments: { totalCount: 0, nodes: [] },
            reviews: { totalCount: 0, nodes: [] },
            reviewRequests: {
              totalCount: 4,
              nodes: [
                { requestedReviewer: { __typename: "User", login: "carol" } },
                { requestedReviewer: { __typename: "Team", name: "core" } },
                { requestedReviewer: { __typename: "Bot" } },
                { requestedReviewer: { __typename: "FutureReviewerType" } }
              ]
            },
            reviewThreads: { totalCount: 0, nodes: [] },
            closingIssuesReferences: {
              nodes: [
                {
                  number: 10,
                  title: "Eliminate raw: any",
                  state: "OPEN",
                  url: "https://github.com/clockblocker/better-gh/issues/10",
                  repository: { nameWithOwner: "clockblocker/better-gh" }
                }
              ]
            },
            commits: { nodes: [] }
          }
        },
        rateLimit: { remaining: 4999, cost: 1, resetAt: "2026-12-08T17:00:00Z" }
      }
    })

    const [item] = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* gh.batchGetItems([
          { repo: { owner: "clockblocker", name: "better-gh" }, number: 42, hintKind: "pr" }
        ])
      }).pipe(Effect.provide(okLayer))
    )

    expect(item?.kind).toBe("pull_request")
    if (item?.kind === "pull_request") {
      expect(item.databaseId).toBe(9007199254740001)
      expect(item.reviewRequests).toEqual(["@carol", "team:core"])
      expect(item.closingIssues).toEqual([
        {
          number: 10,
          title: "Eliminate raw: any",
          state: "OPEN",
          url: "https://github.com/clockblocker/better-gh/issues/10",
          repo: "clockblocker/better-gh"
        }
      ])
    }

    // Malformed GraphQL payload surfaces structured GitHubGraphQLError with SCHEMA_DECODE_ERROR
    const badLayer = makeMockClientLayer({
      data: {
        viewer: { id: 12345, login: null },
        rateLimit: null
      }
    })
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const gh = yield* GitHubClient
        return yield* Effect.flip(gh.getViewer)
      }).pipe(Effect.provide(badLayer))
    )
    expect(err._tag).toBe("GitHubGraphQLError")
    if (err._tag === "GitHubGraphQLError") {
      expect(err.errors[0]?.type).toBe("SCHEMA_DECODE_ERROR")
    }
  })

  test("guards generated type ergonomics, open-enum autocomplete, and compile-cost budgets", async () => {
    // 1. Portable TS7 whole-project instantiation budget (runs everywhere, including CI)
    const tscProc = Bun.spawnSync([
      "bun",
      "node_modules/typescript/lib/tsc.js",
      "--noEmit",
      "--extendedDiagnostics",
      "--checkers",
      "1"
    ])
    expect(tscProc.exitCode).toBe(0)
    const diagText = tscProc.stdout.toString() + tscProc.stderr.toString()
    const instMatch = diagText.match(/Instantiations:\s+(\d+)/)
    expect(instMatch).not.toBeNull()
    const totalInstantiations = Number(instMatch![1])
    // Baseline before refactor was 113,432; keep a strict regression ceiling
    expect(totalInstantiations).toBeLessThanOrEqual(115_000)

    // 2. typeprobe v5 audit & hover guards (runs whenever `typeprobe` is installed on PATH)
    if (Bun.which("typeprobe")) {
      const auditProc = Bun.spawnSync([
        "typeprobe",
        "audit",
        "src/generated/github-schemas.ts",
        "src/services/GitHubClient.ts",
        "--readable",
        "--no-any",
        "--cost",
        "-f",
        "json"
      ])
      expect(auditProc.exitCode).toBe(0)
      const audit = JSON.parse(auditProc.stdout.toString()) as {
        readonly passed: boolean
        readonly violations: ReadonlyArray<unknown>
        readonly files: ReadonlyArray<{
          readonly totals: { readonly nodes: number; readonly maxDepth: number; readonly issues: number }
          readonly combinedCost: { readonly instantiations: number; readonly types: number }
          readonly checkCost: { readonly instantiations: number; readonly types: number }
          readonly symbols: ReadonlyArray<{
            readonly name: string
            readonly kind: string
            readonly issues: ReadonlyArray<unknown>
            readonly metrics: { readonly chars: number; readonly depth: number }
            readonly cost: { readonly instantiations: number }
          }>
        }>
      }

      expect(audit.passed).toBe(true)
      expect(audit.violations).toEqual([])
      const fileAudit = audit.files[0]!
      // Baseline: 65,986 surface inst, 39,295 check inst, 25,407 nodes, maxDepth 37, 1 [any-leak]
      expect(fileAudit.totals.issues).toBe(0)
      expect(fileAudit.totals.maxDepth).toBeLessThanOrEqual(5)
      expect(fileAudit.totals.nodes).toBeLessThanOrEqual(8_000)
      expect(fileAudit.combinedCost.instantiations).toBeLessThanOrEqual(600)
      expect(fileAudit.checkCost.instantiations).toBeLessThanOrEqual(25_000)

      const byName = (name: string, kind?: string) =>
        fileAudit.symbols.find((s) => s.name === name && (!kind || s.kind === kind))

      const opRegistry = byName("GitHubOperationDataSchemas", "const")
      expect(opRegistry?.issues).toEqual([])
      expect(opRegistry?.metrics.chars).toBeLessThanOrEqual(80)
      expect(opRegistry?.cost.instantiations).toBeLessThanOrEqual(10)

      for (const [sym, maxChars, maxDepth] of [
        ["GetItemData", 300, 3],
        ["SearchItemsData", 300, 3],
        ["GetPRChecksData", 300, 3],
        ["PRCoreFields", 1_500, 2],
        ["IssueCoreFields", 1_200, 3],
        ["RequestedReviewer", 350, 2]
      ] as const) {
        const entry = byName(sym)
        expect(entry).toBeDefined()
        expect(entry!.issues).toEqual([])
        expect(entry!.metrics.chars).toBeLessThanOrEqual(maxChars)
        expect(entry!.metrics.depth).toBeLessThanOrEqual(maxDepth)
        expect(entry!.cost.instantiations).toBeLessThanOrEqual(10)
      }

      // Real IDE hover readability check (default TS7 truncation enabled, no --full)
      const hoverProc = Bun.spawnSync([
        "typeprobe",
        "hover",
        "src/generated/github-schemas.ts:GetItemData",
        "src/generated/github-schemas.ts:SearchItemsData",
        "src/generated/github-schemas.ts:GetPRChecksData",
        "src/generated/github-schemas.ts:PRCoreFields",
        "src/generated/github-schemas.ts:IssueCoreFields",
        "src/generated/github-schemas.ts:RequestedReviewer",
        "--readable"
      ])
      expect(hoverProc.exitCode).toBe(0)
    }

    // 3. Open-enum IDE literal completion verification via local typeprobe/testing when available
    const localTypeprobeTesting = "C:/root/typeprobe/src/testing.ts"
    if (fs.existsSync(localTypeprobeTesting)) {
      const tp = (await import(localTypeprobeTesting)) as {
        readonly inferredCompletions: (
          file: string | URL,
          target: { readonly line: number; readonly text: string }
        ) => Promise<ReadonlyArray<string>>
      }
      const thisFile = new URL(import.meta.url)
      const selfLines = fs.readFileSync(thisFile, "utf8").split(/\r?\n/)
      const lineOf = (marker: string) => selfLines.findIndex((l) => l.includes(marker)) + 1

      const issueCompletions = await tp.inferredCompletions(thisFile, {
        line: lineOf("_autocompleteIssueState: IssueState ="),
        text: '_autocompleteIssueState: IssueState = "'
      })
      expect(issueCompletions).toContain("OPEN")
      expect(issueCompletions).toContain("CLOSED")

      const prCompletions = await tp.inferredCompletions(thisFile, {
        line: lineOf("_autocompletePrState: PullRequestState ="),
        text: '_autocompletePrState: PullRequestState = "'
      })
      expect(prCompletions).toContain("OPEN")
      expect(prCompletions).toContain("CLOSED")
      expect(prCompletions).toContain("MERGED")

      const conclusionCompletions = await tp.inferredCompletions(thisFile, {
        line: lineOf("_autocompleteConclusion: CheckConclusionState ="),
        text: '_autocompleteConclusion: CheckConclusionState = "'
      })
      expect(conclusionCompletions).toContain("SUCCESS")
      expect(conclusionCompletions).toContain("FAILURE")
      expect(conclusionCompletions).toContain("CANCELLED")
    }
  }, 20_000)
})
