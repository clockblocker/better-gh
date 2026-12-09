import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CommentItem } from "../../domain/issue.ts"
import { extractPreview, extractSections, parseMarkdownSections } from "../../domain/markdown.ts"
import { parseSingleRef } from "../../domain/ref.ts"
import { RefParseError } from "../../errors.ts"
import { paginateBlocks, type DetailLevel } from "../../format/render.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { RepoResolver } from "../../services/RepoResolver.ts"
import { emitOutput, parseCommaList, readSharedConfig } from "../shared.ts"

const extractMarker = (body: string): string | null => {
  const m = body.match(/<!--\s*([a-zA-Z0-9_.:/-]+)\s*-->/)
  return m ? m[0] : null
}

const formatSize = (chars: number): string =>
  chars >= 1024 ? `${(chars / 1024).toFixed(1)}KB` : `${chars}B`

const grepLines = (
  text: string,
  pattern: string,
  contextLines: number
): { readonly matchCount: number; readonly snippet: string } => {
  let re: RegExp
  try {
    re = new RegExp(pattern, "i")
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const hitIndices: Array<number> = []
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) hitIndices.push(i)
  }
  if (hitIndices.length === 0) return { matchCount: 0, snippet: "" }

  const ranges: Array<[number, number]> = []
  for (const idx of hitIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(lines.length - 1, idx + contextLines)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end)
    } else {
      ranges.push([start, end])
    }
  }

  const out: Array<string> = []
  for (const [start, end] of ranges) {
    if (out.length > 0) out.push("---")
    for (let i = start; i <= end; i++) {
      const mark = hitIndices.includes(i) ? ">" : " "
      out.push(`${mark} ${String(i + 1).padStart(4, " ")} | ${lines[i]!}`)
    }
  }
  return { matchCount: hitIndices.length, snippet: out.join("\n") }
}

