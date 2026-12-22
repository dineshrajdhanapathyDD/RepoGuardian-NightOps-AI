import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

describe("node:sqlite under Vitest", () => {
  it("imports DatabaseSync and runs an in-memory query", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const row = db.prepare("SELECT sqlite_version() AS version").get() as { version: string };
      expect(row.version).toMatch(/^3\./);
    } finally {
      db.close();
    }
  });
});