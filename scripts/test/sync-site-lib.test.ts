import { describe, expect, it } from 'vitest';

import {
  assertPlaceholderSafe,
  buildListKeysCommand,
  buildSyncCommands,
  IMMUTABLE,
  NO_CACHE,
  parseSyncArgs,
  runSync,
  targetConfig,
  type SyncIo,
} from '../sync-site-lib';

describe('targetConfig', () => {
  it('site: stack, directorio y prefijo de Astro', () => {
    expect(targetConfig('site', 'dev')).toMatchObject({
      stackName: 'canteras-site-dev',
      defaultDir: 'infra/placeholder',
      assetPrefix: '_astro/',
    });
  });

  it('admin: stack, directorio y prefijo de Vite; exige config.json y excluye el ejemplo', () => {
    const config = targetConfig('admin', 'prod');
    expect(config).toMatchObject({
      stackName: 'canteras-admin-site-prod',
      defaultDir: 'apps/admin/dist',
      assetPrefix: 'assets/',
    });
    expect(config.required).toContain('config.json');
    expect(config.excluded).toContain('config.example.json');
  });
});

describe('parseSyncArgs', () => {
  it('por defecto: site, dev, sin directorio (compatibilidad con el uso anterior)', () => {
    expect(parseSyncArgs([], {})).toEqual({ target: 'site', appEnv: 'dev', dir: undefined });
    expect(parseSyncArgs(['dist'], {}).dir).toBe('dist');
  });

  it('elige el destino por argumento o por variable', () => {
    expect(parseSyncArgs(['--target', 'admin'], {}).target).toBe('admin');
    expect(parseSyncArgs(['--target=admin', 'x'], {})).toMatchObject({ target: 'admin', dir: 'x' });
    expect(parseSyncArgs([], { SYNC_TARGET: 'admin' }).target).toBe('admin');
    expect(parseSyncArgs(['--target', 'site'], { SYNC_TARGET: 'admin' }).target).toBe('site');
  });

  it('rechaza destino, entorno y argumentos inválidos', () => {
    expect(() => parseSyncArgs(['--target', 'otro'], {})).toThrow(/Destino inválido/);
    expect(() => parseSyncArgs([], { APP_ENV: 'qa' })).toThrow(/APP_ENV/);
    expect(() => parseSyncArgs(['a', 'b'], {})).toThrow(/Uso/);
    expect(() => parseSyncArgs(['--x'], {})).toThrow(/Uso/);
    expect(() => parseSyncArgs(['--target'], {})).toThrow(/Uso/);
  });

  it('conserva la salvaguarda: prod nunca con emulador', () => {
    expect(() =>
      parseSyncArgs([], { APP_ENV: 'prod', AWS_ENDPOINT_URL: 'http://localhost:4566' }),
    ).toThrow(/prod/);
  });
});

describe('buildSyncCommands', () => {
  const make = (target: 'site' | 'admin') =>
    buildSyncCommands({
      dir: '/d',
      bucket: 'b',
      distributionId: 'E1',
      config: targetConfig(target, 'dev'),
    });

  it('assets con hash inmutables y el resto no-cache (admin)', () => {
    const [assets, rest, invalidation] = make('admin');
    expect(assets).toEqual(
      expect.arrayContaining(['--include', 'assets/*', '--cache-control', IMMUTABLE]),
    );
    expect(rest).toEqual(
      expect.arrayContaining(['--exclude', 'assets/*', '--cache-control', NO_CACHE, '--delete']),
    );
    expect(invalidation).toEqual([
      'cloudfront',
      'create-invalidation',
      '--distribution-id',
      'E1',
      '--paths',
      '/*',
    ]);
  });

  it('site usa _astro/ como prefijo inmutable', () => {
    const [assets] = make('site');
    expect(assets).toContain('_astro/*');
  });

  it('config.json e index.html nunca reciben immutable', () => {
    for (const target of ['site', 'admin'] as const) {
      const [assets] = make(target);
      const includes = (assets ?? []).filter((_, i, a) => a[i - 1] === '--include');
      expect(includes).toHaveLength(1);
      for (const name of ['config.json', 'index.html']) {
        expect(name.startsWith(includes[0]?.replace('*', '') ?? '?')).toBe(false);
      }
    }
  });

  it('admin excluye config.example.json en ambos syncs; site no excluye nada extra', () => {
    const [assets, rest] = make('admin');
    expect(assets).toEqual(expect.arrayContaining(['--exclude', 'config.example.json']));
    expect(rest).toEqual(expect.arrayContaining(['--exclude', 'config.example.json']));
    expect(make('site')[1]).not.toContain('config.example.json');
  });

  it('solo el segundo comando usa --delete', () => {
    const [assets, rest] = make('admin');
    expect(assets).not.toContain('--delete');
    expect(rest).toContain('--delete');
  });
});

