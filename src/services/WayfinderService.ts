import { Context, Effect, Layer, Result, Schema } from "effect"
import type { NormalizedIssue } from "../domain/issue.ts"
import { patchMapBodyForResolution, renderWayfinderMapBody } from "../domain/markdown.ts"
import { formatRepo, type RepoId } from "../domain/ref.ts"
import {
  auditMap,
  buildWayfinderMapTree,
  classifyTicket,
  computeFrontier,
  interpolateTicketRefs,
  renderTicketBody,
  validateChartPlan,
  WAYFINDER_LABELS,
  type ChartMapPlan,
  type ClassifiedTicket,
  type MapAuditReport,
  type WayfinderMapTree,
  type WayfinderTicketType
} from "../domain/wayfinder.ts"
import {
  ForkSafetyError,
  GitHubNotFoundError,
  WayfinderConflictError
} from "../errors.ts"
import { CacheStore } from "./CacheStore.ts"
import { GitHubClient, type CommentsMode, type GitHubClientError } from "./GitHubClient.ts"
import { RepoResolver } from "./RepoResolver.ts"

export type WayfinderError =
  | GitHubClientError
  | ForkSafetyError
  | WayfinderConflictError

export interface ClaimResult {
  readonly ticket: NormalizedIssue
  readonly claimedBy: string
  readonly alreadyClaimedByMe: boolean
  readonly dryRun: boolean
}

export interface ResolveResult {
  readonly ticketNumber: number
  readonly ticketTitle: string
  readonly ticketUrl: string
  readonly mapNumber: number | null
  readonly commented: boolean
  readonly closedNow: boolean
  readonly mapUpdated: boolean
  readonly targetSection: "Decisions so far" | "Out of scope" | null
  readonly removedFogCount: number
  readonly appendedOutOfScopeCount: number
  readonly dryRun: boolean
  readonly mapBodyPreview?: string
}

export interface ChartResult {
  readonly dryRun: boolean
  readonly repo: string
  readonly map: { readonly number: number | null; readonly title: string; readonly url: string | null }
  readonly tickets: ReadonlyArray<{
    readonly key: string
    readonly number: number | null
    readonly title: string
    readonly type: string
    readonly url: string | null
    readonly blockedBy: ReadonlyArray<string>
  }>
  readonly edgesWired: number
  readonly labelsEnsured: ReadonlyArray<string>
}

export interface UnclaimResult {
  readonly ticketNumber: number
  readonly ticketTitle: string
  readonly ticketUrl: string
  readonly removedAssignees: ReadonlyArray<string>
  readonly dryRun: boolean
}

export const BatchResolveEntrySchema = Schema.Struct({
  ticket: Schema.Number,
  gist: Schema.String,
  answer: Schema.optional(Schema.String),
  outOfScope: Schema.optional(Schema.Boolean),
  appendOutOfScope: Schema.optional(Schema.Array(Schema.String)),
  clearFog: Schema.optional(Schema.Array(Schema.String))
})

export const BatchResolvePlanSchema = Schema.Array(BatchResolveEntrySchema)
export type BatchResolveEntry = typeof BatchResolveEntrySchema.Type

export interface BatchResolveResult {
  readonly mapNumber: number
  readonly mapTitle: string
  readonly dryRun: boolean
  readonly ticketsResolved: ReadonlyArray<{
    readonly number: number
    readonly title: string
    readonly commented: boolean
    readonly closedNow: boolean
    readonly targetSection: "Decisions so far" | "Out of scope"
    readonly alreadyInMap: boolean
  }>
  readonly mapUpdated: boolean
  readonly removedFogCount: number
  readonly appendedOutOfScopeCount: number
}

