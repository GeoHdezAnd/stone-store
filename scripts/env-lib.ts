/**
 * Lógica de `env.ts`: crea (`up`) y destruye (`down`) el entorno `dev` de AWS real. Los comandos,
 * el AWS CLI y las preguntas se inyectan (`EnvIo`), así todo el flujo se prueba sin AWS.
 *
 * SOLO `dev`: es una demo con datos desechables. No existe forma de apuntarlo a `prod`.
 */
import { checkVariables, DEPLOY_AREAS } from './preflight-lib';
import { REAL_AWS_REGION } from './region-lib';

export const ENV_USAGE = 'Uso: npx tsx scripts/env.ts <up|down>';
export const UP_CONFIRMATION = 'deploy';
export const DOWN_CONFIRMATION = 'destroy dev';

export interface EnvIo {
  /** Ejecuta el AWS CLI (solo lecturas) y devuelve la salida estándar. */
  aws(args: string[], env: NodeJS.ProcessEnv): string;
  /** Ejecuta un comando mostrando su salida; lanza si termina con error. */
  run(command: string, args: string[], env: NodeJS.ProcessEnv): void;
  ask(question: string): Promise<string>;
  log(line: string): void;
}

const stackName = (area: string): string => `canteras-${area}-dev`;

/** Paso A: no necesitan los orígenes de CORS. Paso B: el resto (`docs/plan-aws-real.md`, fase 2). */
const STEP_A = ['site', 'admin-site', 'data', 'auth'] as const;
const STEP_B = [...DEPLOY_AREAS.filter((a) => !STEP_A.includes(a as never)), 'observability'];

/** Variables que `up` toma de la terminal; no se pueden deducir de los stacks. */
const REQUIRED_FOR_UP = [
  'OWNER_EMAIL',
  'ALERT_EMAIL',
  'SES_IDENTITY_ARN',
  'TURNSTILE_SECRET_PARAM',
  'PUBLIC_TURNSTILE_SITE_KEY',
] as const;

/** Salen de los stacks recién creados: un valor viejo apuntaría a recursos que ya no existen. */
const DERIVED = [
  'SITE_DISTRIBUTION_ID',
  'SITE_ORIGINS',
  'ADMIN_ORIGINS',
  'ADMIN_BASE_URL',
] as const;

/** Variables que cambian a dónde escriben otros scripts: nunca se heredan. */
const STRIPPED = [...DERIVED, 'SYNC_BUCKET', 'SYNC_DISTRIBUTION_ID', 'SYNC_TARGET', 'USER_POOL_ID'];

const value = (env: NodeJS.ProcessEnv, name: string): string => (env[name] ?? '').trim();

/** Comprueba las variables, sin AWS, y arma el entorno de los procesos hijos. */
function guardEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!['', 'dev'].includes(value(env, 'APP_ENV'))) {
    throw new Error('env:up y env:down solo aceptan APP_ENV=dev.');
  }
  if (value(env, 'AWS_ENDPOINT_URL') !== '') {
    throw new Error('Quita AWS_ENDPOINT_URL: estos comandos son solo para AWS real, no Floci.');
  }
  if (!['', REAL_AWS_REGION].includes(value(env, 'AWS_REGION'))) {
    throw new Error(`AWS_REGION debe ser ${REAL_AWS_REGION}.`);
  }
  // El AWS CLI y CDK leen `AWS_DEFAULT_PROFILE`, pero los scripts que usan el SDK podrían no leerla
  // y escribir en la cuenta del perfil `default`.
  if (value(env, 'AWS_DEFAULT_PROFILE') !== '' && value(env, 'AWS_PROFILE') === '') {
    throw new Error('Usa AWS_PROFILE en lugar de AWS_DEFAULT_PROFILE.');
  }
  const account = value(env, 'EXPECTED_AWS_ACCOUNT');
  if (!/^\d{12}$/.test(account) || account === '000000000000') {
    throw new Error('Define EXPECTED_AWS_ACCOUNT con la cuenta real de 12 dígitos.');
  }
  const child: NodeJS.ProcessEnv = {
    ...env,
    APP_ENV: 'dev',
    AWS_REGION: REAL_AWS_REGION,
    AWS_ACCOUNT_ID: account,
  };
  for (const name of STRIPPED) delete child[name];
  return child;
}

function checkAccount(env: NodeJS.ProcessEnv, io: EnvIo): void {
  const actual = io
    .aws(['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'], env)
    .trim();
  // El mensaje no repite ninguna de las dos cuentas.
  if (actual !== env['AWS_ACCOUNT_ID']) {
    throw new Error('Las credenciales son de otra cuenta, no de EXPECTED_AWS_ACCOUNT.');
  }
}

async function confirm(io: EnvIo, question: string, expected: string): Promise<void> {
  const answer = await io.ask(`${question} Escribe "${expected}" para continuar: `);
  if (answer.trim() !== expected) throw new Error('Cancelado: no se escribió la confirmación.');
}

function stackOutputs(area: string, env: NodeJS.ProcessEnv, io: EnvIo): (key: string) => string {
  const raw = io.aws(
    [
      'cloudformation',
      'describe-stacks',
      '--stack-name',
      stackName(area),
      '--query',
      'Stacks[0].Outputs',
      '--output',
      'json',
    ],
    env,
  );
  const list = JSON.parse(raw) as { OutputKey: string; OutputValue: string }[] | null;
  return (key) => {
    const found = (list ?? []).find((o) => o.OutputKey === key)?.OutputValue;
    if (!found) throw new Error(`El stack ${stackName(area)} no tiene la salida "${key}".`);
    return found;
  };
}

