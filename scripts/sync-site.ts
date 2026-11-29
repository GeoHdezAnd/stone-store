/**
 * Publica un directorio estático en el bucket del sitio público o del dashboard e invalida
 * CloudFront.
 *
 * Uso: npx tsx scripts/sync-site.ts [--target site|admin] [directorio]
 *   site  (por defecto): stack canteras-site-<env>, directorio infra/placeholder, assets _astro/
 *   admin: stack canteras-admin-site-<env>, directorio apps/admin/dist, assets assets/
 *          (antes: build del admin + `npx tsx scripts/admin-config.ts --out apps/admin/dist`)
 * También se puede elegir con SYNC_TARGET=admin.
 * Variables: APP_ENV=dev|prod (por defecto dev). Con AWS_ENDPOINT_URL apunta a Floci.
 * Sin `SYNC_BUCKET` y `SYNC_DISTRIBUTION_ID` el destino sale de las salidas del stack.
 *
 * Usa el AWS CLI (no el SDK) y `execFileSync` con argumentos en arreglo: sin shell.
 * La lógica (comandos, cabeceras de caché y flujo completo) vive en sync-site-lib.ts.
 */
import { existsSync } from 'node:fs';

import { awsCli } from './aws-cli';
import { runSync } from './sync-site-lib';

runSync(process.argv.slice(2), process.env, {
  aws: awsCli,
  exists: existsSync,
  log: (line) => console.log(line),
});
