import {
  api,
  assert,
  errorMessage,
  readGithubEnvironment,
  readSonarEnvironment,
  readState,
  responseMessage,
  saveJson,
  sonarApi,
  timelineFile,
  type ApiResponse,
  type SonarEnvironment
} from "./lib.ts";

interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  details_url?: string;
  html_url?: string;
}

interface CheckRunsResponse {
  check_runs?: CheckRun[];
}

interface CommitStatus {
  context: string;
  state: string;
  target_url?: string | null;
}

interface CommitStatusResponse {
  statuses?: CommitStatus[];
}

interface SonarPullRequest {
  key: string;
  analysisDate?: string;
  status?: { qualityGateStatus?: string };
  commit?: { sha?: string };
}

interface SonarPullRequestsResponse {
  pullRequests?: SonarPullRequest[];
}

interface Measure {
  metric: string;
  value?: string;
}

interface MeasuresResponse {
  component?: { measures?: Measure[] };
}

interface SonarCheckSignal {
  kind: "check_run" | "status";
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
  observedAt: string;
  elapsedSeconds: number;
}

interface SonarPullRequestSignal {
  key: string;
  analysisDate: string | null;
  qualityGateStatus: string | null;
  observedAt: string;
  elapsedSeconds: number;
}

interface GateSignal {
  alertStatus: string | null;
  qualityGateLevel: string | null;
  conditions: unknown[];
  observedAt: string;
  elapsedSeconds: number;
}

interface Timeline {
  repo: string;
  branch: string;
  prNumber: number;
  headSha: string;
  pushedAt: string;
  startedAt: string;
  finishedAt?: string;
  pollCount: number;
  timeoutSeconds: number;
  signals: {
    sonarCheck: SonarCheckSignal | null;
    sonarPullRequest: SonarPullRequestSignal | null;
    gate: GateSignal | null;
  };
  errors: string[];
}