async function diffAndDeploy(
  areas: readonly string[],
  env: NodeJS.ProcessEnv,
  io: EnvIo,
): Promise<void> {
  const stacks = areas.map(stackName);
  const sharp = ['-c', 'packSharp=true'];
  io.run('npx', ['cdk', 'diff', ...sharp, ...stacks], env);
  await confirm(io, 'Revisa el diff.', UP_CONFIRMATION);
  // La revisión es el diff de arriba: por eso no se vuelve a preguntar.
  io.run('npx', ['cdk', 'deploy', ...sharp, '-e', '--require-approval', 'never', ...stacks], env);
}

async function up(env: NodeJS.ProcessEnv, io: EnvIo): Promise<void> {
  await diffAndDeploy(STEP_A, env, io);

  const site = stackOutputs('site', env, io);
  const admin = stackOutputs('admin-site', env, io);
  const siteOrigin = `https://${site('DistributionDomainName')}`;
  const adminOrigin = `https://${admin('DistributionDomainName')}`;
  const full: NodeJS.ProcessEnv = {
    ...env,
    SITE_DISTRIBUTION_ID: site('DistributionId'),
    SITE_ORIGINS: siteOrigin,
    ADMIN_ORIGINS: adminOrigin,
    ADMIN_BASE_URL: adminOrigin,
  };
  await diffAndDeploy(STEP_B, full, io);

  const script = (name: string, ...args: string[]): void =>
    io.run('npx', ['tsx', `scripts/${name}.ts`, ...args], full);
  script('seed');
  script('seed-freight');
  script('seed-postal-codes');
  script('create-user', value(env, 'OWNER_EMAIL'), 'owner');
  io.run('npm', ['run', 'build', '-w', '@canteras/admin'], full);
  script('admin-config', '--out', 'apps/admin/dist');
  script('sync-site', '--target', 'admin', 'apps/admin/dist');

  io.log(`\nEntorno creado.\n  Sitio:     ${siteOrigin}\n  Dashboard: ${adminOrigin}`);
  io.log(
    [
      '\nPasos manuales:',
      `  1. En Turnstile, agrega el dominio ${new URL(siteOrigin).hostname} al widget.`,
      '  2. Confirma la suscripción de alertas desde el correo de SNS.',
      '  3. Entra al dashboard y configura el MFA.',
      '  4. Pulsa "Publicar" en el dashboard para construir el sitio.',
    ].join('\n'),
  );
}

/**
 * Tablas desplegadas que sobrevivirían al borrado. Si hay alguna, destruir el stack la dejaría
 * huérfana: primero hay que desplegar la plantilla desechable.
 */
function assertTablesDisposable(env: NodeJS.ProcessEnv, io: EnvIo): void {
  let raw: string;
  try {
    raw = io.aws(
      [
        'cloudformation',
        'get-template',
        '--stack-name',
        stackName('data'),
        '--query',
        'TemplateBody',
        '--output',
        'json',
      ],
      env,
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('does not exist')) return;
    throw error;
  }
  const template = JSON.parse(raw) as {
    Resources: Record<
      string,
      {
        Type: string;
        DeletionPolicy?: string;
        Properties?: { DeletionProtectionEnabled?: unknown };
      }
    >;
  };
  const kept = Object.values(template.Resources).some(
    (r) =>
      r.Type === 'AWS::DynamoDB::Table' &&
      (r.DeletionPolicy !== 'Delete' || r.Properties?.DeletionProtectionEnabled === true),
  );
  if (kept) {
    throw new Error(
      `${stackName('data')} todavía protege sus tablas: quedarían huérfanas. Despliégalo primero ` +
        'con la plantilla nueva (npx cdk deploy -c packSharp=true -e canteras-data-dev).',
    );
  }
}

async function down(env: NodeJS.ProcessEnv, io: EnvIo): Promise<void> {
  assertTablesDisposable(env, io);
  await confirm(
    io,
    'Se borrarán TODOS los datos y usuarios de dev, sin recuperación.',
    DOWN_CONFIRMATION,
  );
  // `cdk destroy` sintetiza la app: sin ALERT_EMAIL omitiría `observability` y no lo borraría.
  const synthEnv = { ...env, ALERT_EMAIL: value(env, 'ALERT_EMAIL') || 'destroy@example.com' };
  // Estas banderas solo valen para destruir (no se publica nada): no exigen red ni árbol limpio.
  const flags = ['-c', 'skipSharpCheck=true', '-c', 'skipSiteSource=true'];
  for (const area of [...DEPLOY_AREAS, 'observability'].reverse()) {
    io.run(
      'npx',
      ['cdk', 'destroy', '--exclusively', '--force', ...flags, stackName(area)],
      synthEnv,
    );
  }
  io.log('\nStacks de dev borrados. Se conservan el bootstrap, el parámetro SSM y SES.');
}

export async function runEnv(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: EnvIo,
): Promise<void> {
  const [command, ...rest] = argv;
  if (rest.length > 0 || (command !== 'up' && command !== 'down')) throw new Error(ENV_USAGE);
  const child = guardEnv(env);

  if (command === 'up') {
    for (const name of REQUIRED_FOR_UP) {
      if (value(child, name) === '') throw new Error(`Falta la variable ${name}.`);
    }
    // Los formatos se validan ANTES de crear nada; los valores derivados van de relleno.
    const placeholder = 'https://placeholder.example.com';
    const problems = checkVariables({
      ...child,
      SITE_DISTRIBUTION_ID: 'E0000000000000',
      SITE_ORIGINS: placeholder,
      ADMIN_ORIGINS: placeholder,
      ADMIN_BASE_URL: placeholder,
    });
    if (problems.length > 0) throw new Error(problems.join('\n'));
  }

  checkAccount(child, io);
  await (command === 'up' ? up(child, io) : down(child, io));
}
