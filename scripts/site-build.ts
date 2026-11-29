/**
 * Construye el sitio público con el catálogo publicado y lo sube. Es lo que ejecuta el proyecto de
 * CodeBuild (`canteras-site-build-<env>`) tras `npm ci --ignore-scripts`; las variables las define
 * el proyecto (`infra/lib/site-build-stack.ts`).
 *
 * Uso (desde la raíz): npx tsx scripts/site-build.ts
 * La lógica vive en site-build-lib.ts y sync-site-lib.ts.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { awsCli } from './aws-cli';
import {
  buildCatalogReadCommand,
  parseCatalogVersion,
  readSiteBuildEnv,
  runSiteBuild,
  webBuildEnv,
} from './site-build-lib';
import { runSync } from './sync-site-lib';

const { publishBucket } = readSiteBuildEnv(process.env);
const workDir = mkdtempSync(join(tmpdir(), 'canteras-site-build-'));

try {
  runSiteBuild({
    readCatalogVersion: () => {
      const file = join(workDir, 'catalog.json');
      awsCli(buildCatalogReadCommand(publishBucket, file));
      return parseCatalogVersion(readFileSync(file, 'utf8'));
    },
    build: (minVersion) => {
      execFileSync('npm', ['run', 'build', '-w', '@canteras/web'], {
        env: webBuildEnv(process.env, minVersion),
        stdio: 'inherit',
      });
    },
    sync: () =>
      runSync(['--target', 'site', 'apps/web/dist'], process.env, {
        aws: awsCli,
        exists: existsSync,
        log: (line) => console.log(line),
      }),
    log: (line) => console.log(line),
  });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
