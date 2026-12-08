import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { formatRepo, parseRefSpecs, parseSingleRef } from "../../domain/ref.ts"
import { WAYFINDER_LABELS } from "../../domain/wayfinder.ts"
import { GitHubNotFoundError, RefParseError } from "../../errors.ts"
import { renderBatchItems, type DetailLevel } from "../../format/render.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import {
  detailFlag,
  emitOutput,
  parseCommaList,
  readSharedConfig,
  readTextInput
} from "../shared.ts"
import { commentsCommand } from "./comments.ts"

const issueListCommand = Command.make(
  "list",
  {
    state: Flag.Literals("state", ["open", "closed", "all"]).pipe(
      Flag.withDefault("open" as const),
      Flag.withDescription("Filter issues by state.")
    ),
    label: Flag.String("label").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Comma-separated labels (AND filter).")
    ),
    assignee: Flag.String("assignee").pipe(
      Flag.withAlias("a"),
      Flag.optional,
      Flag.withDescription("Filter by assignee login.")
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("L"),
      Flag.withDefault(30),
      Flag.withDescription("Max issues to fetch (up to 100).")
    ),
    detail: detailFlag("index")
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const labels = parseCommaList(config.label)
      const issues = yield* gh.listIssues(repo, {
        state: config.state,
        labels: labels.length > 0 ? labels : undefined,
        assignee: Option.getOrUndefined(config.assignee),
        limit: config.limit,
        includeBodies: config.detail !== "index" || shared.format !== "compact",
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry
      const rendered = renderBatchItems(issues, {
        format: shared.format,
        detail: config.detail as DetailLevel,
        maxChars: shared.maxChars,
        page: shared.page,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withDescription("List issues with native parent/blocker/sub-issue metadata in 1 GraphQL call.")
)

const issueCreateCommand = Command.make(
  "create",
  {
    title: Flag.String("title").pipe(
      Flag.withAlias("t"),
      Flag.withDescription("Issue title.")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("Issue body markdown.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read issue body from file path or '-' for stdin.")
    ),
    label: Flag.String("label").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Comma-separated labels to attach.")
    ),
    ensureLabels: Flag.Boolean("ensure-labels").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Auto-create missing labels before creating the issue.")
    ),
    parent: Flag.String("parent").pipe(
      Flag.optional,
      Flag.withDescription("Parent issue number/ref to attach as a native sub-issue.")
    ),
    blockedBy: Flag.String("blocked-by").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated blocker issue refs/numbers to wire natively.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview creation without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const body = (yield* readTextInput(config.body, config.bodyFile, "body")) ?? ""
      const labelNames = parseCommaList(config.label)
      const parentRaw = Option.getOrUndefined(config.parent)
      const blockedByRaw = parseCommaList(config.blockedBy)

      // Enforce fork/external-repo safety on BOTH dry-run and live writes!
      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      if (config.dryRun) {
        const preview = {
          dryRun: true,
          repo: formatRepo(repo),
          title: config.title,
          labels: labelNames,
          parent: parentRaw ?? null,
          blockedBy: blockedByRaw,
          bodyLength: body.length
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Create issue in ${preview.repo}: "${preview.title}" (labels: ${labelNames.join(", ") || "none"}, parent: ${parentRaw ?? "none"}, blocked-by: ${blockedByRaw.join(", ") || "none"})`
            : JSON.stringify(preview, null, 2),
          shared
        )
        return
      }

      if (config.ensureLabels && labelNames.length > 0) {
        yield* gh.ensureLabels(
          repo,
          labelNames.map((name) => {
            const wf = WAYFINDER_LABELS[name as keyof typeof WAYFINDER_LABELS]
            return {
              name,
              color: wf?.color ?? "EDEDED",
              description: wf?.description ?? ""
            }
          })
        )
      }

      let parentIssueId: string | undefined
      const blockerNumbers: Array<number> = []
      const refsToFetch: Array<number> = []

      if (parentRaw) {
        const p = yield* parseSingleRef(parentRaw)
        refsToFetch.push(p.number)
      }
      if (blockedByRaw.length > 0) {
        const bRefs = yield* parseRefSpecs(blockedByRaw)
        for (const r of bRefs) {
          blockerNumbers.push(r.number)
          refsToFetch.push(r.number)
        }
      }

      const idByNum = new Map<number, string>()
      if (refsToFetch.length > 0) {
        const uniqueNums = [...new Set(refsToFetch)]
        const items = yield* gh.batchGetItems(
          uniqueNums.map((n) => ({ repo, number: n, hintKind: "issue" as const })),
          { includeBodies: false, comments: "none", cacheTtlSeconds: 0 }
        )
        for (const it of items) {
          if (it.kind === "issue") idByNum.set(it.number, it.id)
        }
        if (parentRaw) {
          const p = yield* parseSingleRef(parentRaw)
          parentIssueId = idByNum.get(p.number)
          if (!parentIssueId) {
            return yield* new GitHubNotFoundError({
              resource: `${formatRepo(repo)}#${p.number}`,
              hint: "Verify the parent issue exists."
            })
          }
        }
      }

      const created = yield* gh.createIssue(repo, {
        title: config.title,
        body,
        labelNames,
        parentIssueId
      })

      const edges = blockerNumbers
        .map((n) => idByNum.get(n))
        .filter((id): id is string => Boolean(id))
        .map((blockingIssueId) => ({ issueId: created.id, blockingIssueId }))

      if (edges.length > 0) {
        yield* gh.batchAddBlockedBy(repo, edges)
      }

      const out =
        shared.format === "compact"
          ? `Created #${created.number}: ${created.title}\nurl: ${created.url}${edges.length > 0 ? `\nwired blocked-by edges: ${edges.length}` : ""}`
          : JSON.stringify({ ...created, edgesWired: edges.length }, null, 2)
      yield* emitOutput(out, shared)
    })
).pipe(
  Command.withDescription(
    "Create an issue with native --parent, --blocked-by, --ensure-labels, and fork safety."
  )
)

