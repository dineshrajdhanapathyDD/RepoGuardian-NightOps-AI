import type { Db } from "./sqlite.ts";

export type EffectStatus = "claimed" | "already_intent" | "already_done";

export interface EffectRow {
  idem_key: string;
  kind: string | null;
  task_id: string | null;
  state: string | null;
  request_json: string | null;
  result_json: string | null;
  created_at: string | null;
  done_at: string | null;
}

export interface ClaimInput {
  idemKey: string;
  kind: string;
  taskId: string | null;
  request: unknown;
  now: string;
}

export interface ClaimResult {
  status: EffectStatus;
  row: EffectRow;
}

function getEffectRow(db: Db, idemKey: string): EffectRow | undefined {
  return db.prepare("SELECT * FROM effects WHERE idem_key = ?").get(idemKey) as
    | EffectRow
    | undefined;
}

export function get(db: Db, idemKey: string): EffectRow | undefined {
  return getEffectRow(db, idemKey);
}

export function claim(db: Db, input: ClaimInput): ClaimResult {
  const result = db
    .prepare(
      `INSERT INTO effects(idem_key, kind, task_id, state, request_json, result_json, created_at, done_at)
       VALUES (?, ?, ?, 'intent', ?, NULL, ?, NULL)
       ON CONFLICT(idem_key) DO NOTHING`,
    )
    .run(
      input.idemKey,
      input.kind,
      input.taskId,
      JSON.stringify(input.request ?? null),
      input.now,
    );
  const row = getEffectRow(db, input.idemKey);
  if (!row) {
    throw new Error(`effect row missing after claim: ${input.idemKey}`);
  }
  if (Number(result.changes) > 0) {
    return { status: "claimed", row };
  }
  return { status: row.state === "done" ? "already_done" : "already_intent", row };
}

export function complete(db: Db, idemKey: string, result: unknown, now: string): void {
  db.prepare(
    `UPDATE effects
     SET state = 'done', result_json = ?, done_at = ?
     WHERE idem_key = ?`,
  ).run(JSON.stringify(result ?? null), now, idemKey);
}

export const effects = {
  claim,
  complete,
  get,
};