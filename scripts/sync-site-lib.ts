/**
 * Lógica de `sync-site.ts`: qué sitio se publica, con qué cabeceras de caché y qué comandos de
 * `aws s3 sync` se ejecutan. El AWS CLI y el sistema de archivos se inyectan (`SyncIo`), así todo
 * el flujo se prueba sin AWS. También lo usa `site-build.ts` (el build de CodeBuild).
 */
import { join, resolve } from 'node:path';

export type SiteTarget = 'site' | 'admin';

export const IMMUTABLE = 'public, max-age=31536000, immutable';
export const NO_CACHE = 'no-cache';

export interface TargetConfig {
  /** Debe coincidir con el id del stack en infra/bin/app.ts. */
  readonly stackName: string;
  readonly defaultDir: string;
  /** Prefijo de los assets con hash que emite el bundler (cacheables para siempre). */
  readonly assetPrefix: string;
  /** Archivos que el directorio DEBE tener antes de publicar. */
  readonly required: readonly string[];
  /** Archivos que nunca se suben. */
  readonly excluded: readonly string[];
}

export function targetConfig(target: SiteTarget, appEnv: 'dev' | 'prod'): TargetConfig {
  if (target === 'admin') {
    return {
      stackName: `canteras-admin-site-${appEnv}`,
      defaultDir: 'apps/admin/dist',
      assetPrefix: 'assets/',
      // Sin config.json la app muestra el error de configuración: se genera con admin-config.ts.
      required: ['index.html', 'config.json'],
      // Vite copia public/ a dist/: el ejemplo (con IDs de mentira) nunca debe publicarse.
      excluded: ['config.example.json'],
    };
  }
  return {
    stackName: `canteras-site-${appEnv}`,
    defaultDir: 'infra/placeholder',
    assetPrefix: '_astro/',
    required: ['index.html'],
    excluded: [],
  };
}

export interface SyncArgs {
  readonly target: SiteTarget;
  readonly appEnv: 'dev' | 'prod';
  /** Directorio indicado por el usuario (si no, `defaultDir` del destino). */
  readonly dir: string | undefined;
}

export const SYNC_USAGE =
  'Uso: npx tsx scripts/sync-site.ts [--target site|admin] [directorio]  (o SYNC_TARGET=admin)';

export function parseSyncArgs(argv: readonly string[], env: NodeJS.ProcessEnv): SyncArgs {
  let rawTarget = env['SYNC_TARGET'] ?? 'site';
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--target') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(SYNC_USAGE);
      rawTarget = value;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      rawTarget = arg.slice('--target='.length);
    } else if (arg.startsWith('--') || dir !== undefined) {
      throw new Error(SYNC_USAGE);
    } else {
      dir = arg;
    }
  }
  if (rawTarget !== 'site' && rawTarget !== 'admin') {
    throw new Error(`Destino inválido: "${rawTarget}". Usa "site" o "admin".`);
  }

  const appEnv = env['APP_ENV'] ?? 'dev';
  if (appEnv !== 'dev' && appEnv !== 'prod') {
    throw new Error(`APP_ENV inválido: "${appEnv}". Usa "dev" o "prod".`);
  }
  // Misma salvaguarda que infra/lib/config.ts: prod nunca contra un emulador.
  if (appEnv === 'prod' && env['AWS_ENDPOINT_URL']) {
    throw new Error('APP_ENV=prod no puede usar AWS_ENDPOINT_URL (emulador).');
  }
  return { target: rawTarget, appEnv, dir };
}

/** Lee hasta dos claves del bucket: bastan para saber si hay algo más que `index.html`. */
export function buildListKeysCommand(bucket: string): string[] {
  return [
    's3api',
    'list-objects-v2',
    '--bucket',
    bucket,
    '--max-items',
    '2',
    '--query',
    'Contents[].Key',
    '--output',
    'json',
  ];
}