export const commentsCommand = Command.make(
  "comments",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Issue or PR number, owner/repo#number, or GitHub URL.")
    ),
    detail: Flag.Literals("detail", ["index", "summary", "full"]).pipe(
      Flag.withAlias("d"),
      Flag.optional,
      Flag.withDescription(
        "Detail level: index (metadata/markers/headings), summary (preview), or full (default: index unless a selector/section/grep is passed)."
      )
    ),
    index: Flag.Int("index").pipe(
      Flag.withAlias("i"),
      Flag.optional,
      Flag.withDescription("Select a single comment by 0-based index (shown in index view).")
    ),
    id: Flag.String("id").pipe(
      Flag.optional,
      Flag.withDescription("Select a single comment by its GraphQL node ID (e.g. IC_kwDO...).")
    ),
    marker: Flag.String("marker").pipe(
      Flag.optional,
      Flag.withDescription("Filter comments containing a marker/substring (e.g. '<!-- for-agents -->').")
    ),
    section: Flag.String("section").pipe(
      Flag.withAlias("s"),
      Flag.optional,
      Flag.withDescription("Extract specific markdown heading sections inside matching comments (comma-separated).")
    ),
    shallow: Flag.Boolean("shallow").pipe(
      Flag.withDefault(false),
      Flag.withDescription("With --section, emit only each matched heading's direct text.")
    ),
    grep: Flag.String("grep").pipe(
      Flag.optional,
      Flag.withDescription("Case-insensitive regex/substring search across matching comment bodies.")
    ),
    context: Flag.Int("context").pipe(
      Flag.withAlias("C"),
      Flag.withDefault(2),
      Flag.withDescription("Context lines around each --grep match.")
    ),
    last: Flag.Int("last").pipe(
      Flag.withDefault(0),
      Flag.withDescription("Show only the last N matching comments (implies --detail full unless overridden).")
    ),
    tail: Flag.Int("tail").pipe(
      Flag.withDefault(0),
      Flag.withDescription("Alias for --last: show only the last N matching comments.")
    ),
    head: Flag.Int("head").pipe(
      Flag.withDefault(0),
      Flag.withDescription("Show only the first N matching comments (implies --detail full unless overridden).")
    ),
    reverse: Flag.Boolean("reverse").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Order comments newest-first instead of oldest-first.")
    ),
    previewChars: Flag.Int("preview-chars").pipe(
      Flag.withDefault(0),
      Flag.withDescription(
        "Clip each rendered comment body to at most N characters (0 = unlimited; great with --last N)."
      )
    )
  },
  (config) =>
    Effect.gen(function* () {
      const shared = yield* readSharedConfig
      const resolver = yield* RepoResolver
      const gh = yield* GitHubClient

      const parsed = yield* parseSingleRef(config.ref)
      const [resolved] = yield* resolver.resolveRefs([parsed], shared.repo)
      const data = yield* gh.getComments(
        resolved!.repo,
        resolved!.number,
        shared.cacheTtlSeconds
      )

      const idxOpt = Option.getOrUndefined(config.index)
      const idOpt = Option.getOrUndefined(config.id)
      const markerOpt = Option.getOrUndefined(config.marker)
      const grepOpt = Option.getOrUndefined(config.grep)
      const sections = parseCommaList(config.section)

      const indexed: Array<{ readonly idx: number; readonly comment: CommentItem }> =
        data.comments.map((comment, idx) => ({ idx, comment }))

      if (idxOpt !== undefined && (idxOpt < 0 || idxOpt >= indexed.length)) {
        return yield* new RefParseError({
          input: String(idxOpt),
          message: `Comment index ${idxOpt} out of range (0..${Math.max(0, indexed.length - 1)}).`,
          hint: `Run \`bgh comments ${config.ref}\` to list all ${indexed.length} comment(s).`
        })
      }

      let selected = indexed.filter(({ idx, comment }) => {
        if (idxOpt !== undefined && idx !== idxOpt) return false
        if (idOpt !== undefined && comment.id !== idOpt) return false
        if (markerOpt !== undefined && !comment.body.includes(markerOpt)) return false
        return true
      })

      if (config.reverse) selected = [...selected].reverse()
      const headCount = Math.max(0, config.head)
      const tailCount = Math.max(0, config.last > 0 ? config.last : config.tail)
      const previewChars = Math.max(0, config.previewChars)
      if (headCount > 0) selected = selected.slice(0, headCount)
      if (tailCount > 0) selected = selected.slice(-tailCount)

      const hasSelector =
        idxOpt !== undefined ||
        idOpt !== undefined ||
        markerOpt !== undefined ||
        sections.length > 0 ||
        grepOpt !== undefined ||
        headCount > 0 ||
        tailCount > 0 ||
        previewChars > 0

      const detail: DetailLevel = Option.getOrElse(config.detail, () =>
        hasSelector ? "full" : "index"
      ) as DetailLevel

      const clipPreview = (text: string): string => {
        if (previewChars <= 0 || text.length <= previewChars) return text
        const remaining = text.length - previewChars
        return `${text.slice(0, previewChars).trimEnd()}…\n_(clipped ${remaining} chars; omit --preview-chars for full body)_`
      }

      const enriched = selected.map(({ idx, comment }) => {
        const linesCount = comment.body.length === 0 ? 0 : comment.body.split(/\r?\n/).length
        const headings = parseMarkdownSections(comment.body).map((s) => s.heading)
        const marker = extractMarker(comment.body)
        return {
          index: idx,
          id: comment.id,
          author: comment.author,
          createdAt: comment.createdAt,
          updatedAt: comment.updatedAt,
          url: comment.url,
          chars: comment.body.length,
          lines: linesCount,
          marker,
          headings,
          ...(detail !== "index"
            ? {
                body:
                  previewChars > 0 && comment.body.length > previewChars
                    ? comment.body.slice(0, previewChars)
                    : comment.body
              }
            : {})
        }
      })

      if (shared.format === "json") {
        yield* emitOutput(
          JSON.stringify(
            {
              kind: data.kind,
              number: data.number,
              title: data.title,
              url: data.url,
              totalCount: data.totalCount,
              matchedCount: enriched.length,
              comments: enriched
            },
            null,
            2
          ),
          shared
        )
        return
      }
      if (shared.format === "jsonl") {
        yield* emitOutput(enriched.map((c) => JSON.stringify(c)).join("\n"), shared)
        return
      }

      const kindLabel = data.kind === "pull_request" ? "PR" : "Issue"
      const header = `# Comments on ${kindLabel} #${data.number} — ${data.title}\nshowing: ${selected.length} of ${data.totalCount} total`

      if (selected.length === 0) {
        yield* emitOutput(`${header}\n\n_(no matching comments)_`, shared)
        return
      }

      if (detail === "index") {
        const rows = enriched.map((c) => {
          const created = c.createdAt.slice(0, 10)
          const updated = c.updatedAt.slice(0, 10)
          const datePart = updated !== created ? `${created}, upd ${updated}` : created
          const markerPart = c.marker ? ` | ${c.marker}` : ""
          const headingPart = c.headings.length > 0 ? ` — ${c.headings.slice(0, 3).join(" / ")}` : ""
          return `- [${c.index}] id=\`${c.id}\` | @${c.author} (${datePart}) | ${formatSize(c.chars)} (${c.lines}L)${markerPart}${headingPart}`
        })
        yield* emitOutput(
          `${header}\n\n${rows.join("\n")}\n\n_(showing index; pass \`--detail full\` for full comment bodies, \`--last 3 --preview-chars 600\` for latest previews, or zoom with \`--index N\`, \`--marker "<!-- tag -->"\`, \`--section "Heading"\`, \`--grep "term"\`, or \`--max-chars 8000 --page 1\`)_`,
          shared
        )
        return
      }

      const blocks: Array<string> = []
      for (let k = 0; k < selected.length; k++) {
        const { idx, comment } = selected[k]!
        const meta = enriched[k]!
        const created = comment.createdAt.slice(0, 10)
        const updated = comment.updatedAt.slice(0, 10)
        const datePart = updated !== created ? `${created}, updated ${updated}` : created
        const cHead = `## Comment [${idx}] @${comment.author} (${datePart}, id: \`${comment.id}\`, ${formatSize(meta.chars)} / ${meta.lines}L)\nurl: ${comment.url}${meta.marker ? ` | marker: ${meta.marker}` : ""}`

        if (detail === "summary") {
          const preview = extractPreview(comment.body, 320)
          const headingsLine =
            meta.headings.length > 0 ? `headings: ${meta.headings.slice(0, 8).join(" | ")}` : ""
          blocks.push([cHead, headingsLine, preview ? `> ${preview}` : ""].filter(Boolean).join("\n"))
          continue
        }

        let bodySlice = comment.body.trim()
        if (sections.length > 0) {
          bodySlice = extractSections(bodySlice, sections, { shallow: config.shallow })
          if (!bodySlice) {
            // Skip comments without matching sections unless the user targeted a single specific comment
            if (idxOpt !== undefined || idOpt !== undefined) {
              blocks.push(`${cHead}\n\n_(No matching sections for: ${sections.join(", ")})_`)
            }
            continue
          }
        }
        if (grepOpt) {
          const gr = grepLines(bodySlice, grepOpt, Math.max(0, config.context))
          if (gr.matchCount === 0) continue
          blocks.push(`${cHead}\nmatches: ${gr.matchCount}\n\n\`\`\`text\n${gr.snippet}\n\`\`\``)
          continue
        }

        blocks.push(`${cHead}\n\n${clipPreview(bodySlice)}`)
      }

      const filteredHeader = `# Comments on ${kindLabel} #${data.number} — ${data.title}\nshowing: ${blocks.length} matched of ${data.totalCount} total`

      if (blocks.length === 0) {
        const reason = grepOpt
          ? `_(no matches for grep "${grepOpt}")_`
          : sections.length > 0
            ? `_(no comments contain matching sections for: ${sections.join(", ")})_`
            : "_(no matching comments)_"
        yield* emitOutput(`${filteredHeader}\n\n${reason}`, shared)
        return
      }

      const paged = paginateBlocks(blocks, shared.maxChars, shared.page)
      yield* emitOutput(`${filteredHeader}\n\n${paged.output}`, shared)
    })
).pipe(
  Command.withDescription(
    "Inspect, index, slice (--index/--marker/--section), grep, and budget-page comments on any issue or PR."
  )
)
