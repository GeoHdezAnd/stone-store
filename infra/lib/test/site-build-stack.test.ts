import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { afterAll, describe, expect, it } from 'vitest';

import { SITE_BUILD_ENV_NAMES } from '../../../scripts/site-build-lib.js';
import { siteBuildProjectName } from '../config.js';
import { SiteBuildStack, type SiteBuildStackProps } from '../site-build-stack.js';
import { SITE_SOURCE_PLACEHOLDER } from '../site-source.js';
import { SiteStack } from '../site-stack.js';

const SITE_KEY = '0x4AAAAAAAclave-de-sitio_1';
const ACCOUNT = '123456789012';

const workDir = mkdtempSync(join(tmpdir(), 'canteras-sbs-'));
const SOURCE_ZIP = join(workDir, 'site-source.zip');
writeFileSync(SOURCE_ZIP, 'contenido de prueba');
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

interface Options {
  name?: 'dev' | 'prod';
  emulated?: boolean;
  turnstileSiteKey?: string | undefined;
  sourceZipPath?: string | undefined;
}

function build(options: Options = {}) {
  const { name = 'dev', emulated = false } = options;
  const turnstileSiteKey = 'turnstileSiteKey' in options ? options.turnstileSiteKey : SITE_KEY;
  const sourceZipPath = 'sourceZipPath' in options ? options.sourceZipPath : SOURCE_ZIP;
  const app = new App();
  const env = { account: ACCOUNT, region: 'us-east-2' };
  const deploy = { name, account: ACCOUNT, region: 'us-east-2', emulated } as const;
  const site = new SiteStack(app, 'Site', { env, deploy });
  const api = new Stack(app, 'FakeApi', { env });
  const props: SiteBuildStackProps = {
    env,
    deploy,
    siteBucket: site.site.bucket,
    distribution: site.site.distribution,
    apiUrl: `https://abc123.execute-api.${api.region}.amazonaws.com`,
    ...(turnstileSiteKey === undefined ? {} : { turnstileSiteKey }),
    ...(sourceZipPath === undefined ? {} : { sourceZipPath }),
  };
  const stack = new SiteBuildStack(app, 'SiteBuild', props);
  return { stack, template: Template.fromStack(stack) };
}

type Props = Record<string, unknown>;

const project = (template: Template): Props => {
  const found = Object.values(template.findResources('AWS::CodeBuild::Project'));
  expect(found).toHaveLength(1);
  return found[0]!.Properties as Props;
};

const environment = (template: Template) =>
  project(template)['Environment'] as {
    Type: string;
    ComputeType: string;
    Image: string;
    PrivilegedMode?: boolean;
    EnvironmentVariables: { Name: string; Type: string; Value: unknown }[];
  };

const variables = (template: Template) =>
  new Map(environment(template).EnvironmentVariables.map((v) => [v.Name, v]));

const buildSpec = (template: Template) =>
  JSON.parse((project(template)['Source'] as { BuildSpec: string }).BuildSpec) as {
    version: string;
    phases: Record<string, { 'runtime-versions'?: unknown; commands: string[] }>;
  };

const statements = (template: Template): Props[] =>
  Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
    (p) => (p.Properties.PolicyDocument as { Statement: Props[] }).Statement,
  );

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** La sentencia (única) cuyas acciones son exactamente estas. */
function statement(template: Template, ...actions: string[]): Props {
  const found = statements(template).filter(
    (s) => JSON.stringify(list(s['Action']).sort()) === JSON.stringify([...actions].sort()),
  );
  expect(found, actions.join()).toHaveLength(1);
  return found[0]!;
}