/**
 * El paso con `--delete` borra lo que no esté en el directorio. Si lo que se sube al sitio público
 * NO es un build de Astro (no trae `_astro/`; p. ej. `infra/placeholder`), solo se permite sobre un
 * bucket vacío o que solo tenga la propia página provisional.
 */
export function assertPlaceholderSafe(options: {
  readonly target: SiteTarget;
  readonly hasBuildAssets: boolean;
  readonly bucketKeys: readonly string[];
}): void {
  if (options.target !== 'site' || options.hasBuildAssets) return;
  if (options.bucketKeys.every((key) => key === 'index.html')) return;
  throw new Error(
    'El bucket del sitio ya tiene contenido y este directorio no es un build del sitio (no trae ' +
      '_astro/): subirlo borraría el sitio real. Publica apps/web/dist.',
  );
}

/** Argumentos de `aws` (sin el binario) para publicar: assets inmutables, resto no-cache, invalidación. */
export function buildSyncCommands(options: {
  readonly dir: string;
  readonly bucket: string;
  readonly distributionId: string;
  readonly config: TargetConfig;
}): string[][] {
  const { dir, bucket, distributionId, config } = options;
  const target = `s3://${bucket}`;
  const excludes = config.excluded.flatMap((f) => ['--exclude', f]);
  // La CLI SIGUE los enlaces simbólicos por defecto: un enlace en la carpeta del build subiría al
  // bucket un archivo de fuera. https://docs.aws.amazon.com/cli/latest/reference/s3/sync.html
  const noLinks = '--no-follow-symlinks';
  return [
    // 1) Assets con hash: cacheables para siempre. `config.json` e `index.html` nunca caen aquí.
    [
      's3',
      'sync',
      dir,
      target,
      noLinks,
      '--exclude',
      '*',
      '--include',
      `${config.assetPrefix}*`,
      ...excludes,
      '--cache-control',
      IMMUTABLE,
    ],
    // 2) Todo lo demás (index.html, config.json, robots.txt...): siempre revalidar.
    //    --delete limpia lo que ya no existe en el directorio.
    [
      's3',
      'sync',
      dir,
      target,
      noLinks,
      '--exclude',
      `${config.assetPrefix}*`,
      ...excludes,
      '--cache-control',
      NO_CACHE,
      '--delete',
    ],
    // 3) Invalidar para que CloudFront sirva el HTML y la configuración nuevos.
    ['cloudfront', 'create-invalidation', '--distribution-id', distributionId, '--paths', '/*'],
  ];
}

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const DISTRIBUTION_ID_RE = /^[A-Z0-9]{8,20}$/;

export interface SyncDestination {
  readonly bucket: string;
  readonly distributionId: string;
}

/**
 * Destino explícito: `SYNC_BUCKET` y `SYNC_DISTRIBUTION_ID`, ambas o ninguna. Es SOLO para el build
 * de CodeBuild del sitio, que no puede consultar CloudFormation. Se rechaza (no se ignora) si el
 * destino no es `site` o si no se está en el proyecto `canteras-site-build-<APP_ENV>`: así unas
 * variables olvidadas en una terminal no pueden subir (con `--delete`) el dashboard al bucket del
 * sitio ni cruzar entornos. El proyecto se reconoce por `CODEBUILD_BUILD_ID`
 * (`<proyecto>:<uuid>`, https://docs.aws.amazon.com/codebuild/latest/userguide/build-env-ref-env-vars.html).
 * No es una barrera contra quien falsifique esa variable a propósito: ahí manda IAM.
 *
 * Los nombres son propios a propósito: `SITE_DISTRIBUTION_ID` es una variable de despliegue de CDK
 * y no debe cambiar a dónde se sube.
 */
