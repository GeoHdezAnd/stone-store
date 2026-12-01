/**
 * Lógica pura de `preflight.ts`: comprobaciones previas a un `cdk diff/deploy` MANUAL en AWS real.
 * Sin AWS ni I/O.
 *
 * REGLA: ningún mensaje repite un valor. La salida puede terminar pegada en un chat o en un reporte
 * y algunos valores traen correos (identidades de SES) o el id de la cuenta (ARN).
 */
import { REAL_AWS_REGION } from './region-lib';

/**
 * Stacks de la aplicación (`canteras-<área>-<env>`), en orden de despliegue; `observability` queda
 * fuera porque solo se sintetiza con `ALERT_EMAIL`. Repite `DEPLOY_STACK_AREAS` de
 * `infra/lib/config.ts` (scripts no importa infra; una prueba de infra los compara).
 */
export const DEPLOY_AREAS = [
  'site',
  'admin-site',
  'data',
  'auth',
  'publish',
  'media',
  'api',
  'site-build',
] as const;

export type PreflightMode = 'synth' | 'live';

export const PREFLIGHT_USAGE = 'Uso: npx tsx scripts/preflight.ts <synth|live>';

export function parsePreflightMode(argv: readonly string[]): PreflightMode {
  const [mode, ...rest] = argv;
  if (rest.length === 0 && (mode === 'synth' || mode === 'live')) return mode;
  throw new Error(PREFLIGHT_USAGE);
}

const ACCOUNT_RE = /^\d{12}$/;
const EMULATOR_ACCOUNT = '000000000000';
const DISTRIBUTION_ID_RE = /^[A-Z0-9]{8,20}$/;
const SSM_PARAM_RE = /^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
/** Mismo criterio que `infra/lib/site-build-stack.ts`. `test-pass` es solo del emulador. */
const SITE_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;
const EMAIL_RE = /^[^\s@,;]{1,64}@[^\s@,;]{1,255}\.[^\s@,;.]{2,}$/;

const value = (env: NodeJS.ProcessEnv, name: string): string => (env[name] ?? '').trim();

const list = (raw: string): string[] =>
  raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');

/** Origen https canónico y real: sin ruta, comodín, localhost ni loopback. */
function isPublicOrigin(origin: string): boolean {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(origin)) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const host = url.hostname;
  return (
    url.origin === origin &&
    host !== 'localhost' &&
    host !== '0.0.0.0' &&
    !host.startsWith('127.') &&
    !host.endsWith('.')
  );
}

type Check = (raw: string, env: NodeJS.ProcessEnv) => string | undefined;

const origins: Check = (raw) =>
  list(raw).length > 0 && list(raw).every(isPublicOrigin)
    ? undefined
    : 'debe ser una lista de orígenes https canónicos, sin ruta, comodín ni localhost';

const sesArn = (arn: string, env: NodeJS.ProcessEnv): boolean => {
  const match = /^arn:aws:ses:([a-z0-9-]+):(\d{12}):identity\/[A-Za-z0-9._@+-]+$/.exec(arn);
  return match?.[1] === REAL_AWS_REGION && match[2] === value(env, 'AWS_ACCOUNT_ID');
};
const SES_HINT = `debe ser arn:aws:ses:${REAL_AWS_REGION}:<AWS_ACCOUNT_ID>:identity/<nombre>, sin comodines`;

/**
 * Ruta de los parámetros que el límite de permisos de AWS real deja leer. Repite
 * `SSM_PARAMETER_PREFIX` de `infra/lib/bootstrap-policies.ts` (hay prueba de paridad).
 */
export const SSM_PARAMETER_PREFIX = '/canteras/';

const ssmParam: Check = (raw) =>
  raw.length <= 1011 && SSM_PARAM_RE.test(raw) && raw.startsWith(SSM_PARAMETER_PREFIX)
    ? undefined
    : `debe ser un nombre de parámetro SSM bajo ${SSM_PARAMETER_PREFIX} (${SSM_PARAMETER_PREFIX}<entorno>/<nombre>), sin comodines`;

