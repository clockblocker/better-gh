import { Effect, Schema } from "effect"
import { WayfinderConflictError } from "../errors.ts"
import type { LinkedIssueRef, NormalizedIssue } from "./issue.ts"
import { parseBodyBlockedBy, parseMapBody, type ParsedMapBody } from "./markdown.ts"

export type WayfinderTicketType =
  | "research"
  | "prototype"
  | "grilling"
  | "task"
  | "map"
  | "unknown"

export type TicketStatus = "frontier" | "claimed" | "blocked" | "closed" | "submap"

export interface ClassifiedTicket {
  readonly issue: NormalizedIssue
  readonly ticketType: WayfinderTicketType
  readonly status: TicketStatus
  readonly openBlockers: ReadonlyArray<LinkedIssueRef>
  readonly closedBlockers: ReadonlyArray<LinkedIssueRef>
  readonly bodyFallbackBlockers: ReadonlyArray<number>
  readonly children: ReadonlyArray<ClassifiedTicket>
}

export interface MapSummaryCounts {
  readonly total: number
  readonly frontier: number
  readonly claimed: number
  readonly blocked: number
  readonly closed: number
  readonly submaps: number
}

export interface WayfinderMapTree {
  readonly map: NormalizedIssue
  readonly parsedBody: ParsedMapBody
  readonly tickets: ReadonlyArray<ClassifiedTicket>
  readonly counts: MapSummaryCounts
}

export interface MapAuditFinding {
  readonly severity: "error" | "warn" | "info"
  readonly code:
    | "UNINDEXED_CLOSED"
    | "OPEN_IN_DECISIONS"
    | "CYCLE"
    | "MISSING_WAYFINDER_LABEL"
    | "NON_WAYFINDER_LABEL"
    | "DUPLICATE_TITLE"
    | "EXTERNAL_OPEN_BLOCKER"
    | "CLAIMED_TICKET"
  readonly message: string
  readonly issueNumbers: ReadonlyArray<number>
  readonly hint: string
}

export interface MapAuditReport {
  readonly mapNumber: number
  readonly mapTitle: string
  readonly healthy: boolean
  readonly findings: ReadonlyArray<MapAuditFinding>
}

export const WAYFINDER_LABELS: Record<
  "wayfinder:map" | "wayfinder:research" | "wayfinder:prototype" | "wayfinder:grilling" | "wayfinder:task",
  { readonly color: string; readonly description: string }
> = {
  "wayfinder:map": {
    color: "1D76DB",
    description: "Wayfinder shared map issue holding destination, decisions index, and fog"
  },
  "wayfinder:research": {
    color: "0E8A16",
    description: "Wayfinder AFK research decision ticket"
  },
  "wayfinder:prototype": {
    color: "5319E7",
    description: "Wayfinder HITL prototype decision ticket"
  },
  "wayfinder:grilling": {
    color: "FBCA04",
    description: "Wayfinder HITL grilling & domain-modeling decision ticket"
  },
  "wayfinder:task": {
    color: "D93F0B",
    description: "Wayfinder prerequisite task ticket unblocking a decision"
  }
}

export const extractWayfinderType = (labels: ReadonlyArray<string>): WayfinderTicketType => {
  for (const raw of labels) {
    const l = raw.toLowerCase()
    if (l === "wayfinder:map") return "map"
    if (l === "wayfinder:research") return "research"
    if (l === "wayfinder:prototype") return "prototype"
    if (l === "wayfinder:grilling") return "grilling"
    if (l === "wayfinder:task") return "task"
  }
  return "unknown"
}