// `sync-site` usa `--delete`: subir la página provisional (o cualquier carpeta que no sea un build
// de Astro) sobre el sitio real lo borraría.
describe('la página provisional no puede sobrescribir el sitio real', () => {
  const sinBuild = { target: 'site', hasBuildAssets: false } as const;

  it('sin build de Astro solo se permite un bucket vacío o con la página provisional', () => {
    for (const bucketKeys of [[], ['index.html']]) {
      expect(() => assertPlaceholderSafe({ ...sinBuild, bucketKeys })).not.toThrow();
    }
  });

  it.each<[string[]]>([
    [['_astro/a.css']],
    [['404.html']],
    [['catalog/index.html']],
    [['index.html', '_astro/a.css']],
    [['robots.txt', 'index.html']],
  ])('con contenido real en el bucket falla: %j', (bucketKeys) => {
    expect(() => assertPlaceholderSafe({ ...sinBuild, bucketKeys })).toThrow(/ya tiene contenido/);
  });

  it('un build de Astro (con _astro/) y el dashboard no se restringen', () => {
    const bucketKeys = ['index.html', '_astro/a.css'];
    expect(() =>
      assertPlaceholderSafe({ target: 'site', hasBuildAssets: true, bucketKeys }),
    ).not.toThrow();
    expect(() =>
      assertPlaceholderSafe({ target: 'admin', hasBuildAssets: false, bucketKeys }),
    ).not.toThrow();
  });

  it('la consulta pide solo dos claves: bastan para saber si hay algo más que index.html', () => {
    expect(buildListKeysCommand('cubeta')).toEqual([
      's3api',
      'list-objects-v2',
      '--bucket',
      'cubeta',
      '--max-items',
      '2',
      '--query',
      'Contents[].Key',
      '--output',
      'json',
    ]);
  });
});

describe('enlaces simbólicos', () => {
  it.each(['site', 'admin'] as const)(
    'todo `aws s3 sync` de %s lleva --no-follow-symlinks (la CLI los sigue por defecto)',
    (target) => {
      const syncs = buildSyncCommands({
        dir: '/d',
        bucket: 'b',
        distributionId: 'E1',
        config: targetConfig(target, 'dev'),
      }).filter(([service, action]) => service === 's3' && action === 'sync');
      expect(syncs).toHaveLength(2);
      for (const command of syncs) expect(command).toContain('--no-follow-symlinks');
    },
  );
});

