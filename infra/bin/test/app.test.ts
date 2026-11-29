import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SITE_SOURCE_PLACEHOLDER } from '../../lib/site-source.js';

// Sintetiza `bin/app.ts` completo (el cableado real entre stacks) y revisa el manifiesto de
// ensamblado: dependencias entre stacks y ausencia de ciclos.

interface Manifest {
  artifacts: Record<string, { type: string; dependencies?: string[] }>;
}

// Cada prueba sintetiza la app completa; la primera además carga `aws-cdk-lib` en frío y con la
// máquina ocupada pasa de los 5 s por defecto.
vi.setConfig({ testTimeout: 30_000 });

const SITE_ID = 'E1ABCDEF234567';

async function synthApp(env: Record<string, string>): Promise<{
  stacks: Record<string, string[]>;
  outdir: string;
}> {
  const outdir = mkdtempSync(join(tmpdir(), 'canteras-app-'));
  vi.resetModules();
  vi.stubEnv('CDK_OUTDIR', outdir);
  // Sin red ni empaquetado de esbuild/sharp al sintetizar.
  vi.stubEnv(
    'CDK_CONTEXT_JSON',
    // `skipSiteSource`: las pruebas no ejecutan `git archive` (el árbol de trabajo puede estar sucio).
    JSON.stringify({ skipSharpCheck: true, skipSiteSource: true, 'aws:cdk:bundling-stacks': [] }),
  );
  vi.stubEnv('ALERT_EMAIL', 'alertas@ejemplo.mx');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  await import('../app.js');
  const manifest = JSON.parse(readFileSync(join(outdir, 'manifest.json'), 'utf8')) as Manifest;
  const stacks: Record<string, string[]> = {};
  for (const [id, a] of Object.entries(manifest.artifacts)) {
    if (a.type === 'aws:cloudformation:stack') {
      stacks[id] = (a.dependencies ?? []).filter((d) => !d.endsWith('.assets'));
    }
  }
  return { stacks, outdir };
}

