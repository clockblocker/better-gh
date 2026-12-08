import { Effect } from "effect"
import { WayfinderConflictError } from "../errors.ts"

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
