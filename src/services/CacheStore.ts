import { Database } from "bun:sqlite"
import { Context, Effect, Layer } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { CacheError } from "../errors.ts"

export interface CacheEntry<A> {
  readonly value: A
  readonly ageSeconds: number
}

export interface CacheStats {
  readonly path: string
  readonly sizeBytes: number
  readonly entryCount: number
  readonly byRepo: Readonly<Record<string, number>>
  readonly oldestAgeSeconds: number | null
  readonly newestAgeSeconds: number | null
}

export interface CacheStoreShape {
  readonly get: <A>(
    key: string,
    maxAgeSeconds: number
  ) => Effect.Effect<CacheEntry<A> | undefined, CacheError>
  readonly set: (
    key: string,
    repoScope: string,
    value: unknown
  ) => Effect.Effect<void, CacheError>
  readonly invalidateRepo: (repoScope: string) => Effect.Effect<void, CacheError>
  readonly clear: Effect.Effect<void, CacheError>
  readonly stats: Effect.Effect<CacheStats, CacheError>
  readonly tryAcquireClaimLease: (
    ticketKey: string,
    ownerId: string,
    ttlMs: number
  ) => Effect.Effect<boolean, CacheError>
  readonly releaseClaimLease: (
    ticketKey: string,
    ownerId: string
  ) => Effect.Effect<void, CacheError>
}

export class CacheStore extends Context.Service<CacheStore, CacheStoreShape>()(
  "better-gh/CacheStore"
) {}

