import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  CDK_QUALIFIER,
  EXCLUDED_HANDLER_PERMISSIONS,
  MANAGED_POLICY_MAX_CHARS,
  MAX_MANAGED_POLICIES_PER_ROLE,
  PERMISSIONS_BOUNDARY_NAME,
  ROLE_PATH,
  assertPolicyTarget,
  executionPolicies,
  permissionsBoundaryArn,
  permissionsBoundaryPolicy,
  policySize,
} from '../bootstrap-policies.js';
import { type Decision, type EvalRequest, evaluate } from './iam-eval.js';

// Política de ejecución de CloudFormation (bootstrap) y límite de permisos de los roles del
// proyecto. Aquí: forma, tamaño y guardas contra la escalada. La cobertura frente a las plantillas
// sintetizadas está en `bootstrap-coverage.test.ts`.

const A = '123456789012';
const R = 'us-east-2';
const target = { account: A, region: R };
const exec = executionPolicies(target).map((p) => p.document);
const boundary = permissionsBoundaryPolicy(target);
const B = permissionsBoundaryArn(A);
const role = (name: string): string => `arn:aws:iam::${A}:role${ROLE_PATH}${name}`;
const withB = { 'iam:PermissionsBoundary': B };
const lambdaBasic = 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole';
const assets = `cdk-${CDK_QUALIFIER}-assets-${A}-${R}`;

const decide = (req: EvalRequest): Decision => evaluate(exec, req);

describe('destino de las políticas', () => {
  it('exige una cuenta de 12 dígitos que no sea la de Floci, y solo us-east-2', () => {
    expect(() => assertPolicyTarget(target)).not.toThrow();
    for (const bad of ['', '12345', '1234567890123', 'abcdefghijkl', '000000000000']) {
      expect(() => assertPolicyTarget({ account: bad, region: R })).toThrow();
    }
    expect(() => assertPolicyTarget({ account: A, region: 'us-east-1' })).toThrow();
  });

  it('el código fuente no contiene ningún id de cuenta (se parametriza)', () => {
    const src = readFileSync(new URL('../bootstrap-policies.ts', import.meta.url), 'utf8');
    expect(src.match(/\d{12}/g)).toBeNull();
  });

  it('todos los ARN llevan la cuenta pedida y ninguna otra', () => {
    const other = '210987654321';
    const json = JSON.stringify([
      permissionsBoundaryPolicy({ account: other, region: R }),
      ...executionPolicies({ account: other, region: R }).map((p) => p.document),
    ]);
    expect(json).not.toContain(A);
    expect([...new Set(json.match(/\d{12}/g))]).toEqual([other]);
  });
});

describe('forma y tamaño', () => {
  const all = [
    { name: PERMISSIONS_BOUNDARY_NAME, document: boundary },
    ...executionPolicies(target),
  ];

  it.each(all)('$name cabe en una política administrada (sin contar espacios)', ({ document }) => {
    expect(policySize(document)).toBeLessThanOrEqual(MANAGED_POLICY_MAX_CHARS);
    expect(document.Version).toBe('2012-10-17');
  });

  it('cada política tiene Sid únicos y nombre canteras-*', () => {
    for (const { name, document } of all) {
      expect(name).toMatch(/^canteras-[a-z0-9-]+$/);
      const sids = document.Statement.map((s) => s.Sid);
      expect(new Set(sids).size).toBe(sids.length);
    }
    expect(new Set(all.map((p) => p.name)).size).toBe(all.length);
  });

  it('el número de políticas de ejecución cabe en la cuota por rol', () => {
    expect(executionPolicies(target).length).toBeLessThanOrEqual(MAX_MANAGED_POLICIES_PER_ROLE);
  });

  it('ninguna política permite comodines totales ni NotAction/NotResource en un Allow', () => {
    for (const { document } of all) {
      for (const s of document.Statement.filter((x) => x.Effect === 'Allow')) {
        expect(s).not.toHaveProperty('NotAction');
        expect(s).not.toHaveProperty('NotResource');
        for (const a of [s.Action ?? []].flat()) expect(a).not.toMatch(/^(\*|[a-z0-9-]+:\*)$/);
      }
    }
  });

  it('cada exclusión de los esquemas tiene un motivo', () => {
    for (const [action, reason] of Object.entries(EXCLUDED_HANDLER_PERMISSIONS)) {
      expect(action).toMatch(/^[a-z0-9-]+:[A-Za-z0-9.*]+$/);
      expect(reason.length).toBeGreaterThan(10);
    }
  });
});

