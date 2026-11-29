import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config';

const env = {
  STONES_TABLE: 's',
  PROJECTS_TABLE: 'p',
  FINISHES_TABLE: 'f',
  SERVICES_TABLE: 'sv',
  SETTINGS_TABLE: 'st',
  PUBLICATIONS_TABLE: 'pub',
  AUDIT_TABLE: 'a',
  AUDIT_SCOPE_INDEX: 'idx',
  PUBLISH_BUCKET: 'b',
};

describe('loadConfig (admin-publish)', () => {
  it('lee todas las variables; la distribución es opcional', () => {
    const c = loadConfig(env);
    expect(c.bucket).toBe('b');
    expect(c.tables.publications).toBe('pub');
    expect(c.tables.auditScopeIndex).toBe('idx');
    expect(c.siteDistributionId).toBeUndefined();
    expect(loadConfig({ ...env, SITE_DISTRIBUTION_ID: 'E123' }).siteDistributionId).toBe('E123');
    expect(loadConfig({ ...env, SITE_DISTRIBUTION_ID: '' }).siteDistributionId).toBeUndefined();
  });

  it.each(Object.keys(env))('falla con un error claro si falta %s', (name) => {
    const resto: Record<string, string> = { ...env };
    delete resto[name];
    expect(() => loadConfig(resto)).toThrow(name);
  });
});

describe('loadConfig (admin-publish): reconstrucción del sitio', () => {
  const PROJECT = 'canteras-site-build-dev';

  it('sin SITE_REBUILD_PROJECT (o vacío): sin reconstrucción', () => {
    expect(loadConfig(env).siteRebuildProject).toBeUndefined();
    expect(loadConfig({ ...env, SITE_REBUILD_PROJECT: '' }).siteRebuildProject).toBeUndefined();
  });

  it('con un nombre válido: ese proyecto', () => {
    expect(loadConfig({ ...env, SITE_REBUILD_PROJECT: PROJECT }).siteRebuildProject).toBe(PROJECT);
  });

  it.each(['a', '-x', 'a b', 'a*', 'arn:aws:codebuild:us-east-2:123456789012:project/x', ' ab'])(
    'un nombre mal formado (%j) desactiva la reconstrucción en vez de usarlo',
    (value) => {
      expect(
        loadConfig({ ...env, SITE_REBUILD_PROJECT: value }).siteRebuildProject,
      ).toBeUndefined();
    },
  );

  it('con emulador (AWS_ENDPOINT_URL) nunca hay reconstrucción', () => {
    const emulated = {
      ...env,
      SITE_REBUILD_PROJECT: PROJECT,
      AWS_ENDPOINT_URL: 'http://localhost:4566',
    };
    expect(loadConfig(emulated).siteRebuildProject).toBeUndefined();
  });

  it('las variables de GitHub ya no activan nada', () => {
    const config = loadConfig({
      ...env,
      SITE_REBUILD_TOKEN_PARAM: '/canteras/dev/github-dispatch-token',
      SITE_REBUILD_REPOSITORY: 'mi-dueno/mi-repo',
      SITE_REBUILD_WORKFLOW: 'site-build.yml',
      SITE_REBUILD_REF: 'main',
    });
    expect(config.siteRebuildProject).toBeUndefined();
    expect(config).not.toHaveProperty('siteRebuild');
  });
});
