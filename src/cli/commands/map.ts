import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import * as fs from "node:fs"
import { parseSingleRef } from "../../domain/ref.ts"
import {
  CHART_PLAN_EXAMPLE_JSON,
  ChartMapPlanSchema,
  MINIMAL_CHART_PLAN_EXAMPLE_JSON,
  type WayfinderTicketType
} from "../../domain/wayfinder.ts"
import { RefParseError, WayfinderConflictError } from "../../errors.ts"
import {
  renderAuditReport,
  renderBatchItems,
  renderBatchResolveResult,
  renderChartResult,
  renderClaimResult,
  renderFrontier,
  renderMapGraph,
  renderResolveResult,
  renderUnclaimResult,
  renderWayfinderMap,
  type DetailLevel
} from "../../format/render.ts"
import { GitHubClient, type CommentsMode } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { BatchResolvePlanSchema, WayfinderService } from "../../services/WayfinderService.ts"
import {
  detailFlag,
  emitOutput,
  parseCommaList,
  readSharedConfig,
  readTextInput
} from "../shared.ts"

const mapListCommand = Command.make(
  "list",
  {
    state: Flag.Literals("state", ["open", "closed", "all"]).pipe(
      Flag.withDefault("open" as const),
      Flag.withDescription("Filter maps by state: open, closed, or all.")
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("L"),
      Flag.withDefault(30),
      Flag.withDescription("Maximum maps to return.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService
      const gh = yield* GitHubClient

      const repo = yield* resolver.resolveRepo(shared.repo)
      const maps = yield* wf.listMaps(repo, {
        state: config.state,
        limit: config.limit,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry
      const rendered = renderBatchItems(maps, {
        format: shared.format,
        detail: "index",
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(Command.withDescription("List wayfinder:map issues in the repository."))

const mapViewCommand = Command.make(
  "view",
  {
    ref: Argument.String("map-ref").pipe(
      Argument.withDescription("Map issue number, owner/repo#number, or GitHub URL.")
    ),
    detail: detailFlag("index"),
    depth: Flag.Int("depth").pipe(
      Flag.withDefault(1),
      Flag.withDescription("Sub-issue recursion depth (use 2 for nested lane maps).")
    ),
    status: Flag.Literals("status", ["frontier", "claimed", "blocked", "closed", "submap"]).pipe(
      Flag.optional,
      Flag.withDescription("Filter displayed child tickets by computed status.")
    ),
    section: Flag.String("section").pipe(
      Flag.withAlias("s"),
      Flag.optional,
      Flag.withDescription("When --detail full, extract only specific markdown sections (comma-separated).")
    ),
    shallow: Flag.Boolean("shallow").pipe(
      Flag.withDefault(false),
      Flag.withDescription("When used with --section, emit only direct heading content.")
    ),
    comments: Flag.Literals("comments", ["none", "latest", "all"]).pipe(
      Flag.withDefault("none" as CommentsMode),
      Flag.withDescription("Comments to fetch on map and tickets.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const sections = parseCommaList(config.section)
      const detail: DetailLevel = sections.length > 0 ? "full" : (config.detail as DetailLevel)

      const tree = yield* wf.loadMap(resolved!.repo, resolved!.number, {
        depth: config.depth,
        includeChildBodies: true,
        comments: config.comments,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry
      const rendered = renderWayfinderMap(tree, {
        format: shared.format,
        detail,
        sections: sections.length > 0 ? sections : undefined,
        shallowSections: config.shallow,
        statusFilter: Option.getOrUndefined(config.status),
        maxChars: shared.maxChars,
        page: shared.page,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withDescription(
    "Load a Wayfinder map and its full child tree with live frontier/blocker status in 1 GraphQL call."
  )
)

const mapFrontierCommand = Command.make(
  "frontier",
  {
    ref: Argument.String("map-ref").pipe(
      Argument.withDescription("Map issue number, owner/repo#number, or GitHub URL.")
    ),
    type: Flag.Literals("type", ["research", "prototype", "grilling", "task"]).pipe(
      Flag.withAlias("t"),
      Flag.optional,
      Flag.withDescription("Filter frontier by wayfinder ticket type.")
    ),
    depth: Flag.Int("depth").pipe(
      Flag.withDefault(1),
      Flag.withDescription("Recursion depth for nested maps.")
    ),
    next: Flag.Boolean("next").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Return only the first frontier ticket in map order.")
    ),
    claim: Flag.Boolean("claim").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Atomically pick and claim (assign to @me) the first frontier ticket.")
    ),
    detail: detailFlag("summary")
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)

      const result = yield* wf.frontier(resolved!.repo, resolved!.number, {
        type: Option.getOrUndefined(config.type) as WayfinderTicketType | undefined,
        depth: config.depth,
        nextOnly: config.next,
        claim: config.claim,
        allowExternal: shared.allowExternal,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry
      const rendered = renderFrontier(result.tree, result.frontier, {
        format: shared.format,
        detail: config.detail as DetailLevel,
        claimed: result.claimed,
        maxChars: shared.maxChars,
        page: shared.page,
        stats,
        showStats: shared.stats
      })
      yield* emitOutput(rendered, shared)
    })
).pipe(
  Command.withDescription(
    "Compute the actionable Wayfinder frontier (open, unassigned, 0 open blockers) with optional --claim."
  )
)

const mapGraphCommand = Command.make(
  "graph",
  {
    ref: Argument.String("map-ref").pipe(
      Argument.withDescription("Map issue number, owner/repo#number, or GitHub URL.")
    ),
    depth: Flag.Int("depth").pipe(
      Flag.withDefault(1),
      Flag.withDescription("Sub-issue recursion depth.")
    ),
    graphFormat: Flag.Literals("graph-format", ["compact", "mermaid", "json"]).pipe(
      Flag.withAlias("g"),
      Flag.optional,
      Flag.withDescription("Graph output format: compact, mermaid, or json.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const tree = yield* wf.loadMap(resolved!.repo, resolved!.number, {
        depth: config.depth,
        includeChildBodies: true,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      const stats = yield* gh.getTelemetry
      const fmt = Option.getOrElse(config.graphFormat, () =>
        shared.format === "json" ? "json" : "compact"
      )
      yield* emitOutput(renderMapGraph(tree, fmt, stats, shared.stats), shared)
    })
).pipe(Command.withDescription("Render dependency DAG and detect blocking cycles for a map."))

const mapAuditCommand = Command.make(
  "audit",
  {
    ref: Argument.String("map-ref").pipe(
      Argument.withDescription("Map issue number, owner/repo#number, or GitHub URL.")
    ),
    depth: Flag.Int("depth").pipe(
      Flag.withDefault(1),
      Flag.withDescription("Sub-issue recursion depth.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const { report } = yield* wf.audit(resolved!.repo, resolved!.number, {
        depth: config.depth,
        cacheTtlSeconds: shared.cacheTtlSeconds
      })
      yield* emitOutput(renderAuditReport(report, shared.format), shared)
    })
).pipe(
  Command.withDescription(
    "Audit a Wayfinder map for drift: cycles, unindexed closed tickets, duplicate titles, and label hygiene."
  )
)

const mapClaimCommand = Command.make(
  "claim",
  {
    ref: Argument.String("ticket-ref").pipe(
      Argument.withDescription("Ticket issue number, owner/repo#number, or GitHub URL.")
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Override already-claimed or blocked checks.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Preview claim validation (including safety guards) without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const res = yield* wf.claim(resolved!.repo, resolved!.number, {
        force: config.force,
        dryRun: config.dryRun,
        allowExternal: shared.allowExternal
      })
      yield* emitOutput(renderClaimResult(res, shared.format), shared)
    })
).pipe(
  Command.withDescription(
    "Claim a Wayfinder ticket with optimistic concurrency checks (open, unblocked, unassigned -> assign @me)."
  )
)

const mapUnclaimCommand = Command.make(
  "unclaim",
  {
    ref: Argument.String("ticket-ref").pipe(
      Argument.withDescription("Ticket issue number, owner/repo#number, or GitHub URL.")
    ),
    user: Flag.String("user").pipe(
      Flag.optional,
      Flag.withDescription("Specific assignee login to remove (defaults to @me).")
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Remove all assignees from the ticket.")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Preview unclaim without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const res = yield* wf.unclaim(resolved!.repo, resolved!.number, {
        user: Option.getOrUndefined(config.user),
        all: config.all,
        dryRun: config.dryRun,
        allowExternal: shared.allowExternal
      })
      yield* emitOutput(renderUnclaimResult(res, shared.format), shared)
    })
).pipe(
  Command.withDescription(
    "Release a claimed Wayfinder ticket (removes @me or specified assignee so it returns to the frontier)."
  )
)

const mapResolveCommand = Command.make(
  "resolve",
  {
    ref: Argument.String("ticket-ref").pipe(
      Argument.withDescription("Ticket issue number, owner/repo#number, or GitHub URL.")
    ),
    map: Flag.String("map").pipe(
      Flag.optional,
      Flag.withDescription("Parent map ref (auto-detected from native sub-issue parent if omitted).")
    ),
    gist: Flag.String("gist").pipe(
      Flag.withDescription("One-line gist to append to the map's Decisions so far (or Out of scope).")
    ),
    answer: Flag.String("answer").pipe(
      Flag.optional,
      Flag.withDescription("Resolution comment body posted before closing.")
    ),
    answerFile: Flag.String("answer-file").pipe(
      Flag.optional,
      Flag.withDescription("Path to markdown file for resolution comment (or '-' for stdin).")
    ),
    outOfScope: Flag.Boolean("out-of-scope").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Close as NOT_PLANNED and index under 'Out of scope' instead of 'Decisions so far'.")
    ),
    appendOutOfScope: Flag.String("append-out-of-scope").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Repeatable note to append as a bullet under '## Out of scope' while still indexing this ticket in '## Decisions so far'."
      )
    ),
    clearFog: Flag.String("clear-fog").pipe(
      Flag.optional,
      Flag.withDescription("Comma-separated substrings of graduated bullets to remove from 'Not yet specified'.")
    ),
    noMapUpdate: Flag.Boolean("no-map-update").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Comment and close the ticket without editing the parent map body (useful for parallel workers).")
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Validate and preview resolution without mutating GitHub.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService

      const parsedTicket = yield* parseSingleRef(config.ref)
      const [resolvedTicket] = yield* resolver.resolveRefs([parsedTicket], shared.repo)

      let mapNumber: number | undefined
      const mapRefRaw = Option.getOrUndefined(config.map)
      if (mapRefRaw) {
        const parsedMap = yield* parseSingleRef(mapRefRaw)
        mapNumber = parsedMap.number
      }

      const answer = yield* readTextInput(config.answer, config.answerFile, "answer")
      const clearFog = parseCommaList(config.clearFog)

      const res = yield* wf.resolve(resolvedTicket!.repo, resolvedTicket!.number, {
        mapNumber,
        answer,
        gist: config.gist,
        outOfScope: config.outOfScope,
        appendOutOfScope: config.appendOutOfScope.length > 0 ? config.appendOutOfScope : undefined,
        clearFog: clearFog.length > 0 ? clearFog : undefined,
        noMapUpdate: config.noMapUpdate,
        dryRun: config.dryRun,
        allowExternal: shared.allowExternal
      })
      yield* emitOutput(renderResolveResult(res, shared.format), shared)
    })
).pipe(
  Command.withDescription(
    "Atomically resolve a Wayfinder ticket: post comment -> close issue -> idempotently update map index."
  )
)

const mapResolveBatchCommand = Command.make(
  "resolve-batch",
  {
    mapRef: Argument.String("map-ref").pipe(
      Argument.withDescription("Parent map issue number, owner/repo#number, or GitHub URL.")
    ),
    from: Flag.String("from").pipe(
      Flag.withDescription(
        "JSON file (or '-' for stdin): [{ ticket: number, gist: string, answer?: string, outOfScope?: boolean, appendOutOfScope?: string[], clearFog?: string[] }]."
      )
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Preview all ticket closures and atomic map body patch without writing.")
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService

      const parsedMap = yield* parseSingleRef(config.mapRef)
      const [resolvedMap] = yield* resolver.resolveRefs([parsedMap], shared.repo)

      const rawText = yield* Effect.tryPromise({
        try: async () =>
          config.from === "-" ? await Bun.stdin.text() : fs.readFileSync(config.from, "utf8"),
        catch: (err) =>
          new RefParseError({
            input: config.from,
            message: `Failed reading batch resolve file "${config.from}": ${String(err)}`,
            hint: "Pass a readable JSON file or '-' for stdin."
          })
      })

      const parsedJson = yield* Effect.try({
        try: () => JSON.parse(rawText) as unknown,
        catch: (err) =>
          new WayfinderConflictError({
            code: "INVALID_PLAN",
            message: `Batch resolve input is not valid JSON: ${String(err)}`,
            hint: "Expected JSON array: [{ ticket: number, gist: string, answer?: string, outOfScope?: boolean, appendOutOfScope?: string[], clearFog?: string[] }]."
          })
      })

      const entries = yield* Schema.decodeUnknownEffect(BatchResolvePlanSchema)(parsedJson).pipe(
        Effect.mapError(
          (err) =>
            new WayfinderConflictError({
              code: "INVALID_PLAN",
              message: `Batch resolve JSON failed schema validation: ${String(err)}`,
              hint: "Expected JSON array: [{ ticket: number, gist: string, answer?: string, outOfScope?: boolean, appendOutOfScope?: string[], clearFog?: string[] }]."
            })
        )
      )

      const res = yield* wf.resolveBatch(resolvedMap!.repo, resolvedMap!.number, entries, {
        dryRun: config.dryRun,
        allowExternal: shared.allowExternal
      })
      yield* emitOutput(renderBatchResolveResult(res, shared.format), shared)
    })
).pipe(
  Command.withDescription(
    "Resolve multiple tickets in one wave and patch the parent map's Decisions/Out-of-scope index in ONE atomic edit."
  )
)

const MAP_CHART_HELP_DESCRIPTION = [
  "Declaratively chart a Wayfinder map + child tickets + @key cross-refs + blockedBy DAG (dry-run unless --apply).",
  "",
  "Plan JSON schema (top-level keys; pass via `--from plan.json` or `--from -`, or print a template with `--example`):",
  '  title: string (required)',
  '  destination: string (required)',
  '  notes?: string (single markdown string, NOT an array)',
  '  notYetSpecified?: string[] | outOfScope?: string[] | existingMapNumber?: number',
  '  tickets: [{ key: string, title: string, type: "research"|"prototype"|"grilling"|"task", question: string, details?: string, blockedBy?: string[] }]',
  "",
  "Minimal JSON example:",
  MINIMAL_CHART_PLAN_EXAMPLE_JSON
].join("\n")

const mapChartCommand = Command.make(
  "chart",
  {
    from: Flag.String("from").pipe(
      Flag.optional,
      Flag.withDescription("Path to declarative JSON chart plan file, or '-' to read stdin.")
    ),
    example: Flag.Boolean("example").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print a ready-to-edit JSON chart plan template to stdout and exit.")
    ),
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Execute writes on GitHub. Defaults to dry-run preview so maps are never created unasked."
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      if (config.example) {
        yield* emitOutput(CHART_PLAN_EXAMPLE_JSON, shared)
        return
      }

      const fromPath = Option.getOrUndefined(config.from)
      if (!fromPath) {
        return yield* new RefParseError({
          input: "--from",
          message: "Missing required flag --from <plan.json|->.",
          hint: "Pass `--from plan.json` (or `--from -` for stdin), or run `bgh map chart --example` to print a starter JSON template."
        })
      }

      const resolver = yield* RepoResolver
      const wf = yield* WayfinderService

      const rawText = yield* Effect.tryPromise({
        try: async () =>
          fromPath === "-" ? await Bun.stdin.text() : fs.readFileSync(fromPath, "utf8"),
        catch: (err) =>
          new RefParseError({
            input: fromPath,
            message: `Failed reading chart plan "${fromPath}": ${String(err)}`,
            hint: "Pass a readable JSON file path or '-' to pipe JSON on stdin."
          })
      })

      const parsedJson = yield* Effect.try({
        try: () => JSON.parse(rawText) as unknown,
        catch: (err) =>
          new WayfinderConflictError({
            code: "INVALID_PLAN",
            message: `Chart plan is not valid JSON: ${String(err)}`,
            hint: "Run `bgh map chart --example` (or `bgh map chart --help`) for a valid JSON plan template."
          })
      })

      const plan = yield* Schema.decodeUnknownEffect(ChartMapPlanSchema)(parsedJson).pipe(
        Effect.mapError(
          (err) =>
            new WayfinderConflictError({
              code: "INVALID_PLAN",
              message: `Chart plan failed schema validation: ${String(err)}`,
              hint: "Required top-level fields: title (string), destination (string), notes? (string), tickets[{ key, title, type, question, details?, blockedBy? }]. Run `bgh map chart --example` for a starter template."
            })
        )
      )

      const repo = yield* resolver.resolveRepo(shared.repo)
      const res = yield* wf.chart(repo, plan, {
        apply: config.apply,
        allowExternal: shared.allowExternal
      })
      yield* emitOutput(renderChartResult(res, shared.format), shared)
    })
).pipe(
  Command.withShortDescription(
    "Declaratively chart a Wayfinder map + child tickets + @key cross-refs + blockedBy DAG (dry-run unless --apply)."
  ),
  Command.withDescription(MAP_CHART_HELP_DESCRIPTION)
)

export const mapCommand = Command.make("map").pipe(
  Command.withDescription(
    "Wayfinder map & issue-graph workflows (list, view, frontier, graph, audit, claim, unclaim, resolve, resolve-batch, chart)."
  ),
  Command.withSubcommands([
    mapListCommand,
    mapViewCommand,
    mapFrontierCommand,
    mapGraphCommand,
    mapAuditCommand,
    mapClaimCommand,
    mapUnclaimCommand,
    mapResolveCommand,
    mapResolveBatchCommand,
    mapChartCommand
  ])
)