const issueEditCommand = Command.make(
  "edit",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Issue number, owner/repo#number, or URL.")
    ),
    title: Flag.String("title").pipe(
      Flag.withAlias("t"),
      Flag.optional,
      Flag.withDescription("New issue title.")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("New issue body markdown.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read new issue body from file or '-' for stdin.")
    ),
    addLabel: Flag.String("add-label").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated labels to add.")
    ),
    removeLabel: Flag.String("remove-label").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated labels to remove.")
    ),
    ensureLabels: Flag.Boolean("ensure-labels").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Auto-create missing labels in --add-label.")
    ),
    addAssignee: Flag.String("add-assignee").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated logins to assign (supports @me).")
    ),
    removeAssignee: Flag.String("remove-assignee").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated logins to unassign (supports @me).")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview edits without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const repo = resolved!.repo

      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      const title = Option.getOrUndefined(config.title)
      const body = yield* readTextInput(config.body, config.bodyFile, "body")
      const addLabelsList = parseCommaList(config.addLabel)
      const removeLabelsList = parseCommaList(config.removeLabel)
      const addAssigneesList = parseCommaList(config.addAssignee)
      const removeAssigneesList = parseCommaList(config.removeAssignee)

      if (
        title === undefined &&
        body === undefined &&
        addLabelsList.length === 0 &&
        removeLabelsList.length === 0 &&
        addAssigneesList.length === 0 &&
        removeAssigneesList.length === 0
      ) {
        return yield* new RefParseError({
          input: config.ref,
          message: "No edits specified.",
          hint: "Pass at least one of --title, --body/--body-file, --add-label, --remove-label, --add-assignee, --remove-assignee."
        })
      }

      if (config.dryRun) {
        const summary = {
          dryRun: true,
          repo: formatRepo(repo),
          issue: resolved!.number,
          title: title ?? null,
          bodyChars: body !== undefined ? body.length : null,
          addLabels: addLabelsList,
          removeLabels: removeLabelsList,
          addAssignees: addAssigneesList,
          removeAssignees: removeAssigneesList
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Edit ${formatRepo(repo)}#${resolved!.number}: title=${title ? "update" : "-"}, body=${body !== undefined ? `${body.length}c` : "-"}, labels+=[${addLabelsList.join(",")}], labels-=[${removeLabelsList.join(",")}], assign+=[${addAssigneesList.join(",")}], assign-=[${removeAssigneesList.join(",")}]`
            : JSON.stringify(summary, null, 2),
          shared
        )
        return
      }

      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind !== "issue") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(repo)}#${resolved!.number}`,
          hint: "Verify the issue exists (use `bgh pr edit` for pull requests)."
        })
      }

      if (title !== undefined || body !== undefined) {
        yield* gh.updateIssue(repo, item.id, { title, body })
      }

      if (addLabelsList.length > 0 || removeLabelsList.length > 0) {
        let labelMap: Readonly<Record<string, string>>
        if (config.ensureLabels && addLabelsList.length > 0) {
          labelMap = yield* gh.ensureLabels(
            repo,
            addLabelsList.map((name) => {
              const wf = WAYFINDER_LABELS[name as keyof typeof WAYFINDER_LABELS]
              return { name, color: wf?.color ?? "EDEDED", description: wf?.description ?? "" }
            })
          )
        } else {
          labelMap = (yield* gh.getRepoMeta(repo, 0)).labels
        }

        const addIds = addLabelsList
          .map((l) => labelMap[l.toLowerCase()])
          .filter((id): id is string => Boolean(id))
        const removeIds = removeLabelsList
          .map((l) => labelMap[l.toLowerCase()])
          .filter((id): id is string => Boolean(id))

        if (addIds.length > 0) yield* gh.addLabels(repo, item.id, addIds)
        if (removeIds.length > 0) yield* gh.removeLabels(repo, item.id, removeIds)
      }

      if (addAssigneesList.length > 0 || removeAssigneesList.length > 0) {
        const userIds = yield* gh.resolveUserIds([...addAssigneesList, ...removeAssigneesList])
        const addIds = addAssigneesList
          .map((u) => userIds[u.replace(/^@/, "").toLowerCase()])
          .filter((id): id is string => Boolean(id))
        const removeIds = removeAssigneesList
          .map((u) => userIds[u.replace(/^@/, "").toLowerCase()])
          .filter((id): id is string => Boolean(id))
        if (addIds.length > 0) yield* gh.addAssignees(repo, item.id, addIds)
        if (removeIds.length > 0) yield* gh.removeAssignees(repo, item.id, removeIds)
      }

      yield* emitOutput(
        shared.format === "compact"
          ? `Updated issue #${item.number}: ${item.url}`
          : JSON.stringify({ updated: true, number: item.number, url: item.url }, null, 2),
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Edit an issue's title, body, labels (--add-label/--remove-label), or assignees with fork safety."
  )
)

