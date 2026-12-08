import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

let server: ReturnType<typeof Bun.serve>
let mockUrl: string
let tmpCacheDir: string

beforeAll(() => {
  tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "better-gh-cli-cache-"))
  server = Bun.serve({
    port: 0,
    fetch(req) {
      return req.json().then((body: any) => {
        const query = String(body?.query ?? "")
        if (query.includes("viewer {")) {
          return Response.json({
            data: {
              viewer: { id: "U_ME", login: "clockblocker" },
              rateLimit: { remaining: 5000, cost: 1, resetAt: "2026-12-08T00:00:00Z" }
            }
          })
        }
        return Response.json({ data: {} })
      })
    }
  })
  mockUrl = `http://127.0.0.1:${server.port}/graphql`
})

afterAll(() => {
  server.stop(true)
  fs.rmSync(tmpCacheDir, { recursive: true, force: true })
})

const runCli = async (args: ReadonlyArray<string>) => {
  const proc = Bun.spawn(["bun", "run", "src/bin.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      BETTER_GH_TOKEN: "test-token",
      BETTER_GH_GRAPHQL_URL: mockUrl,
      BETTER_GH_CACHE_DIR: tmpCacheDir
    }
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { stdout, stderr, exitCode }
}

describe("CLI end-to-end", () => {
  test("prints help, version, agent guide with bgh alias, and wayfinder tracker snippet", async () => {
    const ver = await runCli(["--version"])
    expect(ver.exitCode).toBe(0)
    expect(ver.stdout).toContain("0.2.0")

    const guide = await runCli(["guide"])
    expect(guide.exitCode).toBe(0)
    expect(guide.stdout).toContain("bgh map view")
    expect(guide.stdout).toContain("alias: bgh")

    const wfDoc = await runCli(["guide", "--wayfinder-doc"])
    expect(wfDoc.exitCode).toBe(0)
    expect(wfDoc.stdout).toContain("Wayfinding operations (better-gh / bgh)")

    const schema = await runCli(["guide", "--chart-schema"])
    expect(schema.exitCode).toBe(0)
    const parsed = JSON.parse(schema.stdout)
    expect(parsed.tickets.length).toBeGreaterThan(0)
  })

  test("map chart dry-run validates plan, enforces fork safety, and rejects cycles with JSON error", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "better-gh-test-"))
    const goodPath = path.join(tmpDir, "good.json")
    const badPath = path.join(tmpDir, "cyclic.json")

    fs.writeFileSync(
      goodPath,
      JSON.stringify({
        title: "Map: CLI Test",
        destination: "Verify dry-run",
        tickets: [
          { key: "t1", title: "Step 1", type: "research", question: "Q1?" },
          { key: "t2", title: "Step 2", type: "prototype", question: "Q2?", blockedBy: ["t1"] }
        ]
      })
    )

    fs.writeFileSync(
      badPath,
      JSON.stringify({
        title: "Map: Cycle Test",
        destination: "Should fail",
        tickets: [
          { key: "a", title: "A", type: "research", question: "Q?", blockedBy: ["b"] },
          { key: "b", title: "B", type: "prototype", question: "Q?", blockedBy: ["a"] }
        ]
      })
    )

    try {
      const ok = await runCli(["map", "chart", "--from", goodPath, "-R", "clockblocker/reflect-cpp"])
      expect(ok.exitCode).toBe(0)
      expect(ok.stdout).toContain("[DRY-RUN")
      expect(ok.stdout).toContain("dependency edges: 1")

      const bad = await runCli([
        "map",
        "chart",
        "--from",
        badPath,
        "-R",
        "clockblocker/reflect-cpp",
        "--format",
        "json"
      ])
      expect(bad.exitCode).toBe(1)
      const errJson = JSON.parse(bad.stderr)
      expect(errJson.error).toBe("WayfinderConflictError:CYCLE_DETECTED")
      expect(errJson.hint).toBeTruthy()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("external-repo safety guard fires on --dry-run (e.g. munich-data-engineering/reflect-cpp)", async () => {
    const res = await runCli([
      "issue",
      "comment",
      "798",
      "-R",
      "munich-data-engineering/reflect-cpp",
      "--body",
      "test",
      "--dry-run",
      "--format",
      "json"
    ])
    expect(res.exitCode).toBe(1)
    const err = JSON.parse(res.stderr)
    expect(err.error).toBe("ForkSafetyError")
    expect(err.hint).toContain("--allow-external")
  })

  test("issue link --dry-run emits concise compact text by default (not raw JSON)", async () => {
    const res = await runCli([
      "issue",
      "link",
      "276",
      "-R",
      "clockblocker/reflect-cpp",
      "--parent",
      "275",
      "--blocked-by",
      "282",
      "--dry-run"
    ])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain("[DRY-RUN] Link clockblocker/reflect-cpp#276")
    expect(res.stdout).not.toContain('"dryRun": true')
  })

  test("CLI parse errors emit concise 2-line error + hint instead of 40-line help wall", async () => {
    const res = await runCli(["issue", "link", "--child", "276"])
    expect(res.exitCode).toBe(1)
    const totalLines = (res.stdout + res.stderr).trim().split("\n").length
    expect(totalLines).toBeLessThanOrEqual(4)
    expect(res.stderr).toContain("Error [CliParseError:")
    expect(res.stderr).toContain("bgh issue link --help")
  })

  test("cache stats prints status cleanly and invalid refs emit structured JSON error", async () => {
    const stats = await runCli(["cache", "stats"])
    expect(stats.exitCode).toBe(0)
    expect(stats.stdout).toContain("# Cache Status")

    const bad = await runCli(["get", "not-a-valid-ref", "-R", "clockblocker/reflect-cpp", "--format", "json"])
    expect(bad.exitCode).toBe(1)
    const err = JSON.parse(bad.stderr)
    expect(err.error).toBe("RefParseError")
    expect(err.hint).toContain("275..286")
  })
})
