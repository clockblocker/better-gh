/**
 * `gh`-compatible JSON field projection helper (`--json f1,f2,...`).
 *
 * Supports canonical `bgh` keys plus common `gh` CLI aliases (e.g. `headRefOid` -> `headOid`,
 * `statusCheckRollup` -> `checks`, `closed` -> `state === "CLOSED"`).
 */

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const resolveFieldValue = (obj: Record<string, unknown>, field: string): unknown => {
  if (Object.prototype.hasOwnProperty.call(obj, field)) {
    return obj[field]
  }
  switch (field) {
    case "headRefOid":
      return obj.headOid
    case "statusCheckRollup":
      return obj.checks
    case "closed":
      return typeof obj.state === "string" ? obj.state === "CLOSED" : undefined
    case "merged":
      return typeof obj.state === "string" ? obj.state === "MERGED" : undefined
    case "totalComments":
      return obj.commentCount
    case "isCrossRepository":
      return undefined
    default:
      return undefined
  }
}

const projectObject = (
  obj: Record<string, unknown>,
  fields: ReadonlyArray<string>
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const val = resolveFieldValue(obj, field)
    if (val !== undefined) {
      out[field] = val
    }
  }
  return out
}

export const projectJsonValue = (
  value: unknown,
  fields: ReadonlyArray<string>
): unknown => {
  if (fields.length === 0) return value

  if (Array.isArray(value)) {
    return value.map((item) => (isPlainObject(item) ? projectObject(item, fields) : item))
  }

  if (isPlainObject(value)) {
    // If any requested field matches directly (or via alias) at top-level, project top-level object
    const matchesTopLevel = fields.some((f) => resolveFieldValue(value, f) !== undefined)
    if (matchesTopLevel) {
      return projectObject(value, fields)
    }
    // Otherwise, for wrapped list envelopes like `{ totalCount, count, items: [...] }`, project items
    if (Array.isArray(value.items)) {
      return value.items.map((item) => (isPlainObject(item) ? projectObject(item, fields) : item))
    }
    return projectObject(value, fields)
  }

  return value
}

export const projectJsonText = (
  jsonText: string,
  fields: ReadonlyArray<string> | undefined
): string => {
  if (!fields || fields.length === 0) return jsonText
  try {
    const parsed = JSON.parse(jsonText) as unknown
    const projected = projectJsonValue(parsed, fields)
    return JSON.stringify(projected, null, 2)
  } catch {
    return jsonText
  }
}
