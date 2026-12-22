import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { migrate, openDb } from "../../src/store/db.ts";
import type { OpenDbOptions } from "../../src/store/db.ts";
import type { Db } from "../../src/store/sqlite.ts";

const openHandles: Db[] = [];
const tempDirs: string[] = [];

export function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightops-store-"));
  tempDirs.push(dir);
  return join(dir, "state", "nightops.db");
}

export function trackDb(db: Db): Db {
  openHandles.push(db);
  return db;
}

export function createTempDb(): { db: Db; path: string } {
  const path = tempDbPath();
  const db = trackDb(openDb(path));
  migrate(db);
  return { db, path };
}

export function reopenDb(path: string, options: OpenDbOptions): Db {
  return trackDb(openDb(path, options));
}

afterEach(() => {
  while (openHandles.length > 0) {
    const db = openHandles.pop();
    if (db?.isOpen) {
      db.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});