describe('rol de ejecución: guardas contra la escalada', () => {
  const cases: [string, EvalRequest, Decision][] = [
    // Crear roles: solo en la ruta del proyecto y con el límite.
    [
      'crear rol con límite y ruta',
      { action: 'iam:CreateRole', resource: role('x'), context: withB },
      'allow',
    ],
    ['crear rol sin límite', { action: 'iam:CreateRole', resource: role('x') }, 'explicitDeny'],
    [
      'crear rol con otro límite',
      {
        action: 'iam:CreateRole',
        resource: role('x'),
        context: { 'iam:PermissionsBoundary': `arn:aws:iam::${A}:policy/otra` },
      },
      'explicitDeny',
    ],
    [
      'crear rol fuera de la ruta',
      { action: 'iam:CreateRole', resource: `arn:aws:iam::${A}:role/x`, context: withB },
      'explicitDeny',
    ],
    [
      'política en línea a rol con límite',
      { action: 'iam:PutRolePolicy', resource: role('x'), context: withB },
      'allow',
    ],
    [
      'política en línea a rol sin límite',
      { action: 'iam:PutRolePolicy', resource: role('x') },
      'explicitDeny',
    ],
    [
      'cambiar confianza de rol sin límite',
      { action: 'iam:UpdateAssumeRolePolicy', resource: role('x') },
      'explicitDeny',
    ],
    [
      'poner OTRO límite',
      {
        action: 'iam:PutRolePermissionsBoundary',
        resource: role('x'),
        context: { 'iam:PermissionsBoundary': `arn:aws:iam::${A}:policy/otra` },
      },
      'explicitDeny',
    ],
    [
      'quitar el límite',
      { action: 'iam:DeleteRolePermissionsBoundary', resource: role('x'), context: withB },
      'explicitDeny',
    ],
    ['etiquetar rol del proyecto', { action: 'iam:TagRole', resource: role('x') }, 'allow'],
    // Políticas administradas: solo la básica de Lambda.
    [
      'adjuntar AWSLambdaBasicExecutionRole',
      {
        action: 'iam:AttachRolePolicy',
        resource: role('x'),
        context: { ...withB, 'iam:PolicyARN': lambdaBasic },
      },
      'allow',
    ],
    [
      'adjuntar AdministratorAccess',
      {
        action: 'iam:AttachRolePolicy',
        resource: role('x'),
        context: { ...withB, 'iam:PolicyARN': 'arn:aws:iam::aws:policy/AdministratorAccess' },
      },
      'implicitDeny',
    ],
    // Las políticas de guarda no se pueden tocar.
    ...(
      [
        'iam:CreatePolicyVersion',
        'iam:SetDefaultPolicyVersion',
        'iam:DeletePolicy',
        'iam:DeletePolicyVersion',
      ] as const
    ).map((action): [string, EvalRequest, Decision] => [
      `${action} sobre el límite`,
      { action, resource: B },
      'explicitDeny',
    ]),
    [
      'nueva versión de la política de ejecución',
      {
        action: 'iam:CreatePolicyVersion',
        resource: `arn:aws:iam::${A}:policy/canteras-cfn-exec-iam`,
      },
      'explicitDeny',
    ],
    [
      'crear política administrada',
      { action: 'iam:CreatePolicy', resource: `arn:aws:iam::${A}:policy/x` },
      'explicitDeny',
    ],
    // Roles del bootstrap de CDK.
    ...(
      [
        'iam:PutRolePolicy',
        'iam:AttachRolePolicy',
        'iam:UpdateAssumeRolePolicy',
        'iam:DeleteRolePermissionsBoundary',
        'iam:PassRole',
      ] as const
    ).map((action): [string, EvalRequest, Decision] => [
      `${action} sobre el rol de ejecución de CDK`,
      {
        action,
        resource: `arn:aws:iam::${A}:role/cdk-${CDK_QUALIFIER}-cfn-exec-role-${A}-${R}`,
        context: withB,
      },
      'explicitDeny',
    ]),
    // PassRole: solo roles del proyecto y solo a Lambda o CodeBuild.
    [
      'pasar rol a Lambda',
      {
        action: 'iam:PassRole',
        resource: role('x'),
        context: { 'iam:PassedToService': 'lambda.amazonaws.com' },
      },
      'allow',
    ],
    [
      'pasar rol a CodeBuild',
      {
        action: 'iam:PassRole',
        resource: role('x'),
        context: { 'iam:PassedToService': 'codebuild.amazonaws.com' },
      },
      'allow',
    ],
    [
      'pasar rol a EC2',
      {
        action: 'iam:PassRole',
        resource: role('x'),
        context: { 'iam:PassedToService': 'ec2.amazonaws.com' },
      },
      'implicitDeny',
    ],
    [
      'pasar un rol ajeno al proyecto',
      {
        action: 'iam:PassRole',
        resource: `arn:aws:iam::${A}:role/Admin`,
        context: { 'iam:PassedToService': 'lambda.amazonaws.com' },
      },
      'explicitDeny',
    ],
    // Plantillas de roles (role manager / AcquireRole).
    [
      'crear rol desde una plantilla de role manager',
      {
        action: 'iam:CreateRole',
        resource: role('x'),
        context: {
          ...withB,
          'iam:RoleTemplateARN':
            'arn:aws:iam::aws:role-template/iam.amazonaws.com/PowerUserRoleTemplate:1',
        },
      },
      'explicitDeny',
    ],
    // Identidades y credenciales.
    [
      'crear usuario',
      { action: 'iam:CreateUser', resource: `arn:aws:iam::${A}:user/x` },
      'explicitDeny',
    ],
    [
      'crear llave de acceso',
      { action: 'iam:CreateAccessKey', resource: `arn:aws:iam::${A}:user/x` },
      'explicitDeny',
    ],
    [
      'asumir otro rol',
      {
        action: 'sts:AssumeRole',
        resource: `arn:aws:iam::${A}:role/cdk-${CDK_QUALIFIER}-lookup-role-${A}-${R}`,
      },
      'explicitDeny',
    ],
    [
      'servicio vinculado',
      {
        action: 'iam:CreateServiceLinkedRole',
        resource: `arn:aws:iam::${A}:role/aws-service-role/x.amazonaws.com/AWSServiceRoleForX`,
        context: { 'iam:AWSServiceName': 'x.amazonaws.com' },
      },
      // Ningún recurso sintetizado usa una función que necesite un rol vinculado a servicio.
      'implicitDeny',
    ],
    // Recursos de otros: solo el prefijo del proyecto.
    [
      'actualizar código de una Lambda ajena',
      { action: 'lambda:UpdateFunctionCode', resource: `arn:aws:lambda:${R}:${A}:function:otra` },
      'implicitDeny',
    ],
    [
      'actualizar código de una Lambda del proyecto',
      {
        action: 'lambda:UpdateFunctionCode',
        resource: `arn:aws:lambda:${R}:${A}:function:canteras-api-dev-x`,
      },
      'allow',
    ],
    [
      'invocar Lambda ajena',
      { action: 'lambda:InvokeFunction', resource: `arn:aws:lambda:${R}:${A}:function:otra` },
      'implicitDeny',
    ],
    [
      'política del bucket de assets',
      { action: 's3:PutBucketPolicy', resource: `arn:aws:s3:::${assets}` },
      'explicitDeny',
    ],
    [
      'escribir en el bucket de assets',
      { action: 's3:PutObject', resource: `arn:aws:s3:::${assets}/x.zip` },
      'explicitDeny',
    ],
    [
      'leer el código del bucket de assets',
      { action: 's3:GetObject', resource: `arn:aws:s3:::${assets}/x.zip` },
      'allow',
    ],
    [
      'bucket ajeno',
      { action: 's3:PutBucketPolicy', resource: 'arn:aws:s3:::otro' },
      'implicitDeny',
    ],
    [
      'iniciar un build',
      {
        action: 'codebuild:StartBuild',
        resource: `arn:aws:codebuild:${R}:${A}:project/canteras-site-build-dev`,
      },
      'implicitDeny',
    ],
    [
      'proyecto de CodeBuild ajeno',
      { action: 'codebuild:UpdateProject', resource: `arn:aws:codebuild:${R}:${A}:project/otro` },
      'implicitDeny',
    ],
    // Datos: el rol de ejecución no lee ni escribe ítems (PII de Quotes).
    [
      'leer ítems de Quotes',
      {
        action: 'dynamodb:Scan',
        resource: `arn:aws:dynamodb:${R}:${A}:table/canteras-data-dev-Quotes-X`,
      },
      'implicitDeny',
    ],
    [
      'política de recurso en una tabla',
      {
        action: 'dynamodb:PutResourcePolicy',
        resource: `arn:aws:dynamodb:${R}:${A}:table/canteras-data-dev-Quotes-X`,
      },
      'implicitDeny',
    ],
    [
      'leer usuarios de Cognito',
      { action: 'cognito-idp:ListUsers', resource: `arn:aws:cognito-idp:${R}:${A}:userpool/x` },
      'implicitDeny',
    ],
    [
      'escribir parámetros SSM',
      {
        action: 'ssm:PutParameter',
        resource: `arn:aws:ssm:${R}:${A}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`,
      },
      'implicitDeny',
    ],
    [
      'leer la versión del bootstrap',
      {
        action: 'ssm:GetParameters',
        resource: `arn:aws:ssm:${R}:${A}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`,
      },
      'allow',
    ],
    [
      'descifrar sin pasar por S3',
      { action: 'kms:Decrypt', resource: `arn:aws:kms:${R}:${A}:key/x` },
      'implicitDeny',
    ],
    [
      'descifrar vía S3',
      {
        action: 'kms:Decrypt',
        resource: `arn:aws:kms:${R}:${A}:key/x`,
        context: { 'kms:ViaService': `s3.${R}.amazonaws.com` },
      },
      'allow',
    ],
    [
      'crear stacks',
      {
        action: 'cloudformation:CreateStack',
        resource: `arn:aws:cloudformation:${R}:${A}:stack/x/*`,
      },
      'implicitDeny',
    ],
  ];

  it.each(cases)('%s', (_, req, expected) => {
    expect(decide(req)).toBe(expected);
  });

  it('los Deny de escalada siguen valiendo aunque alguien agregue AdministratorAccess', () => {
    const admin = { Statement: [{ Effect: 'Allow' as const, Action: '*', Resource: '*' }] };
    for (const [, req, expected] of cases.filter(([, , d]) => d === 'explicitDeny')) {
      expect(evaluate([...exec, admin], req)).toBe(expected);
    }
  });
});

