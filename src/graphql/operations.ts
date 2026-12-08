/**
 * Canonical GraphQL fragments, operations, and batch query builders for bgh.
 *
 * Pure string definitions with zero runtime dependencies.
 * Validated against `schema/github.docs.graphql` in tests and consumed by
 * `scripts/codegen-effect-schema.ts` to emit operation-scoped Effect v4 Schemas.
 */

export const GITHUB_FRAGMENTS = /* GraphQL */ `
  fragment RateLimitFields on RateLimit {
    remaining
    cost
    resetAt
  }

  fragment PageInfoFields on PageInfo {
    hasNextPage
    endCursor
  }

  fragment CommentNodeFields on IssueComment {
    id
    author {
      login
    }
    body
    createdAt
    updatedAt
    url
  }

  fragment LinkedIssueFields on Issue {
    number
    title
    state
    url
    repository {
      nameWithOwner
    }
  }

  fragment CheckRunLiteFields on CheckRun {
    __typename
    name
    status
    conclusion
    detailsUrl
  }

  fragment CheckRunDetailedFields on CheckRun {
    __typename
    name
    status
    conclusion
    detailsUrl
    startedAt
    completedAt
    checkSuite {
      workflowRun {
        event
        runNumber
        workflow {
          name
        }
      }
    }
  }

  fragment StatusContextFields on StatusContext {
    __typename
    context
    state
    description
    targetUrl
  }

  fragment StatusCheckRollupSummaryFields on StatusCheckRollup {
    state
    contexts {
      totalCount
      checkRunCountsByState {
        state
        count
      }
      statusContextCountsByState {
        state
        count
      }
    }
  }

  fragment ReviewThreadFields on PullRequestReviewThread {
    id
    isResolved
    isOutdated
    path
    line
    originalLine
    comments(first: 10) {
      nodes {
        author {
          login
        }
        body
        createdAt
        url
      }
    }
  }

  fragment IssueCoreFields on Issue {
    id
    databaseId
    number
    title
    state
    stateReason
    url
    author {
      login
    }
    body @include(if: $includeBody)
    labels(first: 20) {
      nodes {
        name
      }
    }
    assignees(first: 10) {
      nodes {
        login
      }
    }
    createdAt
    updatedAt
    closedAt
    comments(last: 100) @include(if: $includeComments) {
      totalCount
      nodes {
        ...CommentNodeFields
      }
    }
    parent {
      number
      title
      state
      url
    }
    subIssuesSummary {
      total
      completed
      percentCompleted
    }
    blockedBy(first: 25) {
      nodes {
        ...LinkedIssueFields
      }
    }
    blocking(first: 25) {
      nodes {
        ...LinkedIssueFields
      }
    }
  }

  fragment PRListBaseFields on PullRequest {
    id
    databaseId
    number
    title
    isDraft
    url
    author {
      login
    }
    body @include(if: $includeBody)
    labels(first: 20) {
      nodes {
        name
      }
    }
    assignees(first: 10) {
      nodes {
        login
      }
    }
    headRefName
    baseRefName
    mergeable
    mergeStateStatus
    reviewDecision
    additions
    deletions
    changedFiles
    createdAt
    updatedAt
    mergedAt
    comments {
      totalCount
    }
    reviews {
      totalCount
    }
    reviewThreads(first: 20) {
      totalCount
      nodes {
        isResolved
      }
    }
    reviewRequests(first: 10) {
      totalCount
      nodes {
        requestedReviewer {
          __typename
          ... on User {
            login
          }
          ... on Team {
            name
          }
        }
      }
    }
    commits(last: 1) {
      nodes {
        commit {
          oid
          statusCheckRollup {
            ...StatusCheckRollupSummaryFields
          }
        }
      }
    }
  }

  fragment PRListFields on PullRequest {
    ...PRListBaseFields
    state
  }

  fragment PRCoreBaseFields on PullRequest {
    id
    databaseId
    number
    title
    isDraft
    url
    author {
      login
    }
    body @include(if: $includeBody)
    labels(first: 20) {
      nodes {
        name
      }
    }
    assignees(first: 10) {
      nodes {
        login
      }
    }
    headRefName
    baseRefName
    mergeable
    mergeStateStatus
    reviewDecision
    additions
    deletions
    changedFiles
    createdAt
    updatedAt
    mergedAt
    comments(last: 100) @include(if: $includeComments) {
      totalCount
      nodes {
        ...CommentNodeFields
      }
    }
    reviews(last: 20) {
      totalCount
      nodes {
        author {
          login
        }
        state
        body
        submittedAt
      }
    }
    reviewRequests(first: 10) {
      totalCount
      nodes {
        requestedReviewer {
          __typename
          ... on User {
            login
          }
          ... on Team {
            name
          }
        }
      }
    }
    reviewThreads(first: 50) {
      totalCount
      nodes {
        ...ReviewThreadFields
      }
    }
    closingIssuesReferences(first: 15) {
      nodes {
        ...LinkedIssueFields
      }
    }
    commits(last: 1) {
      nodes {
        commit {
          oid
          statusCheckRollup {
            state
            contexts(first: 100) {
              totalCount
              checkRunCountsByState {
                state
                count
              }
              statusContextCountsByState {
                state
                count
              }
              pageInfo {
                ...PageInfoFields
              }
              nodes {
                __typename
                ...CheckRunLiteFields
                ...StatusContextFields
              }
            }
          }
        }
      }
    }
  }

  fragment PRCoreFields on PullRequest {
    ...PRCoreBaseFields
    state
  }

  fragment PRFileNodeFields on PullRequestChangedFile {
    path
    additions
    deletions
    changeType
  }

  fragment PRCommitNodeFields on Commit {
    oid
    abbreviatedOid
    message
    authoredDate
    committedDate
    author {
      name
      user {
        login
      }
    }
    statusCheckRollup {
      state
    }
  }
`

