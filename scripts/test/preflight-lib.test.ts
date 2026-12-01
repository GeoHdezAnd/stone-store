import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DEPLOY_AREAS,
  checkDataStackPolicy,
  checkLive,
  checkVariables,
  parsePreflightMode,
  type StackReader,
  type StackSummary,
} from '../preflight-lib';

const ACCOUNT = '123456789012';
const ADMIN = 'https://d111111abcdef8.cloudfront.net';
const SITE = 'https://d222222abcdef8.cloudfront.net';
const SITE_ID = 'E1ABCDEF234567';

const synthEnv: Record<string, string> = {
  APP_ENV: 'dev',
  AWS_REGION: 'us-east-2',
  AWS_ACCOUNT_ID: ACCOUNT,
  SITE_DISTRIBUTION_ID: SITE_ID,
  ADMIN_ORIGINS: ADMIN,
  SITE_ORIGINS: SITE,
  ADMIN_BASE_URL: ADMIN,
  SES_IDENTITY_ARN: `arn:aws:ses:us-east-2:${ACCOUNT}:identity/ventas@example.com`,
  TURNSTILE_SECRET_PARAM: '/canteras/dev/turnstile',
  PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAAAAAejemplo_-1',
};

const without = (env: Record<string, string>, key: string): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k]) => k !== key));

describe('preflight: variables', () => {
  it('con todo correcto no hay problemas', () => {
    expect(checkVariables(synthEnv)).toEqual([]);
  });

  it.each(Object.keys(synthEnv))('falta %s y se reporta por nombre', (key) => {
    for (const env of [without(synthEnv, key), { ...synthEnv, [key]: '   ' }]) {
      expect(checkVariables(env).join('\n')).toContain(key);
    }
  });

  it('las variables del CI retirado ya no se exigen', () => {
    for (const name of ['ASSEMBLY_KEY', 'AWS_ROLE_ARN', 'SITE_REBUILD_TOKEN_PARAM']) {
      expect(synthEnv).not.toHaveProperty(name);
    }
    expect(checkVariables(synthEnv)).toEqual([]);
  });

  it.each<[string, string]>([
    ['APP_ENV', 'qa-CENTINELA'],
    ['AWS_REGION', 'us-east-1'],
    ['AWS_ACCOUNT_ID', '12345CENTINELA'],
    ['AWS_ACCOUNT_ID', '000000000000'],
    ['SITE_DISTRIBUTION_ID', 'centinela'],
    ['SITE_DISTRIBUTION_ID', '*'],
    ['ADMIN_ORIGINS', '*'],
    ['ADMIN_ORIGINS', 'http://centinela.example.com'],
    ['ADMIN_ORIGINS', 'https://centinela.example.com/ruta'],
    ['ADMIN_ORIGINS', 'https://localhost:5173'],
    ['ADMIN_ORIGINS', `${ADMIN},https://127.0.0.1`],
    ['SITE_ORIGINS', 'centinela.example.com'],
    ['SITE_ORIGINS', 'https://*.cloudfront.net'],
    ['ADMIN_BASE_URL', 'https://centinela.example.com'],
    ['SES_IDENTITY_ARN', 'centinela@example.com'],
    ['SES_IDENTITY_ARN', `arn:aws:ses:us-east-1:${ACCOUNT}:identity/centinela@example.com`],
    ['SES_IDENTITY_ARN', 'arn:aws:ses:us-east-2:999999999999:identity/centinela@example.com'],
    ['SES_IDENTITY_ARN', `arn:aws:ses:us-east-2:${ACCOUNT}:identity/*`],
    ['SES_RECIPIENT_IDENTITY_ARNS', 'centinela@example.com'],
    ['TURNSTILE_SECRET_PARAM', 'centinela-sin-barra'],
    // El límite de permisos de AWS real solo deja leer parámetros bajo /canteras/.
    ['TURNSTILE_SECRET_PARAM', '/centinela/turnstile'],
    ['PUBLIC_TURNSTILE_SITE_KEY', 'test-pass'],
    ['PUBLIC_TURNSTILE_SITE_KEY', 'centinela con espacios'],
    ['ALERT_EMAIL', 'centinela-sin-arroba'],
  ])('%s con formato inválido se reporta sin imprimir el valor', (key, value) => {
    const found = checkVariables({ ...synthEnv, [key]: value });
    // El problema debe ser DE esa variable (otros mensajes pueden mencionarla).
    expect(found.some((problem) => problem.startsWith(`${key} `))).toBe(true);
    const problems = found.join('\n');
    for (const secret of [value, 'CENTINELA', 'centinela@', '999999999999', ACCOUNT]) {
      if (secret.length > 3) expect(problems).not.toContain(secret);
    }
  });

  it('SES_RECIPIENT_IDENTITY_ARNS es opcional y acepta una lista válida', () => {
    const arn = `arn:aws:ses:us-east-2:${ACCOUNT}:identity/cliente@example.com`;
    expect(checkVariables({ ...synthEnv, SES_RECIPIENT_IDENTITY_ARNS: `${arn}, ${arn}` })).toEqual(
      [],
    );
  });

  it('AWS_ENDPOINT_URL (emulador) está prohibida', () => {
    expect(
      checkVariables({ ...synthEnv, AWS_ENDPOINT_URL: 'http://localhost:4566' }).join('\n'),
    ).toContain('AWS_ENDPOINT_URL');
  });

  it('en el despliegue manual ALERT_EMAIL es opcional y válida', () => {
    expect(checkVariables({ ...synthEnv, ALERT_EMAIL: 'alertas@example.com' })).toEqual([]);
  });

  it('el modo se valida', () => {
    expect(parsePreflightMode(['synth'])).toBe('synth');
    expect(parsePreflightMode(['live'])).toBe('live');
    for (const argv of [[], ['deploy'], ['otro'], ['synth', 'extra']]) {
      expect(() => parsePreflightMode(argv)).toThrow(/Uso/);
    }
  });
});

