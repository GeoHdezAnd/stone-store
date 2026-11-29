import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vi } from 'vitest';

// Sintetiza `bin/app.ts` completo (como `bin/test/app.test.ts`) y deja leer las plantillas. También
// simula los nombres físicos que CloudFormation genera, para comprobar las políticas contra los ARN
// que tendrán los recursos de verdad.

export const TEST_ACCOUNT = '123456789012';
export const TEST_REGION = 'us-east-2';
const SITE_ID = 'E1ABCDEF234567';

export interface CfnResource {
  Type: string;
  Properties?: Record<string, unknown>;
}

export interface CfnTemplate {
  Resources: Record<string, CfnResource>;
  Outputs?: Record<string, { Value: unknown; Export?: { Name: string } }>;
}

export interface Synth {
  templates: Record<string, CfnTemplate>;
  account: string;
  region: string;
}

/**
 * `real`: AWS real con una cuenta ficticia (nunca una real) y todas las variables del paso B, para
 * que aparezcan TODOS los recursos (site-build y observability incluidos). `emulated`: Floci.
 * `aws:cdk:version-reporting` imita al CLI de CDK, que agrega `AWS::CDK::Metadata`.
 */
export async function synthApp(
  mode: 'real' | 'emulated',
  appEnv: 'dev' | 'prod' = 'dev',
): Promise<Synth> {
  const outdir = mkdtempSync(join(tmpdir(), 'canteras-guards-'));
  vi.resetModules();
  vi.stubEnv('CDK_OUTDIR', outdir);
  vi.stubEnv(
    'CDK_CONTEXT_JSON',
    JSON.stringify({
      skipSharpCheck: true,
      skipSiteSource: true,
      'aws:cdk:bundling-stacks': [],
      'aws:cdk:version-reporting': true,
    }),
  );
  const common: Record<string, string> = {
    APP_ENV: appEnv,
    ALERT_EMAIL: 'alertas@ejemplo.mx',
    SITE_DISTRIBUTION_ID: SITE_ID,
    ADMIN_ORIGINS: 'https://d111111abcdef8.cloudfront.net',
    SITE_ORIGINS: 'https://d222222abcdef8.cloudfront.net',
    AWS_REGION: '',
    AWS_DEFAULT_REGION: '',
    CDK_DEFAULT_REGION: '',
  };
  const env: Record<string, string> =
    mode === 'real'
      ? {
          ...common,
          AWS_ENDPOINT_URL: '',
          AWS_ACCOUNT_ID: TEST_ACCOUNT,
          CDK_DEFAULT_ACCOUNT: TEST_ACCOUNT,
          SES_IDENTITY_ARN: `arn:aws:ses:${TEST_REGION}:${TEST_ACCOUNT}:identity/ejemplo.mx`,
          TURNSTILE_SECRET_PARAM: '/canteras/dev/turnstile',
          PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAAAAAEJEMPLO',
        }
      : {
          ...common,
          AWS_ENDPOINT_URL: 'http://localhost:4566',
          AWS_ACCOUNT_ID: '000000000000',
          CDK_DEFAULT_ACCOUNT: '000000000000',
        };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  await import('../../bin/app.js');
  vi.unstubAllEnvs();

  const templates: Record<string, CfnTemplate> = {};
  for (const f of readdirSync(outdir).filter((n) => n.endsWith('.template.json'))) {
    templates[f.replace('.template.json', '')] = JSON.parse(
      readFileSync(join(outdir, f), 'utf8'),
    ) as CfnTemplate;
  }
  return {
    templates,
    account: mode === 'real' ? TEST_ACCOUNT : '000000000000',
    region: mode === 'real' ? TEST_REGION : 'us-east-1',
  };
}

export const allResources = (s: Synth): { stack: string; id: string; resource: CfnResource }[] =>
  Object.entries(s.templates).flatMap(([stack, t]) =>
    Object.entries(t.Resources).map(([id, resource]) => ({ stack, id, resource })),
  );

/**
 * Nombre físico que CloudFormation genera cuando la plantilla no da uno: `<stack>-<id lógico>-<sufijo>`
 * (ejemplo de la guía: `MyStack-MyBucket-abcdefghijk1`,
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-name.html).
 * SUPUESTO no verificado del todo: que, al recortar a la longitud máxima, CloudFormation conserva el
 * principio (el nombre del stack). Las políticas confían en el prefijo `canteras-`; el smoke test
 * lo confirma con los nombres reales.
 */
export function generatedName(stack: string, id: string, max: number, lower = false): string {
  const name = `${stack}-${id}-SUFIJO123`.slice(0, max);
  return lower ? name.toLowerCase() : name;
}

const prop = (r: CfnResource, key: string): unknown => r.Properties?.[key];

export class Resolver {
  constructor(private readonly synth: Synth) {}