describe('SiteBuildStack: el proyecto', () => {
  it('nombre fijo por entorno', () => {
    expect(siteBuildProjectName('dev')).toBe('canteras-site-build-dev');
    expect(project(build().template)['Name']).toBe('canteras-site-build-dev');
    expect(project(build({ name: 'prod' }).template)['Name']).toBe('canteras-site-build-prod');
  });

  it('contenedor ARM pequeño sin modo privilegiado, imagen AL2023 aarch64 3.0', () => {
    const env = environment(build().template);
    expect(env.Type).toBe('ARM_CONTAINER');
    expect(env.ComputeType).toBe('BUILD_GENERAL1_SMALL');
    expect(env.Image).toBe('aws/codebuild/amazonlinux-aarch64-standard:3.0');
    expect(env.PrivilegedMode).toBe(false);
  });

  it('un solo build a la vez y plazo de 20 minutos', () => {
    const p = project(build().template);
    expect(p['ConcurrentBuildLimit']).toBe(1);
    expect(p['TimeoutInMinutes']).toBe(20);
  });

  it('sin webhooks, disparadores, artefactos ni reportes', () => {
    const { template } = build();
    const p = project(template);
    expect(p['Triggers']).toBeUndefined();
    expect(p['Artifacts']).toEqual({ Type: 'NO_ARTIFACTS' });
    expect(p['BadgeEnabled']).toBeUndefined();
    expect(JSON.stringify(template.toJSON())).not.toMatch(/report-group|CreateReport/);
    template.resourceCountIs('AWS::CodeBuild::SourceCredential', 0);
  });

  it('el origen es el asset de S3 (no un repositorio)', () => {
    const source = project(build().template)['Source'] as { Type: string; Location: unknown };
    expect(source.Type).toBe('S3');
    expect(JSON.stringify(source.Location)).toContain('.zip');
    expect(JSON.stringify(source)).not.toMatch(/github/i);
  });

  it('buildspec EN LÍNEA: Node 22, npm ci sin scripts y el script del build', () => {
    expect(buildSpec(build().template)).toEqual({
      version: '0.2',
      phases: {
        install: { 'runtime-versions': { nodejs: 22 }, commands: ['npm ci --ignore-scripts'] },
        build: { commands: ['npx --no-install tsx scripts/site-build.ts'] },
      },
    });
  });

  it('define TODAS las variables que exige el script del build, en texto plano', () => {
    const vars = variables(build().template);
    for (const name of SITE_BUILD_ENV_NAMES) {
      expect(vars.get(name)?.Type, name).toBe('PLAINTEXT');
    }
    expect([...vars.keys()].sort()).toEqual([...SITE_BUILD_ENV_NAMES, 'APP_ENV'].sort());
  });

  it('los valores salen de la infraestructura, no de datos escritos a mano', () => {
    const vars = variables(build().template);
    const text = (name: string) => JSON.stringify(vars.get(name)!.Value);
    expect(text('PUBLIC_TURNSTILE_SITE_KEY')).toBe(JSON.stringify(SITE_KEY));
    expect(text('CATALOG_URL')).toContain('/published/catalog.json');
    expect(text('CATALOG_URL')).toContain('Fn::ImportValue');
    expect(text('PUBLIC_SITE_URL')).toContain('https://');
    expect(text('PUBLIC_SITE_URL')).toContain('Fn::ImportValue');
    expect(text('SYNC_BUCKET')).toContain('Fn::ImportValue');
    expect(text('SYNC_DISTRIBUTION_ID')).toContain('Fn::ImportValue');
    expect(text('PUBLIC_API_URL')).toContain('execute-api');
    expect(text('PUBLISH_BUCKET')).toContain(
      '["canteras-publish-dev",{"Ref":"AWS::AccountId"},{"Ref":"AWS::Region"}]',
    );
    expect(vars.get('APP_ENV')!.Value).toBe('dev');
  });

  it('grupo de logs propio con retención; en dev se borra y en prod se conserva', () => {
    for (const [name, policy] of [
      ['dev', 'Delete'],
      ['prod', 'Retain'],
    ] as const) {
      const { template } = build({ name });
      template.resourceCountIs('AWS::Logs::LogGroup', 1);
      template.hasResource('AWS::Logs::LogGroup', {
        Properties: { RetentionInDays: 30 },
        DeletionPolicy: policy,
      });
      expect(JSON.stringify(project(template)['LogsConfig'])).toContain('ENABLED');
    }
  });

  it('no se puede crear con el emulador', () => {
    expect(() => build({ emulated: true })).toThrow(/emulador/);
  });
});

describe('SiteBuildStack: clave de sitio de Turnstile', () => {
  it.each(['test-pass', 'con espacios', 'a'.repeat(101), 'x\ny', ''])(
    'rechaza %j',
    (turnstileSiteKey) => {
      expect(() => build({ turnstileSiteKey })).toThrow(/PUBLIC_TURNSTILE_SITE_KEY/);
    },
  );

  it('sin clave sintetiza con aviso y sin la variable (el build fallará con claridad)', () => {
    const { stack, template } = build({ turnstileSiteKey: undefined });
    expect(variables(template).has('PUBLIC_TURNSTILE_SITE_KEY')).toBe(false);
    Annotations.fromStack(stack).hasWarning(
      '*',
      Match.stringLikeRegexp('PUBLIC_TURNSTILE_SITE_KEY'),
    );
  });
});

describe('SiteBuildStack: sin código del sitio (skipSiteSource)', () => {
  const { stack, template } = build({ sourceZipPath: undefined });

  it('no tiene origen y el build falla a propósito con la marca', () => {
    expect((project(template)['Source'] as { Type: string }).Type).toBe('NO_SOURCE');
    const spec = buildSpec(template);
    expect(spec.phases['build']!.commands).toEqual([`echo ${SITE_SOURCE_PLACEHOLDER}`, 'exit 1']);
    expect(JSON.stringify(spec)).not.toContain('site-build.ts');
  });

  it('avisa que NO es desplegable', () => {
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('NO .*desplegar'));
  });

  it('con código no aparece la marca', () => {
    expect(JSON.stringify(build().template.toJSON())).not.toContain(SITE_SOURCE_PLACEHOLDER);
  });
});