const baseEnv = {
  APP_ENV: 'dev',
  SITE_DISTRIBUTION_ID: SITE_ID,
  ADMIN_ORIGINS: 'https://d111111abcdef8.cloudfront.net',
  SITE_ORIGINS: 'https://d222222abcdef8.cloudfront.net',
  AWS_ENDPOINT_URL: '',
  // Herméticas: la región de la terminal de quien corre las pruebas no debe influir.
  AWS_REGION: '',
  AWS_DEFAULT_REGION: '',
  CDK_DEFAULT_REGION: '',
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('bin/app.ts: orden de despliegue y ciclos', () => {
  it('sintetiza con el id de la distribución sin DependencyCycle', async () => {
    const { stacks } = await synthApp(baseEnv);
    expect(Object.keys(stacks).sort()).toEqual(
      [
        'canteras-admin-site-dev',
        'canteras-api-dev',
        'canteras-auth-dev',
        'canteras-data-dev',
        'canteras-media-dev',
        'canteras-observability-dev',
        'canteras-publish-dev',
        'canteras-site-build-dev',
        'canteras-site-dev',
      ].sort(),
    );
  });

  it('site, admin-site, data y auth no dependen de ningún otro stack (paso A)', async () => {
    const { stacks } = await synthApp(baseEnv);
    for (const id of ['site', 'admin-site', 'data', 'auth']) {
      expect(stacks[`canteras-${id}-dev`], id).toEqual([]);
    }
  });

  it('media y publish tampoco dependen de site (solo comparten el id por variable de entorno)', async () => {
    const { stacks } = await synthApp(baseEnv);
    expect(stacks['canteras-media-dev']).not.toContain('canteras-site-dev');
    expect(stacks['canteras-publish-dev']).not.toContain('canteras-site-dev');
    expect(stacks['canteras-site-dev']).not.toContain('canteras-media-dev');
    expect(stacks['canteras-site-dev']).not.toContain('canteras-publish-dev');
  });

  it('api depende de media y publish; observability depende de api y media', async () => {
    const { stacks } = await synthApp(baseEnv);
    expect(stacks['canteras-api-dev']).toEqual(
      expect.arrayContaining(['canteras-media-dev', 'canteras-publish-dev']),
    );
    expect(stacks['canteras-observability-dev']).toEqual(
      expect.arrayContaining(['canteras-api-dev', 'canteras-media-dev']),
    );
  });

  it('solo site-build depende de site (toma su bucket y su distribución); nadie depende de site-build', async () => {
    const { stacks } = await synthApp(baseEnv);
    expect(stacks['canteras-site-build-dev']).toEqual(
      expect.arrayContaining(['canteras-site-dev', 'canteras-api-dev']),
    );
    for (const [id, deps] of Object.entries(stacks)) {
      expect(deps, id).not.toContain('canteras-site-build-dev');
      if (id !== 'canteras-site-build-dev') expect(deps, id).not.toContain('canteras-site-dev');
    }
  });

  it('la plantilla de site no tiene Fn::ImportValue', async () => {
    const { outdir } = await synthApp(baseEnv);
    const file = readdirSync(outdir).find((f) => f === 'canteras-site-dev.template.json')!;
    expect(readFileSync(join(outdir, file), 'utf8')).not.toContain('Fn::ImportValue');
  });

  it('sin SITE_DISTRIBUTION_ID también sintetiza (media y publish quedan sin permiso de CloudFront)', async () => {
    const { stacks, outdir } = await synthApp({ ...baseEnv, SITE_DISTRIBUTION_ID: '' });
    expect(stacks['canteras-site-dev']).toEqual([]);
    for (const f of ['canteras-media-dev', 'canteras-publish-dev']) {
      expect(readFileSync(join(outdir, `${f}.template.json`), 'utf8')).not.toContain(
        'cloudfront.amazonaws.com',
      );
    }
  });

  it('con el id, media y publish SÍ llevan el permiso de CloudFront con ese id exacto', async () => {
    const { outdir } = await synthApp(baseEnv);
    for (const f of ['canteras-media-dev', 'canteras-publish-dev']) {
      const text = readFileSync(join(outdir, `${f}.template.json`), 'utf8');
      expect(text).toContain(`distribution/${SITE_ID}`);
    }
  });

  it('un SITE_DISTRIBUTION_ID inválido hace fallar la síntesis', async () => {
    await expect(synthApp({ ...baseEnv, SITE_DISTRIBUTION_ID: 'no-valido' })).rejects.toThrow(
      /SITE_DISTRIBUTION_ID/,
    );
  });
});

describe('bin/app.ts: reconstrucción del sitio al publicar', () => {
  const PROJECT = 'canteras-site-build-dev';
  const template = (outdir: string, stack: string): string =>
    readFileSync(join(outdir, `${stack}.template.json`), 'utf8');

  it('en AWS real el proyecto, la Lambda y la alarma usan el MISMO nombre, sin variables extra', async () => {
    const { outdir } = await synthApp(baseEnv);
    expect(template(outdir, 'canteras-site-build-dev')).toContain(`"Name": "${PROJECT}"`);
    const api = template(outdir, 'canteras-api-dev');
    expect(api).toContain(`"SITE_REBUILD_PROJECT": "${PROJECT}"`);
    expect(api).toContain(`:project/${PROJECT}"`);
    const observability = template(outdir, 'canteras-observability-dev');
    expect(observability).toContain('"FailedBuilds"');
    expect(observability).toContain(`"Value": "${PROJECT}"`);
  });

  it('toma la clave de sitio de PUBLIC_TURNSTILE_SITE_KEY', async () => {
    const { outdir } = await synthApp({ ...baseEnv, PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAAclave' });
    expect(template(outdir, 'canteras-site-build-dev')).toContain('0x4AAAAclave');
  });

  it('con emulador no hay proyecto, ni variable, ni permiso, ni alarma de CodeBuild', async () => {
    const { stacks, outdir } = await synthApp({
      ...baseEnv,
      AWS_ENDPOINT_URL: 'http://localhost:4566',
      CDK_DEFAULT_ACCOUNT: '000000000000',
    });
    expect(Object.keys(stacks)).not.toContain('canteras-site-build-dev');
    const api = template(outdir, 'canteras-api-dev');
    expect(api).not.toContain('SITE_REBUILD_PROJECT');
    expect(api).not.toContain('codebuild:');
    expect(template(outdir, 'canteras-observability-dev')).not.toContain('AWS/CodeBuild');
  });

  it('ya no hay stack de CI ni rastros de GitHub', async () => {
    const { stacks, outdir } = await synthApp(baseEnv);
    expect(Object.keys(stacks)).not.toContain('canteras-ci-dev');
    for (const id of Object.keys(stacks)) {
      expect(template(outdir, id), id).not.toMatch(
        /githubusercontent|OIDCProvider|github-dispatch|SITE_REBUILD_TOKEN/i,
      );
    }
  });
});

describe('bin/app.ts: región de AWS real', () => {
  it('sin credenciales, con la us-east-1 que inyecta el CLI, sintetiza para us-east-2', async () => {
    const { outdir } = await synthApp({
      ...baseEnv,
      CDK_DEFAULT_ACCOUNT: '',
      AWS_ACCOUNT_ID: '',
      CDK_DEFAULT_REGION: 'us-east-1',
    });
    const manifest = readFileSync(join(outdir, 'manifest.json'), 'utf8');
    expect(manifest).toContain('/us-east-2"');
    expect(manifest).not.toContain('/us-east-1"');
  });

  it('con cuenta y otra región, la síntesis falla', async () => {
    await expect(
      synthApp({
        ...baseEnv,
        CDK_DEFAULT_ACCOUNT: '123456789012',
        CDK_DEFAULT_REGION: 'us-east-1',
      }),
    ).rejects.toThrow(/us-east-2/);
  });
});

describe('bin/app.ts: código del sitio para el build', () => {
  async function synthWithFakeSource(context: Record<string, unknown>) {
    const calls: { repoRoot: string }[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'canteras-fuente-'));
    const zip = join(dir, 'site-source.zip');
    writeFileSync(zip, 'zip de prueba');
    vi.resetModules();
    vi.doMock('../../lib/site-source.js', async (original) => ({
      ...(await original<object>()),
      createSiteSourceZip: (options: { repoRoot: string }) => {
        calls.push(options);
        return zip;
      },
    }));
    const outdir = mkdtempSync(join(tmpdir(), 'canteras-app-'));
    vi.stubEnv('CDK_OUTDIR', outdir);
    vi.stubEnv(
      'CDK_CONTEXT_JSON',
      JSON.stringify({ skipSharpCheck: true, 'aws:cdk:bundling-stacks': [], ...context }),
    );
    for (const [k, v] of Object.entries(baseEnv)) vi.stubEnv(k, v);
    await import('../app.js');
    vi.doUnmock('../../lib/site-source.js');
    return { calls, outdir, dir };
  }

  it('sin skipSiteSource empaqueta la raíz del repositorio y borra el temporal', async () => {
    const { calls, outdir, dir } = await synthWithFakeSource({});
    expect(calls).toEqual([{ repoRoot: resolve(import.meta.dirname, '..', '..', '..') }]);
    expect(readFileSync(join(outdir, 'canteras-site-build-dev.template.json'), 'utf8')).toContain(
      'scripts/site-build.ts',
    );
    // El asset ya quedó copiado en cdk.out: el temporal se elimina.
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(outdir).some((f) => /^asset\..*\.zip$/.test(f))).toBe(true);
  });

  it.each([true, 'true'])('con skipSiteSource=%j no llama a git', async (skipSiteSource) => {
    const { calls, outdir, dir } = await synthWithFakeSource({ skipSiteSource });
    expect(calls).toEqual([]);
    expect(readFileSync(join(outdir, 'canteras-site-build-dev.template.json'), 'utf8')).toContain(
      SITE_SOURCE_PLACEHOLDER,
    );
    rmSync(dir, { recursive: true, force: true });
  });
});