describe('límite de permisos: nada parecido a administrador', () => {
  const lim = (req: EvalRequest): Decision => evaluate([boundary], req);
  const table = `arn:aws:dynamodb:${R}:${A}:table/canteras-data-dev-Quotes-X`;
  const cases: [string, EvalRequest, Decision][] = [
    ['leer la tabla del proyecto', { action: 'dynamodb:Query', resource: table }, 'allow'],
    [
      'leer un índice del proyecto',
      { action: 'dynamodb:Query', resource: `${table}/index/byStatus` },
      'allow',
    ],
    ['borrar ítems', { action: 'dynamodb:DeleteItem', resource: table }, 'implicitDeny'],
    ['borrar la tabla', { action: 'dynamodb:DeleteTable', resource: table }, 'implicitDeny'],
    [
      'tabla ajena',
      { action: 'dynamodb:Scan', resource: `arn:aws:dynamodb:${R}:${A}:table/otra` },
      'implicitDeny',
    ],
    ['crear rol', { action: 'iam:CreateRole', resource: role('x') }, 'explicitDeny'],
    ['pasar rol', { action: 'iam:PassRole', resource: role('x') }, 'explicitDeny'],
    [
      'asumir el rol lookup de CDK',
      {
        action: 'sts:AssumeRole',
        resource: `arn:aws:iam::${A}:role/cdk-${CDK_QUALIFIER}-lookup-role-${A}-${R}`,
      },
      'explicitDeny',
    ],
    ['bucket ajeno', { action: 's3:GetObject', resource: 'arn:aws:s3:::otro/x' }, 'implicitDeny'],
    [
      'escribir en el bucket de assets',
      { action: 's3:PutObject', resource: `arn:aws:s3:::${assets}/x.zip` },
      'implicitDeny',
    ],
    [
      'leer el zip del bucket de assets',
      { action: 's3:GetObject', resource: `arn:aws:s3:::${assets}/x.zip` },
      'allow',
    ],
    [
      'descifrar sin servicio',
      { action: 'kms:Decrypt', resource: `arn:aws:kms:${R}:${A}:key/x` },
      'implicitDeny',
    ],
    [
      'descifrar vía SSM',
      {
        action: 'kms:Decrypt',
        resource: `arn:aws:kms:${R}:${A}:key/x`,
        context: { 'kms:ViaService': `ssm.${R}.amazonaws.com` },
      },
      'allow',
    ],
    [
      'descifrar vía otro servicio',
      {
        action: 'kms:Decrypt',
        resource: `arn:aws:kms:${R}:${A}:key/x`,
        context: { 'kms:ViaService': `secretsmanager.${R}.amazonaws.com` },
      },
      'implicitDeny',
    ],
    [
      'escribir parámetros',
      { action: 'ssm:PutParameter', resource: `arn:aws:ssm:${R}:${A}:parameter/x` },
      'implicitDeny',
    ],
    [
      'actualizar código de Lambda',
      {
        action: 'lambda:UpdateFunctionCode',
        resource: `arn:aws:lambda:${R}:${A}:function:canteras-x`,
      },
      'implicitDeny',
    ],
    [
      'invocar Lambda',
      { action: 'lambda:InvokeFunction', resource: `arn:aws:lambda:${R}:${A}:function:canteras-x` },
      'implicitDeny',
    ],
    [
      'usuarios de Cognito',
      { action: 'cognito-idp:ListUsers', resource: `arn:aws:cognito-idp:${R}:${A}:userpool/x` },
      'implicitDeny',
    ],
    [
      'build ajeno',
      { action: 'codebuild:StartBuild', resource: `arn:aws:codebuild:${R}:${A}:project/otro` },
      'implicitDeny',
    ],
    [
      'borrar logs',
      { action: 'logs:DeleteLogGroup', resource: `arn:aws:logs:${R}:${A}:log-group:canteras-x` },
      'implicitDeny',
    ],
    ['crear stack', { action: 'cloudformation:CreateStack', resource: '*' }, 'implicitDeny'],
  ];

  it.each(cases)('%s', (_, req, expected) => {
    expect(lim(req)).toBe(expected);
  });
});

