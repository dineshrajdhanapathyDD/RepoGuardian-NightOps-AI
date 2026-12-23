import { z } from 'zod';

const OWNER_REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

const requiredString = (): z.ZodString => z.string().min(1);

const optionalString = () =>
  z.preprocess(
    (value) => (value === '' || value === undefined ? undefined : value),
    z.string().optional(),
  );

const stringWithDefault = (fallback: string) =>
  z.preprocess(
    (value) => (value === '' || value === undefined ? undefined : value),
    z.string().min(1).default(fallback),
  );

const numberWithDefault = (fallback: number) =>
  z.preprocess(
    (value) => (value === '' || value === undefined ? undefined : value),
    z.coerce.number().default(fallback),
  );

const shiftEnvSchema = z.object({
  TARGET_REPO: z.string().regex(OWNER_REPO_PATTERN),
  GITHUB_TOKEN: requiredString(),
  SONAR_HOST: stringWithDefault('https://sonarcloud.io'),
  SONAR_TOKEN: requiredString(),
  SONAR_ORG: requiredString(),
  SONAR_PROJECT_KEY: requiredString(),
  NIGHT_MODEL: requiredString(),
  TIRION_BIN: stringWithDefault('tirion'),
  TIRION_PASS_ENV: optionalString(),
  TIRION_VORTEX_TOKEN: optionalString(),
  TIRION_VORTEX_CLOUD: stringWithDefault('eu'),
  TIRION_VORTEX_ORGANIZATION: optionalString(),
  TIRION_VORTEX_PROJECT: optionalString(),
  TEST_CMD: stringWithDefault('npm test'),
  INSTALL_CMD: stringWithDefault('npm ci'),
  PREFILTER_ONLY_RULES: stringWithDefault(''),
  PREFILTER_DENIED_RULES: stringWithDefault(''),
  SCAN_DIRECTORIES: stringWithDefault(''),
  SHIFT_DURATION_HOURS: numberWithDefault(7),
  SCAN_INTERVAL_MIN: numberWithDefault(15),
  MAX_TASKS_PER_SHIFT: numberWithDefault(40),
  MAX_ATTEMPTS_PER_TASK: numberWithDefault(1),
  MAX_DIFF_LINES: numberWithDefault(80),
  MAX_FILES: numberWithDefault(3),
  SONAR_WAIT_MIN: numberWithDefault(20),
  TIRION_TIMEOUT_S: numberWithDefault(1200),
  TIRION_MAX_REQUESTS: numberWithDefault(40),
  NIGHTOPS_GIT_NAME: requiredString(),
  NIGHTOPS_GIT_EMAIL: requiredString(),
  DASHBOARD_PORT: numberWithDefault(4173),
});

type ShiftEnv = z.infer<typeof shiftEnvSchema>;

const SHIFT_ENV_KEYS = Object.keys(shiftEnvSchema.shape);

export interface ShiftConfig {
  targetRepo: string;
  githubToken: string;
  sonarHost: string;
  sonarToken: string;
  sonarOrg: string;
  sonarProjectKey: string;
  nightModel: string;
  tirionBin: string;
  tirionPassEnv?: string;
  tirionVortexToken?: string;
  tirionVortexCloud: string;
  tirionVortexOrganization?: string;
  tirionVortexProject?: string;
  testCmd: string;
  installCmd: string;
  prefilterOnlyRules: string[];
  prefilterDeniedRules: string[];
  /** Sonar directories to scan, e.g. test,lib. Empty scans the whole project. */
  scanDirectories?: string[];
  shiftDurationHours: number;
  scanIntervalMin: number;
  maxTasksPerShift: number;
  maxAttemptsPerTask: number;
  maxDiffLines: number;
  maxFiles: number;
  sonarWaitMin: number;
  tirionTimeoutS: number;
  tirionMaxRequests: number;
  nightopsGitName: string;
  nightopsGitEmail: string;
  dashboardPort: number;
}

export interface ServeConfig {
  dashboardPort: number;
}

export function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

