import { Effect } from "effect"
import { SyncConflictError, WayfinderConflictError } from "../errors.ts"

export interface MarkdownSection {
  readonly heading: string
  readonly level: number
  readonly startLine: number
  readonly endLine: number
  readonly directEndLine: number
  readonly content: string
  readonly directContent: string
}

export interface MapLinkedEntry {
  readonly title: string
  readonly url: string
  readonly number: number | null
  readonly gist: string
  readonly rawLine: string
}

export interface ParsedMapBody {
  readonly destination: string
  readonly notes: string
  readonly decisionsSoFar: ReadonlyArray<MapLinkedEntry>
  readonly notYetSpecified: ReadonlyArray<string>
  readonly outOfScope: ReadonlyArray<MapLinkedEntry>
  readonly rawSections: ReadonlyArray<MarkdownSection>
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/

/**
 * Parse markdown into top-level/nested heading sections while properly ignoring
 * headings inside fenced code blocks.
 */
export const parseMarkdownSections = (body: string): ReadonlyArray<MarkdownSection> => {
  const lines = body.replace(/\r\n/g, "\n").split("\n")
  const headings: Array<{ heading: string; level: number; line: number }> = []
  let activeFence: string | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fenceMatch = line.match(FENCE_RE)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (activeFence === null) {
        activeFence = marker[0]!
      } else if (marker[0] === activeFence) {
        activeFence = null
      }
      continue
    }
    if (activeFence !== null) continue

    const headingMatch = line.match(HEADING_RE)
    if (headingMatch) {
      headings.push({
        level: headingMatch[1]!.length,
        heading: headingMatch[2]!.trim(),
        line: i
      })
    }
  }

  return headings.map((h, idx) => {
    let endLine = lines.length
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.line
        break
      }
    }
    const directEndLine = idx + 1 < headings.length ? headings[idx + 1]!.line : lines.length
    const content = lines.slice(h.line + 1, endLine).join("\n").trim()
    const directContent = lines.slice(h.line + 1, directEndLine).join("\n").trim()
    return {
      heading: h.heading,
      level: h.level,
      startLine: h.line,
      endLine,
      directEndLine,
      content,
      directContent
    }
  })
}

const normalizeHeading = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

export const findSection = (
  body: string,
  sectionName: string
): MarkdownSection | undefined => {
  const target = normalizeHeading(sectionName)
  const sections = parseMarkdownSections(body)
  return (
    sections.find((s) => normalizeHeading(s.heading) === target) ??
    sections.find((s) => normalizeHeading(s.heading).includes(target))
  )
}

/**
 * Extract requested markdown sections cleanly:
 * - Never duplicates overlapping ancestor/descendant headings.
 * - If a parent H2 and one of its child H3s are BOTH requested (e.g. "Question,Verified Locations"),
 *   emits only the parent's direct content plus the explicitly requested child H3s — preventing
 *   unrequested sibling H3s from leaking and eliminating duplicate output.
 * - If `shallow: true`, always emits each section's direct content only (stopping before child headings).
 */
export const extractSections = (
  body: string,
  sectionNames: ReadonlyArray<string>,
  options?: { readonly shallow?: boolean }
): string => {
  const uniqueSections: Array<MarkdownSection> = []
  const seenStarts = new Set<number>()
  for (const name of sectionNames) {
    const sec = findSection(body, name)
    if (sec && !seenStarts.has(sec.startLine)) {
      seenStarts.add(sec.startLine)
      uniqueSections.push(sec)
    }
  }

  // Sort by document order for clean reading
  uniqueSections.sort((a, b) => a.startLine - b.startLine)

  const matched: Array<string> = []
  for (const sec of uniqueSections) {
    const hasRequestedDescendant = uniqueSections.some(
      (other) =>
        other.startLine > sec.startLine &&
        other.startLine < sec.endLine &&
        other.level > sec.level
    )
    const useDirect = Boolean(options?.shallow) || hasRequestedDescendant
    const text = useDirect ? sec.directContent : sec.content
    const hashes = "#".repeat(sec.level)
    matched.push(text ? `${hashes} ${sec.heading}\n\n${text}` : `${hashes} ${sec.heading}`)
  }
  return matched.join("\n\n")
}

const stripHtmlComments = (text: string): string =>
  text.replace(/<!--[\s\S]*?-->/g, "").trim()