const issueCommentCommand = Command.make(
  "comment",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Issue or PR number, owner/repo#number, or URL.")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("Comment body markdown.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read comment body from file or '-' for stdin.")
    ),
    marker: Flag.String("marker").pipe(
      Flag.optional,
      Flag.withDescription("HTML/text marker tag (e.g. '<!-- for-agents -->') for idempotent comment updates.")
    ),
    upsert: Flag.Boolean("upsert").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Update the latest existing comment containing --marker in place instead of creating a new comment.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview without posting.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const body = yield* readTextInput(config.body, config.bodyFile, "body")
      const marker = Option.getOrUndefined(config.marker)

      if (!body || body.trim().length === 0) {
        return yield* new RefParseError({
          input: "body",
          message: "Comment body is required.",
          hint: "Pass --body '...' or --body-file path.md (or '-')."
        })
      }
      if (config.upsert && !marker) {
        return yield* new RefParseError({
          input: "upsert",
          message: "--upsert requires --marker '<tag>'.",
          hint: "Pass e.g. --marker '<!-- for-agents -->' --upsert."
        })
      }

      // Always enforce fork/external-repo safety BEFORE --dry-run!
      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: resolved!.repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      if (config.dryRun) {
        const modeStr = config.upsert ? `Upsert (marker: ${marker})` : "Post"
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] ${modeStr} comment (${body.length} chars) on ${formatRepo(resolved!.repo)}#${resolved!.number}`
            : JSON.stringify(
                {
                  dryRun: true,
                  repo: formatRepo(resolved!.repo),
                  number: resolved!.number,
                  upsert: config.upsert,
                  marker: marker ?? null,
                  bodyLength: body.length
                },
                null,
                2
              ),
          shared
        )
        return
      }

      if (config.upsert && marker) {
        const res = yield* gh.upsertCommentByMarker(resolved!.repo, resolved!.number, marker, body)
        yield* emitOutput(
          shared.format === "compact"
            ? `${res.updated ? "Updated existing" : "Created"} comment on #${resolved!.number}: ${res.url} (id: ${res.id})`
            : JSON.stringify(res, null, 2),
          shared
        )
        return
      }

      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind === "not_found") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(resolved!.repo)}#${resolved!.number}`,
          hint: "Verify the issue/PR number exists."
        })
      }

      const finalBody = marker && !body.includes(marker) ? `${marker}\n${body}` : body
      const posted = yield* gh.addComment(resolved!.repo, item.id, finalBody)
      yield* emitOutput(
        shared.format === "compact"
          ? `Commented on #${item.number}: ${posted.url} (id: ${posted.id})`
          : JSON.stringify(posted, null, 2),
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Post or idempotently --upsert (--marker) a comment on an issue or PR with fork safety."
  )
)

