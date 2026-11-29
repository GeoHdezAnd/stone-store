/**
 * Lógica de `site-build.ts`, el build que corre en CodeBuild cuando se publica el catálogo. Sin AWS
 * ni I/O (todo se inyecta).
 *
 * CodeBuild solo permite UN build a la vez (`concurrentBuildLimit: 1`): si se publica mientras hay
 * uno en curso, el pedido nuevo se rechaza. Por eso, después de subir, el build vuelve a leer la
 * versión publicada y, si cambió, reconstruye (así absorbe las publicaciones que llegaron a
 * mitad). Límite conocido: una publicación posterior a la última comprobación y anterior al fin del
 * build no se reconstruye sola; el dashboard pide reintentar.
 */
import { CATALOG_VERSION_PATTERN } from '@canteras/shared';

export const SITE_BUILD_MAX_ATTEMPTS = 3;

/** Variables que el proyecto de CodeBuild define (ver `infra/lib/site-build-stack.ts`). */
export const SITE_BUILD_ENV_NAMES = [
  'CATALOG_URL',
  'PUBLIC_SITE_URL',
  'PUBLIC_API_URL',
  'PUBLIC_TURNSTILE_SITE_KEY',
  'PUBLISH_BUCKET',
  'SYNC_BUCKET',
  'SYNC_DISTRIBUTION_ID',
] as const;

/** Falla ANTES de construir si falta algo. El mensaje solo nombra la variable. */
export function readSiteBuildEnv(env: NodeJS.ProcessEnv): { publishBucket: string } {
  const missing = SITE_BUILD_ENV_NAMES.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Faltan variables del build: ${missing.join(', ')}.`);
  return { publishBucket: env['PUBLISH_BUCKET'] as string };
}

/** Entorno de `npm run build -w @canteras/web`: el catálogo es obligatorio (nunca el seed). */
export function webBuildEnv(env: NodeJS.ProcessEnv, minVersion: string): NodeJS.ProcessEnv {
  return { ...env, CATALOG_REQUIRED: '1', CATALOG_MIN_VERSION: minVersion };
}

/** Lee la copia vigente directo de S3 (sin la caché de CloudFront). */
export function buildCatalogReadCommand(bucket: string, outFile: string): string[] {
  return ['s3api', 'get-object', '--bucket', bucket, '--key', 'published/catalog.json', outFile];
}

export function parseCatalogVersion(body: string): string {
  let version: unknown;
  try {
    version = (JSON.parse(body) as { version?: unknown } | null)?.version;
  } catch {
    version = undefined;
  }
  if (typeof version !== 'string' || !CATALOG_VERSION_PATTERN.test(version)) {
    throw new Error('El catálogo publicado no tiene una versión válida (vNNNN).');
  }
  return version;
}

export interface SiteBuildIo {
  /** Versión vigente de `published/catalog.json`. */
  readCatalogVersion(): string;
  /** Construye `apps/web` exigiendo al menos esa versión. */
  build(minVersion: string): void;
  /** Sube `apps/web/dist` al bucket del sitio e invalida CloudFront. */
  sync(): void;
  log(line: string): void;
}

/** Construye y publica hasta quedar al día; lanza si tras el máximo de intentos sigue atrasado. */
export function runSiteBuild(io: SiteBuildIo, maxAttempts = SITE_BUILD_MAX_ATTEMPTS): void {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const version = io.readCatalogVersion();
    io.log(`Intento ${attempt} de ${maxAttempts}: catálogo ${version}.`);
    io.build(version);
    io.sync();
    const current = io.readCatalogVersion();
    if (current === version) {
      io.log(`El sitio quedó al día con el catálogo ${version}.`);
      return;
    }
    io.log(`Durante el build se publicó ${current}.`);
  }
  throw new Error(
    `El sitio quedó desactualizado: el catálogo siguió cambiando tras ${maxAttempts} intentos. ` +
      'Vuelve a publicar desde el dashboard.',
  );
}