export const extractPreview = (body: string, maxChars = 280): string => {
  if (!body.trim()) return ""
  // Prefer canonical Wayfinder sections when present
  const preferred = findSection(body, "Question") ?? findSection(body, "Destination")
  const source = preferred ? stripHtmlComments(preferred.content) : stripHtmlComments(body)
  const compact = source
    .replace(/^#+\s+.*$/gm, "")
    .replace(/^\s*(?:>\s*)+/gm, "")
    .replace(/\s+/g, " ")
    .trim()

  if (compact.length <= maxChars) return compact
  const slice = compact.slice(0, Math.max(0, maxChars - 1))
  const lastSpace = slice.lastIndexOf(" ")
  return `${(lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice).trimEnd()}…`
}

/**
 * Fallback parser for `Blocked by: #12, #13` / `Blocked by: https://.../issues/12`
 * lines when native GitHub issue dependencies aren't used.
 */
export const parseBodyBlockedBy = (body: string): ReadonlyArray<number> => {
  const nums = new Set<number>()
  const lines = body.replace(/\r\n/g, "\n").split("\n")
  let inFence = false
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?blocked\s+by(?:\*\*)?\s*:\s*(.+)$/i)
    if (!match) continue
    const rest = match[1]!
    for (const numMatch of rest.matchAll(/(?:#|\/issues\/)(\d+)\b/g)) {
      const n = Number.parseInt(numMatch[1]!, 10)
      if (Number.isSafeInteger(n) && n > 0) nums.add(n)
    }
  }
  return [...nums]
}

const LINKED_BULLET_RE = /^\s*[-*]\s+\[([^\]]+)\]\(([^)]+)\)(?:\s*[:—-]\s*(.*))?$/
const ISSUE_NUM_IN_URL_RE = /\/(?:issues|pull|pulls)\/(\d+)(?:[/?#]|$)/

const parseLinkedEntries = (content: string): ReadonlyArray<MapLinkedEntry> => {
  const cleaned = stripHtmlComments(content)
  if (!cleaned) return []
  const out: Array<MapLinkedEntry> = []
  for (const line of cleaned.split("\n")) {
    const m = line.match(LINKED_BULLET_RE)
    if (m) {
      const url = m[2]!.trim()
      const numMatch = url.match(ISSUE_NUM_IN_URL_RE)
      out.push({
        title: m[1]!.trim(),
        url,
        number: numMatch ? Number.parseInt(numMatch[1]!, 10) : null,
        gist: (m[3] ?? "").trim(),
        rawLine: line
      })
    } else {
      const bareMatch = line.match(/^\s*[-*]\s+#(\d+)(?:\s*[:—-]\s*(.*))?$/)
      if (bareMatch) {
        out.push({
          title: `#${bareMatch[1]!}`,
          url: `#${bareMatch[1]!}`,
          number: Number.parseInt(bareMatch[1]!, 10),
          gist: (bareMatch[2] ?? "").trim(),
          rawLine: line
        })
      }
    }
  }
  return out
}

const parseBulletList = (content: string): ReadonlyArray<string> => {
  const cleaned = stripHtmlComments(content)
  if (!cleaned) return []
  return cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- ") || l.startsWith("* "))
    .map((l) => l.slice(2).trim())
}

export const parseMapBody = (body: string): ParsedMapBody => {
  const rawSections = parseMarkdownSections(body)
  const destinationSec = findSection(body, "Destination")
  const notesSec = findSection(body, "Notes")
  const decisionsSec = findSection(body, "Decisions so far")
  const fogSec = findSection(body, "Not yet specified")
  const outOfScopeSec = findSection(body, "Out of scope")

  return {
    destination: destinationSec ? stripHtmlComments(destinationSec.content) : "",
    notes: notesSec ? stripHtmlComments(notesSec.content) : "",
    decisionsSoFar: decisionsSec ? parseLinkedEntries(decisionsSec.content) : [],
    notYetSpecified: fogSec ? parseBulletList(fogSec.content) : [],
    outOfScope: outOfScopeSec ? parseLinkedEntries(outOfScopeSec.content) : [],
    rawSections
  }
}

export interface PatchMapResolutionInput {
  readonly ticketNumber: number
  readonly ticketTitle: string
  readonly ticketUrl: string
  readonly gist: string
  readonly outOfScope?: boolean
  readonly appendOutOfScope?: ReadonlyArray<string>
  readonly clearFogPatterns?: ReadonlyArray<string>
}

export interface PatchMapResolutionResult {
  readonly body: string
  readonly alreadyPresent: boolean
  readonly removedFogCount: number
  readonly appendedOutOfScopeCount: number
  readonly targetSection: "Decisions so far" | "Out of scope"
}

const appendLineToSection = (
  lines: ReadonlyArray<string>,
  sectionTitle: string,
  entryLine: string
): Array<string> => {
  const currentBody = lines.join("\n")
  const sec = findSection(currentBody, sectionTitle)
  if (!sec) {
    // Append the section cleanly at the bottom if the map omitted it
    const suffix = currentBody.endsWith("\n") ? "" : "\n"
    return `${currentBody}${suffix}\n## ${sectionTitle}\n\n${entryLine}\n`.split("\n")
  }
  // Insert just before the next heading (trimming trailing blank lines inside the section)
  let insertAt = sec.endLine
  while (insertAt > sec.startLine + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt--
  }
  const prevLine = lines[insertAt - 1] ?? ""
  const needsLeadingBlank =
    prevLine.startsWith("##") || prevLine.trim().endsWith("-->")
  const next = [...lines]
  next.splice(insertAt, 0, ...(needsLeadingBlank ? ["", entryLine] : [entryLine]))
  return next
}

/**
 * Safely and idempotently appends a context pointer to a Wayfinder map's
 * `## Decisions so far` (or `## Out of scope`) section, optionally appends
 * additional deferred bullets to `## Out of scope`, and optionally clears
 * graduated bullets from `## Not yet specified`.
 */
export const patchMapBodyForResolution = (
  body: string,
  input: PatchMapResolutionInput
): Effect.Effect<PatchMapResolutionResult, WayfinderConflictError> =>
  Effect.gen(function* () {
    const normalized = body.replace(/\r\n/g, "\n")
    const targetSection = input.outOfScope ? "Out of scope" : "Decisions so far"
    const entryLine = `- [${input.ticketTitle}](${input.ticketUrl}): ${input.gist.trim()}`

    const parsed = parseMapBody(normalized)
    const existingEntries = input.outOfScope ? parsed.outOfScope : parsed.decisionsSoFar
    const alreadyPresent = existingEntries.some(
      (e) => e.number === input.ticketNumber || e.url === input.ticketUrl
    )

    let lines = normalized.split("\n")

    if (!alreadyPresent) {
      lines = appendLineToSection(lines, targetSection, entryLine)
    }

    let appendedOutOfScopeCount = 0
    if (input.appendOutOfScope && input.appendOutOfScope.length > 0) {
      const oosSec = findSection(lines.join("\n"), "Out of scope")
      const existingOutOfScopeBullets = new Set(
        (oosSec ? parseBulletList(oosSec.content) : []).map((b) => b.trim().toLowerCase())
      )
      for (const rawNote of input.appendOutOfScope) {
        const cleaned = rawNote.trim().replace(/^[-*]\s+/, "").trim()
        if (!cleaned) continue
        const key = cleaned.toLowerCase()
        if (existingOutOfScopeBullets.has(key)) continue
        lines = appendLineToSection(lines, "Out of scope", `- ${cleaned}`)
        existingOutOfScopeBullets.add(key)
        appendedOutOfScopeCount++
      }
    }

    let removedFogCount = 0
    if (input.clearFogPatterns && input.clearFogPatterns.length > 0) {
      const currentBody = lines.join("\n")
      const fogSec = findSection(currentBody, "Not yet specified")
      if (fogSec) {
        const lowerPatterns = input.clearFogPatterns
          .map((p) => p.trim().toLowerCase())
          .filter((p) => p.length > 0)
        if (lowerPatterns.length > 0) {
          const before = lines.slice(0, fogSec.startLine + 1)
          const middle = lines.slice(fogSec.startLine + 1, fogSec.endLine)
          const after = lines.slice(fogSec.endLine)
          const filteredMiddle = middle.filter((line) => {
            const trimmed = line.trim()
            if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) return true
            const lower = trimmed.toLowerCase()
            const matched = lowerPatterns.some((pat) => lower.includes(pat))
            if (matched) removedFogCount++
            return !matched
          })
          lines = [...before, ...filteredMiddle, ...after]
        }
      }
    }

    return {
      body: lines.join("\n"),
      alreadyPresent,
      removedFogCount,
      appendedOutOfScopeCount,
      targetSection
    }
  })

export const renderWayfinderMapBody = (spec: {
  readonly destination: string
  readonly notes?: string
  readonly notYetSpecified?: ReadonlyArray<string>
  readonly outOfScope?: ReadonlyArray<string>
}): string => {
  const parts: Array<string> = [
    "## Destination",
    "",
    spec.destination.trim(),
    "",
    "## Notes",
    "",
    (spec.notes ?? "Follow the repo's issue-tracker conventions and the wayfinder skill.").trim(),
    "",
    "## Decisions so far",
    "",
    "<!-- the index: one line per closed ticket, enough to judge relevance, then zoom the link for the detail the ticket holds -->",
    "",
    "## Not yet specified",
    ""
  ]

  if (spec.notYetSpecified && spec.notYetSpecified.length > 0) {
    for (const item of spec.notYetSpecified) {
      parts.push(`- ${item.trim()}`)
    }
  } else {
    parts.push("<!-- fog of war: in-scope areas not yet sharp enough to ticket -->")
  }

  parts.push("", "## Out of scope", "")
  if (spec.outOfScope && spec.outOfScope.length > 0) {
    for (const item of spec.outOfScope) {
      parts.push(`- ${item.trim()}`)
    }
  } else {
    parts.push("<!-- work consciously ruled beyond the destination -->")
  }

  return `${parts.join("\n")}\n`
}

/**
 * Normalize markdown for idempotent comparison:
 * converts CRLF/CR to LF and ensures a single trailing newline (empty stays empty).
 */
export const normalizeMarkdownForCompare = (text: string): string => {
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const trimmedEnd = lf.replace(/\n+$/, "")
  return trimmedEnd.length === 0 ? "" : `${trimmedEnd}\n`
}

export interface ReplaceBetweenResult {
  readonly body: string
  readonly changed: boolean
  readonly mode: "replaced" | "appended"
}

/**
 * Replace content between `<startMarker>` and `<endMarker>` (inclusive) inside an issue/PR body,
 * or append the delimited block cleanly at the end if absent.
 * Preserves unrelated manual notes outside the markers and detects no-op updates.
 */
export const replaceBetweenMarkers = (
  existingBody: string,
  startMarker: string,
  endMarker: string,
  replacement: string
): Effect.Effect<ReplaceBetweenResult, SyncConflictError> =>
  Effect.gen(function* () {
    const normBody = existingBody.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const normRepl = replacement.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const trimmedRepl = normRepl.trim()
    const alreadyWrapped =
      trimmedRepl.startsWith(startMarker) && trimmedRepl.endsWith(endMarker)
    const inner = normRepl.replace(/^\n+|\n+$/g, "")
    const block = alreadyWrapped
      ? trimmedRepl
      : inner.length === 0
        ? `${startMarker}\n${endMarker}`
        : `${startMarker}\n${inner}\n${endMarker}`

    const startIdx = normBody.indexOf(startMarker)
    let nextBody: string
    let mode: "replaced" | "appended"

    if (startIdx !== -1) {
      const endIdx = normBody.indexOf(endMarker, startIdx + startMarker.length)
      if (endIdx === -1) {
        return yield* new SyncConflictError({
          code: "UNCLOSED_MARKER",
          message: `Found start marker "${startMarker}" without matching end marker "${endMarker}".`,
          hint: `Add the missing "${endMarker}" marker to the body before running --replace-between.`
        })
      }
      nextBody =
        normBody.slice(0, startIdx) + block + normBody.slice(endIdx + endMarker.length)
      mode = "replaced"
    } else {
      if (normBody.includes(endMarker)) {
        return yield* new SyncConflictError({
          code: "ORPHAN_END_MARKER",
          message: `Found end marker "${endMarker}" without matching start marker "${startMarker}".`,
          hint: `Restore the missing "${startMarker}" marker or remove the orphan "${endMarker}".`
        })
      }
      const trimmedExisting = normBody.replace(/\n+$/, "")
      nextBody =
        trimmedExisting.length === 0 ? `${block}\n` : `${trimmedExisting}\n\n${block}\n`
      mode = "appended"
    }

    const changed =
      normalizeMarkdownForCompare(normBody) !== normalizeMarkdownForCompare(nextBody)
    return {
      body: normalizeMarkdownForCompare(nextBody),
      changed,
      mode
    }
  })

type DiffOp =
  | { readonly type: "equal"; readonly line: string }
  | { readonly type: "delete"; readonly line: string }
  | { readonly type: "insert"; readonly line: string }

const splitNormalizedLines = (text: string): ReadonlyArray<string> => {
  const norm = normalizeMarkdownForCompare(text)
  if (norm.length === 0) return []
  return norm.slice(0, -1).split("\n")
}

const computeMyersOps = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>
): ReadonlyArray<DiffOp> => {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((line) => ({ type: "insert", line }))
  if (m === 0) return a.map((line) => ({ type: "delete", line }))

  const maxD = Math.min(n + m, 2000)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Array<Int32Array> = []

  let foundD = -1
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!
      } else {
        x = v[k - 1 + offset]! + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[k + offset] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD !== -1) break
  }

  if (foundD === -1) {
    return [
      ...a.map((line): DiffOp => ({ type: "delete", line })),
      ...b.map((line): DiffOp => ({ type: "insert", line }))
    ]
  }

  const revOps: Array<DiffOp> = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d]!
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && prev[k - 1 + offset]! < prev[k + 1 + offset]!)) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = prev[prevK + offset]!
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      revOps.push({ type: "equal", line: a[x - 1]! })
      x--
      y--
    }
    if (x === prevX) {
      revOps.push({ type: "insert", line: b[y - 1]! })
      y--
    } else {
      revOps.push({ type: "delete", line: a[x - 1]! })
      x--
    }
  }
  while (x > 0 && y > 0) {
    revOps.push({ type: "equal", line: a[x - 1]! })
    x--
    y--
  }

  revOps.reverse()
  return revOps
}