const COMMON: Record<string, Check> = {
  APP_ENV: (raw) => (raw === 'dev' || raw === 'prod' ? undefined : 'debe ser dev o prod'),
  AWS_REGION: (raw) => (raw === REAL_AWS_REGION ? undefined : `debe ser ${REAL_AWS_REGION}`),
  AWS_ACCOUNT_ID: (raw) =>
    ACCOUNT_RE.test(raw) && raw !== EMULATOR_ACCOUNT
      ? undefined
      : 'debe ser una cuenta real de 12 dígitos',
};

const distributionId: Check = (raw) =>
  DISTRIBUTION_ID_RE.test(raw) ? undefined : 'no tiene el formato de un id de CloudFront';

/**
 * Todo lo que cambia la plantilla. Si faltara, el synth NO fallaría: desplegaría la API con CORS de
 * localhost, sin correo, sin antispam, sin permiso de CloudFront o con un build del sitio sin clave
 * de Turnstile, borrando en silencio lo que se configuró en un despliegue anterior.
 */
const SYNTH: Record<string, Check> = {
  ...COMMON,
  SITE_DISTRIBUTION_ID: distributionId,
  ADMIN_ORIGINS: origins,
  SITE_ORIGINS: origins,
  ADMIN_BASE_URL: (raw, env) =>
    list(value(env, 'ADMIN_ORIGINS')).includes(raw)
      ? undefined
      : 'debe ser uno de los orígenes de ADMIN_ORIGINS',
  SES_IDENTITY_ARN: (raw, env) => (sesArn(raw, env) ? undefined : SES_HINT),
  TURNSTILE_SECRET_PARAM: ssmParam,
  PUBLIC_TURNSTILE_SITE_KEY: (raw) =>
    SITE_KEY_RE.test(raw) && raw !== 'test-pass'
      ? undefined
      : 'debe ser la clave de sitio real de Turnstile',
};

const SYNTH_OPTIONAL: Record<string, Check> = {
  SES_RECIPIENT_IDENTITY_ARNS: (raw, env) =>
    list(raw).every((arn) => sesArn(arn, env)) ? undefined : `cada elemento ${SES_HINT}`,
  ALERT_EMAIL: (raw) => (EMAIL_RE.test(raw) ? undefined : 'debe ser un solo correo'),
};

/** Problemas de las variables (por nombre). Lista vacía = todo bien. */
export function checkVariables(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];

  if (value(env, 'AWS_ENDPOINT_URL') !== '') {
    problems.push('AWS_ENDPOINT_URL no debe estar definida: es solo del emulador.');
  }
  for (const [name, check] of Object.entries({ ...SYNTH, ...SYNTH_OPTIONAL })) {
    const raw = value(env, name);
    if (raw === '') {
      if (name in SYNTH) problems.push(`Falta la variable ${name}.`);
      continue;
    }
    const problem = check(raw, env);
    if (problem !== undefined) problems.push(`${name} ${problem}.`);
  }
  return problems;
}

interface PolicyStatement {
  readonly [key: string]: unknown;
}