const policyFile = readFileSync(
  resolve(import.meta.dirname, '..', '..', 'infra', 'policies', 'data-stack-policy.json'),
  'utf8',
);

interface Statement {
  Effect: string;
  Action: string | string[];
  Principal: string;
  Resource: string;
  Condition?: { StringEquals: { ResourceType: string[] } };
}

describe('política de stack de `data`: comprobación', () => {
  it('acepta la misma política aunque cambien el formato y el orden', () => {
    const parsed = JSON.parse(policyFile) as { Statement: Statement[] };
    const reordered = {
      Statement: [...parsed.Statement].reverse().map((s) => ({
        ...s,
        Action: Array.isArray(s.Action) ? [...s.Action].reverse() : s.Action,
      })),
    };
    expect(checkDataStackPolicy(JSON.stringify(reordered), policyFile)).toEqual([]);
  });

  const mutate = (change: (s: Statement[]) => Statement[]): string =>
    JSON.stringify({
      Statement: change((JSON.parse(policyFile) as { Statement: Statement[] }).Statement),
    });

  it.each<[string, string | undefined]>([
    ['sin política', undefined],
    ['vacía', ''],
    ['no es JSON', '{{'],
    ['solo Allow', mutate((s) => s.filter((x) => x.Effect === 'Allow'))],
    [
      'Deny solo de reemplazo',
      mutate((s) => s.map((x) => (x.Effect === 'Deny' ? { ...x, Action: 'Update:Replace' } : x))),
    ],
    [
      'Deny solo de borrado',
      mutate((s) => s.map((x) => (x.Effect === 'Deny' ? { ...x, Action: 'Update:Delete' } : x))),
    ],
    [
      'Deny de otro tipo de recurso',
      mutate((s) =>
        s.map((x) =>
          x.Effect === 'Deny'
            ? { ...x, Condition: { StringEquals: { ResourceType: ['AWS::SQS::Queue'] } } }
            : x,
        ),
      ),
    ],
    [
      'Deny de una sola tabla',
      mutate((s) =>
        s.map((x) => (x.Effect === 'Deny' ? { ...x, Resource: 'LogicalResourceId/Stones' } : x)),
      ),
    ],
  ])('rechaza una política insuficiente: %s', (_caso, body) => {
    expect(checkDataStackPolicy(body, policyFile).join('\n')).toContain('política de stack');
  });
});

