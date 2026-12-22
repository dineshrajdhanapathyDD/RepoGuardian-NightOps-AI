import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  compareCodeUnits,
  loadServeConfig,
  loadShiftConfig,
  secretValues,
} from '../../src/config.ts';

const REQUIRED_ENV = {
  TARGET_REPO: 'octo/nightshift',
  GITHUB_TOKEN: 'github-token-value',
  SONAR_TOKEN: 'sonar-token-value',
  SONAR_ORG: 'octo-org',
  SONAR_PROJECT_KEY: 'octo_project',
  NIGHT_MODEL: 'bedrock:us.amazon.nova-pro-v1:0',
  NIGHTOPS_GIT_NAME: 'NightOps',
  NIGHTOPS_GIT_EMAIL: 'nightops@example.com',
};

function captureConfigError(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadShiftConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('expected loadShiftConfig to throw');
}

describe('compareCodeUnits', () => {
  it('returns -1, 0, or 1 from direct code-unit comparisons', () => {
    expect(compareCodeUnits('A', 'B')).toBe(-1);
    expect(compareCodeUnits('A', 'A')).toBe(0);
    expect(compareCodeUnits('B', 'A')).toBe(1);
    expect(compareCodeUnits('a', 'A')).toBe(1);
  });
});

describe('loadShiftConfig', () => {
  it('applies defaults from .env.example', () => {
    const config = loadShiftConfig({ ...REQUIRED_ENV });

    expect(config.targetRepo).toBe('octo/nightshift');
    expect(config.sonarHost).toBe('https://sonarcloud.io');
    expect(config.tirionBin).toBe('tirion');
    expect(config.tirionVortexCloud).toBe('eu');
    expect(config.testCmd).toBe('npm test');
    expect(config.shiftDurationHours).toBe(7);
    expect(config.scanIntervalMin).toBe(15);
    expect(config.maxTasksPerShift).toBe(40);
    expect(config.maxAttemptsPerTask).toBe(1);
    expect(config.maxDiffLines).toBe(80);
    expect(config.maxFiles).toBe(3);
    expect(config.sonarWaitMin).toBe(20);
    expect(config.tirionTimeoutS).toBe(1200);
    expect(config.tirionMaxRequests).toBe(40);
    expect(config.dashboardPort).toBe(4173);
    expect(config.tirionPassEnv).toBeUndefined();
    expect(config.tirionVortexToken).toBeUndefined();
  });

  it('coerces numeric variables to numbers', () => {
    const config = loadShiftConfig({
      ...REQUIRED_ENV,
      SHIFT_DURATION_HOURS: '2.5',
      SCAN_INTERVAL_MIN: '5',
      MAX_TASKS_PER_SHIFT: '12',
      MAX_ATTEMPTS_PER_TASK: '2',
      MAX_DIFF_LINES: '120',
      MAX_FILES: '4',
      SONAR_WAIT_MIN: '30',
      TIRION_TIMEOUT_S: '60',
      TIRION_MAX_REQUESTS: '10',
      DASHBOARD_PORT: '5000',
    });

    expect(config.shiftDurationHours).toBe(2.5);
    expect(config.scanIntervalMin).toBe(5);
    expect(config.maxTasksPerShift).toBe(12);
    expect(config.maxAttemptsPerTask).toBe(2);
    expect(config.maxDiffLines).toBe(120);
    expect(config.maxFiles).toBe(4);
    expect(config.sonarWaitMin).toBe(30);
    expect(config.tirionTimeoutS).toBe(60);
    expect(config.tirionMaxRequests).toBe(10);
    expect(config.dashboardPort).toBe(5000);
  });

  it('lists every missing required variable by exact name', () => {
    const error = captureConfigError({});

    for (const name of Object.keys(REQUIRED_ENV)) {
      expect(error.message).toContain(name);
    }
    expect(error.variables).toHaveLength(Object.keys(REQUIRED_ENV).length);
  });

  it('orders variables by code units regardless of issue order', () => {
    const error = captureConfigError({});
    const expected = Object.keys(REQUIRED_ENV).sort(compareCodeUnits);

    expect(error.variables).toEqual(expected);

    const reversed = new ConfigError([...expected].reverse());
    expect(reversed.variables).toEqual(expected);
    expect(reversed.message).toBe(error.message);
  });

  it('orders NIGHTOPS_GIT_EMAIL before NIGHT_MODEL by code units', () => {
    const error = captureConfigError({});

    expect(error.variables).toContain('NIGHTOPS_GIT_EMAIL');
    expect(error.variables).toContain('NIGHT_MODEL');
    expect(error.variables.indexOf('NIGHTOPS_GIT_EMAIL')).toBeLessThan(
      error.variables.indexOf('NIGHT_MODEL'),
    );
  });

  it('lists variable names in the message without leaking values', () => {
    const secret = 'secret-value-that-must-not-appear';
    const error = captureConfigError({
      ...REQUIRED_ENV,
      TARGET_REPO: `invalid ${secret}`,
      GITHUB_TOKEN: '',
    });

    expect(error.message).toContain('TARGET_REPO');
    expect(error.message).toContain('GITHUB_TOKEN');
    expect(error.message).not.toContain(secret);

    const empty = captureConfigError({});
    for (const name of Object.keys(REQUIRED_ENV)) {
      expect(empty.message).toContain(name);
    }
  });

  it('lists invalid values by variable name without leaking values', () => {
    const invalidRepo = 'invalid repo secret-value-123456';
    const error = captureConfigError({
      ...REQUIRED_ENV,
      TARGET_REPO: invalidRepo,
      SCAN_INTERVAL_MIN: 'soon',
    });

    expect(error.message).toContain('TARGET_REPO');
    expect(error.message).toContain('SCAN_INTERVAL_MIN');
    expect(error.message).not.toContain(invalidRepo);
    expect(error.message).not.toContain('soon');
  });

  it('does not include provided secret values in the message', () => {
    const secret = 'super-secret-token-value';
    const error = captureConfigError({
      ...REQUIRED_ENV,
      GITHUB_TOKEN: secret,
      NIGHT_MODEL: '',
    });

    expect(error.message).toContain('NIGHT_MODEL');
    expect(error.message).not.toContain(secret);
  });
});

describe('loadServeConfig', () => {
  it('needs only DASHBOARD_PORT and defaults it', () => {
    expect(loadServeConfig({})).toEqual({ dashboardPort: 4173 });
    expect(loadServeConfig({ DASHBOARD_PORT: '8080' })).toEqual({ dashboardPort: 8080 });
  });

  it('reports an invalid DASHBOARD_PORT', () => {
    try {
      loadServeConfig({ DASHBOARD_PORT: 'abc' });
      expect.unreachable('expected loadServeConfig to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message).toContain('DASHBOARD_PORT');
    }
  });
});

describe('secretValues', () => {
  it('returns configured token values and skips empty optional tokens', () => {
    const config = loadShiftConfig({ ...REQUIRED_ENV });

    expect(secretValues(config)).toEqual([
      REQUIRED_ENV.GITHUB_TOKEN,
      REQUIRED_ENV.SONAR_TOKEN,
    ]);

    const withVortex = loadShiftConfig({
      ...REQUIRED_ENV,
      TIRION_VORTEX_TOKEN: 'vortex-token-value',
    });

    expect(secretValues(withVortex)).toEqual([
      REQUIRED_ENV.GITHUB_TOKEN,
      REQUIRED_ENV.SONAR_TOKEN,
      'vortex-token-value',
    ]);
  });
});