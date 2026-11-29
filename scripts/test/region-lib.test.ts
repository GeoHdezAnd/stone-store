import { describe, expect, it } from 'vitest';

import { parseAdminConfigArgs } from '../admin-config-lib';
import { EMULATOR_REGION, REAL_AWS_REGION, resolveScriptRegion } from '../region-lib';

const FLOCI = { AWS_ENDPOINT_URL: 'http://localhost:4566', AWS_ACCESS_KEY_ID: 'test' };

describe('región de los scripts', () => {
  it('AWS real usa us-east-2 y el emulador us-east-1 cuando no hay variables', () => {
    expect(REAL_AWS_REGION).toBe('us-east-2');
    expect(EMULATOR_REGION).toBe('us-east-1');
    expect(resolveScriptRegion({})).toBe('us-east-2');
    expect(resolveScriptRegion(FLOCI)).toBe('us-east-1');
  });

  it('AWS_REGION gana a AWS_DEFAULT_REGION y ambas ganan al valor por defecto', () => {
    expect(resolveScriptRegion({ AWS_REGION: 'a-b-1', AWS_DEFAULT_REGION: 'c-d-2' })).toBe('a-b-1');
    expect(resolveScriptRegion({ AWS_DEFAULT_REGION: 'c-d-2' })).toBe('c-d-2');
    expect(resolveScriptRegion({ ...FLOCI, AWS_DEFAULT_REGION: 'c-d-2' })).toBe('c-d-2');
  });

  it('admin-config usa la misma región por defecto', () => {
    expect(parseAdminConfigArgs([], {}).region).toBe('us-east-2');
    expect(parseAdminConfigArgs([], FLOCI).region).toBe('us-east-1');
  });
});

// El CLI de CDK, si no hay variables, usa la `region` del perfil (credentials y después config, con
// respaldo en `default`). Los scripts deben resolver lo mismo o actuarían en otra región.
describe('región del perfil de AWS', () => {
  const HOME = '/casa';
  const CONFIG = `${HOME}/.aws/config`;
  const CREDENTIALS = `${HOME}/.aws/credentials`;
  const reader = (files: Record<string, string>) => (path: string) => files[path];
  const config = [
    '# comentario',
    '[default]',
    'region = a-default-1',
    '[profile trabajo]',
    's3 =',
    '  region = z-anidada-9',
    'region=b-trabajo-2 # comentario al final',
    '[sso-session trabajo]',
    'region = x-sesion-1',
    '[profile sin-region]',
    'output = json',
  ].join('\n');

  const resolve = (env: NodeJS.ProcessEnv, files: Record<string, string> = { [CONFIG]: config }) =>
    resolveScriptRegion({ HOME, ...env }, reader(files));

  it('sin variables usa la región del perfil por defecto', () => {
    expect(resolve({})).toBe('a-default-1');
  });

  it.each(['AWS_PROFILE', 'AWS_DEFAULT_PROFILE'])('respeta %s', (name) => {
    expect(resolve({ [name]: 'trabajo' })).toBe('b-trabajo-2');
  });

  it('un perfil sin región cae a la de default', () => {
    expect(resolve({ AWS_PROFILE: 'sin-region' })).toBe('a-default-1');
    expect(resolve({ AWS_PROFILE: 'no-existe' })).toBe('a-default-1');
  });

  it('las variables de región ganan al perfil', () => {
    expect(resolve({ AWS_REGION: 'e-1' })).toBe('e-1');
    expect(resolve({ AWS_DEFAULT_REGION: 'e-2' })).toBe('e-2');
    expect(resolve({ AMAZON_REGION: 'e-3', AWS_DEFAULT_REGION: 'e-2' })).toBe('e-3');
    expect(resolve({ AMAZON_DEFAULT_REGION: 'e-4' })).toBe('e-4');
  });

  it('credentials gana a config para el mismo perfil, y el perfil gana a default', () => {
    const files = {
      [CREDENTIALS]: '[trabajo]\nregion = c-credenciales-1\n[default]\nregion = d-1\n',
      [CONFIG]: config,
    };
    expect(resolve({ AWS_PROFILE: 'trabajo' }, files)).toBe('c-credenciales-1');
    expect(resolve({}, files)).toBe('d-1');
    expect(
      resolve(
        { AWS_PROFILE: 'trabajo' },
        { [CREDENTIALS]: '[default]\nregion=d-1', [CONFIG]: config },
      ),
    ).toBe('b-trabajo-2');
  });

  it('AWS_CONFIG_FILE y AWS_SHARED_CREDENTIALS_FILE cambian las rutas', () => {
    const files = { [CONFIG]: config, '/otro/config': '[default]\nregion = f-1' };
    expect(resolve({ AWS_CONFIG_FILE: '/otro/config' }, files)).toBe('f-1');
    expect(
      resolve(
        { AWS_SHARED_CREDENTIALS_FILE: '/otro/cred' },
        { '/otro/cred': '[default]\nregion=g-1' },
      ),
    ).toBe('g-1');
  });

  it('sin archivos, o sin región en ninguno, usa el valor por defecto del proyecto', () => {
    expect(resolve({}, {})).toBe('us-east-2');
    expect(resolve({ AWS_ENDPOINT_URL: 'http://localhost:4566' }, {})).toBe('us-east-1');
  });

  it('sin HOME ni rutas explícitas no lee ningún archivo', () => {
    const reads: string[] = [];
    expect(
      resolveScriptRegion({}, (path) => {
        reads.push(path);
        return undefined;
      }),
    ).toBe('us-east-2');
    expect(reads).toEqual([]);
  });
});