const issueCommentEditCommand = Command.make(
  "comment-edit",
  {
    commentId: Argument.String("comment-id").pipe(
      Argument.withDescription("GraphQL node ID of the comment (e.g. IC_kwDO...).")
    ),
    body: Flag.String("body").pipe(
      Flag.withAlias("b"),
      Flag.optional,
      Flag.withDescription("Updated comment body markdown.")
    ),
    bodyFile: Flag.String("body-file").pipe(
      Flag.optional,
      Flag.withDescription("Read updated comment body from file or '-' for stdin.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview without updating.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const body = yield* readTextInput(config.body, config.bodyFile, "body")
      if (!body || body.trim().length === 0) {
        return yield* new RefParseError({
          input: "body",
          message: "Comment body is required.",
          hint: "Pass --body '...' or --body-file path.md (or '-')."
        })
      }

      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      if (config.dryRun) {
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Update comment ${config.commentId} (${body.length} chars) on ${formatRepo(repo)}`
            : JSON.stringify({ dryRun: true, commentId: config.commentId, bodyLength: body.length }, null, 2),
          shared
        )
        return
      }

      const updated = yield* gh.updateIssueComment(repo, config.commentId, body)
      yield* emitOutput(
        shared.format === "compact"
          ? `Updated comment ${updated.id}: ${updated.url}`
          : JSON.stringify(updated, null, 2),
        shared
      )
    })
).pipe(Command.withDescription("Edit an existing issue/PR comment by its GraphQL node ID."))

const issueCloseCommand = Command.make(
  "close",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Issue number, owner/repo#number, or URL.")
    ),
    comment: Flag.String("comment").pipe(
      Flag.withAlias("c"),
      Flag.optional,
      Flag.withDescription("Comment posted BEFORE closing (never silently dropped even if already closed).")
    ),
    commentFile: Flag.String("comment-file").pipe(
      Flag.optional,
      Flag.withDescription("Read close comment from file or '-' for stdin.")
    ),
    reason: Flag.Literals("reason", ["completed", "not_planned"]).pipe(
      Flag.withDefault("completed" as const),
      Flag.withDescription("Close state reason: completed or not_planned.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const comment = yield* readTextInput(config.comment, config.commentFile, "comment")

      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: resolved!.repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind !== "issue") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(resolved!.repo)}#${resolved!.number}`,
          hint: "Verify the issue exists."
        })
      }

      if (config.dryRun) {
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Close #${item.number} (${item.state}) reason=${config.reason} comment=${comment ? `${comment.length} chars` : "none"}`
            : JSON.stringify(
                { dryRun: true, number: item.number, state: item.state, reason: config.reason, commentLength: comment?.length ?? 0 },
                null,
                2
              ),
          shared
        )
        return
      }

      const res = yield* gh.closeIssueSafely(
        resolved!.repo,
        { id: item.id, state: item.state },
        {
          comment,
          stateReason: config.reason === "not_planned" ? "NOT_PLANNED" : "COMPLETED"
        }
      )

      yield* emitOutput(
        shared.format === "compact"
          ? `Issue #${item.number}: commented=${res.commented}, closed_now=${res.closedNow}${res.commentUrl ? `\ncomment: ${res.commentUrl}` : ""}`
          : JSON.stringify({ number: item.number, ...res }, null, 2),
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Safely close an issue: always posts comment first so already-closed issues never drop comments."
  )
)