describe('rol de ejecución: acceso externo a Lambda y SNS', () => {
  const fnArn = `arn:aws:lambda:${R}:${A}:function:canteras-api-dev-AdminQuotes-X`;
  const add = (principal?: string): EvalRequest => ({
    action: 'lambda:AddPermission',
    resource: fnArn,
    ...(principal === undefined ? {} : { context: { 'lambda:Principal': principal } }),
  });

  it.each(['apigateway.amazonaws.com', 's3.amazonaws.com'])(
    'permite AddPermission para %s (los únicos que sintetiza la app)',
    (principal) => {
      expect(decide(add(principal))).toBe('allow');
    },
  );

  it.each([
    ['cualquiera', '*'],
    ['otra cuenta', '210987654321'],
    ['otra cuenta por ARN', 'arn:aws:iam::210987654321:root'],
    ['otro servicio', 'sns.amazonaws.com'],
    ['sin principal', undefined],
  ])('niega AddPermission a %s', (_, principal) => {
    expect(decide(add(principal))).toBe('explicitDeny');
  });

  it.each([
    'lambda:CreateFunctionUrlConfig',
    'lambda:UpdateFunctionUrlConfig',
    'lambda:PutResourcePolicy',
  ])('niega %s (URL pública o política de recurso de la función)', (action) => {
    expect(decide({ action, resource: fnArn })).toBe('explicitDeny');
  });

  const topic = `arn:aws:sns:${R}:${A}:canteras-dev-alerts`;
  it('solo suscribe por correo', () => {
    expect(
      decide({ action: 'sns:Subscribe', resource: topic, context: { 'sns:Protocol': 'email' } }),
    ).toBe('allow');
    for (const protocol of ['https', 'http', 'lambda', 'sqs', 'sms', 'application']) {
      expect(
        decide({ action: 'sns:Subscribe', resource: topic, context: { 'sns:Protocol': protocol } }),
      ).not.toBe('allow');
    }
    expect(decide({ action: 'sns:Subscribe', resource: topic })).not.toBe('allow');
  });
});

