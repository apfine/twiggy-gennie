import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { Pool, neonConfig } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-serverless";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import type { PgDatabase } from "drizzle-orm/pg-core";
import ws from "ws";
import * as schema from "./schema.js";

// Drizzle's driver-specific generics differ; services only use the common
// query builder + execute surface, so the handle exposes this shared type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Database = PgDatabase<any, any>;

export interface DbHandle {
  db: Database;
  kind: "pglite" | "neon";
  /** Runs fn in a real SQL transaction. PGlite serializes on its single connection. */
  transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T>;
  /** Executes multi-statement DDL. */
  execDdl(sqlText: string): Promise<void>;
  close(): Promise<void>;
}

export interface CreateDbOptions {
  /** Neon/Postgres connection string. When absent, embedded PGlite is used. */
  databaseUrl?: string;
  /** PGlite data directory. Omit for an in-memory database (tests). */
  pgliteDir?: string;
}

const SCHEMA_VERSION_TABLE = "twiggy_schema_migrations";

export async function createDbHandle(options: CreateDbOptions = {}): Promise<DbHandle> {
  const databaseUrl =
    options.databaseUrl !== undefined ? options.databaseUrl : process.env.DATABASE_URL;

  if (databaseUrl) {
    neonConfig.webSocketConstructor = ws;
    const pool = new Pool({ connectionString: databaseUrl });
    const db = drizzleNeon(pool, { schema }) as unknown as Database;
    return {
      db,
      kind: "neon",
      transaction: (fn) => db.transaction((tx) => fn(tx as unknown as Database)),
      execDdl: async (sqlText) => {
        await pool.query(sqlText);
      },
      close: async () => {
        await pool.end();
      },
    };
  }

  const pgliteDir = options.pgliteDir;
  const releaseLock = pgliteDir ? acquirePgliteLock(pgliteDir) : () => undefined;
  let pglite: PGlite;
  try {
    pglite = await openPglite(pgliteDir);
  } catch (error) {
    releaseLock();
    throw error;
  }
  const db = drizzlePglite(pglite, { schema }) as unknown as Database;
  let tail: Promise<unknown> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  return {
    db,
    kind: "pglite",
    transaction: (fn) => serialize(() => db.transaction((tx) => fn(tx as unknown as Database))),
    execDdl: async (sqlText) => {
      await pglite.exec(sqlText);
    },
    close: async () => {
      await pglite.close().catch(() => undefined);
      releaseLock();
    },
  };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquirePgliteLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, "twiggy.pid");
  const stale = existsSync(lockPath) ? Number(readFileSync(lockPath, "utf8").trim()) : NaN;
  if (Number.isInteger(stale) && stale !== process.pid && pidAlive(stale)) {
    throw new Error(
      `PGlite data dir is already open by pid ${stale} (${dataDir}). Stop the extra npm run dev:server / tsx watch process and retry.`,
    );
  }
  if (existsSync(lockPath)) {
    try {
      unlinkSync(lockPath);
    } catch {
      // Another process may have removed a stale lock.
    }
  }
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch {
    throw new Error(
      `PGlite data dir is locked (${lockPath}). Stop the other Twiggy API process and retry.`,
    );
  }
  writeFileSync(fd, `${process.pid}\n`);
  closeSync(fd);
  return () => {
    try {
      if (existsSync(lockPath) && readFileSync(lockPath, "utf8").trim() === String(process.pid)) {
        unlinkSync(lockPath);
      }
    } catch {
      // Shutdown should not fail because the lock file is already gone.
    }
  };
}

async function openPglite(dataDir: string | undefined): Promise<PGlite> {
  const attempts = 4;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return dataDir ? await PGlite.create({ dataDir }) : await PGlite.create();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (attempt === attempts || !/initialize properly|already|lock|busy/i.test(message)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `PGlite failed to open${dataDir ? ` ${dataDir}` : ""}: ${detail}. Close extra API processes using this folder, or set PGLITE_DIR to a new directory.`,
  );
}

export function readInitSql(): string {
  return readFileSync(fileURLToPath(new URL("./migrations/0001_init.sql", import.meta.url)), "utf8");
}

export async function migrate(handle: DbHandle): Promise<void> {
  await handle.execDdl(readInitSql());
}

export async function getTableCounts(
  handle: DbHandle,
): Promise<{ restaurants: number; dishes: number; intents: number }> {
  const rows = await handle.db.execute(sql`
    select
      (select count(*)::int from restaurants) as restaurants,
      (select count(*)::int from dishes) as dishes,
      (select count(*)::int from eval_intents) as intents
  `);
  const first = (rows.rows?.[0] ?? {}) as Record<string, number>;
  return {
    restaurants: Number(first.restaurants ?? 0),
    dishes: Number(first.dishes ?? 0),
    intents: Number(first.intents ?? 0),
  };
}

export { SCHEMA_VERSION_TABLE };
