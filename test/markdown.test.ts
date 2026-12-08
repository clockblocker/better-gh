import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  extractPreview,
  extractSections,
  parseBodyBlockedBy,
  parseMapBody,
  parseMarkdownSections,
  patchMapBodyForResolution
} from "../src/domain/markdown.ts"

describe("markdown domain", () => {
  test("ignores headings inside fenced code blocks", () => {
    const md = [
      "## Question",
      "Real question.",
      "```bash",
      "## Not a heading",
      "# Also comment",
      "```",
      "## Verified Locations",
      "- src/foo.hpp"
    ].join("\n")

    const sections = parseMarkdownSections(md)
    expect(sections.map((s) => s.heading)).toEqual(["Question", "Verified Locations"])
    expect(extractSections(md, ["Verified Locations"])).toContain("src/foo.hpp")
    expect(extractSections(md, ["Verified Locations"])).not.toContain("Real question")
  })

  test("extractSections deduplicates nested H2+H3 requests without leaking sibling H3s", () => {
    const md = [
      "## Question",
      "Should we split Variant fixes?",
      "",
      "### Verified Locations",
      "- include/rfl/Variant.hpp",
      "",
      "### Empirical Evidence",
      "- 8.15s compile time (UNREQUESTED)",
      "",
      "### Related Tickets",
      "- #278 (UNREQUESTED)"
    ].join("\n")

    const out = extractSections(md, ["Question", "Verified Locations"])
    expect(out).toContain("Should we split Variant fixes?")
    expect(out).toContain("include/rfl/Variant.hpp")
    // Verified Locations must appear ONCE, not twice!
    expect(out.match(/### Verified Locations/g)?.length).toBe(1)
    // Unrequested sibling H3s must NOT leak!
    expect(out).not.toContain("Empirical Evidence")
    expect(out).not.toContain("Related Tickets")

    // Shallow mode on parent H2 omits child H3s too
    const shallow = extractSections(md, ["Question"], { shallow: true })
    expect(shallow).toContain("Should we split Variant fixes?")
    expect(shallow).not.toContain("Verified Locations")
  })

  test("extractPreview prefers ## Question and strips leading blockquotes", () => {
    const md = "## Intro\nnoise\n\n## Question\n> Should we gate RFL_ALWAYS_INLINE?\n\nMore text."
    expect(extractPreview(md, 100)).toBe("Should we gate RFL_ALWAYS_INLINE? More text.")
  })

  test("parseBodyBlockedBy parses body conventions while ignoring code fences", () => {
    const md = [
      "Blocked by: #12, https://github.com/a/b/issues/15",
      "```md",
      "Blocked by: #999",
      "```",
      "- **Blocked by**: #12, #20"
    ].join("\n")
    expect(parseBodyBlockedBy(md)).toEqual([12, 15, 20])
  })

  test("patchMapBodyForResolution appends idempotently and clears graduated fog", async () => {
    const mapBody = [
      "## Destination",
      "",
      "Ship clean PRs.",
      "",
      "## Decisions so far",
      "",
      "<!-- one line per closed ticket -->",
      "",
      "## Not yet specified",
      "",
      "- `SwitchDispatch` 16-ary balanced tree",
      "- `ParserDuration` variant cleanup",
      "",
      "## Out of scope",
      "",
      "<!-- out of scope -->"
    ].join("\n")

    const first = await Effect.runPromise(
      patchMapBodyForResolution(mapBody, {
        ticketNumber: 276,
        ticketTitle: "Decide RFL_ALWAYS_INLINE policy",
        ticketUrl: "https://github.com/clockblocker/reflect-cpp/issues/276",
        gist: "Gate RFL_ALWAYS_INLINE at size_ <= 4.",
        clearFogPatterns: ["SwitchDispatch"]
      })
    )

    expect(first.alreadyPresent).toBe(false)
    expect(first.removedFogCount).toBe(1)
    expect(first.targetSection).toBe("Decisions so far")

    const parsed = parseMapBody(first.body)
    expect(parsed.decisionsSoFar).toHaveLength(1)
    expect(parsed.decisionsSoFar[0]?.number).toBe(276)
    expect(parsed.notYetSpecified).toEqual(["`ParserDuration` variant cleanup"])

    // Re-running is idempotent and never duplicates the decision line!
    const second = await Effect.runPromise(
      patchMapBodyForResolution(first.body, {
        ticketNumber: 276,
        ticketTitle: "Decide RFL_ALWAYS_INLINE policy",
        ticketUrl: "https://github.com/clockblocker/reflect-cpp/issues/276",
        gist: "Gate RFL_ALWAYS_INLINE at size_ <= 4."
      })
    )
    expect(second.alreadyPresent).toBe(true)
    expect(parseMapBody(second.body).decisionsSoFar).toHaveLength(1)
  })

  test("patchMapBodyForResolution supports appendOutOfScope alongside Decisions so far idempotently", async () => {
    const mapBody = [
      "## Destination",
      "",
      "Ship clean PRs.",
      "",
      "## Decisions so far",
      "",
      "<!-- one line per closed ticket -->",
      "",
      "## Out of scope",
      "",
      "<!-- work consciously ruled beyond the destination -->"
    ].join("\n")

    const first = await Effect.runPromise(
      patchMapBodyForResolution(mapBody, {
        ticketNumber: 284,
        ticketTitle: "Parser duration cleanup",
        ticketUrl: "https://github.com/clockblocker/reflect-cpp/issues/284",
        gist: "Shipped PR #299 for core support.",
        appendOutOfScope: [
          "Legacy C++17 ABI shim (deferred from #284)",
          "- Custom chrono clocks (deferred)"
        ]
      })
    )

    expect(first.targetSection).toBe("Decisions so far")
    expect(first.appendedOutOfScopeCount).toBe(2)
    expect(first.body).toContain(
      "- [Parser duration cleanup](https://github.com/clockblocker/reflect-cpp/issues/284): Shipped PR #299 for core support."
    )
    expect(first.body).toContain("- Legacy C++17 ABI shim (deferred from #284)")
    expect(first.body).toContain("- Custom chrono clocks (deferred)")
    expect(first.body).not.toContain("- - Custom chrono clocks")

    // Re-running with same notes is idempotent (0 duplicates)
    const second = await Effect.runPromise(
      patchMapBodyForResolution(first.body, {
        ticketNumber: 284,
        ticketTitle: "Parser duration cleanup",
        ticketUrl: "https://github.com/clockblocker/reflect-cpp/issues/284",
        gist: "Shipped PR #299 for core support.",
        appendOutOfScope: ["Legacy C++17 ABI shim (deferred from #284)"]
      })
    )
    expect(second.alreadyPresent).toBe(true)
    expect(second.appendedOutOfScopeCount).toBe(0)
    expect(second.body.match(/Legacy C\+\+17 ABI shim/g)?.length).toBe(1)
  })
})