export const classifyTicket = (
  issue: NormalizedIssue,
  knownByNumber: ReadonlyMap<number, NormalizedIssue>
): ClassifiedTicket => {
  const ticketType = extractWayfinderType(issue.labels)

  // Native GitHub dependencies: separate OPEN vs CLOSED blockers!
  // (Fixes the notorious `gh issue view --json blockedBy` pitfall that mixes closed blockers!)
  const openBlockers: Array<LinkedIssueRef> = []
  const closedBlockers: Array<LinkedIssueRef> = []
  const seenBlockerNums = new Set<number>()

  for (const dep of issue.blockedBy) {
    seenBlockerNums.add(dep.number)
    if (dep.state === "OPEN") {
      openBlockers.push(dep)
    } else {
      closedBlockers.push(dep)
    }
  }

  // Fallback: body `Blocked by: #n` lines for repos/tickets without native deps
  const bodyFallbackBlockers: Array<number> = []
  for (const num of parseBodyBlockedBy(issue.body)) {
    if (seenBlockerNums.has(num) || num === issue.number) continue
    bodyFallbackBlockers.push(num)
    const sibling = knownByNumber.get(num)
    if (sibling) {
      const ref: LinkedIssueRef = {
        number: sibling.number,
        title: sibling.title,
        state: sibling.state,
        url: sibling.url
      }
      if (sibling.state === "OPEN") {
        openBlockers.push(ref)
      } else {
        closedBlockers.push(ref)
      }
    } else {
      // Unknown external blocker referenced in body: conservatively treat as open
      openBlockers.push({
        number: num,
        title: `#${num} (body ref)`,
        state: "OPEN",
        url: `https://github.com/${issue.repo.owner}/${issue.repo.name}/issues/${num}`
      })
    }
  }

  const children = issue.subIssues.map((child) => classifyTicket(child, knownByNumber))

  let status: TicketStatus
  if (issue.state === "CLOSED") {
    status = "closed"
  } else if (ticketType === "map" || issue.subIssues.length > 0) {
    status = "submap"
  } else if (issue.assignees.length > 0) {
    status = "claimed"
  } else if (openBlockers.length > 0) {
    status = "blocked"
  } else {
    status = "frontier"
  }

  return {
    issue,
    ticketType,
    status,
    openBlockers,
    closedBlockers,
    bodyFallbackBlockers,
    children
  }
}

const collectAllIssues = (root: NormalizedIssue, acc: Map<number, NormalizedIssue>): void => {
  acc.set(root.number, root)
  for (const child of root.subIssues) {
    collectAllIssues(child, acc)
  }
}

export const flattenClassifiedTickets = (
  tickets: ReadonlyArray<ClassifiedTicket>
): ReadonlyArray<ClassifiedTicket> => {
  const out: Array<ClassifiedTicket> = []
  const visit = (list: ReadonlyArray<ClassifiedTicket>) => {
    for (const t of list) {
      out.push(t)
      if (t.children.length > 0) visit(t.children)
    }
  }
  visit(tickets)
  return out
}

export const buildWayfinderMapTree = (mapIssue: NormalizedIssue): WayfinderMapTree => {
  const known = new Map<number, NormalizedIssue>()
  collectAllIssues(mapIssue, known)

  const tickets = mapIssue.subIssues.map((child) => classifyTicket(child, known))
  const parsedBody = parseMapBody(mapIssue.body)

  let frontier = 0
  let claimed = 0
  let blocked = 0
  let closed = 0
  let submaps = 0

  for (const t of tickets) {
    switch (t.status) {
      case "frontier":
        frontier++
        break
      case "claimed":
        claimed++
        break
      case "blocked":
        blocked++
        break
      case "closed":
        closed++
        break
      case "submap":
        submaps++
        break
    }
  }

  return {
    map: mapIssue,
    parsedBody,
    tickets,
    counts: {
      total: tickets.length,
      frontier,
      claimed,
      blocked,
      closed,
      submaps
    }
  }
}

export const computeFrontier = (
  tree: WayfinderMapTree,
  options?: {
    readonly type?: WayfinderTicketType
    readonly includeNested?: boolean
  }
): ReadonlyArray<ClassifiedTicket> => {
  const pool = options?.includeNested
    ? flattenClassifiedTickets(tree.tickets)
    : tree.tickets

  return pool.filter((t) => {
    if (t.status !== "frontier") return false
    if (options?.type && t.ticketType !== options.type) return false
    return true
  })
}

/**
 * Detect dependency cycles among classified tickets using 3-color DFS.
 */
export const detectDependencyCycles = (
  tickets: ReadonlyArray<ClassifiedTicket>
): ReadonlyArray<ReadonlyArray<number>> => {
  const flat = flattenClassifiedTickets(tickets)
  const adjacency = new Map<number, ReadonlyArray<number>>()
  const nodeSet = new Set(flat.map((t) => t.issue.number))

  for (const t of flat) {
    const deps = t.openBlockers
      .map((b) => b.number)
      .filter((n) => nodeSet.has(n))
    adjacency.set(t.issue.number, deps)
  }

  const color = new Map<number, 0 | 1 | 2>() // 0=white, 1=gray, 2=black
  const stack: Array<number> = []
  const cycles: Array<ReadonlyArray<number>> = []
  const cycleKeys = new Set<string>()

  const dfs = (u: number) => {
    color.set(u, 1)
    stack.push(u)
    for (const v of adjacency.get(u) ?? []) {
      const c = color.get(v) ?? 0
      if (c === 1) {
        const idx = stack.indexOf(v)
        if (idx !== -1) {
          const cycle = [...stack.slice(idx), v]
          const key = [...cycle].slice(0, -1).sort((a, b) => a - b).join(",")
          if (!cycleKeys.has(key)) {
            cycleKeys.add(key)
            cycles.push(cycle)
          }
        }
      } else if (c === 0) {
        dfs(v)
      }
    }
    stack.pop()
    color.set(u, 2)
  }

  for (const n of nodeSet) {
    if ((color.get(n) ?? 0) === 0) dfs(n)
  }
  return cycles
}