describe('preflight: comprobaciones contra el despliegue existente', () => {
  const liveEnv = synthEnv;

  const healthy = (): Record<string, StackSummary> =>
    Object.fromEntries(
      DEPLOY_AREAS.map((area): [string, StackSummary] => [
        `canteras-${area}-dev`,
        { status: 'UPDATE_COMPLETE', outputs: {} },
      ]),
    );

  function reader(
    stacks: Record<string, StackSummary> = healthy(),
    policy: string | undefined = policyFile,
  ): StackReader {
    const withDefaults = (name: string, outputs: Record<string, string>): void => {
      const stack = stacks[name];
      if (stack && Object.keys(stack.outputs).length === 0) stacks[name] = { ...stack, outputs };
    };
    withDefaults('canteras-site-dev', {
      DistributionId: SITE_ID,
      DistributionDomainName: 'd222222abcdef8.cloudfront.net',
    });
    withDefaults('canteras-admin-site-dev', {
      DistributionDomainName: 'd111111abcdef8.cloudfront.net',
    });
    return {
      describe: async (name) => stacks[name],
      stackPolicy: async () => policy,
    };
  }

  it('vigila también el stack que construye el sitio', () => {
    expect(DEPLOY_AREAS).toContain('site-build');
    expect(DEPLOY_AREAS).not.toContain('observability');
  });

  it('con todo desplegado y la política puesta no hay problemas', async () => {
    expect(await checkLive(liveEnv, reader(), policyFile)).toEqual([]);
  });

  it.each([...DEPLOY_AREAS])(
    'si %s no existe, falla (el preflight en vivo es para actualizaciones)',
    async (area) => {
      const stacks = healthy();
      delete stacks[`canteras-${area}-dev`];
      expect((await checkLive(liveEnv, reader(stacks), policyFile)).join('\n')).toContain(
        `canteras-${area}-dev`,
      );
    },
  );

  // `cdk deploy` BORRA y recrea un stack en ROLLBACK_COMPLETE/ROLLBACK_FAILED; la política de stack
  // no protege contra DeleteStack, así que esos estados deben detener el workflow.
  it.each([
    'ROLLBACK_COMPLETE',
    'ROLLBACK_FAILED',
    'REVIEW_IN_PROGRESS',
    'UPDATE_ROLLBACK_FAILED',
    'UPDATE_IN_PROGRESS',
    'DELETE_FAILED',
    'CREATE_FAILED',
    'UPDATE_FAILED',
  ])('rechaza el estado %s', async (status) => {
    const stacks = healthy();
    stacks['canteras-data-dev'] = { status, outputs: {} };
    expect((await checkLive(liveEnv, reader(stacks), policyFile)).join('\n')).toContain(
      'canteras-data-dev',
    );
  });

  it.each(['CREATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE', 'IMPORT_COMPLETE'])(
    'acepta el estado %s',
    async (status) => {
      const stacks = healthy();
      stacks['canteras-data-dev'] = { status, outputs: {} };
      expect(await checkLive(liveEnv, reader(stacks), policyFile)).toEqual([]);
    },
  );

  it('en prod, sin la política de stack en `data` no se despliega', async () => {
    const stacks = Object.fromEntries(
      Object.entries(healthy()).map(([name, stack]) => [name.replace(/-dev$/, '-prod'), stack]),
    );
    const r: StackReader = { ...reader(stacks), stackPolicy: async () => undefined };
    const env = { ...liveEnv, APP_ENV: 'prod' };
    expect((await checkLive(env, r, policyFile)).join('\n')).toContain('política de stack');
  });

  it('en dev no exige la política de stack: sus tablas son desechables', async () => {
    const r: StackReader = { ...reader(), stackPolicy: async () => undefined };
    expect(await checkLive(liveEnv, r, policyFile)).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ['SITE_DISTRIBUTION_ID', { SITE_DISTRIBUTION_ID: 'E9OTRADIST0001' }],
    ['SITE_ORIGINS', { SITE_ORIGINS: 'https://centinela.example.com' }],
    ['ADMIN_ORIGINS', { ADMIN_ORIGINS: 'https://centinela.example.com' }],
  ])('%s que no corresponde a lo desplegado falla sin imprimir valores', async (key, change) => {
    const problems = (await checkLive({ ...liveEnv, ...change }, reader(), policyFile)).join('\n');
    expect(problems).toContain(key);
    for (const value of ['E9OTRADIST0001', 'centinela', SITE_ID, 'd111111abcdef8']) {
      expect(problems).not.toContain(value);
    }
  });

  it('un error de AWS se reporta solo con su nombre (el mensaje puede traer cuenta y ARN)', async () => {
    const denied = Object.assign(
      new Error(`arn:aws:iam::${ACCOUNT}:role/centinela no autorizado`),
      {
        name: 'AccessDenied',
      },
    );
    const r: StackReader = {
      describe: () => Promise.reject(denied),
      stackPolicy: () => Promise.reject(denied),
    };
    const problems = (await checkLive(liveEnv, r, policyFile)).join('\n');
    expect(problems).toContain('AccessDenied');
    expect(problems).not.toContain(ACCOUNT);
    expect(problems).not.toContain('centinela');
  });
});
