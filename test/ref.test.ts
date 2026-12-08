import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { parseRefSpecs, parseRepoSlug, parseSingleRef, parseTtlSeconds } from "../src/domain/ref.ts"

describe("ref parser", () => {
  test("parses repo slugs, HTTPS, and SSH URLs", () => {
    expect(parseRepoSlug("clockblocker/reflect-cpp")).toEqual({
      owner: "clockblocker",
      name: "reflect-cpp"
    })
    expect(parseRepoSlug("https://github.com/clockblocker/reflect-cpp.git")).toEqual({
      owner: "clockblocker",
      name: "reflect-cpp"
    })
    expect(parseRepoSlug("git@github.com:clockblocker/refl-cpp-workbench.git")).toEqual({
      owner: "clockblocker",
      name: "refl-cpp-workbench"
    })
    expect(parseRepoSlug("not-a-repo")).toBeUndefined()
  })

  test("expands ranges, lists, cross-repo refs, and full GitHub URLs with dedupe", async () => {
    const refs = await Effect.runPromise(
      parseRefSpecs([
        "275..277",
        "#276,278",
        "clockblocker/refl-cpp-workbench#33",
        "https://github.com/clockblocker/reflect-cpp/pull/274#issuecomment-123"
      ])
    )
    expect(refs).toEqual([
      { repo: undefined, number: 275, hintKind: "unknown" },
      { repo: undefined, number: 276, hintKind: "unknown" },
      { repo: undefined, number: 277, hintKind: "unknown" },
      { repo: undefined, number: 278, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "refl-cpp-workbench" }, number: 33, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 274, hintKind: "pr" }
    ])
  })

  test("preserves sticky owner/repo# prefix across comma-separated lists and ranges", async () => {
    const refs = await Effect.runPromise(
      parseRefSpecs([
        "clockblocker/refl-cpp-workbench#33,36,61",
        "clockblocker/reflect-cpp#209,274..276"
      ])
    )
    expect(refs).toEqual([
      { repo: { owner: "clockblocker", name: "refl-cpp-workbench" }, number: 33, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "refl-cpp-workbench" }, number: 36, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "refl-cpp-workbench" }, number: 61, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 209, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 274, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 275, hintKind: "unknown" },
      { repo: { owner: "clockblocker", name: "reflect-cpp" }, number: 276, hintKind: "unknown" }
    ])
  })

  test("rejects oversized ranges and malformed refs", async () => {
    const exitRange = await Effect.runPromiseExit(parseRefSpecs(["1..500"]))
    expect(exitRange._tag).toBe("Failure")

    const exitBad = await Effect.runPromiseExit(parseSingleRef("hello-world"))
    expect(exitBad._tag).toBe("Failure")
  })

  test("parses human TTL durations", async () => {
    expect(await Effect.runPromise(parseTtlSeconds("0"))).toBe(0)
    expect(await Effect.runPromise(parseTtlSeconds("off"))).toBe(0)
    expect(await Effect.runPromise(parseTtlSeconds("30s"))).toBe(30)
    expect(await Effect.runPromise(parseTtlSeconds("5m"))).toBe(300)
    expect(await Effect.runPromise(parseTtlSeconds("2h"))).toBe(7200)
  })
})
