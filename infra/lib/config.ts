export interface DeployEnv {
  name: 'dev' | 'prod';
  account: string | undefined;
  region: string;
  /** `true` cuando se despliega contra un emulador (Floci) por `AWS_ENDPOINT_URL`. */
  emulated: boolean;
}

/**
 * Región de AWS real: la del proyecto de la cuenta (experiencia nueva de AWS). Sus SCP niegan en
 * us-east-1 casi todos los servicios regionales (CloudFormation, Lambda, DynamoDB, SSM…). Fuente:
 * https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html
 *
 * Es la ÚNICA región que `resolveEnv` acepta en AWS real. Ojo: bajo el CLI de CDK no actúa como
 * simple «valor por defecto», porque el CLI SIEMPRE define `CDK_DEFAULT_REGION` y, si no hay región
 * en las variables ni en el perfil, pone us-east-1 (CLI 2.1148.0, `SdkProvider.region`).
 * `scripts/region-lib.ts` repite el valor (hay una prueba que los compara).
 */
export const REAL_AWS_REGION = 'us-east-2';

/** Región del emulador (Floci). Se conserva us-east-1 para no cambiar la guía de pruebas local. */
export const EMULATOR_REGION = 'us-east-1';

// Cuenta ficticia que usa el emulador Floci (CLAUDE.md 9.2).
export const FLOCI_ACCOUNT = '000000000000';

// IP fija y puerto de Floci: DEBEN coincidir con docker-compose.yml (ipv4_address,
// FLOCI_HOSTNAME y el puerto publicado). El JWT authorizer de Floci solo acepta un issuer
// HTTP con IP literal, por eso el issuer del emulador se arma con estas constantes.
export const FLOCI_IP = '172.30.0.10';
export const FLOCI_API_PORT = 4566;

/**
 * Stacks de la aplicación (`canteras-<área>-<env>`), en orden de despliegue; `observability` queda
 * fuera porque solo se sintetiza con `ALERT_EMAIL`. `scripts/preflight-lib.ts` repite la lista
 * (hay una prueba que las compara).
 */
export const DEPLOY_STACK_AREAS = [
  'site',
  'admin-site',
  'data',
  'auth',
  'publish',
  'media',
  'api',
  'site-build',
] as const;

/**
 * Nombre FIJO del proyecto de CodeBuild que reconstruye el sitio (y de su stack). Al ser fijo, la
 * API y las alarmas lo usan sin referencias cruzadas entre stacks (sin ciclos con `site-build`,
 * que sí depende de la URL de la API).
 */
export const siteBuildProjectName = (env: DeployEnv['name']): string =>
  `canteras-site-build-${env}`;

/**
 * Emulador: CDK_DEFAULT_REGION > AWS_REGION > AWS_DEFAULT_REGION > us-east-1.
 *
 * AWS real: solo us-east-2.
 * - Con cuenta (el CLI la define cuando hay credenciales: el único caso en que se puede desplegar),
 *   cualquier otra región efectiva falla, aunque venga del perfil o del respaldo del CLI.
 * - Sin cuenta no se puede desplegar. Una región exportada a propósito (AWS_REGION o, si falta,
 *   AWS_DEFAULT_REGION) que no sea us-east-2 falla; la que inyecta el CLI por su cuenta se ignora
 *   (si no, `cdk synth` sin credenciales, como en ci.yml, fallaría siempre).
 */
function resolveRegion(
  env: NodeJS.ProcessEnv,
  usesEmulator: boolean,
  account: string | undefined,
): string {
  const cli = env['CDK_DEFAULT_REGION'] || undefined;
  const exported = env['AWS_REGION'] || env['AWS_DEFAULT_REGION'] || undefined;
  if (usesEmulator) return cli ?? exported ?? EMULATOR_REGION;

  const requested = account ? (cli ?? exported) : exported;
  if (requested !== undefined && requested !== REAL_AWS_REGION) {
    throw new Error(
      `En AWS real solo se usa ${REAL_AWS_REGION} y la región pedida es "${requested}". ` +
        `Ejecuta: export AWS_REGION=${REAL_AWS_REGION} (o configura esa región en tu perfil).`,
    );
  }
  return REAL_AWS_REGION;
}

export function resolveEnv(env: NodeJS.ProcessEnv = process.env): DeployEnv {
  const rawName = env['APP_ENV'] ?? 'dev';
  if (rawName !== 'dev' && rawName !== 'prod') {
    throw new Error(
      `APP_ENV inválido: "${rawName}". Los únicos valores permitidos son "dev" o "prod".`,
    );
  }
  const name = rawName;

  const explicitAccount = env['CDK_DEFAULT_ACCOUNT'] ?? env['AWS_ACCOUNT_ID'];
  const usesEmulator = Boolean(env['AWS_ENDPOINT_URL']);

  if (name === 'prod') {
    if (usesEmulator) {
      throw new Error(
        'APP_ENV=prod no puede usar AWS_ENDPOINT_URL: nunca se apunta prod a un emulador.',
      );
    }
    if (!explicitAccount) {
      throw new Error(
        'APP_ENV=prod requiere una cuenta explícita (CDK_DEFAULT_ACCOUNT o AWS_ACCOUNT_ID).',
      );
    }
  }

  let account = explicitAccount;
  if (usesEmulator) {
    account ??= FLOCI_ACCOUNT;
    if (account !== FLOCI_ACCOUNT) {
      throw new Error(
        `AWS_ENDPOINT_URL está definido (emulador) pero la cuenta es "${account}". Con Floci la cuenta debe ser ${FLOCI_ACCOUNT}.`,
      );
    }
  } else if (account === FLOCI_ACCOUNT) {
    throw new Error(
      `La cuenta ${FLOCI_ACCOUNT} es solo de Floci y AWS_ENDPOINT_URL no está definido: no se envía a AWS real.`,
    );
  }

  const region = resolveRegion(env, usesEmulator, account);

  return { name, account, region, emulated: usesEmulator };
}