/**
 * Audit a Wayfinder map for drift, cycle errors, duplicate titles, label hygiene,
 * and unindexed closed tickets.
 */
export const auditMap = (tree: WayfinderMapTree): MapAuditReport => {
  const findings: Array<MapAuditFinding> = []
  const allTickets = flattenClassifiedTickets(tree.tickets)
  const childNums = new Set(allTickets.map((t) => t.issue.number))

  const indexedNums = new Set<number>()
  for (const entry of [...tree.parsedBody.decisionsSoFar, ...tree.parsedBody.outOfScope]) {
    if (entry.number !== null) indexedNums.add(entry.number)
  }

  // 1. Dependency cycles
  const cycles = detectDependencyCycles(tree.tickets)
  for (const cycle of cycles) {
    findings.push({
      severity: "error",
      code: "CYCLE",
      message: `Dependency cycle detected: ${cycle.map((n) => `#${n}`).join(" -> ")}`,
      issueNumbers: cycle,
      hint: "Remove one blocking edge with `better-gh issue link` to break the cycle."
    })
  }

  // 2. Closed tickets missing from Decisions so far / Out of scope
  for (const t of tree.tickets) {
    if (t.issue.state === "CLOSED" && !indexedNums.has(t.issue.number)) {
      findings.push({
        severity: "warn",
        code: "UNINDEXED_CLOSED",
        message: `Closed ticket #${t.issue.number} ("${t.issue.title}") is not linked in Decisions so far or Out of scope.`,
        issueNumbers: [t.issue.number],
        hint: `Run \`better-gh map resolve ${t.issue.number} --map ${tree.map.number} --gist "..."\` (or edit the map body).`
      })
    }
  }

  // 3. Open tickets prematurely listed in Decisions so far / Out of scope
  const ticketByNum = new Map(allTickets.map((t) => [t.issue.number, t]))
  for (const entry of [...tree.parsedBody.decisionsSoFar, ...tree.parsedBody.outOfScope]) {
    if (entry.number !== null) {
      const t = ticketByNum.get(entry.number)
      if (t && t.issue.state === "OPEN") {
        findings.push({
          severity: "warn",
          code: "OPEN_IN_DECISIONS",
          message: `Ticket #${entry.number} ("${t.issue.title}") is listed in map decisions/out-of-scope but is still OPEN.`,
          issueNumbers: [entry.number],
          hint: `Close #${entry.number} or remove it from the map's resolved list.`
        })
      }
    }
  }

  // 4. Label hygiene
  for (const t of allTickets) {
    if (t.ticketType === "unknown") {
      findings.push({
        severity: "warn",
        code: "MISSING_WAYFINDER_LABEL",
        message: `Child #${t.issue.number} ("${t.issue.title}") lacks a wayfinder:<type> label.`,
        issueNumbers: [t.issue.number],
        hint: "Add one of wayfinder:research, wayfinder:prototype, wayfinder:grilling, wayfinder:task."
      })
    }
    const extraLabels = t.issue.labels.filter((l) => !l.toLowerCase().startsWith("wayfinder:"))
    if (extraLabels.length > 0) {
      findings.push({
        severity: "info",
        code: "NON_WAYFINDER_LABEL",
        message: `Child #${t.issue.number} has non-wayfinder label(s): ${extraLabels.join(", ")}.`,
        issueNumbers: [t.issue.number],
        hint: "Wayfinder convention: map tickets carry only wayfinder:* labels."
      })
    }
  }

  // 5. Duplicate titles
  const titleMap = new Map<string, Array<number>>()
  for (const t of allTickets) {
    const key = t.issue.title.trim().toLowerCase().replace(/\s+/g, " ")
    const list = titleMap.get(key) ?? []
    list.push(t.issue.number)
    titleMap.set(key, list)
  }
  for (const [title, nums] of titleMap) {
    if (nums.length > 1) {
      findings.push({
        severity: "warn",
        code: "DUPLICATE_TITLE",
        message: `Duplicate ticket title "${title}" across ${nums.map((n) => `#${n}`).join(", ")}.`,
        issueNumbers: nums,
        hint: "Close or merge duplicate tickets (known multi-session Wayfinder drift)."
      })
    }
  }

  // 6. External open blockers & claimed tickets
  for (const t of allTickets) {
    const external = t.openBlockers.filter((b) => !childNums.has(b.number))
    if (external.length > 0) {
      findings.push({
        severity: "info",
        code: "EXTERNAL_OPEN_BLOCKER",
        message: `Ticket #${t.issue.number} is blocked by external open issue(s): ${external.map((b) => `#${b.number}`).join(", ")}.`,
        issueNumbers: [t.issue.number, ...external.map((b) => b.number)],
        hint: "Verify external blockers are tracked or closed before picking this ticket."
      })
    }
    if (t.status === "claimed") {
      findings.push({
        severity: "info",
        code: "CLAIMED_TICKET",
        message: `Ticket #${t.issue.number} is currently claimed by ${t.issue.assignees.map((a) => `@${a}`).join(", ")}.`,
        issueNumbers: [t.issue.number],
        hint: "If abandoned, unassign it so it returns to the frontier."
      })
    }
  }

  const healthy = !findings.some((f) => f.severity === "error" || f.severity === "warn")

  return {
    mapNumber: tree.map.number,
    mapTitle: tree.map.title,
    healthy,
    findings
  }
}