export function destinationFromEnv(
  env: NodeJS.ProcessEnv,
  target: SiteTarget,
  appEnv: 'dev' | 'prod',
): SyncDestination | undefined {
  const bucket = env['SYNC_BUCKET'] ?? '';
  const distributionId = env['SYNC_DISTRIBUTION_ID'] ?? '';
  if (bucket === '' && distributionId === '') return undefined;
  if (bucket === '' || distributionId === '') {
    throw new Error('Define SYNC_BUCKET y SYNC_DISTRIBUTION_ID juntas, o ninguna de las dos.');
  }
  // Mismo nombre que `siteBuildProjectName` de `infra/lib/config.ts` (hay prueba de paridad).
  const insideSiteBuild = (env['CODEBUILD_BUILD_ID'] ?? '').startsWith(
    `canteras-site-build-${appEnv}:`,
  );
  if (target !== 'site' || !insideSiteBuild) {
    throw new Error(
      'SYNC_BUCKET y SYNC_DISTRIBUTION_ID solo valen para el destino site dentro del build de ' +
        'CodeBuild del mismo entorno. Quítalas de la terminal (unset SYNC_BUCKET SYNC_DISTRIBUTION_ID).',
    );
  }
  if (!BUCKET_NAME_RE.test(bucket)) throw new Error('SYNC_BUCKET no es un nombre de bucket.');
  if (!DISTRIBUTION_ID_RE.test(distributionId)) {
    throw new Error('SYNC_DISTRIBUTION_ID no es un id de distribución de CloudFront.');
  }
  return { bucket, distributionId };
}

export interface SyncIo {
  /** Ejecuta el AWS CLI con esos argumentos y devuelve la salida estándar. */
  aws(args: string[]): string;
  exists(path: string): boolean;
  log(line: string): void;
}

function destinationFromStack(stackName: string, io: SyncIo): SyncDestination {
  const raw = io.aws([
    'cloudformation',
    'describe-stacks',
    '--stack-name',
    stackName,
    '--query',
    'Stacks[0].Outputs',
    '--output',
    'json',
  ]);
  const list = JSON.parse(raw) as { OutputKey: string; OutputValue: string }[] | null;
  const outputs = Object.fromEntries((list ?? []).map((o) => [o.OutputKey, o.OutputValue]));
  const required = (key: string): string => {
    const value = outputs[key];
    if (!value) throw new Error(`El stack ${stackName} no tiene la salida "${key}". ¿Se desplegó?`);
    return value;
  };
  return { bucket: required('BucketName'), distributionId: required('DistributionId') };
}

/** Publica el directorio: comprobaciones locales, destino, candado del placeholder y subida. */
export function runSync(argv: readonly string[], env: NodeJS.ProcessEnv, io: SyncIo): void {
  const args = parseSyncArgs(argv, env);
  const config = targetConfig(args.target, args.appEnv);
  const explicit = destinationFromEnv(env, args.target, args.appEnv);

  const dir = resolve(args.dir ?? config.defaultDir);
  if (!io.exists(dir)) throw new Error(`No existe el directorio a publicar: ${dir}`);
  for (const file of config.required) {
    if (!io.exists(join(dir, file))) {
      const hint =
        file === 'config.json' ? ' Genéralo con: npx tsx scripts/admin-config.ts --out <dir>.' : '';
      throw new Error(`Falta ${file} en ${dir}.${hint}`);
    }
  }

  const { bucket, distributionId } = explicit ?? destinationFromStack(config.stackName, io);

  const hasBuildAssets = io.exists(join(dir, config.assetPrefix));
  if (args.target === 'site' && !hasBuildAssets) {
    const keys = JSON.parse(io.aws(buildListKeysCommand(bucket)) || 'null') as string[] | null;
    assertPlaceholderSafe({ target: args.target, hasBuildAssets, bucketKeys: keys ?? [] });
  }

  for (const command of buildSyncCommands({ dir, bucket, distributionId, config })) {
    io.aws(command);
  }
  io.log(`Publicado ${dir} en s3://${bucket} e invalidada la distribución ${distributionId}.`);
}