/**
 * Generate a standard unified diff between two markdown strings (after normalizing line endings).
 * Returns an empty string if the normalized inputs are identical.
 */
export const createUnifiedDiff = (
  oldText: string,
  newText: string,
  label: string,
  contextLines = 3
): string => {
  const oldLines = splitNormalizedLines(oldText)
  const newLines = splitNormalizedLines(newText)

  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix)
  const midNew = newLines.slice(prefix, newLines.length - suffix)
  if (midOld.length === 0 && midNew.length === 0) return ""

  const ops: Array<DiffOp> = [
    ...oldLines.slice(0, prefix).map((line): DiffOp => ({ type: "equal", line })),
    ...computeMyersOps(midOld, midNew),
    ...oldLines.slice(oldLines.length - suffix).map((line): DiffOp => ({ type: "equal", line }))
  ]

  // Map each op to its 1-based line coordinates before the op
  const coords: Array<{ oldLine: number; newLine: number }> = []
  let o = 1
  let n = 1
  for (const op of ops) {
    coords.push({ oldLine: o, newLine: n })
    if (op.type === "equal") {
      o++
      n++
    } else if (op.type === "delete") {
      o++
    } else {
      n++
    }
  }

  // Group changed op ranges with surrounding context lines
  const ranges: Array<{ start: number; end: number }> = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type === "equal") continue
    const start = Math.max(0, i - contextLines)
    const end = Math.min(ops.length - 1, i + contextLines)
    const last = ranges[ranges.length - 1]
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  const out: Array<string> = [`--- a/${label}`, `+++ b/${label}`]
  for (const r of ranges) {
    let oldCount = 0
    let newCount = 0
    const hunkLines: Array<string> = []
    for (let i = r.start; i <= r.end; i++) {
      const op = ops[i]!
      if (op.type === "equal") {
        oldCount++
        newCount++
        hunkLines.push(` ${op.line}`)
      } else if (op.type === "delete") {
        oldCount++
        hunkLines.push(`-${op.line}`)
      } else {
        newCount++
        hunkLines.push(`+${op.line}`)
      }
    }
    const firstCoord = coords[r.start]!
    const oldStart = oldCount === 0 ? Math.max(0, firstCoord.oldLine - 1) : firstCoord.oldLine
    const newStart = newCount === 0 ? Math.max(0, firstCoord.newLine - 1) : firstCoord.newLine
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    out.push(...hunkLines)
  }

  return `${out.join("\n")}\n`
}