export interface WayfinderServiceShape {
  readonly listMaps: (
    repo: RepoId,
    options?: { readonly state?: "open" | "closed" | "all"; readonly limit?: number; readonly cacheTtlSeconds?: number }
  ) => Effect.Effect<ReadonlyArray<NormalizedIssue>, WayfinderError>
  readonly loadMap: (
    repo: RepoId,
    mapNumber: number,
    options?: {
      readonly depth?: number
      readonly includeChildBodies?: boolean
      readonly comments?: CommentsMode
      readonly cacheTtlSeconds?: number
    }
  ) => Effect.Effect<WayfinderMapTree, WayfinderError>
  readonly frontier: (
    repo: RepoId,
    mapNumber: number,
    options?: {
      readonly type?: WayfinderTicketType
      readonly depth?: number
      readonly nextOnly?: boolean
      readonly claim?: boolean
      readonly allowExternal?: boolean
      readonly cacheTtlSeconds?: number
    }
  ) => Effect.Effect<
    {
      readonly tree: WayfinderMapTree
      readonly frontier: ReadonlyArray<ClassifiedTicket>
      readonly claimed?: ClaimResult
    },
    WayfinderError
  >
  readonly claim: (
    repo: RepoId,
    ticketNumber: number,
    options?: {
      readonly force?: boolean
      readonly dryRun?: boolean
      readonly allowExternal?: boolean
    }
  ) => Effect.Effect<ClaimResult, WayfinderError>
  readonly unclaim: (
    repo: RepoId,
    ticketNumber: number,
    options?: {
      readonly user?: string
      readonly all?: boolean
      readonly dryRun?: boolean
      readonly allowExternal?: boolean
    }
  ) => Effect.Effect<UnclaimResult, WayfinderError>
  readonly resolve: (
    repo: RepoId,
    ticketNumber: number,
    options: {
      readonly mapNumber?: number
      readonly answer?: string
      readonly gist: string
      readonly outOfScope?: boolean
      readonly appendOutOfScope?: ReadonlyArray<string>
      readonly clearFog?: ReadonlyArray<string>
      readonly noMapUpdate?: boolean
      readonly dryRun?: boolean
      readonly allowExternal?: boolean
    }
  ) => Effect.Effect<ResolveResult, WayfinderError>
  readonly resolveBatch: (
    repo: RepoId,
    mapNumber: number,
    entries: ReadonlyArray<BatchResolveEntry>,
    options?: {
      readonly dryRun?: boolean
      readonly allowExternal?: boolean
    }
  ) => Effect.Effect<BatchResolveResult, WayfinderError>
  readonly chart: (
    repo: RepoId,
    plan: ChartMapPlan,
    options?: {
      readonly apply?: boolean
      readonly allowExternal?: boolean
    }
  ) => Effect.Effect<ChartResult, WayfinderError>
  readonly audit: (
    repo: RepoId,
    mapNumber: number,
    options?: { readonly depth?: number; readonly cacheTtlSeconds?: number }
  ) => Effect.Effect<{ readonly tree: WayfinderMapTree; readonly report: MapAuditReport }, WayfinderError>
}

export class WayfinderService extends Context.Service<WayfinderService, WayfinderServiceShape>()(
  "better-gh/WayfinderService"
) {}

export const WayfinderServiceLive: Layer.Layer<
  WayfinderService,
  never,
  GitHubClient | RepoResolver | CacheStore