const issueReopenCommand = Command.make(
  "reopen",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Issue number, owner/repo#number, or URL.")
    ),
    comment: Flag.String("comment").pipe(
      Flag.withAlias("c"),
      Flag.optional,
      Flag.withDescription("Optional comment to post when reopening.")
    ),
    commentFile: Flag.String("comment-file").pipe(
      Flag.optional,
      Flag.withDescription("Read reopen comment from file or '-' for stdin.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const comment = yield* readTextInput(config.comment, config.commentFile, "comment")

      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: resolved!.repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      const [item] = yield* gh.batchGetItems([resolved!], {
        includeBodies: false,
        comments: "none",
        cacheTtlSeconds: 0
      })
      if (!item || item.kind !== "issue") {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(resolved!.repo)}#${resolved!.number}`,
          hint: "Verify the issue exists."
        })
      }

      if (config.dryRun) {
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Reopen #${item.number} (currently ${item.state}) comment=${comment ? `${comment.length} chars` : "none"}`
            : JSON.stringify({ dryRun: true, number: item.number, state: item.state }, null, 2),
          shared
        )
        return
      }

      const res = yield* gh.reopenIssue(resolved!.repo, item.id, comment)
      yield* emitOutput(
        shared.format === "compact"
          ? `Reopened issue #${item.number}: commented=${res.commented}${res.commentUrl ? `\ncomment: ${res.commentUrl}` : ""}`
          : JSON.stringify({ number: item.number, reopened: true, ...res }, null, 2),
        shared
      )
    })
).pipe(Command.withDescription("Reopen a closed issue with optional comment and fork safety."))

