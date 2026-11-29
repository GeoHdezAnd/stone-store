import { describe, expect, it } from 'vitest';

import { SITE_SOURCE_PLACEHOLDER as ASSEMBLY_PLACEHOLDER } from '../../../scripts/assembly-lib.js';
import {
  DEPLOY_AREAS,
  SSM_PARAMETER_PREFIX as PREFLIGHT_SSM_PREFIX,
} from '../../../scripts/preflight-lib.js';
import { resolveScriptRegion } from '../../../scripts/region-lib.js';
import { destinationFromEnv } from '../../../scripts/sync-site-lib.js';
import { SSM_PARAMETER_PREFIX } from '../bootstrap-policies.js';
import { DEPLOY_STACK_AREAS, resolveEnv, siteBuildProjectName } from '../config.js';
import { SITE_SOURCE_PLACEHOLDER } from '../site-source.js';

// `scripts/` no puede importar infra (regla de lint), así que repite estos valores. Aquí se comparan.
describe('paridad entre infra y scripts', () => {
  it('las regiones por defecto coinciden, con y sin emulador', () => {
    for (const env of [{}, { AWS_ENDPOINT_URL: 'http://localhost:4566' }]) {
      expect(resolveEnv(env).region).toBe(resolveScriptRegion(env));
    }
  });

  it('el preflight y la revisión del ensamblado vigilan los stacks de la aplicación, en orden', () => {
    expect([...DEPLOY_AREAS]).toEqual([...DEPLOY_STACK_AREAS]);
  });

  it.each(['dev', 'prod'] as const)(
    'sync-site acepta SYNC_* en el proyecto de CodeBuild de infra (%s) para el sitio',
    (appEnv) => {
      const env = {
        CODEBUILD_BUILD_ID: `${siteBuildProjectName(appEnv)}:abc`,
        SYNC_BUCKET: 'bucket-sitio',
        SYNC_DISTRIBUTION_ID: 'ESITE1234567',
      };
      expect(destinationFromEnv(env, 'site', appEnv)).toBeDefined();
    },
  );

  it('el preflight exige la misma ruta de parámetros SSM que el límite de permisos', () => {
    expect(PREFLIGHT_SSM_PREFIX).toBe(SSM_PARAMETER_PREFIX);
  });

  it('la marca del origen no desplegable es la misma', () => {
    expect(ASSEMBLY_PLACEHOLDER).toBe(SITE_SOURCE_PLACEHOLDER);
  });
});
