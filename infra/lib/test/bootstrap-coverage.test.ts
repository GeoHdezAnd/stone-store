import { readFileSync } from 'node:fs';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  CDK_QUALIFIER,
  EXCLUDED_HANDLER_PERMISSIONS,
  ROLE_PATH,
  executionPolicies,
  permissionsBoundaryArn,
  permissionsBoundaryPolicy,
} from '../bootstrap-policies.js';
import {
  type EvalPolicy,
  type EvalRequest,
  actionMatches,
  allowCoversActionPattern,
  evaluate,
} from './iam-eval.js';
import { type CfnResource, Resolver, type Synth, allResources, synthApp } from './synth-helpers.js';

// Cobertura de las políticas frente a lo que CDK sintetiza para AWS real (cuenta ficticia).
// - Cada tipo de recurso debe estar en el inventario de permisos de los esquemas de CloudFormation
//   (si aparece uno nuevo, esta prueba falla hasta que alguien lo revise: guarda de deriva).
// - Cada permiso de esos esquemas está permitido o excluido a propósito con un motivo.
// - Cada recurso concreto se puede crear con su ARN (nombres simulados como los genera CFN).
// - Cada permiso de cada rol en tiempo de ejecución cabe dentro del límite.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

interface Fixture {
  types: Record<string, string[]>;
}
const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/cfn-handler-permissions.json', import.meta.url), 'utf8'),
) as Fixture;

let synths: Synth[] = [];

beforeAll(async () => {
  // dev y prod difieren (autoDeleteObjects, PITR, retención): se revisa la unión.
  synths = [await synthApp('real', 'dev'), await synthApp('real', 'prod')];
});

const execFor = (s: Synth): EvalPolicy[] =>
  executionPolicies({ account: s.account, region: s.region }).map((p) => p.document);