const pollIntervalMs = 15_000;
const timeoutMs = 12 * 60_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseGateDetails(value: string | undefined): { level: string | null; conditions: unknown[] } {
  if (value === undefined || value === "") return { level: null, conditions: [] };
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return { level: null, conditions: [] };
    return {
      level: typeof parsed.level === "string" ? parsed.level : null,
      conditions: Array.isArray(parsed.conditions) ? parsed.conditions : []
    };
  } catch {
    return { level: null, conditions: [] };
  }
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const github = readGithubEnvironment();
  const sonar = readSonarEnvironment();
  const state = readState();
  assert(state.repo === github.repo, `state.json is for ${state.repo}, not ${github.repo}`);
  assert(Number.isInteger(state.number), "state.json has no pull request number");
  const pushedAtMs = Date.parse(state.pushedAt);
  assert(Number.isFinite(pushedAtMs), `state.json has invalid pushedAt: ${state.pushedAt}`);

  const repoPath = `/repos/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.name)}`;
  const startedAt = new Date().toISOString();
  const timeline: Timeline = {
    repo: state.repo,
    branch: state.branch,
    prNumber: state.number,
    headSha: state.headSha,
    pushedAt: state.pushedAt,
    startedAt,
    pollCount: 0,
    timeoutSeconds: timeoutMs / 1000,
    signals: { sonarCheck: null, sonarPullRequest: null, gate: null },
    errors: []
  };

  const elapsedSeconds = (): number => Math.max(0, Math.round((Date.now() - pushedAtMs) / 1000));
  const saveTimeline = (): void => saveJson(timelineFile, timeline);

  async function attempt<T>(label: string, call: () => Promise<ApiResponse<T>>): Promise<ApiResponse<T> | undefined> {
    try {
      return await call();
    } catch (error) {
      timeline.errors.push(`poll ${timeline.pollCount} ${label}: ${errorMessage(error)}`);
      return undefined;
    }
  }

  function noteHttpError(label: string, response: ApiResponse<unknown> | undefined): void {
    if (response === undefined || response.status === 200) return;
    timeline.errors.push(
      `poll ${timeline.pollCount} ${label}: HTTP ${response.status} ${responseMessage(response.data)}`
    );
  }

  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() <= deadline) {
      timeline.pollCount += 1;
      const [checkRuns, commitStatus, pullRequests, measures] = await Promise.all([
        attempt("check-runs", () =>
          api<CheckRunsResponse>(
            github.token,
            "GET",
            `${repoPath}/commits/${state.headSha}/check-runs?per_page=100`
          )
        ),
        attempt("commit-status", () =>
          api<CommitStatusResponse>(github.token, "GET", `${repoPath}/commits/${state.headSha}/status`)
        ),
        attempt("sonar-pr-list", () =>
          sonarApi<SonarPullRequestsResponse>(
            sonar,
            `/api/project_pull_requests/list?project=${encodeURIComponent(sonar.projectKey)}`
          )
        ),
        attempt("sonar-measures", () => sonarMeasures(sonar, state.number))
      ]);
      const observedAt = new Date().toISOString();
      const elapsed = elapsedSeconds();
      noteHttpError("check-runs", checkRuns);
      noteHttpError("commit-status", commitStatus);
      noteHttpError("sonar-pr-list", pullRequests);
      noteHttpError("sonar-measures", measures);

      const code = (response: ApiResponse<unknown> | undefined): string =>
        response === undefined ? "ERR" : String(response.status);

      if (timeline.signals.sonarCheck === null && checkRuns?.status === 200) {
        const match = checkRuns.data.check_runs?.find((check) => check.name.includes("Sonar"));
        if (match !== undefined) {
          timeline.signals.sonarCheck = {
            kind: "check_run",
            name: match.name,
            status: match.status,
            conclusion: match.conclusion,
            url: match.details_url ?? match.html_url ?? null,
            observedAt,
            elapsedSeconds: elapsed
          };
          console.log(
            `sonar check: ${match.name} status=${match.status} conclusion=${String(match.conclusion)} at ${elapsed}s`
          );
        }
      }
      if (timeline.signals.sonarCheck === null && commitStatus?.status === 200) {
        const match = commitStatus.data.statuses?.find((status) => status.context.includes("Sonar"));
        if (match !== undefined) {
          timeline.signals.sonarCheck = {
            kind: "status",
            name: match.context,
            status: match.state,
            conclusion: null,
            url: match.target_url ?? null,
            observedAt,
            elapsedSeconds: elapsed
          };
          console.log(`sonar status: ${match.context} state=${match.state} at ${elapsed}s`);
        }
      }

      if (timeline.signals.sonarPullRequest === null && pullRequests?.status === 200) {
        const match = pullRequests.data.pullRequests?.find(
          (pullRequest) => pullRequest.commit?.sha === state.headSha
        );
        if (match !== undefined) {
          timeline.signals.sonarPullRequest = {
            key: match.key,
            analysisDate: match.analysisDate ?? null,
            qualityGateStatus: match.status?.qualityGateStatus ?? null,
            observedAt,
            elapsedSeconds: elapsed
          };
          console.log(
            `sonar PR: key=${match.key} analysisDate=${String(match.analysisDate)} ` +
              `qualityGateStatus=${String(match.status?.qualityGateStatus)} at ${elapsed}s`
          );
        }
      }

      if (measures?.status === 200) {
        const measureList = measures.data.component?.measures ?? [];
        const details = measureList.find((measure) => measure.metric === "quality_gate_details");
        const alert = measureList.find((measure) => measure.metric === "alert_status");
        if (details?.value !== undefined || alert?.value !== undefined) {
          const parsed = parseGateDetails(details?.value);
          if (timeline.signals.gate === null) {
            timeline.signals.gate = {
              alertStatus: alert?.value ?? null,
              qualityGateLevel: parsed.level,
              conditions: parsed.conditions,
              observedAt,
              elapsedSeconds: elapsed
            };
            console.log(
              `gate: alert_status=${String(alert?.value)} level=${String(parsed.level)} at ${elapsed}s`
            );
          } else {
            timeline.signals.gate.alertStatus ??= alert?.value ?? null;
            timeline.signals.gate.qualityGateLevel ??= parsed.level;
            if (timeline.signals.gate.conditions.length === 0) {
              timeline.signals.gate.conditions = parsed.conditions;
            }
          }
        }
      }

      const found = [
        timeline.signals.sonarCheck !== null,
        timeline.signals.sonarPullRequest !== null,
        timeline.signals.gate !== null
      ].filter(Boolean).length;
      console.log(
        `poll ${timeline.pollCount} t+${elapsed}s check-runs=${code(checkRuns)} ` +
          `status=${code(commitStatus)} sonar-pr=${code(pullRequests)} measures=${code(measures)} ` +
          `signals=${found}/3`
      );
      saveTimeline();

      if (found === 3) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollIntervalMs, remaining));
    }
  } finally {
    timeline.finishedAt = new Date().toISOString();
    saveTimeline();
  }

  const missing = [
    timeline.signals.sonarCheck === null ? "Sonar check run/status" : undefined,
    timeline.signals.sonarPullRequest === null ? "Sonar pull request entry for head SHA" : undefined,
    timeline.signals.gate === null ? "Sonar quality gate result" : undefined
  ].filter((value): value is string => value !== undefined);
  console.log(`timeline: ${timelineFile}`);
  if (missing.length > 0) {
    throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for: ${missing.join(", ")}`);
  }
}

function sonarMeasures(
  sonar: SonarEnvironment,
  pullRequestNumber: number
): Promise<ApiResponse<MeasuresResponse>> {
  const path =
    `/api/measures/component?component=${encodeURIComponent(sonar.projectKey)}` +
    `&pullRequest=${pullRequestNumber}&metricKeys=quality_gate_details,alert_status`;
  return sonarApi<MeasuresResponse>(sonar, path);
}

try {
  await main();
  console.log("RESULT: PASS");
} catch (error) {
  console.error(errorMessage(error));
  console.log(`RESULT: FAIL ${errorMessage(error)}`);
  process.exitCode = 1;
}