const initSqlite = (dbPath: string): Database => {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  }
  const db = new Database(dbPath, { create: true })
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS gh_cache (
      cache_key TEXT PRIMARY KEY,
      repo_scope TEXT NOT NULL,
      payload TEXT NOT NULL,
      stored_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gh_cache_repo ON gh_cache(repo_scope);
    CREATE TABLE IF NOT EXISTS gh_claim_leases (
      ticket_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
  `)
  return db
}

export const makeSqliteCacheLayer = (dbPath?: string): Layer.Layer<CacheStore, CacheError> =>
  Layer.effect(
    CacheStore,
    Effect.try({
      try: () => {
        const resolvedPath =
          dbPath ??
          path.join(
            process.env.BETTER_GH_CACHE_DIR ?? path.join(os.homedir(), ".cache", "better-gh"),
            "cache.sqlite"
          )
        const db = initSqlite(resolvedPath)

        const selectStmt = db.query<{ payload: string; stored_at_ms: number }, [string]>(
          "SELECT payload, stored_at_ms FROM gh_cache WHERE cache_key = ?"
        )
        const upsertStmt = db.query<void, [string, string, string, number]>(
          "INSERT OR REPLACE INTO gh_cache (cache_key, repo_scope, payload, stored_at_ms) VALUES (?, ?, ?, ?)"
        )
        const deleteRepoStmt = db.query<void, [string]>(
          "DELETE FROM gh_cache WHERE repo_scope = ?"
        )
        const purgeExpiredLeaseStmt = db.query<void, [string, number]>(
          "DELETE FROM gh_claim_leases WHERE ticket_key = ? AND expires_at_ms <= ?"
        )
        const insertLeaseStmt = db.query<void, [string, string, number]>(
          "INSERT OR IGNORE INTO gh_claim_leases (ticket_key, owner_id, expires_at_ms) VALUES (?, ?, ?)"
        )
        const selectLeaseStmt = db.query<{ owner_id: string }, [string]>(
          "SELECT owner_id FROM gh_claim_leases WHERE ticket_key = ?"
        )
        const releaseLeaseStmt = db.query<void, [string, string]>(
          "DELETE FROM gh_claim_leases WHERE ticket_key = ? AND owner_id = ?"
        )
        const acquireLeaseTx = db.transaction((ticketKey: string, ownerId: string, ttlMs: number): boolean => {
          const now = Date.now()
          purgeExpiredLeaseStmt.run(ticketKey, now)
          insertLeaseStmt.run(ticketKey, ownerId, now + Math.max(1000, ttlMs))
          const row = selectLeaseStmt.get(ticketKey)
          return row?.owner_id === ownerId
        })

        const service: CacheStoreShape = {
          get: <A>(key: string, maxAgeSeconds: number) =>
            Effect.try({
              try: () => {
                if (maxAgeSeconds <= 0) return undefined
                const row = selectStmt.get(key)
                if (!row) return undefined
                const ageMs = Date.now() - row.stored_at_ms
                const ageSeconds = Math.max(0, Math.floor(ageMs / 1000))
                if (ageMs > maxAgeSeconds * 1000) {
                  return undefined
                }
                return {
                  value: JSON.parse(row.payload) as A,
                  ageSeconds
                }
              },
              catch: (cause) =>
                new CacheError({ message: `Failed reading cache key ${key}`, cause })
            }),

          set: (key, repoScope, value) =>
            Effect.try({
              try: () => {
                upsertStmt.run(key, repoScope.toLowerCase(), JSON.stringify(value), Date.now())
              },
              catch: (cause) =>
                new CacheError({ message: `Failed writing cache key ${key}`, cause })
            }),

          invalidateRepo: (repoScope) =>
            Effect.try({
              try: () => {
                deleteRepoStmt.run(repoScope.toLowerCase())
              },
              catch: (cause) =>
                new CacheError({
                  message: `Failed invalidating cache for ${repoScope}`,
                  cause
                })
            }),

          clear: Effect.try({
            try: () => {
              db.exec("DELETE FROM gh_cache; DELETE FROM gh_claim_leases;")
            },
            catch: (cause) => new CacheError({ message: "Failed clearing cache", cause })
          }),

          stats: Effect.try({
            try: () => {
              const countRow = db
                .query<{ cnt: number; min_ts: number | null; max_ts: number | null }, []>(
                  "SELECT COUNT(*) AS cnt, MIN(stored_at_ms) AS min_ts, MAX(stored_at_ms) AS max_ts FROM gh_cache"
                )
                .get()
              const repoRows = db
                .query<{ repo_scope: string; cnt: number }, []>(
                  "SELECT repo_scope, COUNT(*) AS cnt FROM gh_cache GROUP BY repo_scope ORDER BY cnt DESC"
                )
                .all()
              const byRepo: Record<string, number> = {}
              for (const r of repoRows) byRepo[r.repo_scope] = r.cnt
              const now = Date.now()
              let sizeBytes = 0
              if (resolvedPath !== ":memory:" && fs.existsSync(resolvedPath)) {
                sizeBytes = fs.statSync(resolvedPath).size
              }
              return {
                path: resolvedPath,
                sizeBytes,
                entryCount: countRow?.cnt ?? 0,
                byRepo,
                oldestAgeSeconds:
                  countRow?.min_ts != null ? Math.max(0, Math.floor((now - countRow.min_ts) / 1000)) : null,
                newestAgeSeconds:
                  countRow?.max_ts != null ? Math.max(0, Math.floor((now - countRow.max_ts) / 1000)) : null
              }
            },
            catch: (cause) => new CacheError({ message: "Failed reading cache stats", cause })
          }),

          tryAcquireClaimLease: (ticketKey, ownerId, ttlMs) =>
            Effect.try({
              try: () => acquireLeaseTx.immediate(ticketKey.toLowerCase(), ownerId, ttlMs),
              catch: (cause) =>
                new CacheError({ message: `Failed acquiring claim lease for ${ticketKey}`, cause })
            }),

          releaseClaimLease: (ticketKey, ownerId) =>
            Effect.try({
              try: () => {
                releaseLeaseStmt.run(ticketKey.toLowerCase(), ownerId)
              },
              catch: (cause) =>
                new CacheError({ message: `Failed releasing claim lease for ${ticketKey}`, cause })
            })
        }

        return service
      },
      catch: (cause) => new CacheError({ message: "Failed initializing SQLite cache", cause })
    })
  )

export const CacheNoopLive: Layer.Layer<CacheStore> = Layer.succeed(CacheStore, {
  get: () => Effect.succeed(undefined),
  set: () => Effect.void,
  invalidateRepo: () => Effect.void,
  clear: Effect.void,
  stats: Effect.succeed({
    path: "(disabled)",
    sizeBytes: 0,
    entryCount: 0,
    byRepo: {},
    oldestAgeSeconds: null,
    newestAgeSeconds: null
  }),
  tryAcquireClaimLease: () => Effect.succeed(true),
  releaseClaimLease: () => Effect.void
})