/** Peticiones que CloudFormation hace al crear cada recurso (acción principal y sus dependencias). */
function createRequests(
  s: Synth,
  rs: Resolver,
  stack: string,
  id: string,
  r: CfnResource,
): EvalRequest[] {
  const { account: a, region: g } = s;
  const p = (k: string): unknown => r.Properties?.[k];
  const res = (v: unknown): string => rs.resolve(v, stack);
  const roleBoundary = (roleArnValue: unknown): Record<string, string> => {
    // El rol está en la misma plantilla: se lee su PermissionsBoundary sintetizado.
    const ref = roleArnValue as { 'Fn::GetAtt'?: [string, string]; Ref?: string };
    const roleId = ref['Fn::GetAtt']?.[0] ?? ref.Ref;
    const pb = roleId
      ? s.templates[stack]?.Resources[roleId]?.Properties?.['PermissionsBoundary']
      : undefined;
    return pb === undefined ? {} : { 'iam:PermissionsBoundary': res(pb) };
  };
  if (r.Type.startsWith('Custom::')) {
    return [{ action: 'lambda:InvokeFunction', resource: res(p('ServiceToken')) }];
  }
  switch (r.Type) {
    case 'AWS::CDK::Metadata':
      return [];
    case 'AWS::S3::Bucket':
      return [{ action: 's3:CreateBucket', resource: rs.arnOf(stack, id) }];
    case 'AWS::S3::BucketPolicy':
      return [{ action: 's3:PutBucketPolicy', resource: `arn:aws:s3:::${res(p('Bucket'))}` }];
    case 'AWS::DynamoDB::Table':
      return [{ action: 'dynamodb:CreateTable', resource: rs.arnOf(stack, id) }];
    case 'AWS::Lambda::Function': {
      const code = p('Code') as { S3Bucket?: unknown; S3Key?: unknown } | undefined;
      return [
        { action: 'lambda:CreateFunction', resource: rs.arnOf(stack, id) },
        {
          action: 'iam:PassRole',
          resource: res(p('Role')),
          context: { 'iam:PassedToService': 'lambda.amazonaws.com' },
        },
        ...(code?.S3Bucket
          ? [
              {
                action: 's3:GetObject',
                resource: `arn:aws:s3:::${res(code.S3Bucket)}/${res(code.S3Key)}`,
              },
            ]
          : []),
      ];
    }
    case 'AWS::Lambda::Permission':
      return [
        {
          action: 'lambda:AddPermission',
          resource: res(p('FunctionName')),
          context: { 'lambda:Principal': res(p('Principal')) },
        },
      ];
    case 'AWS::Lambda::EventInvokeConfig':
      return [
        {
          action: 'lambda:PutFunctionEventInvokeConfig',
          resource: `arn:aws:lambda:${g}:${a}:function:${res(p('FunctionName'))}`,
        },
      ];
    case 'AWS::IAM::Role': {
      const arn = rs.arnOf(stack, id);
      const ctx = roleBoundary({ Ref: id });
      return [
        { action: 'iam:CreateRole', resource: arn, context: ctx },
        { action: 'iam:TagRole', resource: arn },
        ...[(p('ManagedPolicyArns') as unknown[] | undefined) ?? []].flat().map((m) => ({
          action: 'iam:AttachRolePolicy',
          resource: arn,
          context: { ...ctx, 'iam:PolicyARN': res(m) },
        })),
        ...(p('Policies') ? [{ action: 'iam:PutRolePolicy', resource: arn, context: ctx }] : []),
      ];
    }
    case 'AWS::IAM::Policy':
      return ((p('Roles') as unknown[]) ?? []).map((roleRef) => {
        const roleId = (roleRef as { Ref: string }).Ref;
        return {
          action: 'iam:PutRolePolicy',
          resource: rs.arnOf(stack, roleId),
          context: roleBoundary(roleRef),
        };
      });
    case 'AWS::Logs::LogGroup':
      return [{ action: 'logs:CreateLogGroup', resource: rs.arnOf(stack, id) }];
    case 'AWS::Logs::MetricFilter':
      return [
        {
          action: 'logs:PutMetricFilter',
          resource: `arn:aws:logs:${g}:${a}:log-group:${res(p('LogGroupName'))}`,
        },
      ];
    case 'AWS::CloudFront::Distribution':
      return [
        {
          action: 'cloudfront:CreateDistribution',
          resource: `arn:aws:cloudfront::${a}:distribution/EJEMPLO`,
        },
      ];
    case 'AWS::CloudFront::Function':
      return [
        {
          action: 'cloudfront:CreateFunction',
          resource: `arn:aws:cloudfront::${a}:function/${res(p('Name'))}`,
        },
      ];
    case 'AWS::CloudFront::OriginAccessControl':
      return [
        {
          action: 'cloudfront:CreateOriginAccessControl',
          resource: `arn:aws:cloudfront::${a}:origin-access-control/EJEMPLO`,
        },
      ];
    case 'AWS::CloudFront::ResponseHeadersPolicy':
      return [
        {
          action: 'cloudfront:CreateResponseHeadersPolicy',
          resource: `arn:aws:cloudfront::${a}:response-headers-policy/EJEMPLO`,
        },
      ];
    case 'AWS::ApiGatewayV2::Api':
      return [{ action: 'apigateway:POST', resource: `arn:aws:apigateway:${g}::/apis` }];
    case 'AWS::ApiGatewayV2::Integration':
    case 'AWS::ApiGatewayV2::Route':
    case 'AWS::ApiGatewayV2::Authorizer':
    case 'AWS::ApiGatewayV2::Stage': {
      const kind = r.Type.split('::')[2]!.toLowerCase();
      return [
        {
          action: 'apigateway:POST',
          resource: `arn:aws:apigateway:${g}::/apis/${res(p('ApiId'))}/${kind}s`,
        },
      ];
    }
    case 'AWS::Cognito::UserPool':
      return [{ action: 'cognito-idp:CreateUserPool', resource: '*' }];
    case 'AWS::Cognito::UserPoolClient':
      return [
        {
          action: 'cognito-idp:CreateUserPoolClient',
          resource: `arn:aws:cognito-idp:${g}:${a}:userpool/${res(p('UserPoolId'))}`,
        },
      ];
    case 'AWS::Cognito::UserPoolGroup':
      return [
        {
          action: 'cognito-idp:CreateGroup',
          resource: `arn:aws:cognito-idp:${g}:${a}:userpool/${res(p('UserPoolId'))}`,
        },
      ];
    case 'AWS::SNS::Topic':
      return [{ action: 'sns:CreateTopic', resource: rs.arnOf(stack, id) }];
    case 'AWS::SNS::Subscription':
      return [
        {
          action: 'sns:Subscribe',
          resource: res(p('TopicArn')),
          context: { 'sns:Protocol': res(p('Protocol')) },
        },
      ];
    case 'AWS::CloudWatch::Alarm':
      return [
        {
          action: 'cloudwatch:PutMetricAlarm',
          resource: `arn:aws:cloudwatch:${g}:${a}:alarm:${res(p('AlarmName'))}`,
        },
      ];
    case 'AWS::Budgets::Budget': {
      const name = (p('Budget') as { BudgetName: unknown }).BudgetName;
      return [
        { action: 'budgets:ModifyBudget', resource: `arn:aws:budgets::${a}:budget/${res(name)}` },
      ];
    }
    case 'AWS::CodeBuild::Project':
      return [
        { action: 'codebuild:CreateProject', resource: rs.arnOf(stack, id) },
        {
          action: 'iam:PassRole',
          resource: res(p('ServiceRole')),
          context: { 'iam:PassedToService': 'codebuild.amazonaws.com' },
        },
      ];
    default:
      throw new Error(
        `Tipo ${r.Type} sin revisar en la política de ejecución (${stack}/${id}): agrégalo a ` +
          '`bootstrap-policies.ts`, al inventario de permisos y a esta prueba.',
      );
  }
}