/** Forma canónica: claves ordenadas y listas ordenadas (el orden no cambia el significado). */
function canonical(input: unknown): string {
  if (Array.isArray(input)) return `[${input.map(canonical).sort().join(',')}]`;
  if (typeof input === 'object' && input !== null) {
    const entries = Object.entries(input as PolicyStatement)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(input);
}

const POLICY_HELP =
  'Aplícala una vez (docs/plan-aws-real.md, fase 2): aws cloudformation set-stack-policy ' +
  `--region ${REAL_AWS_REGION} --stack-name canteras-data-<env> ` +
  '--stack-policy-body file://infra/policies/data-stack-policy.json';

/**
 * La política de stack puesta en `data` debe ser EXACTAMENTE la del repositorio. Estricta a
 * propósito: cualquier diferencia (aunque pareciera inofensiva) detiene el despliegue.
 */
export function checkDataStackPolicy(body: string | undefined, expected: string): string[] {
  let actual: unknown;
  try {
    actual = JSON.parse(body ?? '');
  } catch {
    return [`El stack data no tiene una política de stack válida. ${POLICY_HELP}`];
  }
  return canonical(actual) === canonical(JSON.parse(expected))
    ? []
    : [`La política de stack de data no es la del repositorio. ${POLICY_HELP}`];
}

export interface StackSummary {
  readonly status: string;
  readonly outputs: Record<string, string>;
}

export interface StackReader {
  /** `undefined` si el stack no existe. */
  describe(stackName: string): Promise<StackSummary | undefined>;
  stackPolicy(stackName: string): Promise<string | undefined>;
}

/**
 * Estados desde los que se puede ACTUALIZAR sin riesgo. Lo demás se rechaza; en particular `cdk deploy` BORRA y
 * recrea un stack en ROLLBACK_COMPLETE o ROLLBACK_FAILED, y una política de stack no protege contra
 * DeleteStack.
 */
const UPDATABLE_STATUSES: readonly string[] = [
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'UPDATE_ROLLBACK_COMPLETE',
  'IMPORT_COMPLETE',
  'IMPORT_ROLLBACK_COMPLETE',
];

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'Error');

/**
 * Comprueba lo desplegado antes de ACTUALIZAR (el primer despliegue no pasa por aquí): los stacks
 * existen y se pueden actualizar, las variables apuntan a las distribuciones reales y, en `prod`,
 * `data` tiene su política de stack.
 */
export async function checkLive(
  env: NodeJS.ProcessEnv,
  reader: StackReader,
  expectedDataPolicy: string,
): Promise<string[]> {
  const appEnv = value(env, 'APP_ENV');
  const problems: string[] = [];
  const outputs = new Map<string, Record<string, string>>();

  for (const area of DEPLOY_AREAS) {
    const name = `canteras-${area}-${appEnv}`;
    try {
      const stack = await reader.describe(name);
      if (stack === undefined) {
        problems.push(
          `El stack ${name} no existe: haz primero el despliegue inicial (docs/plan-aws-real.md).`,
        );
      } else if (!UPDATABLE_STATUSES.includes(stack.status)) {
        problems.push(`El stack ${name} está en ${stack.status}: revísalo antes de desplegar.`);
      } else {
        outputs.set(area, stack.outputs);
      }
    } catch (error) {
      problems.push(`No se pudo consultar el stack ${name} (${errorName(error)}).`);
    }
  }

  // Un id con formato válido pero de OTRA distribución dejaría fotos y catálogo en 403 sin aviso.
  const site = outputs.get('site');
  if (site !== undefined && site['DistributionId'] !== value(env, 'SITE_DISTRIBUTION_ID')) {
    problems.push('SITE_DISTRIBUTION_ID no es la distribución del stack del sitio desplegado.');
  }
  for (const [area, variable] of [
    ['site', 'SITE_ORIGINS'],
    ['admin-site', 'ADMIN_ORIGINS'],
  ] as const) {
    const stack = outputs.get(area);
    if (stack === undefined) continue;
    const domain = stack['DistributionDomainName'];
    if (domain === undefined || !list(value(env, variable)).includes(`https://${domain}`)) {
      problems.push(`${variable} no incluye el origen de la distribución desplegada de ${area}.`);
    }
  }

  // Solo `prod` protege sus datos: las tablas de `dev` son desechables.
  if (appEnv !== 'prod') return problems;
  if (outputs.has('data')) {
    try {
      const body = await reader.stackPolicy(`canteras-data-${appEnv}`);
      problems.push(...checkDataStackPolicy(body, expectedDataPolicy));
    } catch (error) {
      problems.push(`No se pudo leer la política de stack de data (${errorName(error)}).`);
    }
  } else {
    problems.push('No se pudo comprobar la política de stack de data.');
  }
  return problems;
}
