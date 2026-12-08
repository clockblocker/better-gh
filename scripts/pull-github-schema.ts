#!/usr/bin/env bun
import * as fs from "node:fs"
import * as path from "node:path"
import { buildSchema, isEnumType, isInputObjectType, isInterfaceType, isObjectType, isUnionType } from "graphql"

const SCHEMA_URL = "https://docs.github.com/public/fpt/schema.docs.graphql"
const OUT_PATH = path.resolve(import.meta.dir, "..", "schema", "github.docs.graphql")

const main = async () => {
  const t0 = performance.now()
  console.log(`Downloading GitHub GraphQL schema from ${SCHEMA_URL} ...`)
  const res = await fetch(SCHEMA_URL, {
    headers: { "User-Agent": "better-gh-schema-pull" }
  })
  if (!res.ok) {
    throw new Error(`Failed downloading GitHub schema: HTTP ${res.status} ${res.statusText}`)
  }
  const sdl = await res.text()
  const schema = buildSchema(sdl, { assumeValidSDL: true, assumeValid: true })
  const types = Object.values(schema.getTypeMap()).filter((t) => !t.name.startsWith("__"))
  const objects = types.filter(isObjectType).length
  const inputs = types.filter(isInputObjectType).length
  const enums = types.filter(isEnumType).length
  const interfaces = types.filter(isInterfaceType).length
  const unions = types.filter(isUnionType).length

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true })
  fs.writeFileSync(OUT_PATH, sdl, "utf8")

  const sizeKib = (Buffer.byteLength(sdl, "utf8") / 1024).toFixed(1)
  const elapsed = Math.round(performance.now() - t0)
  console.log(
    `Saved ${OUT_PATH} (${sizeKib} KiB) in ${elapsed} ms: ` +
      `${types.length} types (${objects} objects, ${inputs} inputs, ${enums} enums, ${interfaces} interfaces, ${unions} unions)`
  )
}

await main()