describe('política de ejecución frente a la síntesis real', () => {
  it('cada tipo sintetizado está en el inventario de permisos de CloudFormation (guarda de deriva)', () => {
    const types = new Set(synths.flatMap((s) => allResources(s).map((x) => x.resource.Type)));
    const unknown = [...types].filter(
      (t) => !t.startsWith('Custom::') && t !== 'AWS::CDK::Metadata' && !(t in fixture.types),
    );
    expect(unknown).toEqual([]);
    // Ningún stack crea identidades ni políticas administradas: el rol de ejecución no puede.
    for (const t of [
      'AWS::IAM::User',
      'AWS::IAM::Group',
      'AWS::IAM::ManagedPolicy',
      'AWS::IAM::InstanceProfile',
    ]) {
      expect(types.has(t)).toBe(false);
    }
    expect(types.has('AWS::CDK::Metadata')).toBe(true);
  });

  it('cada permiso de los esquemas está permitido o excluido con motivo (y las exclusiones no están permitidas)', () => {
    const exec = execFor(synths[0]!);
    const used = new Set(synths.flatMap((s) => allResources(s).map((x) => x.resource.Type)));
    const missing: string[] = [];
    for (const [type, perms] of Object.entries(fixture.types)) {
      if (!used.has(type)) continue;
      for (const perm of perms) {
        const allowed = exec.some((d) => allowCoversActionPattern(d, perm));
        const excluded = Object.keys(EXCLUDED_HANDLER_PERMISSIONS).some((x) =>
          actionMatches(x, perm),
        );
        if (allowed && excluded) missing.push(`${type}: ${perm} está permitido Y excluido`);
        if (!allowed && !excluded) missing.push(`${type}: ${perm}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('el inventario no tiene tipos que ya no se usan', () => {
    const used = new Set(synths.flatMap((s) => allResources(s).map((x) => x.resource.Type)));
    expect(Object.keys(fixture.types).filter((t) => !used.has(t))).toEqual([]);
  });

  it('cada recurso concreto se puede crear con su ARN (y su rol se puede pasar)', () => {
    const failures: string[] = [];
    for (const s of synths) {
      const rs = new Resolver(s);
      const exec = execFor(s);
      for (const { stack, id, resource } of allResources(s)) {
        for (const req of createRequests(s, rs, stack, id, resource)) {
          const d = evaluate(exec, req);
          if (d !== 'allow') failures.push(`${stack}/${id} ${req.action} ${req.resource} -> ${d}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('cada stack puede leer la versión del bootstrap (parámetro SSM de la regla de CDK)', () => {
    for (const s of synths) {
      for (const [stack, t] of Object.entries(s.templates)) {
        const param = (t as { Parameters?: Record<string, { Default?: string }> }).Parameters?.[
          'BootstrapVersion'
        ]?.Default;
        expect(param, stack).toBe(`/cdk-bootstrap/${CDK_QUALIFIER}/version`);
        expect(
          evaluate(execFor(s), {
            action: 'ssm:GetParameters',
            resource: `arn:aws:ssm:${s.region}:${s.account}:parameter${param}`,
          }),
        ).toBe('allow');
      }
    }
  });
});

// ---- Límite de permisos frente a cada rol en tiempo de ejecución ----

interface Stmt {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Principal?: unknown;
}

const LAMBDA_BASIC = 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole';

/** Lo que cada rol pedirá a AWS: sus políticas de identidad y lo que le conceden las de recurso. */
function runtimeRequests(s: Synth): { role: string; action: string; resource: string }[] {
  const rs = new Resolver(s);
  const out: { role: string; action: string; resource: string }[] = [];
  for (const [stack, t] of Object.entries(s.templates)) {
    for (const [roleId, role] of Object.entries(t.Resources).filter(
      ([, r]) => r.Type === 'AWS::IAM::Role',
    )) {
      const label = `${stack}/${roleId}`;
      const push = (action: string, resource: string): void => {
        // El comodín se compara tal cual: el patrón del límite debe cubrir TODO el patrón del rol
        // (el `*` del límite abarca un `*` literal; uno de sus caracteres fijos, no).
        out.push({ role: label, action, resource });
      };
      const fromStatements = (statements: Stmt[], st: string): void => {
        for (const x of statements.filter((y) => y.Effect === 'Allow')) {
          for (const action of [x.Action].flat()) {
            for (const r of [x.Resource].flat()) push(action, rs.resolve(r, st));
          }
        }
      };
      // Políticas administradas: solo se conoce la básica de Lambda (escribe en su grupo de logs).
      for (const m of [
        (role.Properties?.['ManagedPolicyArns'] as unknown[] | undefined) ?? [],
      ].flat()) {
        if (rs.resolve(m, stack) !== LAMBDA_BASIC)
          throw new Error(`Política administrada desconocida en ${label}`);
        const fns = Object.entries(t.Resources).filter(
          ([, f]) =>
            f.Type === 'AWS::Lambda::Function' &&
            JSON.stringify(f.Properties?.['Role']) ===
              JSON.stringify({ 'Fn::GetAtt': [roleId, 'Arn'] }),
        );
        expect(fns.length, label).toBeGreaterThan(0);
        for (const [fnId, fn] of fns) {
          const lg = (fn.Properties?.['LoggingConfig'] as { LogGroup?: unknown } | undefined)
            ?.LogGroup;
          const group = lg ? rs.resolve(lg, stack) : `/aws/lambda/${rs.physicalName(stack, fnId)}`;
          const base = `arn:aws:logs:${s.region}:${s.account}:log-group:${group}`;
          push('logs:CreateLogGroup', base);
          push('logs:CreateLogStream', `${base}:log-stream:x`);
          push('logs:PutLogEvents', `${base}:log-stream:x`);
        }
      }
      for (const p of (role.Properties?.['Policies'] as
        { PolicyDocument: { Statement: Stmt[] } }[] | undefined) ?? []) {
        fromStatements(p.PolicyDocument.Statement, stack);
      }
      for (const pol of Object.values(t.Resources).filter((r) => r.Type === 'AWS::IAM::Policy')) {
        const roles = (pol.Properties?.['Roles'] as { Ref: string }[]).map((r) => r.Ref);
        if (roles.includes(roleId)) {
          fromStatements(
            (pol.Properties?.['PolicyDocument'] as { Statement: Stmt[] }).Statement,
            stack,
          );
        }
      }
      // Concesiones de políticas de bucket al ARN del rol: el límite también las recorta
      // (https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html).
      for (const bp of Object.values(t.Resources).filter(
        (r) => r.Type === 'AWS::S3::BucketPolicy',
      )) {
        const doc = bp.Properties?.['PolicyDocument'] as { Statement: Stmt[] };
        const mine = doc.Statement.filter(
          (x) =>
            JSON.stringify((x.Principal as { AWS?: unknown } | undefined)?.AWS) ===
            JSON.stringify({ 'Fn::GetAtt': [roleId, 'Arn'] }),
        );
        fromStatements(mine, stack);
      }
    }
  }
  return out;
}

describe('límite de permisos frente a los roles en tiempo de ejecución', () => {
  it('cada acción de cada rol sintetizado está dentro del límite', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const s of synths) {
      const boundary = permissionsBoundaryPolicy({ account: s.account, region: s.region });
      for (const req of runtimeRequests(s)) {
        checked++;
        const probe = req.action.includes('*') ? req.action.replace(/\*/g, 'Muestra') : req.action;
        const okPattern = req.action.includes('*')
          ? allowCoversActionPattern(boundary, req.action)
          : true;
        const d = evaluate([boundary], { action: probe, resource: req.resource });
        if (!okPattern || d !== 'allow')
          failures.push(`${req.role}: ${req.action} ${req.resource} -> ${d}`);
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(50);
  });

  it('el build de CodeBuild y la Lambda de Turnstile pueden descifrar con las llaves administradas de S3 y SSM', () => {
    for (const s of synths) {
      const boundary = permissionsBoundaryPolicy({ account: s.account, region: s.region });
      for (const svc of ['s3', 'ssm']) {
        expect(
          evaluate([boundary], {
            action: 'kms:Decrypt',
            resource: `arn:aws:kms:${s.region}:${s.account}:key/llave`,
            context: { 'kms:ViaService': `${svc}.${s.region}.amazonaws.com` },
          }),
        ).toBe('allow');
      }
    }
  });

  it('hay al menos un rol por cada tipo de dueño (Lambda de la API, proveedores de CDK, CodeBuild)', () => {
    const principals = new Set(
      allResources(synths[0]!)
        .filter((x) => x.resource.Type === 'AWS::IAM::Role')
        .flatMap((x) =>
          (
            x.resource.Properties?.['AssumeRolePolicyDocument'] as {
              Statement: { Principal: { Service: string } }[];
            }
          ).Statement.map((st) => st.Principal.Service),
        ),
    );
    expect([...principals].sort()).toEqual(['codebuild.amazonaws.com', 'lambda.amazonaws.com']);
  });

  it('todos los roles sintetizados para AWS real llevan el límite y la ruta del proyecto', () => {
    for (const s of synths) {
      const rs = new Resolver(s);
      const roles = allResources(s).filter((x) => x.resource.Type === 'AWS::IAM::Role');
      expect(roles.length).toBeGreaterThan(10);
      for (const { stack, id, resource } of roles) {
        expect(
          rs.resolve(resource.Properties?.['PermissionsBoundary'], stack),
          `${stack}/${id}`,
        ).toBe(permissionsBoundaryArn(s.account));
        expect(resource.Properties?.['Path'], `${stack}/${id}`).toBe(ROLE_PATH);
      }
    }
  });
});

describe('acceso externo que IAM no puede acotar (se revisa en la síntesis)', () => {
  // AddPermission no tiene clave de condición para SourceArn/SourceAccount (solo lambda:Principal y
  // lambda:FunctionUrlAuthType; https://docs.aws.amazon.com/service-authorization/latest/reference/list_lambda.html)
  // y, sin origen, «otras cuentas podrían configurar recursos para invocar tu función»
  // (https://docs.aws.amazon.com/lambda/latest/api/API_AddPermission.html). Por eso se exige aquí.
  it('cada permiso de invocación a un servicio lleva SourceArn (y SourceAccount si el ARN no trae cuenta)', () => {
    let count = 0;
    for (const s of synths) {
      for (const { stack, id, resource } of allResources(s).filter(
        (x) => x.resource.Type === 'AWS::Lambda::Permission',
      )) {
        count++;
        const p = resource.Properties ?? {};
        const where = `${stack}/${id}`;
        expect(['apigateway.amazonaws.com', 's3.amazonaws.com'], where).toContain(p['Principal']);
        expect(p['Action'], where).toBe('lambda:InvokeFunction');
        expect(p['SourceArn'], where).toBeDefined();
        expect(p['FunctionUrlAuthType'], where).toBeUndefined();
        // Los ARN de S3 no llevan cuenta: sin SourceAccount, un bucket homónimo en otra cuenta
        // podría invocar la función.
        if (p['Principal'] === 's3.amazonaws.com') expect(p['SourceAccount'], where).toBeDefined();
      }
    }
    expect(count).toBeGreaterThan(20);
  });

  it('todos los buckets bloquean el acceso público (OAC no lo necesita)', () => {
    for (const s of synths) {
      for (const { stack, id, resource } of allResources(s).filter(
        (x) => x.resource.Type === 'AWS::S3::Bucket',
      )) {
        expect(resource.Properties?.['PublicAccessBlockConfiguration'], `${stack}/${id}`).toEqual({
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        });
      }
    }
  });
});

describe('comparación de comodines de recursos (sin relajar)', () => {
  const lim = {
    Statement: [
      {
        Effect: 'Allow' as const,
        Action: 's3:PutObject',
        Resource: 'arn:aws:s3:::canteras-media/stones/*',
      },
    ],
  };
  it('un patrón del rol igual o más estrecho que el del límite cabe', () => {
    for (const resource of [
      'arn:aws:s3:::canteras-media/stones/*',
      'arn:aws:s3:::canteras-media/stones/a/*',
    ]) {
      expect(evaluate([lim], { action: 's3:PutObject', resource })).toBe('allow');
    }
  });
  it('un patrón del rol más amplio que el del límite NO cabe', () => {
    for (const resource of ['arn:aws:s3:::canteras-media/*', 'arn:aws:s3:::canteras-*/stones/*']) {
      expect(evaluate([lim], { action: 's3:PutObject', resource })).toBe('implicitDeny');
    }
  });
});