/** Petición que cae dentro de un Deny sin condiciones: su primera acción y su primer recurso. */
function probesFor(
  statements: {
    Effect: string;
    Action?: string | string[];
    Resource?: string | string[];
    NotResource?: string | string[];
    Condition?: unknown;
  }[],
): EvalRequest[] {
  const out: EvalRequest[] = [];
  for (const s of statements.filter((x) => x.Effect === 'Deny' && x.Condition === undefined)) {
    const resource =
      s.Resource !== undefined
        ? [s.Resource].flat()[0]!.replace(/\*/g, 'muestra')
        : `arn:aws:iam::${A}:role/fuera-de-la-ruta`;
    for (const action of [s.Action ?? []].flat()) {
      out.push({ action: action.replace(/\*/g, 'Muestra'), resource });
    }
  }
  return out;
}

describe('cada acción de cada Deny sin condición se niega de verdad', () => {
  const execProbes = probesFor(exec.flatMap((d) => d.Statement));
  it.each(execProbes.map((p) => [p.action, p.resource, p] as const))(
    'política de ejecución: %s en %s',
    (_, __, req) => {
      expect(decide(req)).toBe('explicitDeny');
    },
  );
  const boundaryProbes = probesFor(boundary.Statement);
  it.each(boundaryProbes.map((p) => [p.action, p.resource, p] as const))(
    'límite: %s en %s',
    (_, __, req) => {
      expect(evaluate([boundary], req)).toBe('explicitDeny');
    },
  );
  it('hay sondas para todas las listas', () => {
    expect(execProbes.length).toBeGreaterThan(40);
    expect(boundaryProbes.length).toBeGreaterThanOrEqual(5);
  });
});

