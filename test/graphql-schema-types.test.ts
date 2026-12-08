import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  expectType,
  expectTypes,
  inferredCompletions,
  Typeprobe,
  TypeprobeLive
} from "typeprobe/testing"
import type {
  CheckConclusionState,
  GetItemIssueOrPullRequest,
  IssueState,
  MergeStateStatus,
  PullRequestState,
  RequestedReviewerFields,
  SearchItemsSearchResultItem,
  StatusCheckRollupContextDetailed,
  StatusState
} from "../src/generated/github-schemas.ts"

// ---------------------------------------------------------------------------
// Compile-time type fixtures inspected by typeprobe/testing (never executed)
// ---------------------------------------------------------------------------

function _openEnumCompletionFixtures() {
  const issueState: IssueState = ""
  const prState: PullRequestState = ""
  const conclusion: CheckConclusionState = ""
  const mergeState: MergeStateStatus = ""
  const statusState: StatusState = ""
  const futureIssueState: IssueState = "FUTURE_GITHUB_ISSUE_STATE"
  void [issueState, prState, conclusion, mergeState, statusState, futureIssueState]
}

function _discriminatedUnionNarrowingFixtures(
  reviewer: RequestedReviewerFields,
  ctx: StatusCheckRollupContextDetailed,
  item: GetItemIssueOrPullRequest,
  searchNode: SearchItemsSearchResultItem
) {
  if (reviewer.__typename === "User") {
    const userLogin = reviewer.login
    void userLogin
  } else if (reviewer.__typename === "Team") {
    const teamName = reviewer.name
    void teamName
  } else if (reviewer.__typename === "__Unknown") {
    const unknownReviewerTypename = reviewer.rawTypename
    void unknownReviewerTypename
  }

  if (ctx.__typename === "CheckRun") {
    const workflowName = ctx.checkSuite.workflowRun?.workflow.name
    const checkConclusion = ctx.conclusion
    void [workflowName, checkConclusion]
  } else if (ctx.__typename === "StatusContext") {
    const statusContextName = ctx.context
    void statusContextName
  } else if (ctx.__typename === "__Unknown") {
    const unknownCtxTypename = ctx.rawTypename
    void unknownCtxTypename
  }

  if (item.__typename === "PullRequest") {
    const prStateField = item.prState
    const prFullDatabaseId = item.fullDatabaseId
    void [prStateField, prFullDatabaseId]
  } else if (item.__typename === "Issue") {
    const issueStateField = item.state
    void issueStateField
  }

  if (searchNode.__typename === "Issue") {
    const searchIssueOwner = searchNode.repository.owner.login
    void searchIssueOwner
  } else if (searchNode.__typename === "PullRequest") {
    const searchPrState = searchNode.prState
    void searchPrState
  } else if (searchNode.__typename === "__Unknown") {
    const searchUnknownTypename = searchNode.rawTypename
    void searchUnknownTypename
  }
}

void [_openEnumCompletionFixtures, _discriminatedUnionNarrowingFixtures]

const THIS_FILE = new URL("./graphql-schema-types.test.ts", import.meta.url)
const GENERATED_FILE = new URL("../src/generated/github-schemas.ts", import.meta.url)