const issueLinkCommand = Command.make(
  "link",
  {
    ref: Argument.String("child-ref").pipe(
      Argument.withDescription("Target issue number, owner/repo#number, or URL.")
    ),
    parent: Flag.String("parent").pipe(
      Flag.optional,
      Flag.withDescription("Attach target issue as a native sub-issue of this parent.")
    ),
    unlinkParent: Flag.String("unlink-parent").pipe(
      Flag.optional,
      Flag.withDescription("Remove target issue as a sub-issue of this parent.")
    ),
    blockedBy: Flag.String("blocked-by").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated blocker issue numbers/refs to add natively.")
    ),
    unblock: Flag.String("unblock").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated blocker issue numbers/refs to remove.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate (including fork safety) and preview dependency mutations without applying.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsedChild = yield* parseSingleRef(config.ref)
      const [childRef] = yield* resolver.resolveRefs([parsedChild], shared.repo)
      const repo = childRef!.repo

      const parentRaw = Option.getOrUndefined(config.parent)
      const unlinkParentRaw = Option.getOrUndefined(config.unlinkParent)
      const addBlockersRaw = parseCommaList(config.blockedBy)
      const removeBlockersRaw = parseCommaList(config.unblock)

      const allNums = new Set<number>([childRef!.number])
      const parentNum = parentRaw ? (yield* parseSingleRef(parentRaw)).number : undefined
      const unlinkParentNum = unlinkParentRaw
        ? (yield* parseSingleRef(unlinkParentRaw)).number
        : undefined
      const addBlockerNums =
        addBlockersRaw.length > 0
          ? (yield* parseRefSpecs(addBlockersRaw)).map((r) => r.number)
          : []
      const removeBlockerNums =
        removeBlockersRaw.length > 0
          ? (yield* parseRefSpecs(removeBlockersRaw)).map((r) => r.number)
          : []

      if (parentNum) allNums.add(parentNum)
      if (unlinkParentNum) allNums.add(unlinkParentNum)
      for (const n of addBlockerNums) allNums.add(n)
      for (const n of removeBlockerNums) allNums.add(n)

      // Enforce fork safety BEFORE --dry-run!
      const viewer = yield* gh.getViewer
      yield* resolver.assertWriteSafe({
        target: repo,
        viewerLogin: viewer.login,
        allowExternal: shared.allowExternal
      })

      if (config.dryRun) {
        const preview = {
          dryRun: true,
          repo: formatRepo(repo),
          issue: childRef!.number,
          addParent: parentNum ?? null,
          removeParent: unlinkParentNum ?? null,
          addBlockedBy: addBlockerNums,
          removeBlockedBy: removeBlockerNums
        }
        yield* emitOutput(
          shared.format === "compact"
            ? `[DRY-RUN] Link ${formatRepo(repo)}#${childRef!.number}: parent+=${parentNum ? `#${parentNum}` : "-"}, parent-=${unlinkParentNum ? `#${unlinkParentNum}` : "-"}, blocked-by+=[${addBlockerNums.map((n) => `#${n}`).join(",")}], blocked-by-=[${removeBlockerNums.map((n) => `#${n}`).join(",")}]`
            : JSON.stringify(preview, null, 2),
          shared
        )
        return
      }

      const items = yield* gh.batchGetItems(
        [...allNums].map((n) => ({ repo, number: n, hintKind: "issue" as const })),
        { includeBodies: false, comments: "none", cacheTtlSeconds: 0 }
      )
      const idByNum = new Map<number, string>()
      for (const it of items) {
        if (it.kind === "issue") idByNum.set(it.number, it.id)
      }

      const childId = idByNum.get(childRef!.number)
      if (!childId) {
        return yield* new GitHubNotFoundError({
          resource: `${formatRepo(repo)}#${childRef!.number}`,
          hint: "Verify the target issue exists."
        })
      }

      if (parentNum) {
        const pid = idByNum.get(parentNum)
        if (!pid) {
          return yield* new GitHubNotFoundError({
            resource: `${formatRepo(repo)}#${parentNum}`,
            hint: "Parent issue not found."
          })
        }
        yield* gh.addSubIssue(repo, pid, childId)
      }
      if (unlinkParentNum) {
        const pid = idByNum.get(unlinkParentNum)
        if (pid) yield* gh.removeSubIssue(repo, pid, childId)
      }

      const addEdges = addBlockerNums
        .map((n) => idByNum.get(n))
        .filter((id): id is string => Boolean(id))
        .map((blockingIssueId) => ({ issueId: childId, blockingIssueId }))
      if (addEdges.length > 0) {
        yield* gh.batchAddBlockedBy(repo, addEdges)
      }

      for (const n of removeBlockerNums) {
        const bid = idByNum.get(n)
        if (bid) yield* gh.removeBlockedBy(repo, childId, bid)
      }

      yield* emitOutput(
        shared.format === "compact"
          ? `Updated links for #${childRef!.number}: parent+=${parentNum ? `#${parentNum}` : "-"}, parent-=${unlinkParentNum ? `#${unlinkParentNum}` : "-"}, blocked-by+=[${addBlockerNums.map((n) => `#${n}`).join(",")}], blocked-by-=[${removeBlockerNums.map((n) => `#${n}`).join(",")}]`
          : JSON.stringify(
              {
                issue: childRef!.number,
                parentAdded: parentNum ?? null,
                parentRemoved: unlinkParentNum ?? null,
                blockedByAdded: addBlockerNums,
                blockedByRemoved: removeBlockerNums
              },
              null,
              2
            ),
        shared
      )
    })
).pipe(
  Command.withDescription(
    "Wire or remove native sub-issue and blocked_by relationships using plain issue numbers (no database IDs)."
  )
)

export const issueCommand = Command.make("issue").pipe(
  Command.withDescription(
    "Agent-first issue operations (list, create, edit, comment, comments, comment-edit, close, reopen, link)."
  ),
  Command.withSubcommands([
    issueListCommand,
    issueCreateCommand,
    issueEditCommand,
    issueCommentCommand,
    commentsCommand,
    issueCommentEditCommand,
    issueCloseCommand,
    issueReopenCommand,
    issueLinkCommand
  ])
)
