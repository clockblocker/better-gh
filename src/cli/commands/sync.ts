import { Effect, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import * as fs from "node:fs"
import { createUnifiedDiff, normalizeMarkdownForCompare } from "../../domain/markdown.ts"
import { formatRepo, type RepoId } from "../../domain/ref.ts"
import {
  GitHubNotFoundError,
  RefParseError,
  SyncConflictError
} from "../../errors.ts"
import { GitHubClient, type SyncTargetSpec, type SyncTargetState } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { emitOutput, readSharedConfig } from "../shared.ts"

export const SyncCommentPlanSchema = Schema.Struct({
  label: Schema.optional(Schema.String),
  marker: Schema.optional(Schema.String),
  commentId: Schema.optional(Schema.String),
  strictMarker: Schema.optional(Schema.Boolean),
  body: Schema.String
})

export const SyncItemPlanSchema = Schema.Struct({
  repo: Schema.optional(Schema.String),
  number: Schema.Number,
  kind: Schema.optional(Schema.Literals(["pr", "pull_request", "issue"])),
  body: Schema.optional(Schema.String),
  comments: Schema.optional(Schema.Array(SyncCommentPlanSchema))
})

export const SyncPlanSchema = Schema.Struct({
  repo: Schema.optional(Schema.String),
  items: Schema.Array(SyncItemPlanSchema)
})

export type SyncCommentPlan = typeof SyncCommentPlanSchema.Type
export type SyncItemPlan = typeof SyncItemPlanSchema.Type
export type SyncPlan = typeof SyncPlanSchema.Type

export interface SyncResultEntry {
  readonly repo: string
  readonly number: number
  readonly target: string
  readonly id: string
  readonly url: string
  readonly action: "unchanged" | "updated" | "created" | "drifted"
  readonly diff?: string
}

export interface SyncExecutionResult {
  readonly dryRun: boolean
  readonly check: boolean
  readonly hasDrift: boolean
  readonly results: ReadonlyArray<SyncResultEntry>
}

type PlannedOp =
  | {
      readonly kind: "unchanged"
      readonly repo: RepoId
      readonly repoSlug: string
      readonly number: number
      readonly target: string
      readonly id: string
      readonly url: string
    }
  | {
      readonly kind: "update_body"
      readonly itemKind: "issue" | "pull_request"
      readonly repo: RepoId
      readonly repoSlug: string
      readonly number: number
      readonly target: "body"
      readonly id: string
      readonly url: string
      readonly desiredBody: string
      readonly diff: string
    }
  | {
      readonly kind: "update_comment"
      readonly repo: RepoId
      readonly repoSlug: string
      readonly number: number
      readonly target: string
      readonly id: string
      readonly url: string
      readonly desiredBody: string
      readonly diff: string
    }
  | {
      readonly kind: "create_comment"
      readonly repo: RepoId
      readonly repoSlug: string
      readonly number: number
      readonly target: string
      readonly subjectId: string
      readonly itemUrl: string
      readonly desiredBody: string
      readonly diff: string
    }

export const executeSyncPlan = (
  plan: SyncPlan,
  options: {
    readonly cliRepo?: string
    readonly dryRun: boolean
    readonly check: boolean
    readonly allowExternal: boolean
  }
) =>
  Effect.gen(function* () {
    const resolver = yield* RepoResolver
    const gh = yield* GitHubClient

    // 1. Validate plan items and resolve target repos
    const resolvedItems: Array<{
      readonly item: SyncItemPlan
      readonly repo: RepoId
      readonly repoSlug: string
    }> = []
    const uniqueRepos = new Map<string, RepoId>()

    for (const item of plan.items) {
      if (!Number.isSafeInteger(item.number) || item.number <= 0) {
        return yield* new SyncConflictError({
          code: "INVALID_PLAN",
          message: `Invalid item number "${item.number}" in sync plan.`,
          hint: "Each item in `items` must specify a positive integer `number`."
        })
      }
      for (const c of item.comments ?? []) {
        const hasMarker = typeof c.marker === "string" && c.marker.length > 0
        const hasId = typeof c.commentId === "string" && c.commentId.length > 0
        if (!hasMarker && !hasId) {
          return yield* new SyncConflictError({
            code: "INVALID_PLAN",
            message: `Comment entry "${c.label ?? "(unlabeled)"}" on #${item.number} must specify \`marker\` or \`commentId\`.`,
            hint: "Provide `marker` (e.g. '<!-- for-agents -->') and/or `commentId` ('IC_...')."
          })
        }
      }
      const repoOverride = item.repo ?? plan.repo ?? options.cliRepo
      const repo = yield* resolver.resolveRepo(repoOverride)
      const repoSlug = formatRepo(repo)
      uniqueRepos.set(repoSlug.toLowerCase(), repo)
      resolvedItems.push({ item, repo, repoSlug })
    }

    // 2. Enforce write safety on BOTH --dry-run and live runs!
    if ((options.dryRun || !options.check) && uniqueRepos.size > 0) {
      const viewer = yield* gh.getViewer
      for (const repo of uniqueRepos.values()) {
        yield* resolver.assertWriteSafe({
          target: repo,
          viewerLogin: viewer.login,
          allowExternal: options.allowExternal
        })
      }
    }

    if (resolvedItems.length === 0) {
      return {
        dryRun: options.dryRun,
        check: options.check,
        hasDrift: false,
        results: []
      } satisfies SyncExecutionResult
    }

    // 3. Deduplicate fetch specs so each (repo, number) is fetched once in minimal batched GraphQL calls
    const specOrder: Array<string> = []
    const specMap = new Map<
      string,
      { repo: RepoId; number: number; needBody: boolean; needComments: boolean }
    >()
    for (const entry of resolvedItems) {
      const key = `${entry.repoSlug.toLowerCase()}#${entry.item.number}`
      const needBody = entry.item.body !== undefined
      const needComments = (entry.item.comments?.length ?? 0) > 0
      const existing = specMap.get(key)
      if (existing) {
        existing.needBody = existing.needBody || needBody
        existing.needComments = existing.needComments || needComments
      } else {
        specOrder.push(key)
        specMap.set(key, {
          repo: entry.repo,
          number: entry.item.number,
          needBody,
          needComments
        })
      }
    }

    const specs: ReadonlyArray<SyncTargetSpec> = specOrder.map((k) => specMap.get(k)!)
    const fetchedList = yield* gh.batchGetSyncTargets(specs)
    const stateByKey = new Map<string, SyncTargetState>()
    for (let i = 0; i < specOrder.length; i++) {
      stateByKey.set(specOrder[i]!, fetchedList[i]!)
    }

    // 4. Pre-flight validate all targets & build deterministic operation plan BEFORE any writes!
    const plannedOps: Array<PlannedOp> = []

    for (const entry of resolvedItems) {
      const { item, repo, repoSlug } = entry
      const key = `${repoSlug.toLowerCase()}#${item.number}`
      const state = stateByKey.get(key)
      if (!state || state.kind === "not_found") {
        return yield* new GitHubNotFoundError({
          resource: `${repoSlug}#${item.number}`,
          hint: "Verify the target issue/PR number exists in the repository."
        })
      }

      if (item.kind) {
        const expectedKind = item.kind === "issue" ? "issue" : "pull_request"
        if (state.kind !== expectedKind) {
          return yield* new SyncConflictError({
            code: "KIND_MISMATCH",
            message: `Sync plan declared ${repoSlug}#${item.number} as "${item.kind}", but GitHub returned "${state.kind}".`,
            hint: `Fix the \`kind\` field for #${item.number} in your sync plan.`,
            details: {
              repo: repoSlug,
              number: item.number,
              expected: expectedKind,
              actual: state.kind
            }
          })
        }
      }

      if (item.body !== undefined) {
        const desiredNorm = normalizeMarkdownForCompare(item.body)
        const currentNorm = normalizeMarkdownForCompare(state.body)
        if (currentNorm === desiredNorm) {
          plannedOps.push({
            kind: "unchanged",
            repo,
            repoSlug,
            number: item.number,
            target: "body",
            id: state.id,
            url: state.url
          })
        } else {
          const diff = createUnifiedDiff(state.body, item.body, `${repoSlug}#${item.number}:body`)
          plannedOps.push({
            kind: "update_body",
            itemKind: state.kind,
            repo,
            repoSlug,
            number: item.number,
            target: "body",
            id: state.id,
            url: state.url,
            desiredBody: item.body,
            diff
          })
        }
      }

      for (const c of item.comments ?? []) {
        const label = c.label ?? c.marker ?? c.commentId ?? "comment"
        const target = `comment:${label}`
        const finalBody =
          c.marker && !c.body.includes(c.marker) ? `${c.marker}\n${c.body}` : c.body
        const desiredNorm = normalizeMarkdownForCompare(finalBody)
        const strict = c.strictMarker ?? true

        if (c.commentId) {
          const pinned = state.comments.find((x) => x.id === c.commentId)
          if (!pinned) {
            return yield* new GitHubNotFoundError({
              resource: `${repoSlug}#${item.number} comment ${c.commentId}`,
              hint: `Verify commentId "${c.commentId}" exists on ${repoSlug}#${item.number}, or omit commentId to match by marker.`
            })
          }
          if (normalizeMarkdownForCompare(pinned.body) === desiredNorm) {
            plannedOps.push({
              kind: "unchanged",
              repo,
              repoSlug,
              number: item.number,
              target,
              id: pinned.id,
              url: pinned.url
            })
          } else {
            const diff = createUnifiedDiff(
              pinned.body,
              finalBody,
              `${repoSlug}#${item.number}:${target}`
            )
            plannedOps.push({
              kind: "update_comment",
              repo,
              repoSlug,
              number: item.number,
              target,
              id: pinned.id,
              url: pinned.url,
              desiredBody: finalBody,
              diff
            })
          }
          continue
        }

        const marker = c.marker!
        const matches = state.comments.filter((x) => x.body.includes(marker))
        if (strict && matches.length > 1) {
          return yield* new SyncConflictError({
            code: "AMBIGUOUS_MARKER",
            message: `Found ${matches.length} comments matching marker "${marker}" on ${repoSlug}#${item.number}: ${matches.map((m) => m.id).join(", ")}.`,
            hint: `Pin a specific \`commentId\` in the sync plan or delete duplicate "${marker}" comments.`,
            details: {
              repo: repoSlug,
              number: item.number,
              target,
              marker,
              matchingCommentIds: matches.map((m) => m.id)
            }
          })
        }

        if (matches.length >= 1) {
          const existing = matches[matches.length - 1]!
          if (normalizeMarkdownForCompare(existing.body) === desiredNorm) {
            plannedOps.push({
              kind: "unchanged",
              repo,
              repoSlug,
              number: item.number,
              target,
              id: existing.id,
              url: existing.url
            })
          } else {
            const diff = createUnifiedDiff(
              existing.body,
              finalBody,
              `${repoSlug}#${item.number}:${target}`
            )
            plannedOps.push({
              kind: "update_comment",
              repo,
              repoSlug,
              number: item.number,
              target,
              id: existing.id,
              url: existing.url,
              desiredBody: finalBody,
              diff
            })
          }
        } else {
          const diff = createUnifiedDiff("", finalBody, `${repoSlug}#${item.number}:${target}`)
          plannedOps.push({
            kind: "create_comment",
            repo,
            repoSlug,
            number: item.number,
            target,
            subjectId: state.id,
            itemUrl: state.url,
            desiredBody: finalBody,
            diff
          })
        }
      }
    }

    // 5. Apply or preview
    const previewOnly = options.dryRun || options.check
    const results: Array<SyncResultEntry> = []

    for (const op of plannedOps) {
      if (op.kind === "unchanged") {
        results.push({
          repo: op.repoSlug,
          number: op.number,
          target: op.target,
          id: op.id,
          url: op.url,
          action: "unchanged"
        })
        continue
      }

      if (previewOnly) {
        results.push({
          repo: op.repoSlug,
          number: op.number,
          target: op.target,
          id: op.kind === "create_comment" ? "" : op.id,
          url: op.kind === "create_comment" ? op.itemUrl : op.url,
          action: "drifted",
          diff: op.diff
        })
        continue
      }

      if (op.kind === "update_body") {
        if (op.itemKind === "pull_request") {
          yield* gh.updatePullRequest(op.repo, op.id, { body: op.desiredBody })
        } else {
          yield* gh.updateIssue(op.repo, op.id, { body: op.desiredBody })
        }
        results.push({
          repo: op.repoSlug,
          number: op.number,
          target: op.target,
          id: op.id,
          url: op.url,
          action: "updated"
        })
      } else if (op.kind === "update_comment") {
        const updated = yield* gh.updateIssueComment(op.repo, op.id, op.desiredBody)
        results.push({
          repo: op.repoSlug,
          number: op.number,
          target: op.target,
          id: updated.id,
          url: updated.url,
          action: "updated"
        })
      } else {
        const created = yield* gh.addComment(op.repo, op.subjectId, op.desiredBody)
        results.push({
          repo: op.repoSlug,
          number: op.number,
          target: op.target,
          id: created.id,
          url: created.url,
          action: "created"
        })
      }
    }

    const hasDrift = results.some((r) => r.action === "drifted")
    return {
      dryRun: options.dryRun,
      check: options.check,
      hasDrift,
      results
    } satisfies SyncExecutionResult
  })

const renderSyncCompact = (res: SyncExecutionResult): string => {
  const mode = res.check && res.dryRun
    ? "CHECK+DRY-RUN"
    : res.check
      ? "CHECK"
      : res.dryRun
        ? "DRY-RUN"
        : "LIVE"
  const counts = { unchanged: 0, updated: 0, created: 0, drifted: 0 }
  for (const r of res.results) counts[r.action]++
  const lines: Array<string> = [
    `# Sync [${mode}]: ${counts.unchanged} unchanged, ${counts.updated} updated, ${counts.created} created, ${counts.drifted} drifted`
  ]
  for (const r of res.results) {
    const idPart = r.id ? ` (${r.id})` : " (new)"
    lines.push(`- [${r.action}] ${r.repo}#${r.number} ${r.target}${idPart} ${r.url}`)
    if (r.diff) {
      lines.push("```diff", r.diff.trimEnd(), "```")
    }
  }
  return lines.join("\n")
}

export const syncCommand = Command.make(
  "sync",
  {
    from: Flag.String("from").pipe(
      Flag.withDescription(
        "Path to declarative JSON sync plan file, or '-' to read stdin."
      )
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Check for drift without writing: emit unified diffs and exit with code 1 if any target drifted."
      )
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Validate fork/write safety and preview unified diffs without writing to GitHub."
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig

      const rawText = yield* Effect.tryPromise({
        try: async () =>
          config.from === "-" ? await Bun.stdin.text() : fs.readFileSync(config.from, "utf8"),
        catch: (err) =>
          new RefParseError({
            input: config.from,
            message: `Failed reading sync plan "${config.from}": ${String(err)}`,
            hint: "Pass a readable JSON file path or '-' to pipe JSON on stdin."
          })
      })

      const parsedJson = yield* Effect.try({
        try: () => JSON.parse(rawText) as unknown,
        catch: (err) =>
          new SyncConflictError({
            code: "INVALID_PLAN",
            message: `Sync plan is not valid JSON: ${String(err)}`,
            hint: 'Expected JSON object: { "repo"?: "owner/name", "items": [{ "number": 209, "kind"?: "pr"|"issue", "body"?: "...", "comments"?: [{ "label": "...", "marker": "...", "commentId"?: "...", "strictMarker"?: true, "body": "..." }] }] }.'
          })
      })

      const plan = yield* Schema.decodeUnknownEffect(SyncPlanSchema)(parsedJson).pipe(
        Effect.mapError(
          (err) =>
            new SyncConflictError({
              code: "INVALID_PLAN",
              message: `Sync plan failed schema validation: ${String(err)}`,
              hint: 'Expected JSON object: { "repo"?: "owner/name", "items": [{ "number": 209, "kind"?: "pr"|"issue", "body"?: "...", "comments"?: [{ "label": "...", "marker": "...", "commentId"?: "...", "strictMarker"?: true, "body": "..." }] }] }.'
            })
        )
      )

      const res = yield* executeSyncPlan(plan, {
        cliRepo: shared.repo,
        dryRun: config.dryRun,
        check: config.check,
        allowExternal: shared.allowExternal
      })

      if (shared.format === "json") {
        yield* emitOutput(JSON.stringify(res, null, 2), shared)
      } else if (shared.format === "jsonl") {
        yield* emitOutput(res.results.map((r) => JSON.stringify(r)).join("\n"), shared)
      } else {
        yield* emitOutput(renderSyncCompact(res), shared)
      }

      if (config.check && res.hasDrift) {
        yield* Effect.sync(() => {
          process.exitCode = 1
        })
      }
    })
).pipe(
  Command.withDescription(
    "Declaratively batch-sync issue/PR bodies and marker-scoped comments from a JSON plan (--from <path|->, --check, --dry-run)."
  )
)
