import { describe, expect, it } from 'vitest';
import {
  isTirionProcess,
  killProcessTree,
  type ProcessDepsOverrides,
} from '../../src/tools/tirion.ts';

function execFileReturning(stdout: string, calls: Array<[string, readonly string[]]>) {
  return async (file: string, args: readonly string[]): Promise<string> => {
    calls.push([file, args]);
    return stdout;
  };
}

describe('killProcessTree', () => {
  it('uses taskkill /PID <pid> /T /F on Windows', async () => {
    const calls: Array<[string, readonly string[]]> = [];

    await killProcessTree(4321, {
      platform: 'win32',
      execFile: execFileReturning('', calls),
    });

    expect(calls).toEqual([['taskkill', ['/PID', '4321', '/T', '/F']]]);
  });

  it('kills the process group and then the pid on non-Windows platforms', async () => {
    const killed: number[] = [];

    await killProcessTree(4321, {
      platform: 'linux',
      kill: (pid) => {
        killed.push(pid);
      },
    });

    expect(killed).toEqual([-4321, 4321]);
  });

  it('still kills the pid when the process group does not exist', async () => {
    const killed: number[] = [];
    const missing = (): never => {
      const error = new Error('no such process') as NodeJS.ErrnoException;
      error.code = 'ESRCH';
      throw error;
    };

    await killProcessTree(99, {
      platform: 'darwin',
      kill: (pid) => {
        if (pid < 0) {
          missing();
        }
        killed.push(pid);
      },
    });

    expect(killed).toEqual([99]);
  });

  it('ignores invalid pids', async () => {
    const deps: ProcessDepsOverrides = {
      platform: 'win32',
      execFile: async () => {
        throw new Error('must not be called');
      },
    };

    await expect(killProcessTree(0, deps)).resolves.toBeUndefined();
    await expect(killProcessTree(-1, deps)).resolves.toBeUndefined();
  });
});

describe('isTirionProcess', () => {
  it('checks the tasklist image name on Windows', async () => {
    const calls: Array<[string, readonly string[]]> = [];
    const tirion = await isTirionProcess(123, {
      platform: 'win32',
      execFile: execFileReturning('"tirion.exe","123","Console","1","10,000 K"\r\n', calls),
    });
    const node = await isTirionProcess(123, {
      platform: 'win32',
      execFile: execFileReturning('"node.exe","123","Console","1","10,000 K"\r\n', []),
    });

    expect(tirion).toBe(true);
    expect(node).toBe(false);
    expect(calls[0]).toEqual([
      'tasklist',
      ['/FI', 'PID eq 123', '/FO', 'CSV', '/NH'],
    ]);
  });

  it('returns false when tasklist finds no matching process', async () => {
    const result = await isTirionProcess(123, {
      platform: 'win32',
      execFile: async () => 'INFO: No tasks are running which match the specified criteria.',
    });

    expect(result).toBe(false);
  });

  it('checks the command name with ps on non-Windows platforms', async () => {
    const calls: Array<[string, readonly string[]]> = [];

    expect(
      await isTirionProcess(77, {
        platform: 'linux',
        execFile: execFileReturning('/usr/local/bin/tirion\n', calls),
      }),
    ).toBe(true);
    expect(
      await isTirionProcess(77, {
        platform: 'linux',
        execFile: async () => '/usr/bin/node\n',
      }),
    ).toBe(false);
    expect(calls[0]).toEqual(['ps', ['-p', '77', '-o', 'comm=']]);
  });

  it('returns false when the image query fails', async () => {
    const result = await isTirionProcess(77, {
      platform: 'linux',
      execFile: async () => {
        throw new Error('ps unavailable');
      },
    });

    expect(result).toBe(false);
  });

  it('returns false for invalid pids', async () => {
    expect(await isTirionProcess(0)).toBe(false);
    expect(await isTirionProcess(-5)).toBe(false);
  });
});