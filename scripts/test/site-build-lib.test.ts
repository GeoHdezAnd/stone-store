import { describe, expect, it } from 'vitest';

import {
  buildCatalogReadCommand,
  parseCatalogVersion,
  readSiteBuildEnv,
  runSiteBuild,
  SITE_BUILD_ENV_NAMES,
  SITE_BUILD_MAX_ATTEMPTS,
  webBuildEnv,
  type SiteBuildIo,
} from '../site-build-lib';

/** `versions`: lo que devuelve cada lectura sucesiva del catálogo publicado. */
function fakeIo(versions: string[]) {
  const events: string[] = [];
  let reads = 0;
  const io: SiteBuildIo = {
    readCatalogVersion: () => {
      const version = versions[reads++];
      if (version === undefined) throw new Error('lectura inesperada');
      events.push(`read ${version}`);
      return version;
    },
    build: (minVersion) => events.push(`build ${minVersion}`),
    sync: () => events.push('sync'),
    log: () => undefined,
  };
  return { io, events };
}

describe('runSiteBuild', () => {
  it('lee la versión, construye con ella como mínima, sube y vuelve a comprobar', () => {
    const { io, events } = fakeIo(['v0003', 'v0003']);
    runSiteBuild(io);
    expect(events).toEqual(['read v0003', 'build v0003', 'sync', 'read v0003']);
  });

  it('si se publicó durante el build, reconstruye con la versión nueva', () => {
    const { io, events } = fakeIo(['v0003', 'v0004', 'v0004', 'v0004']);
    runSiteBuild(io);
    expect(events).toEqual([
      'read v0003',
      'build v0003',
      'sync',
      'read v0004',
      'read v0004',
      'build v0004',
      'sync',
      'read v0004',
    ]);
  });

  it('el máximo es de 3 construcciones y si sigue atrasado FALLA', () => {
    expect(SITE_BUILD_MAX_ATTEMPTS).toBe(3);
    const { io, events } = fakeIo(['v0001', 'v0002', 'v0002', 'v0003', 'v0003', 'v0004']);
    expect(() => runSiteBuild(io)).toThrow(/desactualizado/);
    expect(events.filter((e) => e.startsWith('build'))).toHaveLength(3);
    expect(events.filter((e) => e === 'sync')).toHaveLength(3);
  });

  it('si el último intento queda al día, no falla', () => {
    const { io } = fakeIo(['v0001', 'v0002', 'v0002', 'v0003', 'v0003', 'v0003']);
    expect(() => runSiteBuild(io)).not.toThrow();
  });

  it('un build que falla no sube nada', () => {
    const { io, events } = fakeIo(['v0001']);
    io.build = () => {
      throw new Error('astro');
    };
    expect(() => runSiteBuild(io)).toThrow('astro');
    expect(events).toEqual(['read v0001']);
  });

  it('si no se puede leer el catálogo no construye ni sube', () => {
    const { io, events } = fakeIo([]);
    expect(() => runSiteBuild(io)).toThrow();
    expect(events).toEqual([]);
  });
});

describe('versión del catálogo publicado', () => {
  it('lee el objeto vigente directamente del bucket de publicación (solo GetObject)', () => {
    expect(buildCatalogReadCommand('publicacion', '/tmp/c.json')).toEqual([
      's3api',
      'get-object',
      '--bucket',
      'publicacion',
      '--key',
      'published/catalog.json',
      '/tmp/c.json',
    ]);
  });

  it('extrae la versión', () => {
    expect(parseCatalogVersion('{"version":"v0007"}')).toBe('v0007');
  });

  it.each(['', 'no json', 'null', '{}', '{"version":7}', '{"version":"7"}', '{"version":"v1"}'])(
    'rechaza %j',
    (body) => {
      expect(() => parseCatalogVersion(body)).toThrow(/catálogo/);
    },
  );
});

describe('variables del build', () => {
  const env = Object.fromEntries(SITE_BUILD_ENV_NAMES.map((name) => [name, `valor-${name}`]));

  it('la lista de variables que exige el build', () => {
    expect([...SITE_BUILD_ENV_NAMES].sort()).toEqual(
      [
        'CATALOG_URL',
        'PUBLIC_API_URL',
        'PUBLIC_SITE_URL',
        'PUBLIC_TURNSTILE_SITE_KEY',
        'PUBLISH_BUCKET',
        'SYNC_BUCKET',
        'SYNC_DISTRIBUTION_ID',
      ].sort(),
    );
  });

  it('con todas no hay error y se obtiene el bucket de publicación', () => {
    expect(readSiteBuildEnv(env)).toEqual({ publishBucket: 'valor-PUBLISH_BUCKET' });
  });

  it.each(SITE_BUILD_ENV_NAMES)('falla con claridad si falta o está vacía %s', (name) => {
    expect(() => readSiteBuildEnv({ ...env, [name]: '' })).toThrow(name);
    const rest = { ...env };
    delete rest[name];
    expect(() => readSiteBuildEnv(rest)).toThrow(name);
  });

  it('el build web exige el catálogo (nunca cae al seed) y la versión mínima leída', () => {
    const out = webBuildEnv(
      { ...env, CATALOG_REQUIRED: '0', CATALOG_MIN_VERSION: 'v0001' },
      'v0009',
    );
    expect(out['CATALOG_REQUIRED']).toBe('1');
    expect(out['CATALOG_MIN_VERSION']).toBe('v0009');
    expect(out['CATALOG_URL']).toBe('valor-CATALOG_URL');
  });
});
