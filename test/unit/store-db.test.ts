import { describe, expect, it } from "vitest";
import { migrate } from "../../src/store/db.ts";
import { createTempDb, reopenDb } from "./store-test-helpers.ts";

interface PragmaRow {
  journal_mode?: string;
  synchronous?: number;
  timeout?: number;
}

describe("store database", () => {
  it("migrates once and is idempotent", () => {
    const { db } = createTempDb();
    const before = db.prepare("SELECT applied_at FROM schema_migrations").get() as {
      applied_at: string;
    };

    db.exec("CREATE TABLE marker(id INTEGER)");
    migrate(db);

    const rows = db.prepare("SELECT version, applied_at FROM schema_migrations").all() as {
      version: number;
      applied_at: string;
    }[];
    const marker = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'marker'")
      .get();
    expect(rows).toEqual([{ version: 1, applied_at: before.applied_at }]);
    expect(marker).toBeDefined();
  });

  it("enables WAL, synchronous FULL and a busy timeout for writable handles", () => {
    const { db } = createTempDb();

    const journal = db.prepare("PRAGMA journal_mode").get() as PragmaRow;
    const synchronous = db.prepare("PRAGMA synchronous").get() as PragmaRow;
    const timeout = db.prepare("PRAGMA busy_timeout").get() as PragmaRow;

    expect(journal.journal_mode).toBe("wal");
    expect(synchronous.synchronous).toBe(2);
    expect(timeout.timeout).toBe(5000);
  });

  it("refuses writes through a readonly handle", () => {
    const { path } = createTempDb();
    const readonly = reopenDb(path, { readonly: true });

    const row = readonly.prepare("SELECT count(*) AS count FROM shifts").get() as { count: number };
    expect(row.count).toBe(0);
    expect(() =>
      readonly.prepare("INSERT INTO shifts(id) VALUES ('shift-1')").run(),
    ).toThrow(/readonly/i);
  });
});