describe('runSync (cableado completo, sin AWS)', () => {
  const OUTPUTS = JSON.stringify([
    { OutputKey: 'BucketName', OutputValue: 'bucket-del-stack' },
    { OutputKey: 'DistributionId', OutputValue: 'ESTACK12345' },
  ]);
  // Lo que hay dentro del build de CodeBuild del sitio de dev.
  const CODEBUILD = { CODEBUILD_BUILD_ID: 'canteras-site-build-dev:b1e6661e-e4f2' };
  const DIRECT = {
    ...CODEBUILD,
    SYNC_BUCKET: 'bucket-directo',
    SYNC_DISTRIBUTION_ID: 'EDIRECT12345',
  };

  function fakeIo(options: { files?: string[]; keys?: string; outputs?: string } = {}) {
    const calls: string[][] = [];
    const logs: string[] = [];
    const files = new Set(options.files ?? ['/d', '/d/index.html', '/d/_astro']);
    const io: SyncIo = {
      aws: (args) => {
        calls.push(args);
        if (args[0] === 'cloudformation') return options.outputs ?? OUTPUTS;
        if (args[0] === 's3api') return options.keys ?? '[]';
        return '';
      },
      exists: (path) => files.has(path.replace(/\/$/, '')),
      log: (line) => logs.push(line),
    };
    return { io, calls, logs };
  }

  const verbs = (calls: string[][]) => calls.map((c) => `${c[0]} ${c[1]}`);

  it('sin variables: lee las salidas del stack y sube a ese bucket', () => {
    const { io, calls } = fakeIo();
    runSync(['/d'], {}, io);
    expect(calls[0]).toEqual(
      expect.arrayContaining(['describe-stacks', '--stack-name', 'canteras-site-dev']),
    );
    expect(verbs(calls)).toEqual([
      'cloudformation describe-stacks',
      's3 sync',
      's3 sync',
      'cloudfront create-invalidation',
    ]);
    expect(calls[1]).toContain('s3://bucket-del-stack');
    expect(calls[3]).toContain('ESTACK12345');
  });

  it('con SYNC_BUCKET y SYNC_DISTRIBUTION_ID NO llama a CloudFormation', () => {
    const { io, calls } = fakeIo();
    runSync(['/d'], DIRECT, io);
    expect(verbs(calls)).toEqual(['s3 sync', 's3 sync', 'cloudfront create-invalidation']);
    expect(calls[0]).toContain('s3://bucket-directo');
    expect(calls[1]).toContain('s3://bucket-directo');
    expect(calls[2]).toContain('EDIRECT12345');
  });

  it('las variables de despliegue de CDK (SITE_DISTRIBUTION_ID) no cambian el destino', () => {
    const { io, calls } = fakeIo();
    runSync(['/d'], { SITE_DISTRIBUTION_ID: 'EOTRA1234567', SITE_BUCKET_NAME: 'otro' }, io);
    expect(verbs(calls)[0]).toBe('cloudformation describe-stacks');
    expect(calls.flat()).not.toContain('EOTRA1234567');
  });

  // Si no, unas variables olvidadas en la terminal subirían (con `--delete`) a donde no es.
  it.each<[string, string[], Record<string, string>]>([
    ['el destino admin', ['--target', 'admin', '/d'], DIRECT],
    ['el destino admin por variable', ['/d'], { ...DIRECT, SYNC_TARGET: 'admin' }],
    ['fuera de CodeBuild', ['/d'], { ...DIRECT, CODEBUILD_BUILD_ID: '' }],
    ['el build de dev con APP_ENV=prod', ['/d'], { ...DIRECT, APP_ENV: 'prod' }],
    [
      'el build de otro proyecto',
      ['/d'],
      { ...DIRECT, CODEBUILD_BUILD_ID: 'otro-proyecto:b1e6661e' },
    ],
    [
      'un proyecto con el nombre como prefijo',
      ['/d'],
      { ...DIRECT, CODEBUILD_BUILD_ID: 'canteras-site-build-dev-copia:b1e6661e' },
    ],
  ])('SYNC_* se rechaza para %s, sin tocar AWS', (_case, argv, env) => {
    const { io, calls } = fakeIo({ files: ['/d', '/d/index.html', '/d/config.json'] });
    expect(() => runSync(argv, env, io)).toThrow(/SYNC_BUCKET/);
    expect(calls).toEqual([]);
  });

  it('en el build de prod, SYNC_* sirve con APP_ENV=prod', () => {
    const { io, calls } = fakeIo();
    runSync(
      ['/d'],
      { ...DIRECT, APP_ENV: 'prod', CODEBUILD_BUILD_ID: 'canteras-site-build-prod:abc' },
      io,
    );
    expect(calls[0]).toContain('s3://bucket-directo');
  });

  it.each([
    [{ SYNC_BUCKET: 'bucket-directo' }],
    [{ SYNC_DISTRIBUTION_ID: 'EDIRECT12345' }],
    [{ SYNC_BUCKET: 'bucket-directo', SYNC_DISTRIBUTION_ID: '' }],
  ])('con solo una de las dos variables falla sin tocar AWS: %j', (env) => {
    const { io, calls } = fakeIo();
    expect(() => runSync(['/d'], env, io)).toThrow(/SYNC_BUCKET y SYNC_DISTRIBUTION_ID/);
    expect(calls).toEqual([]);
  });

  it.each([
    [{ ...DIRECT, SYNC_BUCKET: 's3://bucket' }],
    [{ ...DIRECT, SYNC_BUCKET: 'bucket/prefijo' }],
    [{ ...DIRECT, SYNC_BUCKET: '--delete' }],
    [{ ...DIRECT, SYNC_DISTRIBUTION_ID: '*' }],
    [{ ...DIRECT, SYNC_DISTRIBUTION_ID: '--paths' }],
  ])('un destino mal formado falla sin tocar AWS: %j', (env) => {
    const { io, calls } = fakeIo();
    expect(() => runSync(['/d'], env, io)).toThrow(/SYNC_/);
    expect(calls).toEqual([]);
  });

  it('conserva el candado del placeholder: sin _astro/ y con contenido real no sube nada', () => {
    const { io, calls } = fakeIo({
      files: ['/d', '/d/index.html'],
      keys: JSON.stringify(['_astro/a.css']),
    });
    expect(() => runSync(['/d'], DIRECT, io)).toThrow(/ya tiene contenido/);
    expect(verbs(calls)).toEqual(['s3api list-objects-v2']);
  });

  it('sin _astro/ y con el bucket vacío (la CLI no imprime nada) sí sube', () => {
    const { io, calls } = fakeIo({ files: ['/d', '/d/index.html'], keys: '' });
    runSync(['/d'], DIRECT, io);
    expect(verbs(calls)).toEqual([
      's3api list-objects-v2',
      's3 sync',
      's3 sync',
      'cloudfront create-invalidation',
    ]);
  });

  it('sin el directorio o sin un archivo obligatorio no llama a AWS', () => {
    const missingDir = fakeIo({ files: [] });
    expect(() => runSync(['/d'], DIRECT, missingDir.io)).toThrow(/No existe el directorio/);
    const missingFile = fakeIo({ files: ['/d', '/d/index.html'] });
    expect(() => runSync(['--target', 'admin', '/d'], {}, missingFile.io)).toThrow(/config\.json/);
    expect([...missingDir.calls, ...missingFile.calls]).toEqual([]);
  });

  it('un stack sin la salida esperada falla antes de subir', () => {
    const { io, calls } = fakeIo({ outputs: 'null' });
    expect(() => runSync(['/d'], {}, io)).toThrow(/BucketName/);
    expect(verbs(calls)).toEqual(['cloudformation describe-stacks']);
  });
});