describe('límite de permisos: recursos acotados', () => {
  const lim = (req: EvalRequest): Decision => evaluate([boundary], req);
  const other = '210987654321';

  it('ningún Allow del límite usa Resource "*"', () => {
    for (const s of boundary.Statement.filter((x) => x.Effect === 'Allow')) {
      expect([s.Resource].flat(), s.Sid).not.toContain('*');
    }
  });

  it.each([
    [
      'parámetro del proyecto',
      `arn:aws:ssm:${R}:${A}:parameter/canteras/dev/turnstile-secret`,
      'allow',
    ],
    [
      'parámetro fuera de /canteras/',
      `arn:aws:ssm:${R}:${A}:parameter/otro/secreto`,
      'implicitDeny',
    ],
    [
      'versión del bootstrap',
      `arn:aws:ssm:${R}:${A}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`,
      'implicitDeny',
    ],
    ['parámetro de otra cuenta', `arn:aws:ssm:${R}:${other}:parameter/canteras/x`, 'implicitDeny'],
  ] as const)('ssm:GetParameter: %s', (_, resource, expected) => {
    expect(lim({ action: 'ssm:GetParameter', resource })).toBe(expected);
  });

  it.each([
    ['cloudfront:CreateInvalidation', `arn:aws:cloudfront::${other}:distribution/EX`],
    ['ses:SendEmail', `arn:aws:ses:${R}:${other}:identity/ejemplo.mx`],
    ['ses:SendEmail', `arn:aws:ses:us-west-2:${A}:identity/ejemplo.mx`],
    ['geo-routes:CalculateRoutes', 'arn:aws:geo-routes:us-west-2::provider/default'],
    ['codebuild:StartBuild', `arn:aws:codebuild:${R}:${other}:project/canteras-site-build-dev`],
    ['s3:GetObject', `arn:aws:s3:::cdk-${CDK_QUALIFIER}-assets-${other}-${R}/x.zip`],
  ])('%s fuera de la cuenta o región: %s', (action, resource) => {
    expect(lim({ action, resource })).toBe('implicitDeny');
  });
});