// --- Declarative Chart Plan Schema (Effect Schema!) ---

export const ChartTicketPlanSchema = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  type: Schema.Literals(["research", "prototype", "grilling", "task"]),
  question: Schema.String,
  details: Schema.optional(Schema.String),
  blockedBy: Schema.optional(Schema.Array(Schema.String))
})

export const ChartMapPlanSchema = Schema.Struct({
  title: Schema.String,
  destination: Schema.String,
  notes: Schema.optional(Schema.String),
  notYetSpecified: Schema.optional(Schema.Array(Schema.String)),
  outOfScope: Schema.optional(Schema.Array(Schema.String)),
  existingMapNumber: Schema.optional(Schema.Number),
  tickets: Schema.Array(ChartTicketPlanSchema)
})

export type ChartTicketPlan = typeof ChartTicketPlanSchema.Type
export type ChartMapPlan = typeof ChartMapPlanSchema.Type

export const MINIMAL_CHART_PLAN_EXAMPLE_OBJ: ChartMapPlan = {
  title: "Map: Example Effort",
  destination: "Clear decision ready for implementation PRs.",
  notes: "Optional context string (not an array).",
  notYetSpecified: ["Follow-up area still in fog"],
  outOfScope: ["Items explicitly out of scope"],
  tickets: [
    {
      key: "t1",
      title: "Gather baseline measurements",
      type: "research",
      question: "What are the top hot spots?"
    },
    {
      key: "t2",
      title: "Pick layout strategy",
      type: "prototype",
      question: "Given [@t1], which layout scales best?",
      details: "Optional markdown body section.",
      blockedBy: ["t1"]
    }
  ]
}

export const MINIMAL_CHART_PLAN_EXAMPLE_JSON: string = JSON.stringify(
  MINIMAL_CHART_PLAN_EXAMPLE_OBJ,
  null,
  2
)

export const CHART_PLAN_EXAMPLE_OBJ: ChartMapPlan = {
  title: "Map: Example Effort",
  destination: "Clear architectural decision ready for implementation PRs.",
  notes: "Target owner/repo. Follow wayfinder skill.",
  notYetSpecified: ["Follow-up area still in fog"],
  outOfScope: ["Items explicitly beyond this effort"],
  tickets: [
    {
      key: "bench",
      title: "Gather baseline compile-time numbers",
      type: "research",
      question: "What are the top 5 exclusive frontend hot spots?"
    },
    {
      key: "design",
      title: "Decide pack-free layout strategy",
      type: "prototype",
      question: "Given [@bench], which layout avoids O(N^2) symbol blowup?",
      details: "### Related\n- Depends on @bench",
      blockedBy: ["bench"]
    }
  ]
}

export const CHART_PLAN_EXAMPLE_JSON: string = JSON.stringify(CHART_PLAN_EXAMPLE_OBJ, null, 2)