describe("Generated Effect v4 schema type ergonomics, autocomplete, narrowing, & cost guards", () => {
  test("open GraphQL enums preserve IDE literal autocomplete while allowing future string values", async () => {
    const issueCompletions = await inferredCompletions(THIS_FILE, {
      line: 27,
      text: 'issueState: IssueState = "'
    })
    expect(issueCompletions).toContain("OPEN")
    expect(issueCompletions).toContain("CLOSED")

    const prCompletions = await inferredCompletions(THIS_FILE, {
      line: 28,
      text: 'prState: PullRequestState = "'
    })
    expect(prCompletions).toContain("OPEN")
    expect(prCompletions).toContain("CLOSED")
    expect(prCompletions).toContain("MERGED")

    const conclusionCompletions = await inferredCompletions(THIS_FILE, {
      line: 29,
      text: 'conclusion: CheckConclusionState = "'
    })
    expect(conclusionCompletions).toContain("SUCCESS")
    expect(conclusionCompletions).toContain("FAILURE")
    expect(conclusionCompletions).toContain("TIMED_OUT")

    const mergeStateCompletions = await inferredCompletions(THIS_FILE, {
      line: 30,
      text: 'mergeState: MergeStateStatus = "'
    })
    expect(mergeStateCompletions).toContain("CLEAN")
    expect(mergeStateCompletions).toContain("DIRTY")
    expect(mergeStateCompletions).toContain("BLOCKED")

    const statusCompletions = await inferredCompletions(THIS_FILE, {
      line: 31,
      text: 'statusState: StatusState = "'
    })
    expect(statusCompletions).toContain("SUCCESS")
    expect(statusCompletions).toContain("FAILURE")
    expect(statusCompletions).toContain("PENDING")
  })

  test("discriminated unions preserve exact __typename narrowing and zero any leaks", async () => {
    await expectType(THIS_FILE, {
      line: 43,
      text: "userLogin",
      printed: "string",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 46,
      text: "teamName",
      printed: "string",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 49,
      text: "unknownReviewerTypename",
      printed: "string",
      noAny: true
    })
    // Guards specifically against the old TS depth-limit `workflow: any` leak in GetPRChecksData!
    await expectType(THIS_FILE, {
      line: 54,
      text: "workflowName",
      printed: "string | undefined",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 58,
      text: "statusContextName",
      printed: "string",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 61,
      text: "unknownCtxTypename",
      printed: "string",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 66,
      text: "prStateField",
      printed: "PullRequestState",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 67,
      text: "prFullDatabaseId",
      printed: "GitHubBigInt | null",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 70,
      text: "issueStateField",
      printed: "IssueState",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 75,
      text: "searchIssueOwner",
      printed: "string",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 78,
      text: "searchPrState",
      printed: "PullRequestState",
      noAny: true
    })
    await expectType(THIS_FILE, {
      line: 81,
      text: "searchUnknownTypename",
      printed: "string",
      noAny: true
    })
  })

  test("key exported schemas & types stay concise, readable, any-free, and within tight instantiation budgets", async () => {
    await expectTypes(GENERATED_FILE, {
      readable: true,
      noAny: true,
      maxInstantiations: 500,
      types: [
        { name: "GitHubOperationDataSchemas", maxChars: 100, maxDepth: 1, maxInstantiations: 25 },
        { name: "GitHubOperationDataSchemaMap", maxChars: 3_000, maxDepth: 2, maxInstantiations: 50 },
        { name: "GetItemData", maxChars: 300, maxDepth: 3, maxInstantiations: 50 },
        { name: "GetItemDataSchema", maxChars: 100, maxDepth: 1, maxInstantiations: 50 },
        { name: "SearchItemsData", maxChars: 300, maxDepth: 2, maxInstantiations: 50 },
        { name: "SearchItemsDataSchema", maxChars: 100, maxDepth: 1, maxInstantiations: 50 },
        { name: "PRCoreFields", maxChars: 1_800, maxDepth: 4, maxInstantiations: 50 },
        { name: "PRCoreFieldsSchema", maxChars: 100, maxDepth: 1, maxInstantiations: 50 },
        { name: "PRListFields", maxChars: 1_400, maxDepth: 4, maxInstantiations: 50 },
        { name: "IssueCoreFields", maxChars: 1_200, maxDepth: 4, maxInstantiations: 50 },
        { name: "GetPRChecksData", maxChars: 300, maxDepth: 3, maxInstantiations: 50 },
        { name: "GetPRChecksDataSchema", maxChars: 100, maxDepth: 1, maxInstantiations: 50 },
        { name: "RequestedReviewerFields", maxChars: 200, maxDepth: 1, maxInstantiations: 50 },
        { name: "StatusCheckRollupContextDetailed", maxChars: 200, maxDepth: 1, maxInstantiations: 50 },
        { name: "StatusCheckRollupContextLite", maxChars: 200, maxDepth: 1, maxInstantiations: 50 },
        { name: "GetItemIssueOrPullRequest", maxChars: 200, maxDepth: 1, maxInstantiations: 50 },
        { name: "SearchItemsSearchResultItem", maxChars: 250, maxDepth: 1, maxInstantiations: 50 },
        { name: "UpdateIssueInput", maxChars: 1_200, maxDepth: 3, maxInstantiations: 50 }
      ]
    })
  })

  test("full-module typeprobe audit enforces zero readability/any issues and strict surface + check cost budgets", async () => {
    const audit = await Effect.runPromise(
      Effect.gen(function* () {
        const tp = yield* Typeprobe
        return yield* tp.audit(
          ["src/generated/github-schemas.ts", "src/services/GitHubClient.ts"],
          {
            readable: true,
            noAny: true,
            includeCost: true,
            maxDepth: 4,
            maxTotalInstantiations: 500,
            maxCheckInstantiations: 32_000
          }
        )
      }).pipe(Effect.provide(TypeprobeLive))
    )

    expect(audit.violations).toEqual([])
    const generated = audit.files.find((f) =>
      f.file.replace(/\\/g, "/").endsWith("src/generated/github-schemas.ts")
    )
    expect(generated).toBeDefined()
    expect(generated!.totals.issues).toBe(0)
    expect(generated!.totals.maxDepth).toBeLessThanOrEqual(4)
    expect(generated!.combinedCost?.instantiations ?? Number.POSITIVE_INFINITY).toBeLessThan(500)
    expect(generated!.checkCost?.instantiations ?? Number.POSITIVE_INFINITY).toBeLessThan(32_000)
  })
})