// Lista FIJA (no derivada de las políticas, para que quitar una acción de un Deny se note).
describe('denegaciones explícitas obligatorias', () => {
  const any = `arn:aws:iam::${A}:role/x`;
  const execDenies: [string, string][] = [
    ['iam:DeleteUserPermissionsBoundary', `arn:aws:iam::${A}:user/x`],
    ['iam:TagPolicy', `arn:aws:iam::${A}:policy/canteras-permissions-boundary`],
    ['iam:UntagPolicy', `arn:aws:iam::${A}:policy/canteras-permissions-boundary`],
    ['iam:CreateInstanceProfile', `arn:aws:iam::${A}:instance-profile/x`],
    ['iam:AddRoleToInstanceProfile', `arn:aws:iam::${A}:instance-profile/x`],
    ['sts:AssumeRoleWithWebIdentity', any],
    ['sts:AssumeRoleWithSAML', any],
    ['iam:CreateLoginProfile', `arn:aws:iam::${A}:user/x`],
    ['iam:CreateOpenIDConnectProvider', `arn:aws:iam::${A}:oidc-provider/x`],
    ['iam:PutAccountProperties', '*'],
    ['s3:DeleteObject', `arn:aws:s3:::${assets}/x.zip`],
    ['s3:DeleteBucket', `arn:aws:s3:::${assets}`],
    ['s3:PutBucketPolicy', `arn:aws:s3:::${assets}`],
  ];
  it.each(execDenies)('política de ejecución niega %s', (action, resource) => {
    expect(decide({ action, resource })).toBe('explicitDeny');
  });
  const boundaryDenies = [
    'iam:CreateRole',
    'sts:AssumeRole',
    'sts:AssumeRoleWithWebIdentity',
    'sts:AssumeRoleWithSAML',
    'sts:GetFederationToken',
    'organizations:ListAccounts',
    'account:GetContactInformation',
  ];
  it.each(boundaryDenies)('el límite niega %s', (action) => {
    expect(evaluate([boundary], { action, resource: '*' })).toBe('explicitDeny');
  });
});