export const GITHUB_OPERATIONS = {
  GetViewer: /* GraphQL */ `
    query GetViewer {
      viewer {
        id
        login
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetRepoMeta: /* GraphQL */ `
    query GetRepoMeta($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        id
        nameWithOwner
        defaultBranchRef {
          name
        }
        labels(first: 100) {
          nodes {
            id
            name
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  LoadMapTree: /* GraphQL */ `
    query LoadMapTree(
      $owner: String!
      $name: String!
      $num: Int!
      $includeBody: Boolean!
      $includeComments: Boolean!
    ) {
      repository(owner: $owner, name: $name) {
        issue(number: $num) {
          ...IssueCoreFields
          subIssues(first: 50) {
            pageInfo {
              ...PageInfoFields
            }
            nodes {
              ...IssueCoreFields
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  FetchSubIssuesPage: /* GraphQL */ `
    query FetchSubIssuesPage(
      $owner: String!
      $name: String!
      $num: Int!
      $after: String!
      $includeBody: Boolean!
      $includeComments: Boolean!
    ) {
      repository(owner: $owner, name: $name) {
        issue(number: $num) {
          subIssues(first: 50, after: $after) {
            pageInfo {
              ...PageInfoFields
            }
            nodes {
              ...IssueCoreFields
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  ListIssues: /* GraphQL */ `
    query ListIssues(
      $owner: String!
      $name: String!
      $first: Int!
      $states: [IssueState!]
      $labels: [String!]
      $filterBy: IssueFilters
      $includeBody: Boolean!
      $includeComments: Boolean!
    ) {
      repository(owner: $owner, name: $name) {
        issues(
          first: $first
          states: $states
          labels: $labels
          filterBy: $filterBy
          orderBy: { field: UPDATED_AT, direction: DESC }
        ) {
          nodes {
            ...IssueCoreFields
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  ListPullRequests: /* GraphQL */ `
    query ListPullRequests(
      $owner: String!
      $name: String!
      $first: Int!
      $after: String
      $states: [PullRequestState!]
      $baseRefName: String
      $headRefName: String
      $labels: [String!]
      $includeBody: Boolean!
    ) {
      repository(owner: $owner, name: $name) {
        pullRequests(
          first: $first
          after: $after
          states: $states
          baseRefName: $baseRefName
          headRefName: $headRefName
          labels: $labels
          orderBy: { field: UPDATED_AT, direction: DESC }
        ) {
          totalCount
          pageInfo {
            ...PageInfoFields
          }
          nodes {
            ...PRListFields
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetItem: /* GraphQL */ `
    query GetItem(
      $owner: String!
      $name: String!
      $num: Int!
      $includeBody: Boolean!
      $includeComments: Boolean!
    ) {
      repository(owner: $owner, name: $name) {
        issueOrPullRequest(number: $num) {
          __typename
          ... on Issue {
            ...IssueCoreFields
          }
          ... on PullRequest {
            ...PRCoreBaseFields
            prState: state
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  SearchItems: /* GraphQL */ `
    query SearchItems(
      $q: String!
      $first: Int!
      $after: String
      $includeBody: Boolean!
      $includeComments: Boolean!
    ) {
      search(query: $q, type: ISSUE, first: $first, after: $after) {
        issueCount
        pageInfo {
          ...PageInfoFields
        }
        nodes {
          __typename
          ... on Issue {
            repository {
              owner {
                login
              }
              name
            }
            ...IssueCoreFields
          }
          ... on PullRequest {
            repository {
              owner {
                login
              }
              name
            }
            ...PRListBaseFields
            prState: state
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetComments: /* GraphQL */ `
    query GetComments($owner: String!, $name: String!, $num: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        issueOrPullRequest(number: $num) {
          __typename
          ... on Issue {
            title
            url
            comments(first: 100, after: $after) {
              totalCount
              pageInfo {
                ...PageInfoFields
              }
              nodes {
                ...CommentNodeFields
              }
            }
          }
          ... on PullRequest {
            title
            url
            comments(first: 100, after: $after) {
              totalCount
              pageInfo {
                ...PageInfoFields
              }
              nodes {
                ...CommentNodeFields
              }
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetPRChecks: /* GraphQL */ `
    query GetPRChecks($owner: String!, $name: String!, $num: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $num) {
          number
          title
          url
          commits(last: 1) {
            nodes {
              commit {
                oid
                statusCheckRollup {
                  state
                  contexts(first: 100, after: $after) {
                    totalCount
                    checkRunCountsByState {
                      state
                      count
                    }
                    statusContextCountsByState {
                      state
                      count
                    }
                    pageInfo {
                      ...PageInfoFields
                    }
                    nodes {
                      __typename
                      ...CheckRunDetailedFields
                      ...StatusContextFields
                    }
                  }
                }
              }
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetBranchChecks: /* GraphQL */ `
    query GetBranchChecks($owner: String!, $name: String!, $ref: String!, $after: String) {
      repository(owner: $owner, name: $name) {
        ref(qualifiedName: $ref) {
          target {
            __typename
            ... on Commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 100, after: $after) {
                  totalCount
                  checkRunCountsByState {
                    state
                    count
                  }
                  statusContextCountsByState {
                    state
                    count
                  }
                  pageInfo {
                    ...PageInfoFields
                  }
                  nodes {
                    __typename
                    ...CheckRunDetailedFields
                    ...StatusContextFields
                  }
                }
              }
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetPRFiles: /* GraphQL */ `
    query GetPRFiles($owner: String!, $name: String!, $num: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $num) {
          title
          files(first: 100, after: $after) {
            totalCount
            pageInfo {
              ...PageInfoFields
            }
            nodes {
              ...PRFileNodeFields
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  GetPRCommits: /* GraphQL */ `
    query GetPRCommits($owner: String!, $name: String!, $num: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $num) {
          title
          commits(first: 100, after: $after) {
            totalCount
            pageInfo {
              ...PageInfoFields
            }
            nodes {
              commit {
                ...PRCommitNodeFields
              }
            }
          }
        }
      }
      rateLimit {
        ...RateLimitFields
      }
    }
  `,

  CreateLabel: /* GraphQL */ `
    mutation CreateLabel($input: CreateLabelInput!) {
      createLabel(input: $input) {
        label {
          id
          name
        }
      }
    }
  `,

  CreateIssue: /* GraphQL */ `
    mutation CreateIssue($input: CreateIssueInput!) {
      createIssue(input: $input) {
        issue {
          id
          number
          title
          url
        }
      }
    }
  `,

  UpdateIssue: /* GraphQL */ `
    mutation UpdateIssue($input: UpdateIssueInput!) {
      updateIssue(input: $input) {
        issue {
          id
        }
      }
    }
  `,

  AddComment: /* GraphQL */ `
    mutation AddComment($input: AddCommentInput!) {
      addComment(input: $input) {
        commentEdge {
          node {
            id
            url
          }
        }
      }
    }
  `,

  UpdateIssueComment: /* GraphQL */ `
    mutation UpdateIssueComment($input: UpdateIssueCommentInput!) {
      updateIssueComment(input: $input) {
        issueComment {
          id
          url
        }
      }
    }
  `,

  CloseIssue: /* GraphQL */ `
    mutation CloseIssue($input: CloseIssueInput!) {
      closeIssue(input: $input) {
        issue {
          id
          state
        }
      }
    }
  `,

  ReopenIssue: /* GraphQL */ `
    mutation ReopenIssue($input: ReopenIssueInput!) {
      reopenIssue(input: $input) {
        issue {
          id
          state
        }
      }
    }
  `,

  AddAssignees: /* GraphQL */ `
    mutation AddAssignees($input: AddAssigneesToAssignableInput!) {
      addAssigneesToAssignable(input: $input) {
        assignable {
          __typename
          ... on Issue {
            assignees(first: 20) {
              nodes {
                login
              }
            }
          }
          ... on PullRequest {
            assignees(first: 20) {
              nodes {
                login
              }
            }
          }
        }
      }
    }
  `,

  RemoveAssignees: /* GraphQL */ `
    mutation RemoveAssignees($input: RemoveAssigneesFromAssignableInput!) {
      removeAssigneesFromAssignable(input: $input) {
        clientMutationId
      }
    }
  `,

  AddSubIssue: /* GraphQL */ `
    mutation AddSubIssue($input: AddSubIssueInput!) {
      addSubIssue(input: $input) {
        issue {
          id
        }
        subIssue {
          id
        }
      }
    }
  `,

  RemoveSubIssue: /* GraphQL */ `
    mutation RemoveSubIssue($input: RemoveSubIssueInput!) {
      removeSubIssue(input: $input) {
        issue {
          id
        }
      }
    }
  `,

  AddBlockedBy: /* GraphQL */ `
    mutation AddBlockedBy($input: AddBlockedByInput!) {
      addBlockedBy(input: $input) {
        issue {
          id
        }
      }
    }
  `,

  RemoveBlockedBy: /* GraphQL */ `
    mutation RemoveBlockedBy($input: RemoveBlockedByInput!) {
      removeBlockedBy(input: $input) {
        issue {
          id
        }
      }
    }
  `,

  AddLabels: /* GraphQL */ `
    mutation AddLabels($input: AddLabelsToLabelableInput!) {
      addLabelsToLabelable(input: $input) {
        clientMutationId
      }
    }
  `,

  RemoveLabels: /* GraphQL */ `
    mutation RemoveLabels($input: RemoveLabelsFromLabelableInput!) {
      removeLabelsFromLabelable(input: $input) {
        clientMutationId
      }
    }
  `,

  CreatePullRequest: /* GraphQL */ `
    mutation CreatePullRequest($input: CreatePullRequestInput!) {
      createPullRequest(input: $input) {
        pullRequest {
          id
          number
          title
          url
          isDraft
        }
      }
    }
  `,

  UpdatePullRequest: /* GraphQL */ `
    mutation UpdatePullRequest($input: UpdatePullRequestInput!) {
      updatePullRequest(input: $input) {
        pullRequest {
          id
        }
      }
    }
  `,

  ConvertPullRequestToDraft: /* GraphQL */ `
    mutation ConvertPullRequestToDraft($input: ConvertPullRequestToDraftInput!) {
      convertPullRequestToDraft(input: $input) {
        pullRequest {
          id
          isDraft
        }
      }
    }
  `,

  MarkPullRequestReadyForReview: /* GraphQL */ `
    mutation MarkPullRequestReadyForReview($input: MarkPullRequestReadyForReviewInput!) {
      markPullRequestReadyForReview(input: $input) {
        pullRequest {
          id
          isDraft
        }
      }
    }
  `,

  AddPullRequestReview: /* GraphQL */ `
    mutation AddPullRequestReview($input: AddPullRequestReviewInput!) {
      addPullRequestReview(input: $input) {
        pullRequestReview {
          id
          state
          url
        }
      }
    }
  `,

  ResolveReviewThread: /* GraphQL */ `
    mutation ResolveReviewThread($input: ResolveReviewThreadInput!) {
      resolveReviewThread(input: $input) {
        thread {
          id
          isResolved
        }
      }
    }
  `,

  UnresolveReviewThread: /* GraphQL */ `
    mutation UnresolveReviewThread($input: UnresolveReviewThreadInput!) {
      unresolveReviewThread(input: $input) {
        thread {
          id
          isResolved
        }
      }
    }
  `
} as const

export type GitHubOperationName = keyof typeof GITHUB_OPERATIONS

/**
 * Input types referenced by bgh's mutations that should also receive
 * Effect v4 Schema encoders/validators.
 */
export const GITHUB_MUTATION_INPUT_TYPES = [
  "CreateLabelInput",
  "CreateIssueInput",
  "UpdateIssueInput",
  "AddCommentInput",
  "UpdateIssueCommentInput",
  "CloseIssueInput",
  "ReopenIssueInput",
  "AddAssigneesToAssignableInput",
  "RemoveAssigneesFromAssignableInput",
  "AddSubIssueInput",
  "RemoveSubIssueInput",
  "AddBlockedByInput",
  "RemoveBlockedByInput",
  "AddLabelsToLabelableInput",
  "RemoveLabelsFromLabelableInput",
  "CreatePullRequestInput",
  "UpdatePullRequestInput",
  "ConvertPullRequestToDraftInput",
  "MarkPullRequestReadyForReviewInput",
  "AddPullRequestReviewInput",
  "ResolveReviewThreadInput",
  "UnresolveReviewThreadInput"
] as const
