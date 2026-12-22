import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "./sqlite.ts";
import type { Db } from "./sqlite.ts";

export const SCHEMA_VERSION = 1;

export interface OpenDbOptions {
  readonly?: boolean;
}

const schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url));

export function openDb(path: string, { readonly = false }: OpenDbOptions = {}): Db {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path, { readOnly: readonly });
  if (!readonly) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA busy_timeout = 5000");
  }
  return db;
}

export function migrate(db: Db, appliedAt: string = new Date().toISOString()): void {
  if (isMigrated(db)) {
    return;
  }
  const schema = readFileSync(schemaPath, "utf8");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(schema);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(
      SCHEMA_VERSION,
      appliedAt,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function isMigrated(db: Db): boolean {
  const table = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (!table) {
    return false;
  }
  const row = db
    .prepare("SELECT 1 AS present FROM schema_migrations WHERE version = ?")
    .get(SCHEMA_VERSION);
  return row !== undefined;
}