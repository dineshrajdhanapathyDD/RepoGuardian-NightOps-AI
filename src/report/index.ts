import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Db } from "../store/sqlite.ts";
import { collectReportFacts } from "./facts.ts";
import type { Facts } from "./facts.ts";
import { renderMorningReport } from "./render.ts";
import { templateNarrative, verifyNarrative } from "./verify-narrative.ts";

export interface GenerateMorningReportOptions {
  db: Db;
  shiftId: string;
  runsFile: string;
}

export interface GeneratedMorningReport {
  markdownPath: string;
  jsonPath: string;
  facts: Facts;
}

export class ReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportError";
  }
}

function atomicWrite(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, contents, "utf8");
  renameSync(temp, file);
}

/**
 * Builds and verifies the narrative, renders both formats, and writes them
 * beside the shift ledger under runs/<shiftId>/.
 */
export function generateMorningReport(
  options: GenerateMorningReportOptions,
): GeneratedMorningReport {
  const { db, shiftId, runsFile } = options;
  const facts = collectReportFacts({ db, shiftId, runsFile });
  const narrative = templateNarrative(facts);
  const verification = verifyNarrative(narrative, facts);
  if (!verification.ok) {
    throw new ReportError(
      `narrative verification failed: ${verification.problems.join("; ")}`,
    );
  }

  const rendered = renderMorningReport(facts, narrative);
  const reportDir = join(dirname(runsFile), shiftId);
  const markdownPath = join(reportDir, "morning-report.md");
  const jsonPath = join(reportDir, "morning-report.json");

  atomicWrite(markdownPath, rendered.markdown);
  atomicWrite(jsonPath, `${JSON.stringify(rendered.json, null, 2)}\n`);

  return { markdownPath, jsonPath, facts };
}