export class ConfigError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    const sorted = [...variables].sort(compareCodeUnits);
    super(`Missing or invalid environment variables: ${sorted.join(', ')}`);
    this.name = 'ConfigError';
    this.variables = sorted;
  }
}

function splitRuleList(value: string): string[] {
  return value
    .split(',')
    .map((rule) => rule.trim())
    .filter((rule) => rule.length > 0);
}

function toConfigError(issues: readonly { path: readonly PropertyKey[] }[]): ConfigError {
  const names = new Set<string>();
  for (const issue of issues) {
    const key = issue.path[0];
    if (typeof key === 'string') {
      names.add(key);
    }
  }
  return new ConfigError([...names].sort(compareCodeUnits));
}

function pickEnv(
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
): Record<string, string | undefined> {
  const picked: Record<string, string | undefined> = {};
  for (const key of keys) {
    picked[key] = env[key];
  }
  return picked;
}

function toShiftConfig(env: ShiftEnv): ShiftConfig {
  return {
    targetRepo: env.TARGET_REPO,
    githubToken: env.GITHUB_TOKEN,
    sonarHost: env.SONAR_HOST,
    sonarToken: env.SONAR_TOKEN,
    sonarOrg: env.SONAR_ORG,
    sonarProjectKey: env.SONAR_PROJECT_KEY,
    nightModel: env.NIGHT_MODEL,
    tirionBin: env.TIRION_BIN,
    tirionPassEnv: env.TIRION_PASS_ENV,
    tirionVortexToken: env.TIRION_VORTEX_TOKEN,
    tirionVortexCloud: env.TIRION_VORTEX_CLOUD,
    tirionVortexOrganization: env.TIRION_VORTEX_ORGANIZATION,
    tirionVortexProject: env.TIRION_VORTEX_PROJECT,
    testCmd: env.TEST_CMD,
    installCmd: env.INSTALL_CMD,
    prefilterOnlyRules: splitRuleList(env.PREFILTER_ONLY_RULES),
    prefilterDeniedRules: splitRuleList(env.PREFILTER_DENIED_RULES),
    scanDirectories: splitRuleList(env.SCAN_DIRECTORIES),
    shiftDurationHours: env.SHIFT_DURATION_HOURS,
    scanIntervalMin: env.SCAN_INTERVAL_MIN,
    maxTasksPerShift: env.MAX_TASKS_PER_SHIFT,
    maxAttemptsPerTask: env.MAX_ATTEMPTS_PER_TASK,
    maxDiffLines: env.MAX_DIFF_LINES,
    maxFiles: env.MAX_FILES,
    sonarWaitMin: env.SONAR_WAIT_MIN,
    tirionTimeoutS: env.TIRION_TIMEOUT_S,
    tirionMaxRequests: env.TIRION_MAX_REQUESTS,
    nightopsGitName: env.NIGHTOPS_GIT_NAME,
    nightopsGitEmail: env.NIGHTOPS_GIT_EMAIL,
    dashboardPort: env.DASHBOARD_PORT,
  };
}

export function loadShiftConfig(env: NodeJS.ProcessEnv = process.env): ShiftConfig {
  const result = shiftEnvSchema.safeParse(pickEnv(env, SHIFT_ENV_KEYS));
  if (!result.success) {
    throw toConfigError(result.error.issues);
  }
  return toShiftConfig(result.data);
}

const serveEnvSchema = z.object({
  DASHBOARD_PORT: numberWithDefault(4173),
});

export function loadServeConfig(env: NodeJS.ProcessEnv = process.env): ServeConfig {
  const result = serveEnvSchema.safeParse(pickEnv(env, ['DASHBOARD_PORT']));
  if (!result.success) {
    throw toConfigError(result.error.issues);
  }
  return { dashboardPort: result.data.DASHBOARD_PORT };
}

export function secretValues(config: {
  githubToken: string;
  sonarToken: string;
  tirionVortexToken?: string;
}): string[] {
  return [
    config.githubToken,
    config.sonarToken,
    config.tirionVortexToken,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
}