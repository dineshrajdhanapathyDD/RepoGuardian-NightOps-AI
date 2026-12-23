import { describe, expect, it } from 'vitest';
import { buildTirionEnv } from '../../src/tools/tirion.ts';

const PARENT_ENV: NodeJS.ProcessEnv = {
  PATH: 'C:/bin',
  Path: 'C:/bin',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  SystemRoot: 'C:/Windows',
  SYSTEMROOT: 'C:/Windows',
  ComSpec: 'C:/Windows/system32/cmd.exe',
  USERPROFILE: 'C:/Users/dev',
  HOME: '/home/dev',
  HOMEDRIVE: 'C:',
  HOMEPATH: '/Users/dev',
  APPDATA: 'C:/Users/dev/AppData/Roaming',
  LOCALAPPDATA: 'C:/Users/dev/AppData/Local',
  TEMP: 'C:/Temp',
  TMP: 'C:/Temp',
  AWS_PROFILE: 'nightops',
  AWS_REGION: 'us-east-1',
  AWS_DEFAULT_REGION: 'us-east-1',
  TIRION_VORTEX_PROJECT: 'nightops',
  TIRION_VORTEX_TOKEN: 'vortex-token',
  TIRION_PASS_ENV: 'PROVIDER_KEY',
  GITHUB_TOKEN: 'github-secret',
  SONAR_TOKEN: 'sonar-secret',
  RANDOM_UNLISTED: 'not-copied',
  PROVIDER_KEY: 'provider-secret',
  OTHER_KEY: 'other-secret',
  UNDEFINED_ALLOWED: undefined,
};

describe('buildTirionEnv', () => {
  it('copies only the base allow-list, TIRION_* and passEnv entries', () => {
    const env = buildTirionEnv(PARENT_ENV, { passEnv: ['PROVIDER_KEY'] });

    expect(env).toMatchObject({
      PATH: 'C:/bin',
      Path: 'C:/bin',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      SystemRoot: 'C:/Windows',
      SYSTEMROOT: 'C:/Windows',
      ComSpec: 'C:/Windows/system32/cmd.exe',
      USERPROFILE: 'C:/Users/dev',
      HOME: '/home/dev',
      HOMEDRIVE: 'C:',
      HOMEPATH: '/Users/dev',
      APPDATA: 'C:/Users/dev/AppData/Roaming',
      LOCALAPPDATA: 'C:/Users/dev/AppData/Local',
      TEMP: 'C:/Temp',
      TMP: 'C:/Temp',
      AWS_PROFILE: 'nightops',
      AWS_REGION: 'us-east-1',
      AWS_DEFAULT_REGION: 'us-east-1',
      TIRION_VORTEX_PROJECT: 'nightops',
      TIRION_VORTEX_TOKEN: 'vortex-token',
      TIRION_PASS_ENV: 'PROVIDER_KEY',
      PROVIDER_KEY: 'provider-secret',
    });
    expect(env).not.toHaveProperty('RANDOM_UNLISTED');
    expect(env).not.toHaveProperty('OTHER_KEY');
    expect(env).not.toHaveProperty('UNDEFINED_ALLOWED');
  });

  it('never passes GITHUB_TOKEN or SONAR_TOKEN, even when passEnv names them', () => {
    const env = buildTirionEnv(PARENT_ENV, {
      passEnv: 'PROVIDER_KEY, GITHUB_TOKEN,SONAR_TOKEN, OTHER_KEY',
    });

    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(env).not.toHaveProperty('SONAR_TOKEN');
    expect(env).toMatchObject({ PROVIDER_KEY: 'provider-secret', OTHER_KEY: 'other-secret' });
  });

  it('supports comma-separated passEnv and case-insensitive token denial', () => {
    const env = buildTirionEnv(
      { ...PARENT_ENV, github_token: 'lower-secret', Sonar_Token: 'mixed-secret' },
      { passEnv: ['PROVIDER_KEY,OTHER_KEY'] },
    );

    expect(env).not.toHaveProperty('github_token');
    expect(env).not.toHaveProperty('Sonar_Token');
    expect(env).toMatchObject({ PROVIDER_KEY: 'provider-secret', OTHER_KEY: 'other-secret' });
  });

  it('skips undefined values', () => {
    const env = buildTirionEnv({ PATH: undefined, TIRION_EMPTY: undefined });

    expect(env).toEqual({});
  });
});