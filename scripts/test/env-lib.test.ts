import { describe, expect, it } from 'vitest';

import { DOWN_CONFIRMATION, runEnv, UP_CONFIRMATION, type EnvIo } from '../env-lib';
import { DEPLOY_AREAS } from '../preflight-lib';

const ACCOUNT = '123456789012';

const BASE: NodeJS.ProcessEnv = { EXPECTED_AWS_ACCOUNT: ACCOUNT, AWS_PROFILE: 'canteras' };

const UP: NodeJS.ProcessEnv = {
  ...BASE,
  OWNER_EMAIL: 'owner@example.com',
  ALERT_EMAIL: 'alerts@example.com',
  SES_IDENTITY_ARN: `arn:aws:ses:us-east-2:${ACCOUNT}:identity/example.com`,
  TURNSTILE_SECRET_PARAM: '/canteras/dev/turnstile-secret',
  PUBLIC_TURNSTILE_SITE_KEY: '0xAAAA',
};

const DISPOSABLE = {
  Resources: { T: { Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Delete', Properties: {} } },
};

interface Call {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

function fakeIo(
  options: { account?: string; answers?: string[]; template?: unknown; failOn?: string } = {},
) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const answers = [...(options.answers ?? [])];
  const io: EnvIo = {
    aws: (args) => {
      const line = args.join(' ');
      if (line.startsWith('sts get-caller-identity')) return `${options.account ?? ACCOUNT}\n`;
      if (line.startsWith('cloudformation get-template')) {
        if (options.template === 'missing') throw new Error('Stack with id x does not exist');
        if (options.template === 'denied') throw new Error('AccessDenied');
        return JSON.stringify(options.template ?? DISPOSABLE);
      }
      if (line.startsWith('cloudformation describe-stacks')) {
        const admin = line.includes('admin-site');
        return JSON.stringify([
          { OutputKey: 'DistributionId', OutputValue: admin ? 'EADMIN00000001' : 'ESITE000000001' },
          {
            OutputKey: 'DistributionDomainName',
            OutputValue: admin ? 'dadmin.cloudfront.net' : 'dsite.cloudfront.net',
          },
        ]);
      }
      return '[]';
    },
    run: (command, args, env) => {
      calls.push({ command, args, env });
      if (options.failOn !== undefined && args.join(' ').includes(options.failOn)) {
        throw new Error('falló');
      }
    },
    ask: async () => answers.shift() ?? '',
    log: (line) => logs.push(line),
  };
  return { io, calls, logs };
}

const lines = (calls: Call[]) => calls.map((c) => [c.command, ...c.args].join(' '));

describe('candados', () => {
  it.each<[string, NodeJS.ProcessEnv]>([
    ['prod', { APP_ENV: 'prod' }],
    ['un entorno desconocido', { APP_ENV: 'qa' }],
    ['AWS_DEFAULT_PROFILE sin AWS_PROFILE', { AWS_PROFILE: '', AWS_DEFAULT_PROFILE: 'otra' }],
    ['el emulador', { AWS_ENDPOINT_URL: 'http://localhost:4566' }],
    ['otra región', { AWS_REGION: 'us-east-1' }],
    ['sin cuenta esperada', { EXPECTED_AWS_ACCOUNT: '' }],
    ['la cuenta de Floci', { EXPECTED_AWS_ACCOUNT: '000000000000' }],
  ])('rechaza %s sin ejecutar nada, en up y en down', async (_case, change) => {
    for (const command of ['up', 'down']) {
      const { io, calls } = fakeIo({ answers: [DOWN_CONFIRMATION, UP_CONFIRMATION] });
      await expect(runEnv([command], { ...UP, ...change }, io)).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  });

  it('rechaza una cuenta distinta de la esperada', async () => {
    const { io, calls } = fakeIo({ account: '999999999999', answers: [DOWN_CONFIRMATION] });
    await expect(runEnv(['down'], BASE, io)).rejects.toThrow(/cuenta/);
    expect(calls).toEqual([]);
  });

  it.each([[[]], [['otro']], [['up', 'extra']]])('muestra el uso con %j', async (argv) => {
    await expect(runEnv(argv, UP, fakeIo().io)).rejects.toThrow(/Uso/);
  });
});

describe('env:down', () => {
  it.each(['', 'si', 'destroy prod'])(
    'sin la confirmación exacta («%s») no borra',
    async (answer) => {
      const { io, calls } = fakeIo({ answers: [answer] });
      await expect(runEnv(['down'], BASE, io)).rejects.toThrow(/Cancelado/);
      expect(calls).toEqual([]);
    },
  );

  it('borra todos los stacks uno por uno, en orden inverso y solo el nombrado', async () => {
    const { io, calls } = fakeIo({ answers: [DOWN_CONFIRMATION] });
    await runEnv(['down'], BASE, io);
    const expected = [...DEPLOY_AREAS, 'observability'].reverse().map((a) => `canteras-${a}-dev`);
    expect(calls.map((c) => c.args.at(-1))).toEqual(expected);
    for (const line of lines(calls)) {
      expect(line).toContain('cdk destroy --exclusively --force');
    }
  });

  // Sin ALERT_EMAIL la app omite `observability` y `cdk destroy` no lo borraría.
  it('define un ALERT_EMAIL de relleno para que observability esté en la app', async () => {
    const { io, calls } = fakeIo({ answers: [DOWN_CONFIRMATION] });
    await runEnv(['down'], BASE, io);
    expect(calls[0]?.env['ALERT_EMAIL']).toBeTruthy();
    expect(calls[0]?.env).toMatchObject({ APP_ENV: 'dev', AWS_REGION: 'us-east-2' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['Retain', { DeletionPolicy: 'Retain' }],
    ['sin DeletionPolicy', { DeletionPolicy: undefined }],
    ['con deletionProtection', { Properties: { DeletionProtectionEnabled: true } }],
  ])('no borra nada si una tabla desplegada está %s', async (_case, change) => {
    const template = { Resources: { T: { ...DISPOSABLE.Resources.T, ...change } } };
    const { io, calls } = fakeIo({ template, answers: [DOWN_CONFIRMATION] });
    await expect(runEnv(['down'], BASE, io)).rejects.toThrow(/huérfanas/);
    expect(calls).toEqual([]);
  });

  it('continúa si el stack de datos ya no existe', async () => {
    const { io, calls } = fakeIo({ template: 'missing', answers: [DOWN_CONFIRMATION] });
    await runEnv(['down'], BASE, io);
    expect(calls.length).toBeGreaterThan(0);
  });

  it('no borra si no puede leer el stack de datos', async () => {
    const { io, calls } = fakeIo({ template: 'denied', answers: [DOWN_CONFIRMATION] });
    await expect(runEnv(['down'], BASE, io)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('se detiene en el primer stack que falla', async () => {
    const { io, calls } = fakeIo({ answers: [DOWN_CONFIRMATION], failOn: 'canteras-api-dev' });
    await expect(runEnv(['down'], BASE, io)).rejects.toThrow('falló');
    expect(calls.at(-1)?.args.at(-1)).toBe('canteras-api-dev');
  });
});

describe('env:up', () => {
  const answers = [UP_CONFIRMATION, UP_CONFIRMATION];

  it.each([
    'OWNER_EMAIL',
    'ALERT_EMAIL',
    'SES_IDENTITY_ARN',
    'TURNSTILE_SECRET_PARAM',
    'PUBLIC_TURNSTILE_SITE_KEY',
  ])('exige %s antes de desplegar', async (name) => {
    const { io, calls } = fakeIo({ answers });
    await expect(runEnv(['up'], { ...UP, [name]: '' }, io)).rejects.toThrow(name);
    expect(calls).toEqual([]);
  });

  it('muestra el diff antes de cada despliegue y no despliega sin confirmación', async () => {
    const { io, calls } = fakeIo({ answers: ['no'] });
    await expect(runEnv(['up'], UP, io)).rejects.toThrow(/Cancelado/);
    expect(lines(calls)).toHaveLength(1);
    expect(lines(calls)[0]).toContain('cdk diff');
  });

  it('despliega en dos pasos, siembra, crea el owner y sube el dashboard', async () => {
    const { io, calls } = fakeIo({ answers });
    await runEnv(['up'], UP, io);
    const all = lines(calls);
    expect(all.map((l) => l.replace(/-c packSharp=true /, ''))).toEqual([
      expect.stringMatching(/cdk diff .*canteras-auth-dev/),
      'npx cdk deploy -e --require-approval never canteras-site-dev canteras-admin-site-dev canteras-data-dev canteras-auth-dev',
      expect.stringMatching(/cdk diff .*canteras-observability-dev/),
      'npx cdk deploy -e --require-approval never canteras-publish-dev canteras-media-dev canteras-api-dev canteras-site-build-dev canteras-observability-dev',
      'npx tsx scripts/seed.ts',
      'npx tsx scripts/seed-freight.ts',
      'npx tsx scripts/seed-postal-codes.ts',
      'npx tsx scripts/create-user.ts owner@example.com owner',
      'npm run build -w @canteras/admin',
      'npx tsx scripts/admin-config.ts --out apps/admin/dist',
      'npx tsx scripts/sync-site.ts --target admin apps/admin/dist',
    ]);
    expect(all[1]).toContain('-c packSharp=true');
    expect(all.join(' ')).not.toMatch(/skipSharpCheck|skipSiteSource/);
  });

  // Las variables viejas exportadas en la terminal apuntarían a la distribución ya borrada.
  it('en el paso B usa los ids y dominios nuevos aunque haya variables viejas', async () => {
    const { io, calls } = fakeIo({ answers });
    const stale = {
      SITE_DISTRIBUTION_ID: 'EVIEJA00000001',
      SITE_ORIGINS: 'https://vieja.cloudfront.net',
      SYNC_BUCKET: 'otro',
    };
    await runEnv(['up'], { ...UP, ...stale }, io);
    expect(calls[0]?.env['SITE_DISTRIBUTION_ID']).toBeUndefined();
    expect(calls[0]?.env['SITE_ORIGINS']).toBeUndefined();
    expect(calls[0]?.env['SYNC_BUCKET']).toBeUndefined();
    expect(calls[3]?.env).toMatchObject({
      SITE_DISTRIBUTION_ID: 'ESITE000000001',
      SITE_ORIGINS: 'https://dsite.cloudfront.net',
      ADMIN_ORIGINS: 'https://dadmin.cloudfront.net',
      ADMIN_BASE_URL: 'https://dadmin.cloudfront.net',
      AWS_ACCOUNT_ID: ACCOUNT,
    });
  });
});
