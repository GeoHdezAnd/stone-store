/**
 * Crea o destruye el entorno `dev` de AWS real (una demo con datos desechables).
 *
 * Uso: npm run env:up   |   npm run env:down
 * Variables:
 *   EXPECTED_AWS_ACCOUNT  obligatoria: se compara con la cuenta real (STS).
 *   AWS_PROFILE           perfil de AWS real (p. ej. el de `aws login`).
 * Solo `up`: OWNER_EMAIL, ALERT_EMAIL, SES_IDENTITY_ARN, TURNSTILE_SECRET_PARAM y
 * PUBLIC_TURNSTILE_SITE_KEY. Los ids y dominios de CloudFront se leen de los stacks.
 * `up` exige el árbol de git limpio (lo pide el stack que construye el sitio) y red para sharp.
 * La lógica vive en env-lib.ts.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { runEnv, type EnvIo } from './env-lib';

const ROOT = resolve(import.meta.dirname, '..');

const io: EnvIo = {
  aws: (args, env) =>
    execFileSync('aws', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }),
  // Sin shell. CDK se ejecuta desde `infra/`, donde está `cdk.json`.
  run: (command, args, env) => {
    const cwd = args[0] === 'cdk' ? resolve(ROOT, 'infra') : ROOT;
    execFileSync(command, args, { cwd, env, stdio: 'inherit' });
  },
  ask: async (question) => {
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await readline.question(question);
    } finally {
      readline.close();
    }
  },
  log: (line) => console.log(line),
};

runEnv(process.argv.slice(2), process.env, io).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Error inesperado.');
  process.exit(1);
});