describe('SiteBuildStack: rol del proyecto (mínimo privilegio)', () => {
  const { template } = build();

  it('solo CodeBuild de ESTA cuenta puede asumirlo', () => {
    template.resourceCountIs('AWS::IAM::Role', 1);
    const role = Object.values(template.findResources('AWS::IAM::Role'))[0]!;
    expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([
      {
        Action: 'sts:AssumeRole',
        Effect: 'Allow',
        Principal: { Service: 'codebuild.amazonaws.com' },
        Condition: { StringEquals: { 'aws:SourceAccount': ACCOUNT } },
      },
    ]);
    expect(role.Properties.ManagedPolicyArns).toBeUndefined();
  });

  it('la lista de acciones es EXACTAMENTE esta (CDK no agrega permisos por su cuenta)', () => {
    template.resourceCountIs('AWS::IAM::Policy', 1);
    expect(
      statements(template)
        .flatMap((s) => list(s['Action']))
        .sort(),
    ).toEqual(
      [
        'cloudfront:CreateInvalidation',
        'logs:CreateLogStream',
        'logs:PutLogEvents',
        's3:DeleteObject',
        's3:GetBucketAcl',
        's3:GetBucketLocation',
        's3:GetObject',
        's3:GetObject',
        's3:GetObjectVersion',
        's3:ListBucket',
        's3:PutObject',
      ].sort(),
    );
    for (const s of statements(template)) {
      expect(s['Effect']).toBe('Allow');
      expect(list(s['Resource'])).toHaveLength(1);
      expect(list(s['Resource'])[0]).not.toBe('*');
    }
  });

  it('bucket del sitio: listar el bucket y escribir y borrar objetos de ESE bucket', () => {
    const listBucket = JSON.stringify(statement(template, 's3:ListBucket')['Resource']);
    expect(listBucket).toContain('Fn::ImportValue');
    expect(listBucket).toContain('SiteBucket');
    expect(listBucket).not.toContain('*');
    const write = JSON.stringify(
      statement(template, 's3:PutObject', 's3:DeleteObject')['Resource'],
    );
    expect(write).toContain('SiteBucket');
    expect(write).toContain('"/*"');
  });

  it('invalida SOLO la distribución del sitio', () => {
    const resource = JSON.stringify(
      statement(template, 'cloudfront:CreateInvalidation')['Resource'],
    );
    expect(resource).toContain(`::${ACCOUNT}:distribution/`);
    expect(resource).toContain('Fn::ImportValue');
    expect(resource).not.toContain('*');
  });

  it('del bucket de publicación SOLO lee el catálogo vigente', () => {
    const resource = JSON.stringify(statement(template, 's3:GetObject')['Resource']);
    expect(resource).toContain(
      '["canteras-publish-dev",{"Ref":"AWS::AccountId"},{"Ref":"AWS::Region"}]',
    );
    expect(resource).toContain('/published/catalog.json');
    expect(resource).not.toContain('*');
  });

  it('del bucket de assets de CDK SOLO lee el zip del código (sin ListBucket)', () => {
    const read = statement(template, 's3:GetObject', 's3:GetObjectVersion');
    const resource = JSON.stringify(read['Resource']);
    expect(resource).toContain('cdk-hnb659fds-assets-');
    expect(resource).toMatch(/\/[0-9a-f]{64}\.zip/);
    expect(resource).not.toContain('*');
    const identity = JSON.stringify(
      statement(template, 's3:GetBucketAcl', 's3:GetBucketLocation')['Resource'],
    );
    expect(identity).toContain('cdk-hnb659fds-assets-');
    expect(identity).not.toContain('.zip');
  });

  it('logs: solo escribe en su grupo', () => {
    const resource = JSON.stringify(
      statement(template, 'logs:CreateLogStream', 'logs:PutLogEvents')['Resource'],
    );
    expect(resource).toContain('Logs');
    expect(resource).toContain('Arn');
  });

  it('el proyecto espera a que la política exista', () => {
    const resource = Object.values(template.findResources('AWS::CodeBuild::Project'))[0]!;
    expect(resource.DependsOn).toEqual(
      expect.arrayContaining(Object.keys(template.findResources('AWS::IAM::Policy'))),
    );
  });

  it('sin permisos de DynamoDB, Cognito, IAM, STS, CloudFormation ni SSM', () => {
    expect(JSON.stringify(statements(template))).not.toMatch(
      /dynamodb:|cognito|iam:|sts:|cloudformation:|ssm:|codebuild:|kms:/,
    );
  });
});