> = Layer.effect(
  WayfinderService,
  Effect.gen(function* () {
    const gh = yield* GitHubClient
    const repoResolver = yield* RepoResolver
    const cache = yield* CacheStore

    const listMaps: WayfinderServiceShape["listMaps"] = (repo, options) =>
      gh.listIssues(repo, {
        state: options?.state ?? "open",
        labels: ["wayfinder:map"],
        limit: options?.limit ?? 30,
        includeBodies: false,
        cacheTtlSeconds: options?.cacheTtlSeconds
      })

    const loadMap: WayfinderServiceShape["loadMap"] = (repo, mapNumber, options) =>
      Effect.map(
        gh.loadMapTree(repo, mapNumber, {
          depth: options?.depth ?? 1,
          includeChildBodies: options?.includeChildBodies ?? true,
          comments: options?.comments ?? "none",
          cacheTtlSeconds: options?.cacheTtlSeconds
        }),
        buildWayfinderMapTree
      )

    const claim: WayfinderServiceShape["claim"] = (repo, ticketNumber, options) =>
      Effect.gen(function* () {
        const viewer = yield* gh.getViewer
        // Always enforce fork/external-repo write safety, including on --dry-run!
        yield* repoResolver.assertWriteSafe({
          target: repo,
          viewerLogin: viewer.login,
          allowExternal: options?.allowExternal ?? false
        })

        // Always fetch LIVE state for claim (never stale cache!)
        const [item] = yield* gh.batchGetItems([{ repo, number: ticketNumber, hintKind: "issue" }], {
          includeBodies: true,
          comments: "none",
          cacheTtlSeconds: 0
        })

        if (!item || item.kind === "not_found") {
          return yield* new GitHubNotFoundError({
            resource: `${formatRepo(repo)}#${ticketNumber}`,
            hint: "Check that the ticket number exists."
          })
        }
        if (item.kind !== "issue") {
          return yield* new WayfinderConflictError({
            code: "INVALID_PLAN",
            message: `#${ticketNumber} is a pull request, not a Wayfinder issue ticket.`,
            hint: "Pass an issue number from `better-gh map frontier`."
          })
        }

        const classified = classifyTicket(item, new Map([[item.number, item]]))
        const force = options?.force ?? false

        if (item.state === "CLOSED" && !force) {
          return yield* new WayfinderConflictError({
            code: "ALREADY_CLOSED",
            message: `Ticket #${item.number} ("${item.title}") is already CLOSED.`,
            hint: "Run `better-gh map frontier` to pick an open ticket, or pass --force."
          })
        }

        const alreadyMine = item.assignees.some(
          (a) => a.toLowerCase() === viewer.login.toLowerCase()
        )
        if (alreadyMine) {
          return {
            ticket: item,
            claimedBy: viewer.login,
            alreadyClaimedByMe: true,
            dryRun: options?.dryRun ?? false
          }
        }

        if (item.assignees.length > 0 && !force) {
          return yield* new WayfinderConflictError({
            code: "ALREADY_CLAIMED",
            message: `Ticket #${item.number} ("${item.title}") is already claimed by ${item.assignees.map((a) => `@${a}`).join(", ")}.`,
            hint: "Pick another ticket from `better-gh map frontier` so concurrent sessions don't collide, or pass --force.",
            details: { assignees: item.assignees }
          })
        }

        if (classified.openBlockers.length > 0 && !force) {
          const blockerSummary = classified.openBlockers
            .map((b) => `#${b.number} (${b.title})`)
            .join(", ")
          return yield* new WayfinderConflictError({
            code: "BLOCKED",
            message: `Ticket #${item.number} is blocked by ${classified.openBlockers.length} open issue(s): ${blockerSummary}.`,
            hint: "Resolve the open blockers first, or pass --force to override.",
            details: { openBlockers: classified.openBlockers }
          })
        }

        if (!options?.dryRun) {
          const liveAssignees = yield* gh.addAssignees(repo, item.id, [viewer.id])
          if (!force && liveAssignees.length > 1) {
            const firstWinner = liveAssignees[0]!
            if (firstWinner.toLowerCase() !== viewer.login.toLowerCase()) {
              yield* gh.removeAssignees(repo, item.id, [viewer.id]).pipe(Effect.catch(() => Effect.void))
              return yield* new WayfinderConflictError({
                code: "ALREADY_CLAIMED",
                message: `Concurrent claim race on #${item.number}: won by @${firstWinner} (backed off cleanly).`,
                hint: "Run `bgh map frontier --next --claim` to pick the next available ticket.",
                details: { assignees: liveAssignees }
              })
            }
          }
        }

        return {
          ticket: {
            ...item,
            assignees: [...item.assignees, viewer.login]
          },
          claimedBy: viewer.login,
          alreadyClaimedByMe: false,
          dryRun: options?.dryRun ?? false
        }
      })

    const unclaim: WayfinderServiceShape["unclaim"] = (repo, ticketNumber, options) =>
      Effect.gen(function* () {
        const viewer = yield* gh.getViewer
        yield* repoResolver.assertWriteSafe({
          target: repo,
          viewerLogin: viewer.login,
          allowExternal: options?.allowExternal ?? false
        })

        const [item] = yield* gh.batchGetItems([{ repo, number: ticketNumber, hintKind: "issue" }], {
          includeBodies: false,
          comments: "none",
          cacheTtlSeconds: 0
        })
        if (!item || item.kind !== "issue") {
          return yield* new GitHubNotFoundError({
            resource: `${formatRepo(repo)}#${ticketNumber}`,
            hint: "Verify the ticket number exists."
          })
        }

        const targets = options?.all
          ? [...item.assignees]
          : options?.user
            ? item.assignees.filter(
                (a) => a.toLowerCase() === options.user!.replace(/^@/, "").toLowerCase()
              )
            : item.assignees.filter((a) => a.toLowerCase() === viewer.login.toLowerCase())

        if (!options?.dryRun && targets.length > 0) {
          const userIdsMap = yield* gh.resolveUserIds(targets)
          const ids = targets
            .map((login) => userIdsMap[login.toLowerCase()])
            .filter((id): id is string => Boolean(id))
          if (ids.length > 0) {
            yield* gh.removeAssignees(repo, item.id, ids)
          }
        }

        return {
          ticketNumber: item.number,
          ticketTitle: item.title,
          ticketUrl: item.url,
          removedAssignees: targets,
          dryRun: options?.dryRun ?? false
        }
      })

    const frontier: WayfinderServiceShape["frontier"] = (repo, mapNumber, options) =>
      Effect.gen(function* () {
        // When --claim is requested, bypass cache so we never claim a stale ticket
        const cacheTtl = options?.claim ? 0 : options?.cacheTtlSeconds
        const depth = options?.depth ?? 1
        const tree = yield* loadMap(repo, mapNumber, {
          depth,
          includeChildBodies: true,
          comments: "none",
          cacheTtlSeconds: cacheTtl
        })
        const allFrontier = computeFrontier(tree, {
          type: options?.type,
          includeNested: depth > 1
        })
        const selected = options?.nextOnly ? allFrontier.slice(0, 1) : allFrontier

        if (options?.claim) {
          if (allFrontier.length === 0) {
            return yield* new WayfinderConflictError({
              code: "EMPTY_FRONTIER",
              message: `No claimable frontier tickets remain on map #${mapNumber} ("${tree.map.title}").`,
              hint: `Check \`bgh map view ${mapNumber}\` — remaining tickets may be blocked, claimed, or closed.`
            })
          }

          // Collision-safe concurrent claiming across BOTH same-machine swarms (atomic SQLite lease)
          // and multi-identity swarms (post-addAssignees tie-break + automatic fallback to next ticket)!
          const leaseOwner = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          const slug = formatRepo(repo)
          for (const candidate of allFrontier) {
            const leaseKey = `${slug}#${candidate.issue.number}`
            const leased = yield* cache
              .tryAcquireClaimLease(leaseKey, leaseOwner, 60_000)
              .pipe(Effect.catch(() => Effect.succeed(true)))
            if (!leased) continue

            const attempt = yield* claim(repo, candidate.issue.number, {
              allowExternal: options.allowExternal
            }).pipe(Effect.result)

            if (Result.isSuccess(attempt)) {
              if (attempt.success.alreadyClaimedByMe) {
                // Already assigned on GitHub by another concurrent session sharing this account
                continue
              }
              return { tree, frontier: [candidate], claimed: attempt.success }
            }

            yield* cache.releaseClaimLease(leaseKey, leaseOwner).pipe(Effect.catch(() => Effect.void))
            const err = attempt.failure
            if (
              err._tag === "WayfinderConflictError" &&
              (err.code === "ALREADY_CLAIMED" || err.code === "ALREADY_CLOSED" || err.code === "BLOCKED")
            ) {
              continue
            }
            return yield* Effect.fail(err)
          }

          return yield* new WayfinderConflictError({
            code: "EMPTY_FRONTIER",
            message: `All ${allFrontier.length} frontier ticket(s) on map #${mapNumber} were claimed concurrently by other agents.`,
            hint: `Re-run \`bgh map view ${mapNumber} --fresh\` to check remaining unblocked tickets.`
          })
        }

        return { tree, frontier: selected }
      })

    const resolve: WayfinderServiceShape["resolve"] = (repo, ticketNumber, options) =>
      Effect.gen(function* () {
        const viewer = yield* gh.getViewer
        yield* repoResolver.assertWriteSafe({
          target: repo,
          viewerLogin: viewer.login,
          allowExternal: options.allowExternal ?? false
        })

        // Fetch ticket live
        const [ticketItem] = yield* gh.batchGetItems(
          [{ repo, number: ticketNumber, hintKind: "issue" }],
          { includeBodies: true, comments: "none", cacheTtlSeconds: 0 }
        )

        if (!ticketItem || ticketItem.kind !== "issue") {
          return yield* new GitHubNotFoundError({
            resource: `${formatRepo(repo)}#${ticketNumber}`,
            hint: "Verify the ticket number is a valid issue in this repository."
          })
        }

        const resolvedMapNumber = options.noMapUpdate
          ? null
          : (options.mapNumber ?? ticketItem.parent?.number ?? null)
        let mapIssue: NormalizedIssue | null = null
        if (resolvedMapNumber !== null) {
          const [mItem] = yield* gh.batchGetItems(
            [{ repo, number: resolvedMapNumber, hintKind: "issue" }],
            { includeBodies: true, comments: "none", cacheTtlSeconds: 0 }
          )
          if (mItem && mItem.kind === "issue") {
            mapIssue = mItem
          }
        }

        let mapPatch:
          | {
              readonly body: string
              readonly alreadyPresent: boolean
              readonly removedFogCount: number
              readonly appendedOutOfScopeCount: number
              readonly targetSection: "Decisions so far" | "Out of scope"
            }
          | undefined

        if (mapIssue) {
          mapPatch = yield* patchMapBodyForResolution(mapIssue.body, {
            ticketNumber: ticketItem.number,
            ticketTitle: ticketItem.title,
            ticketUrl: ticketItem.url,
            gist: options.gist,
            outOfScope: options.outOfScope,
            appendOutOfScope: options.appendOutOfScope,
            clearFogPatterns: options.clearFog
          })
        }

        const mapHasChanges = Boolean(
          mapPatch &&
            (!mapPatch.alreadyPresent ||
              mapPatch.removedFogCount > 0 ||
              mapPatch.appendedOutOfScopeCount > 0)
        )

        if (options.dryRun) {
          return {
            ticketNumber: ticketItem.number,
            ticketTitle: ticketItem.title,
            ticketUrl: ticketItem.url,
            mapNumber: resolvedMapNumber,
            commented: Boolean(options.answer && options.answer.trim().length > 0),
            closedNow: ticketItem.state !== "CLOSED",
            mapUpdated: mapHasChanges,
            targetSection: mapPatch?.targetSection ?? null,
            removedFogCount: mapPatch?.removedFogCount ?? 0,
            appendedOutOfScopeCount: mapPatch?.appendedOutOfScopeCount ?? 0,
            dryRun: true,
            mapBodyPreview: mapPatch?.body
          }
        }

        const closeRes = yield* gh.closeIssueSafely(
          repo,
          { id: ticketItem.id, state: ticketItem.state },
          {
            comment: options.answer,
            stateReason: options.outOfScope ? "NOT_PLANNED" : "COMPLETED"
          }
        )

        let mapUpdated = false
        if (mapIssue && mapPatch && mapHasChanges) {
          yield* gh.updateIssue(repo, mapIssue.id, { body: mapPatch.body })
          mapUpdated = true
        }

        return {
          ticketNumber: ticketItem.number,
          ticketTitle: ticketItem.title,
          ticketUrl: ticketItem.url,
          mapNumber: resolvedMapNumber,
          commented: closeRes.commented,
          closedNow: closeRes.closedNow,
          mapUpdated,
          targetSection: mapPatch?.targetSection ?? null,
          removedFogCount: mapPatch?.removedFogCount ?? 0,
          appendedOutOfScopeCount: mapPatch?.appendedOutOfScopeCount ?? 0,
          dryRun: false
        }
      })

    const resolveBatch: WayfinderServiceShape["resolveBatch"] = (
      repo,
      mapNumber,
      entries,
      options
    ) =>
      Effect.gen(function* () {
        const viewer = yield* gh.getViewer
        yield* repoResolver.assertWriteSafe({
          target: repo,
          viewerLogin: viewer.login,
          allowExternal: options?.allowExternal ?? false
        })

        // Fetch map + all referenced tickets in ONE batched live GraphQL query!
        const uniqueNums = [mapNumber, ...new Set(entries.map((e) => e.ticket))]
        const fetched = yield* gh.batchGetItems(
          uniqueNums.map((n) => ({ repo, number: n, hintKind: "issue" as const })),
          { includeBodies: true, comments: "none", cacheTtlSeconds: 0 }
        )
        const byNum = new Map<number, NormalizedIssue>()
        for (const it of fetched) {
          if (it.kind === "issue") byNum.set(it.number, it)
        }

        const mapIssue = byNum.get(mapNumber)
        if (!mapIssue) {
          return yield* new GitHubNotFoundError({
            resource: `${formatRepo(repo)}#${mapNumber}`,
            hint: "Map issue not found."
          })
        }

        for (const e of entries) {
          if (!byNum.has(e.ticket)) {
            return yield* new GitHubNotFoundError({
              resource: `${formatRepo(repo)}#${e.ticket}`,
              hint: `Ticket #${e.ticket} in batch plan was not found.`
            })
          }
        }

        // Compute the cumulative atomic map body patch first (so dry-run and apply match 100%!)
        let nextMapBody = mapIssue.body
        let totalRemovedFog = 0
        let totalAppendedOutOfScope = 0
        const patchMeta = new Map<
          number,
          { readonly alreadyInMap: boolean; readonly targetSection: "Decisions so far" | "Out of scope" }
        >()

        for (const e of entries) {
          const ticket = byNum.get(e.ticket)!
          const patched = yield* patchMapBodyForResolution(nextMapBody, {
            ticketNumber: ticket.number,
            ticketTitle: ticket.title,
            ticketUrl: ticket.url,
            gist: e.gist,
            outOfScope: e.outOfScope,
            appendOutOfScope: e.appendOutOfScope,
            clearFogPatterns: e.clearFog
          })
          nextMapBody = patched.body
          totalRemovedFog += patched.removedFogCount
          totalAppendedOutOfScope += patched.appendedOutOfScopeCount
          patchMeta.set(e.ticket, {
            alreadyInMap: patched.alreadyPresent,
            targetSection: patched.targetSection
          })
        }

        const mapWillChange = nextMapBody !== mapIssue.body

        if (options?.dryRun) {
          return {
            mapNumber,
            mapTitle: mapIssue.title,
            dryRun: true,
            ticketsResolved: entries.map((e) => {
              const t = byNum.get(e.ticket)!
              const m = patchMeta.get(e.ticket)!
              return {
                number: t.number,
                title: t.title,
                commented: Boolean(e.answer && e.answer.trim().length > 0),
                closedNow: t.state !== "CLOSED",
                targetSection: m.targetSection,
                alreadyInMap: m.alreadyInMap
              }
            }),
            mapUpdated: mapWillChange,
            removedFogCount: totalRemovedFog,
            appendedOutOfScopeCount: totalAppendedOutOfScope
          }
        }

        // Close & comment all tickets with bounded concurrency, then patch map body ONCE atomically!
        const closeResults = yield* Effect.forEach(
          entries,
          (e) =>
            Effect.gen(function* () {
              const t = byNum.get(e.ticket)!
              const m = patchMeta.get(e.ticket)!
              const res = yield* gh.closeIssueSafely(
                repo,
                { id: t.id, state: t.state },
                {
                  comment: e.answer,
                  stateReason: e.outOfScope ? "NOT_PLANNED" : "COMPLETED"
                }
              )
              return {
                number: t.number,
                title: t.title,
                commented: res.commented,
                closedNow: res.closedNow,
                targetSection: m.targetSection,
                alreadyInMap: m.alreadyInMap
              }
            }),
          { concurrency: 4 }
        )

        if (mapWillChange) {
          yield* gh.updateIssue(repo, mapIssue.id, { body: nextMapBody })
        }

        return {
          mapNumber,
          mapTitle: mapIssue.title,
          dryRun: false,
          ticketsResolved: closeResults,
          mapUpdated: mapWillChange,
          removedFogCount: totalRemovedFog,
          appendedOutOfScopeCount: totalAppendedOutOfScope
        }
      })

    const chart: WayfinderServiceShape["chart"] = (repo, rawPlan, options) =>
      Effect.gen(function* () {
        const plan = yield* validateChartPlan(rawPlan)
        const apply = options?.apply ?? false

        // Enforce fork/external-repo safety on BOTH dry-run and --apply!
        const viewer = yield* gh.getViewer
        yield* repoResolver.assertWriteSafe({
          target: repo,
          viewerLogin: viewer.login,
          allowExternal: options?.allowExternal ?? false
        })

        const neededLabelNames = new Set<keyof typeof WAYFINDER_LABELS>()
        if (!plan.existingMapNumber) neededLabelNames.add("wayfinder:map")
        for (const t of plan.tickets) {
          neededLabelNames.add(`wayfinder:${t.type}`)
        }
        const labelsToEnsure = [...neededLabelNames].map((name) => ({
          name,
          color: WAYFINDER_LABELS[name].color,
          description: WAYFINDER_LABELS[name].description
        }))

        if (!apply) {
          return {
            dryRun: true,
            repo: formatRepo(repo),
            map: {
              number: plan.existingMapNumber ?? null,
              title: plan.title,
              url: plan.existingMapNumber
                ? `https://github.com/${formatRepo(repo)}/issues/${plan.existingMapNumber}`
                : null
            },
            tickets: plan.tickets.map((t) => ({
              key: t.key,
              number: null,
              title: t.title,
              type: t.type,
              url: null,
              blockedBy: t.blockedBy ?? []
            })),
            edgesWired: plan.tickets.reduce((acc, t) => acc + (t.blockedBy?.length ?? 0), 0),
            labelsEnsured: labelsToEnsure.map((l) => l.name)
          }
        }

        // 1. Ensure wayfinder:* labels exist before creating issues
        yield* gh.ensureLabels(repo, labelsToEnsure)

        // 2. Create or resolve map issue
        let mapId: string
        let mapNumber: number
        let mapTitle: string
        let mapUrl: string

        if (plan.existingMapNumber) {
          const [existing] = yield* gh.batchGetItems(
            [{ repo, number: plan.existingMapNumber, hintKind: "issue" }],
            { includeBodies: false, comments: "none", cacheTtlSeconds: 0 }
          )
          if (!existing || existing.kind !== "issue") {
            return yield* new GitHubNotFoundError({
              resource: `${formatRepo(repo)}#${plan.existingMapNumber}`,
              hint: "existingMapNumber must point to an existing GitHub issue."
            })
          }
          mapId = existing.id
          mapNumber = existing.number
          mapTitle = existing.title
          mapUrl = existing.url
        } else {
          const mapBody = renderWayfinderMapBody({
            destination: plan.destination,
            notes: plan.notes,
            notYetSpecified: plan.notYetSpecified,
            outOfScope: plan.outOfScope
          })
          const createdMap = yield* gh.createIssue(repo, {
            title: plan.title,
            body: mapBody,
            labelNames: ["wayfinder:map"]
          })
          mapId = createdMap.id
          mapNumber = createdMap.number
          mapTitle = createdMap.title
          mapUrl = createdMap.url
        }

        // 3. Pass 1: create all child tickets with native `parentIssueId: mapId`
        const createdByKey = new Map<
          string,
          { readonly id: string; readonly number: number; readonly title: string; readonly url: string; readonly rawBody: string }
        >()

        // Preserve map ticket ordering cleanly by creating sequentially or small concurrency
        for (const t of plan.tickets) {
          const rawBody = renderTicketBody(t)
          const created = yield* gh.createIssue(repo, {
            title: t.title,
            body: rawBody,
            labelNames: [`wayfinder:${t.type}`],
            parentIssueId: mapId
          })
          createdByKey.set(t.key, { ...created, rawBody })
        }

        // 4. Pass 2a: Resolve any `@key` / `[@key]` cross-references in bodies
        const updatesNeeded: Array<{ readonly id: string; readonly body: string }> = []
        for (const t of plan.tickets) {
          const created = createdByKey.get(t.key)!
          const interpolated = interpolateTicketRefs(created.rawBody, createdByKey)
          if (interpolated !== created.rawBody) {
            updatesNeeded.push({ id: created.id, body: interpolated })
          }
        }
        if (updatesNeeded.length > 0) {
          yield* Effect.forEach(
            updatesNeeded,
            (u) => gh.updateIssue(repo, u.id, { body: u.body }),
            { concurrency: 4 }
          )
        }

        // 5. Pass 2b: Resolve external `#number` blockers and batch-wire ALL `blockedBy` edges!
        const externalBlockerNums = new Set<number>()
        for (const t of plan.tickets) {
          for (const rawDep of t.blockedBy ?? []) {
            const m = rawDep.trim().match(/^#?(\d+)$/)
            if (m) externalBlockerNums.add(Number.parseInt(m[1]!, 10))
          }
        }
        const externalIdByNum = new Map<number, string>()
        if (externalBlockerNums.size > 0) {
          const extItems = yield* gh.batchGetItems(
            [...externalBlockerNums].map((n) => ({ repo, number: n, hintKind: "issue" as const })),
            { includeBodies: false, comments: "none", cacheTtlSeconds: 0 }
          )
          for (const it of extItems) {
            if (it.kind === "issue") {
              externalIdByNum.set(it.number, it.id)
            }
          }
        }

        const edges: Array<{ readonly issueId: string; readonly blockingIssueId: string }> = []
        for (const t of plan.tickets) {
          const child = createdByKey.get(t.key)!
          for (const rawDep of t.blockedBy ?? []) {
            const dep = rawDep.trim()
            const numMatch = dep.match(/^#?(\d+)$/)
            if (numMatch) {
              const extId = externalIdByNum.get(Number.parseInt(numMatch[1]!, 10))
              if (extId) {
                edges.push({ issueId: child.id, blockingIssueId: extId })
              }
            } else {
              const key = dep.startsWith("@") ? dep.slice(1) : dep
              const blocker = createdByKey.get(key)
              if (blocker) {
                edges.push({ issueId: child.id, blockingIssueId: blocker.id })
              }
            }
          }
        }

        if (edges.length > 0) {
          yield* gh.batchAddBlockedBy(repo, edges)
        }

        return {
          dryRun: false,
          repo: formatRepo(repo),
          map: { number: mapNumber, title: mapTitle, url: mapUrl },
          tickets: plan.tickets.map((t) => {
            const c = createdByKey.get(t.key)!
            return {
              key: t.key,
              number: c.number,
              title: c.title,
              type: t.type,
              url: c.url,
              blockedBy: (t.blockedBy ?? []).map((rawDep) => {
                const dep = rawDep.trim()
                if (/^#?\d+$/.test(dep)) return dep.startsWith("#") ? dep : `#${dep}`
                const key = dep.startsWith("@") ? dep.slice(1) : dep
                const blocker = createdByKey.get(key)
                return blocker ? `#${blocker.number}` : dep
              })
            }
          }),
          edgesWired: edges.length,
          labelsEnsured: labelsToEnsure.map((l) => l.name)
        }
      })

    const audit: WayfinderServiceShape["audit"] = (repo, mapNumber, options) =>
      Effect.gen(function* () {
        const tree = yield* loadMap(repo, mapNumber, {
          depth: options?.depth ?? 1,
          includeChildBodies: true,
          comments: "none",
          cacheTtlSeconds: options?.cacheTtlSeconds
        })
        return { tree, report: auditMap(tree) }
      })

    return {
      listMaps,
      loadMap,
      frontier,
      claim,
      unclaim,
      resolve,
      resolveBatch,
      chart,
      audit
    }
  })
)