  physicalName(stack: string, id: string): string {
    const r = this.synth.templates[stack]?.Resources[id];
    if (!r) throw new Error(`Recurso ${stack}/${id} no existe`);
    const named = (key: string, max: number, lower = false): string => {
      const v = prop(r, key);
      return v === undefined ? generatedName(stack, id, max, lower) : this.resolve(v, stack);
    };
    switch (r.Type) {
      case 'AWS::S3::Bucket':
        return named('BucketName', 63, true);
      case 'AWS::DynamoDB::Table':
        return named('TableName', 255);
      case 'AWS::Lambda::Function':
        return named('FunctionName', 64);
      case 'AWS::Logs::LogGroup':
        return named('LogGroupName', 512);
      case 'AWS::IAM::Role':
        return named('RoleName', 64);
      case 'AWS::CodeBuild::Project':
        return named('Name', 255);
      case 'AWS::SNS::Topic':
        return named('TopicName', 256);
      default:
        throw new Error(`Sin simulación de nombre para ${r.Type} (${stack}/${id})`);
    }
  }

  /** ARN del recurso con el formato de la referencia de autorización de cada servicio. */
  arnOf(stack: string, id: string): string {
    const r = this.synth.templates[stack]?.Resources[id];
    if (!r) throw new Error(`Recurso ${stack}/${id} no existe`);
    const { account: a, region: g } = this.synth;
    switch (r.Type) {
      case 'AWS::S3::Bucket':
        return `arn:aws:s3:::${this.physicalName(stack, id)}`;
      case 'AWS::DynamoDB::Table':
        return `arn:aws:dynamodb:${g}:${a}:table/${this.physicalName(stack, id)}`;
      case 'AWS::Lambda::Function':
        return `arn:aws:lambda:${g}:${a}:function:${this.physicalName(stack, id)}`;
      case 'AWS::Logs::LogGroup':
        return `arn:aws:logs:${g}:${a}:log-group:${this.physicalName(stack, id)}`;
      case 'AWS::IAM::Role': {
        const path = (prop(r, 'Path') as string | undefined) ?? '/';
        return `arn:aws:iam::${a}:role${path}${this.physicalName(stack, id)}`;
      }
      case 'AWS::CodeBuild::Project':
        return `arn:aws:codebuild:${g}:${a}:project/${this.physicalName(stack, id)}`;
      case 'AWS::SNS::Topic':
        return `arn:aws:sns:${g}:${a}:${this.physicalName(stack, id)}`;
      case 'AWS::CloudFront::Distribution':
        return `arn:aws:cloudfront::${a}:distribution/EDFDVBD6EXAMPLE`;
      case 'AWS::Cognito::UserPool':
        return `arn:aws:cognito-idp:${g}:${a}:userpool/${g}_EJEMPLO`;
      default:
        throw new Error(`Sin ARN simulado para ${r.Type} (${stack}/${id})`);
    }
  }

  /** `Ref` según el tipo (lo que documenta cada página de la referencia de plantillas). */
  private ref(stack: string, id: string): string {
    const r = this.synth.templates[stack]?.Resources[id];
    if (!r) throw new Error(`Ref a ${stack}/${id} inexistente`);
    switch (r.Type) {
      case 'AWS::SNS::Topic':
        return this.arnOf(stack, id);
      case 'AWS::CloudFront::Distribution':
        return 'EDFDVBD6EXAMPLE';
      case 'AWS::Cognito::UserPool':
        return `${this.synth.region}_EJEMPLO`;
      case 'AWS::Cognito::UserPoolClient':
        return 'clienteejemplo';
      case 'AWS::ApiGatewayV2::Api':
        return 'apiejemplo';
      default:
        return this.physicalName(stack, id);
    }
  }

  resolve(value: unknown, stack: string): string {
    const { account, region } = this.synth;
    const pseudo: Record<string, string> = {
      'AWS::Partition': 'aws',
      'AWS::AccountId': account,
      'AWS::Region': region,
      'AWS::URLSuffix': 'amazonaws.com',
      'AWS::StackName': stack,
    };
    if (typeof value === 'string') return value;
    if (typeof value !== 'object' || value === null)
      throw new Error(`Valor no resoluble: ${String(value)}`);
    const v = value as Record<string, unknown>;
    if ('Ref' in v) {
      const name = v['Ref'] as string;
      return pseudo[name] ?? this.ref(stack, name);
    }
    if ('Fn::GetAtt' in v) {
      const [id, attr] = v['Fn::GetAtt'] as [string, string];
      if (attr === 'Arn') return this.arnOf(stack, id);
      throw new Error(`GetAtt no soportado: ${id}.${attr}`);
    }
    if ('Fn::Join' in v) {
      const [sep, parts] = v['Fn::Join'] as [string, unknown[]];
      return parts.map((p) => this.resolve(p, stack)).join(sep);
    }
    if ('Fn::Sub' in v) {
      const tpl = v['Fn::Sub'] as string;
      return tpl.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
        if (pseudo[name] !== undefined) return pseudo[name];
        const [id, attr] = name.split('.');
        if (attr === 'Arn' && id) return this.arnOf(stack, id);
        return this.ref(stack, name);
      });
    }
    if ('Fn::ImportValue' in v) {
      const exportName = this.resolve(v['Fn::ImportValue'], stack);
      for (const [other, t] of Object.entries(this.synth.templates)) {
        for (const o of Object.values(t.Outputs ?? {})) {
          if (o.Export?.Name === exportName) return this.resolve(o.Value, other);
        }
      }
      throw new Error(`Export ${exportName} no encontrado`);
    }
    throw new Error(`Intrínseca no soportada: ${JSON.stringify(v).slice(0, 120)}`);
  }
}