/**
 * Validates a declarative ChartMapPlan BEFORE sending any write requests to GitHub:
 * - Unique symbolic keys
 * - Valid `blockedBy` references (`@key`, `key`, or `#123`)
 * - Acyclic dependency DAG (no circular blockers!)
 */
export const validateChartPlan = (
  plan: ChartMapPlan
): Effect.Effect<ChartMapPlan, WayfinderConflictError> =>
  Effect.gen(function* () {
    const keys = new Set<string>()
    for (const t of plan.tickets) {
      if (!/^[a-zA-Z0-9_-]+$/.test(t.key)) {
        return yield* new WayfinderConflictError({
          code: "INVALID_PLAN",
          message: `Invalid ticket key "${t.key}". Keys must match /^[a-zA-Z0-9_-]+$/.`,
          hint: "Use short symbolic identifiers like 't1', 'inline-policy', 'enum-lookup'."
        })
      }
      if (keys.has(t.key)) {
        return yield* new WayfinderConflictError({
          code: "INVALID_PLAN",
          message: `Duplicate ticket key "${t.key}" in chart plan.`,
          hint: "Every ticket in a chart plan must have a unique key."
        })
      }
      keys.add(t.key)
    }

    const adj = new Map<string, Array<string>>()
    for (const t of plan.tickets) {
      const localDeps: Array<string> = []
      for (const rawDep of t.blockedBy ?? []) {
        const dep = rawDep.trim()
        if (/^#?\d+$/.test(dep)) {
          continue // existing GitHub issue number
        }
        const normalizedKey = dep.startsWith("@") ? dep.slice(1) : dep
        if (normalizedKey === t.key) {
          return yield* new WayfinderConflictError({
            code: "CYCLE_DETECTED",
            message: `Ticket "${t.key}" cannot block itself.`,
            hint: `Remove "${rawDep}" from "${t.key}".blockedBy.`
          })
        }
        if (!keys.has(normalizedKey)) {
          return yield* new WayfinderConflictError({
            code: "INVALID_PLAN",
            message: `Ticket "${t.key}" references unknown blocker "${rawDep}".`,
            hint: `Use one of [${[...keys].join(", ")}] or an existing issue number like "#123".`
          })
        }
        localDeps.push(normalizedKey)
      }
      adj.set(t.key, localDeps)
    }

    // Cycle check across symbolic tickets
    const color = new Map<string, 0 | 1 | 2>()
    const stack: Array<string> = []
    const visit = (u: string): ReadonlyArray<string> | null => {
      color.set(u, 1)
      stack.push(u)
      for (const v of adj.get(u) ?? []) {
        const c = color.get(v) ?? 0
        if (c === 1) {
          return [...stack.slice(stack.indexOf(v)), v]
        }
        if (c === 0) {
          const found = visit(v)
          if (found) return found
        }
      }
      stack.pop()
      color.set(u, 2)
      return null
    }

    for (const key of keys) {
      if ((color.get(key) ?? 0) === 0) {
        const cycle = visit(key)
        if (cycle) {
          return yield* new WayfinderConflictError({
            code: "CYCLE_DETECTED",
            message: `Cycle in chart plan dependencies: ${cycle.join(" -> ")}`,
            hint: "Break the cycle in blockedBy before running `map chart --apply`."
          })
        }
      }
    }

    return plan
  })

/**
 * Replaces symbolic `@key` references in ticket bodies after issues are created:
 * - `[@key]` -> `[<Title>](<url>)` (Wayfinder "Refer by name" convention!)
 * - `@key` -> `#<number>`
 */
export const interpolateTicketRefs = (
  text: string,
  resolved: ReadonlyMap<string, { readonly number: number; readonly title: string; readonly url: string }>
): string => {
  let out = text.replace(/\[@([a-zA-Z0-9_-]+)\]/g, (full, key: string) => {
    const target = resolved.get(key)
    return target ? `[${target.title}](${target.url})` : full
  })
  out = out.replace(/(?<![a-zA-Z0-9_])@([a-zA-Z0-9_-]+)\b/g, (full, key: string) => {
    const target = resolved.get(key)
    return target ? `#${target.number}` : full
  })
  return out
}

export const renderTicketBody = (ticket: ChartTicketPlan): string => {
  const parts = ["## Question", "", ticket.question.trim()]
  if (ticket.details && ticket.details.trim().length > 0) {
    parts.push("", ticket.details.trim())
  }
  return `${parts.join("\n")}\n`
}
