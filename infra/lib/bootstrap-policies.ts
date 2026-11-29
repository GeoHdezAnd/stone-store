import { FLOCI_ACCOUNT, REAL_AWS_REGION } from './config.js';

/**
 * Políticas IAM del bootstrap de CDK para AWS real (no se usan con Floci). Son DOS piezas:
 *
 * 1. **Política de ejecución** (`--cloudformation-execution-policies`): lo que puede hacer el rol con
 *    el que CloudFormation despliega (`cdk-<qualifier>-cfn-exec-role-…`). Sustituye a
 *    `AdministratorAccess`, que es lo que el bootstrap pone si no se pasa nada (plantilla de
 *    `cdk bootstrap --show-template`, CLI 2.1148.0). Se derivó de los permisos que declaran los
 *    esquemas de recursos de CloudFormation (`handlers.*.permissions`) para cada tipo que sintetiza
 *    la app; lo que se excluye a propósito está en `EXCLUDED_HANDLER_PERMISSIONS`.
 * 2. **Límite de permisos** (`canteras-permissions-boundary`): el máximo que puede tener cualquier rol
 *    que creen los stacks (Lambdas, CodeBuild y los proveedores de recursos personalizados de CDK).
 *    `role-guards.ts` se lo pone a TODOS los roles en AWS real, y la política de ejecución NIEGA crear
 *    o modificar un rol que no lo lleve. Así, aunque una plantilla pida un rol con `*:*`, ese rol solo
 *    podría hacer lo que el límite permite (intersección:
 *    https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html).
 *
 * El límite NO se pasa con `--custom-permissions-boundary`: esa opción se lo pone al propio rol de
 * ejecución (parámetro `InputPermissionsBoundary` de la plantilla del bootstrap), no a los roles de
 * los stacks, y lo dejaría sin permisos para desplegar.
 *
 * OJO, el techo real es el LÍMITE, no la política de ejecución: el rol de ejecución no tiene acciones
 * sobre datos (ítems de DynamoDB, usuarios de Cognito, parámetros), pero una plantilla puede crear un
 * rol `/canteras/` con el límite, una Lambda con ese rol y un recurso personalizado que
 * CloudFormation invoca (`lambda:InvokeFunction`): esa Lambda sí lee lo que el límite permita (p. ej.
 * las tablas con PII). Quien puede desplegar puede, en efecto, todo lo que permite el límite.
 *
 * Sin ids de cuenta en el código: `bin/bootstrap-policies.ts` las genera para la cuenta que se le
 * pase, fuera del repositorio. Tamaño máximo por política administrada: 6,144 caracteres sin contar
 * espacios (https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html).
 */

export const CDK_QUALIFIER = 'hnb659fds';

/** Ruta IAM de todos los roles del proyecto en AWS real (determinista, a diferencia del nombre). */
export const ROLE_PATH = '/canteras/';

/** Prefijo de los nombres físicos (CloudFormation los genera como `<stack>-<id lógico>-<sufijo>`). */
const P = 'canteras-';

/**
 * Ruta de los parámetros SSM que pueden leer los roles del proyecto (el secreto de Turnstile). En
 * AWS real `ApiStack` rechaza `TURNSTILE_SECRET_PARAM` fuera de esta ruta.
 */
export const SSM_PARAMETER_PREFIX = '/canteras/';

/**
 * Únicos principales a los que una plantilla puede conceder `lambda:InvokeFunction`: los que
 * sintetiza la app (API HTTP y notificaciones del bucket de media). Bloquea `*`, otras cuentas y las
 * URL de función (su permiso usa el principal `*`).
 */
export const LAMBDA_INVOKE_PRINCIPALS = ['apigateway.amazonaws.com', 's3.amazonaws.com'] as const;

export const PERMISSIONS_BOUNDARY_NAME = 'canteras-permissions-boundary';
export const EXECUTION_POLICY_NAMES = [
  'canteras-cfn-exec-iam',
  'canteras-cfn-exec-compute',
  'canteras-cfn-exec-data',
] as const;

export const MANAGED_POLICY_MAX_CHARS = 6144;
/** Cuota por defecto de políticas administradas por rol (máximo 25). Misma fuente. */
export const MAX_MANAGED_POLICIES_PER_ROLE = 20;

const LAMBDA_BASIC_EXECUTION = 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole';

export interface PolicyTarget {
  account: string;
  region: string;
}

export interface PolicyStatement {
  Sid: string;
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: string | string[];
  NotResource?: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}

export interface PolicyDocument {
  Version: '2012-10-17';
  Statement: PolicyStatement[];
}

export interface NamedPolicy {
  name: string;
  document: PolicyDocument;
}

export function assertPolicyTarget({ account, region }: PolicyTarget): void {
  if (!/^\d{12}$/.test(account)) {
    throw new Error(`Cuenta inválida: "${account}". Debe tener 12 dígitos.`);
  }
  if (account === FLOCI_ACCOUNT) {
    throw new Error(
      `La cuenta ${FLOCI_ACCOUNT} es de Floci: estas políticas son solo para AWS real.`,
    );
  }
  if (region !== REAL_AWS_REGION) {
    throw new Error(`Región inválida: "${region}". En AWS real solo se usa ${REAL_AWS_REGION}.`);
  }
}

export const policyArn = (account: string, name: string): string =>
  `arn:aws:iam::${account}:policy/${name}`;

export const permissionsBoundaryArn = (account: string): string =>
  policyArn(account, PERMISSIONS_BOUNDARY_NAME);

/** Tamaño como lo cuenta IAM: sin espacios en blanco. */
export const policySize = (doc: PolicyDocument): number => JSON.stringify(doc).length;

const doc = (Statement: PolicyStatement[]): PolicyDocument => ({
  Version: '2012-10-17',
  Statement,
});

/**
 * Permisos de los esquemas de CloudFormation que NO se conceden, con su motivo. Si un despliegue
 * falla por uno de ellos, revisa el motivo antes de moverlo a una política (sección 3, fase 1, de
 * `docs/plan-aws-real.md`).
 */
const DATA_PLANE =
  'Ningún tipo sintetizado lo necesita (solo importar desde S3); el rol de ejecución no lo usa directamente.';

export const EXCLUDED_HANDLER_PERMISSIONS: Readonly<Record<string, string>> = {
  'iam:CreateServiceLinkedRole':
    'Ningún recurso usa una función con rol vinculado (réplicas o Kinesis de DynamoDB, correo de Cognito por SES).',
  'iam:DeleteRolePermissionsBoundary':
    'Denegado a propósito: ningún rol del proyecto pierde el límite.',
  'iam:*GroupPolicy': 'Las políticas en línea solo se ponen a roles, nunca a grupos.',
  'iam:*UserPolicy': 'Las políticas en línea solo se ponen a roles, nunca a usuarios.',
  's3tables:*': 'Tablas de metadatos de S3 (MetadataTableConfiguration): no se usan.',
  's3:CreateBucketMetadata*': 'Tablas de metadatos de S3 (MetadataTableConfiguration): no se usan.',
  's3:UpdateBucketMetadata*': 'Tablas de metadatos de S3 (MetadataTableConfiguration): no se usan.',
  'ec2:*': 'Ninguna Lambda vive en una VPC.',
  'elasticfilesystem:*': 'Ninguna Lambda monta EFS.',
  's3files:*': 'Ninguna Lambda monta S3 Files.',
  'ecr:*': 'Las Lambdas se empaquetan en zip, no en imagen de contenedor.',
  'lambda:GetLayerVersion': 'Ninguna Lambda usa capas.',
  'lambda:GetCodeSigningConfig': 'Ninguna Lambda usa configuración de firma de código.',
  'lambda:PassCapacityProvider': 'Ninguna Lambda usa proveedores de capacidad.',
  'kms:CreateGrant': 'Ningún recurso usa una llave KMS propia (CMK).',
  'kms:Encrypt': 'Ningún recurso usa una llave KMS propia (CMK).',
  'kms:GenerateDataKey*': 'Ningún recurso usa una llave KMS propia (CMK).',
  'kms:ReEncrypt*': 'Ningún recurso usa una llave KMS propia (CMK).',
  'kms:ListAliases': 'Ningún recurso usa una llave KMS propia (CMK).',
  'kms:RevokeGrant': 'Ningún recurso usa una llave KMS propia (CMK).',
  'kinesis:*': 'Ninguna tabla transmite a Kinesis.',
  'dynamodb:EnableKinesisStreamingDestination': 'Ninguna tabla transmite a Kinesis.',
  'dynamodb:DisableKinesisStreamingDestination': 'Ninguna tabla transmite a Kinesis.',
  'dynamodb:UpdateKinesisStreamingDestination': 'Ninguna tabla transmite a Kinesis.',
  'dynamodb:BatchWriteItem': DATA_PLANE,
  'dynamodb:DeleteItem': DATA_PLANE,
  'dynamodb:GetItem': DATA_PLANE,
  'dynamodb:PutItem': DATA_PLANE,
  'dynamodb:Query': DATA_PLANE,
  'dynamodb:Scan': DATA_PLANE,
  'dynamodb:UpdateItem': DATA_PLANE,
  'dynamodb:ImportTable': 'Ninguna tabla se crea importando desde S3.',
  'dynamodb:*TableReplica': 'No hay tablas globales (réplicas).',
  'dynamodb:PutResourcePolicy':
    'Una política de recurso en una tabla podría abrirla a terceros; no se usa.',
  'logs:CreateLogStream':
    'Solo al importar una tabla de DynamoDB (no se usa); las Lambdas escriben con su rol.',
  'logs:PutLogEvents':
    'Solo al importar una tabla de DynamoDB (no se usa); las Lambdas escriben con su rol.',
  'logs:DescribeLogStreams': 'Solo al importar una tabla de DynamoDB (no se usa).',
  'logs:CreateLogDelivery': 'Entregas de logs a S3/Firehose: no se usan.',
  's3:REST.PUT.OBJECT': 'Entregas de logs a S3: no se usan (además no es una acción de IAM).',
  'firehose:*': 'Entregas de logs a Firehose: no se usan.',
  'logs:PutResourcePolicy':
    'Política de recurso de CloudWatch Logs (de toda la cuenta): no se usa.',
  'logs:DeleteResourcePolicy':
    'Política de recurso de CloudWatch Logs (de toda la cuenta): no se usa.',
  'logs:*KmsKey': 'Ningún grupo de logs usa una llave KMS propia.',
  'logs:PutBearerTokenAuthentication':
    'Autenticación con token portador para ingerir logs: no se usa.',
  's3:GetObjectMetadata': 'Solo al importar una tabla de DynamoDB desde S3 (no se usa).',
  'cloudfront:CreateConnectionGroup':
    'Distribuciones multiinquilino (grupos de conexión): no se usan.',
  'codebuild:*Webhook':
    'El proyecto de CodeBuild no tiene webhooks (su código sale de un zip en S3).',
};

/**
 * Políticas de ejecución (rol de CloudFormation). Tres documentos para no pasar del tamaño máximo:
 * IAM y guardas; cómputo/API; datos/CDN/observabilidad.
 */
export function executionPolicies(t: PolicyTarget): NamedPolicy[] {
  assertPolicyTarget(t);
  const { account: a, region: r } = t;
  const roles = `arn:aws:iam::${a}:role${ROLE_PATH}*`;
  const boundary = permissionsBoundaryArn(a);
  const assets = `arn:aws:s3:::cdk-${CDK_QUALIFIER}-assets-${a}-${r}`;
  const fn = `arn:aws:lambda:${r}:${a}:function:${P}*`;
  const logGroups = `arn:aws:logs:${r}:${a}:log-group:${P}*`;

  const iamPolicy = doc([
    {
      Sid: 'RolesRead',
      Effect: 'Allow',
      Action: [
        'iam:GetRole',
        'iam:GetRolePolicy',
        'iam:ListAttachedRolePolicies',
        'iam:ListRolePolicies',
      ],
      Resource: roles,
    },
    { Sid: 'RolesList', Effect: 'Allow', Action: 'iam:ListRoles', Resource: '*' },
    {
      // iam:PermissionsBoundary: el límite que tendrá (CreateRole) o que ya tiene el rol.
      // https://docs.aws.amazon.com/service-authorization/latest/reference/list_iam.html
      Sid: 'RolesWriteWithBoundary',
      Effect: 'Allow',
      Action: [
        'iam:CreateRole',
        'iam:DeleteRole',
        'iam:PutRolePolicy',
        'iam:DeleteRolePolicy',
        'iam:UpdateAssumeRolePolicy',
        'iam:UpdateRole',
        'iam:UpdateRoleDescription',
        'iam:PutRolePermissionsBoundary',
      ],
      Resource: roles,
      Condition: { StringEquals: { 'iam:PermissionsBoundary': boundary } },
    },
    {
      // Solo la política administrada que usan las Lambdas de CDK.
      Sid: 'RolesAttachLambdaBasic',
      Effect: 'Allow',
      Action: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
      Resource: roles,
      Condition: {
        StringEquals: {
          'iam:PermissionsBoundary': boundary,
          'iam:PolicyARN': LAMBDA_BASIC_EXECUTION,
        },
      },
    },
    // TagRole/UntagRole no admiten iam:PermissionsBoundary (misma referencia).
    { Sid: 'RolesTag', Effect: 'Allow', Action: ['iam:TagRole', 'iam:UntagRole'], Resource: roles },
    {
      Sid: 'PassProjectRoles',
      Effect: 'Allow',
      Action: 'iam:PassRole',
      Resource: roles,
      Condition: {
        StringEquals: {
          'iam:PassedToService': ['lambda.amazonaws.com', 'codebuild.amazonaws.com'],
        },
      },
    },
    // ---- Guardas (Deny: siguen valiendo aunque alguien agregue permisos de más) ----
    {
      Sid: 'DenyRoleWithoutBoundary',
      Effect: 'Deny',
      Action: [
        'iam:CreateRole',
        'iam:DeleteRole',
        'iam:PutRolePolicy',
        'iam:DeleteRolePolicy',
        'iam:AttachRolePolicy',
        'iam:DetachRolePolicy',
        'iam:UpdateAssumeRolePolicy',
        'iam:UpdateRole',
        'iam:UpdateRoleDescription',
        'iam:PutRolePermissionsBoundary',
      ],
      Resource: '*',
      Condition: { StringNotEquals: { 'iam:PermissionsBoundary': boundary } },
    },
    {
      Sid: 'DenyRoleWriteOutsidePath',
      Effect: 'Deny',
      Action: [
        'iam:CreateRole',
        'iam:DeleteRole',
        'iam:PutRolePolicy',
        'iam:DeleteRolePolicy',
        'iam:AttachRolePolicy',
        'iam:DetachRolePolicy',
        'iam:UpdateAssumeRolePolicy',
        'iam:UpdateRole',
        'iam:UpdateRoleDescription',
        'iam:PutRolePermissionsBoundary',
        'iam:TagRole',
        'iam:UntagRole',
        'iam:PassRole',
      ],
      NotResource: roles,
    },
    {
      Sid: 'DenyBoundaryRemoval',
      Effect: 'Deny',
      Action: ['iam:DeleteRolePermissionsBoundary', 'iam:DeleteUserPermissionsBoundary'],
      Resource: '*',
    },
    {
      // El límite y estas mismas políticas (todas `canteras-*`), y cualquier política administrada.
      Sid: 'DenyManagedPolicyChanges',
      Effect: 'Deny',
      Action: [
        'iam:CreatePolicy',
        'iam:CreatePolicyVersion',
        'iam:DeletePolicy',
        'iam:DeletePolicyVersion',
        'iam:SetDefaultPolicyVersion',
        'iam:TagPolicy',
        'iam:UntagPolicy',
      ],
      Resource: '*',
    },
    {
      Sid: 'DenyCdkBootstrapRoles',
      Effect: 'Deny',
      Action: 'iam:*',
      Resource: `arn:aws:iam::${a}:role/cdk-*`,
    },
    {
      // Role manager / plantillas de roles (AcquireRole): solo roles definidos en las plantillas.
      // https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_role-manager_enable-use.html
      Sid: 'DenyRoleTemplates',
      Effect: 'Deny',
      Action: 'iam:*',
      Resource: '*',
      Condition: { Null: { 'iam:RoleTemplateARN': 'false' } },
    },
    {
      Sid: 'DenyIdentitiesAndCredentials',
      Effect: 'Deny',
      Action: [
        'iam:CreateUser',
        'iam:CreateAccessKey',
        'iam:CreateLoginProfile',
        'iam:AttachUserPolicy',
        'iam:PutUserPolicy',
        'iam:AddUserToGroup',
        'iam:CreateInstanceProfile',
        'iam:AddRoleToInstanceProfile',
        'iam:CreateOpenIDConnectProvider',
        'iam:CreateSAMLProvider',
        'iam:PutAccountProperties',
        'sts:AssumeRole',
        'sts:AssumeRoleWithWebIdentity',
        'sts:AssumeRoleWithSAML',
      ],
      Resource: '*',
    },
    {
      Sid: 'DenyCdkAssetsWrite',
      Effect: 'Deny',
      Action: ['s3:Put*', 's3:Delete*', 's3:Replicate*', 's3:Restore*'],
      Resource: [assets, `${assets}/*`],
    },
  ]);

  const compute = doc([
    {
      Sid: 'LambdaFunctions',
      Effect: 'Allow',
      Action: [
        'lambda:CreateFunction',
        'lambda:DeleteFunction',
        'lambda:GetFunction',
        'lambda:UpdateFunctionCode',
        'lambda:UpdateFunctionConfiguration',
        'lambda:PublishVersion',
        'lambda:TagResource',
        'lambda:UntagResource',
        'lambda:ListTags',
        'lambda:PutFunctionConcurrency',
        'lambda:DeleteFunctionConcurrency',
        'lambda:GetFunctionCodeSigningConfig',
        'lambda:PutFunctionCodeSigningConfig',
        'lambda:DeleteFunctionCodeSigningConfig',
        'lambda:GetRuntimeManagementConfig',
        'lambda:PutRuntimeManagementConfig',
        'lambda:GetFunctionRecursionConfig',
        'lambda:PutFunctionRecursionConfig',
        'lambda:GetFunctionScalingConfig',
        'lambda:PutFunctionScalingConfig',
        'lambda:AssociateRuntimeAlias',
        'lambda:RemovePermission',
        'lambda:GetPolicy',
        'lambda:*FunctionEventInvokeConfig',
        'lambda:ListFunctionEventInvokeConfigs',
        // CloudFormation invoca los proveedores de recursos personalizados de CDK.
        'lambda:InvokeFunction',
      ],
      Resource: fn,
    },
    {
      // https://docs.aws.amazon.com/lambda/latest/dg/lambda-api-permissions-ref.html
      Sid: 'LambdaInvokeGrants',
      Effect: 'Allow',
      Action: 'lambda:AddPermission',
      Resource: fn,
      Condition: { StringEquals: { 'lambda:Principal': [...LAMBDA_INVOKE_PRINCIPALS] } },
    },
    {
      // Sin principal o con otro (`*`, otra cuenta, otro servicio): negado aunque se agreguen permisos.
      Sid: 'DenyLambdaExternalGrants',
      Effect: 'Deny',
      Action: 'lambda:AddPermission',
      Resource: '*',
      Condition: { StringNotEquals: { 'lambda:Principal': [...LAMBDA_INVOKE_PRINCIPALS] } },
    },
    {
      Sid: 'DenyLambdaPublicAccess',
      Effect: 'Deny',
      Action: [
        'lambda:CreateFunctionUrlConfig',
        'lambda:UpdateFunctionUrlConfig',
        'lambda:PutResourcePolicy',
      ],
      Resource: '*',
    },
    { Sid: 'LambdaList', Effect: 'Allow', Action: 'lambda:ListFunctions', Resource: '*' },
    {
      // El código de las Lambdas (assets) sale del bucket del bootstrap; con la llave administrada de
      // S3 (lo que el bootstrap usa por defecto) el descifrado va por S3.
      Sid: 'CdkAssetsRead',
      Effect: 'Allow',
      Action: ['s3:GetObject', 's3:GetObjectVersion'],
      Resource: `${assets}/*`,
    },
    {
      Sid: 'KmsViaS3',
      Effect: 'Allow',
      Action: ['kms:Decrypt', 'kms:DescribeKey'],
      Resource: `arn:aws:kms:${r}:${a}:key/*`,
      Condition: { StringEquals: { 'kms:ViaService': `s3.${r}.amazonaws.com` } },
    },
    {
      Sid: 'BootstrapVersion',
      Effect: 'Allow',
      Action: ['ssm:GetParameter', 'ssm:GetParameters'],
      Resource: `arn:aws:ssm:${r}:${a}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`,
    },
    {
      // API HTTP: las acciones de API Gateway son los verbos sobre la ruta del recurso.
      Sid: 'HttpApi',
      Effect: 'Allow',
      Action: [
        'apigateway:GET',
        'apigateway:POST',
        'apigateway:PUT',
        'apigateway:PATCH',
        'apigateway:DELETE',
        'apigateway:TagResource',
        'apigateway:UntagResource',
      ],
      Resource: [
        `arn:aws:apigateway:${r}::/apis`,
        `arn:aws:apigateway:${r}::/apis/*`,
        `arn:aws:apigateway:${r}::/tags/*`,
      ],
    },
    {
      Sid: 'CognitoCreate',
      Effect: 'Allow',
      Action: ['cognito-idp:CreateUserPool', 'cognito-idp:ListUserPools'],
      Resource: '*',
    },
    {
      // Solo configuración: ninguna acción sobre usuarios (sus datos son PII).
      Sid: 'CognitoUserPools',
      Effect: 'Allow',
      Action: [
        'cognito-idp:DescribeUserPool',
        'cognito-idp:UpdateUserPool',
        'cognito-idp:DeleteUserPool',
        'cognito-idp:SetUserPoolMfaConfig',
        'cognito-idp:GetUserPoolMfaConfig',
        'cognito-idp:AddCustomAttributes',
        'cognito-idp:TagResource',
        'cognito-idp:UntagResource',
        'cognito-idp:ListTagsForResource',
        'cognito-idp:CreateUserPoolClient',
        'cognito-idp:DescribeUserPoolClient',
        'cognito-idp:UpdateUserPoolClient',
        'cognito-idp:DeleteUserPoolClient',
        'cognito-idp:ListUserPoolClients',
        'cognito-idp:ListUserPoolClientSecrets',
        'cognito-idp:CreateGroup',
        'cognito-idp:GetGroup',
        'cognito-idp:UpdateGroup',
        'cognito-idp:DeleteGroup',
        'cognito-idp:ListGroups',
      ],
      Resource: `arn:aws:cognito-idp:${r}:${a}:userpool/*`,
    },
    {
      Sid: 'CodeBuildProjects',
      Effect: 'Allow',
      Action: [
        'codebuild:CreateProject',
        'codebuild:UpdateProject',
        'codebuild:DeleteProject',
        'codebuild:BatchGetProjects',
        'codebuild:UpdateProjectVisibility',
      ],
      Resource: `arn:aws:codebuild:${r}:${a}:project/${P}*`,
    },
    { Sid: 'CodeBuildList', Effect: 'Allow', Action: 'codebuild:ListProjects', Resource: '*' },
  ]);

  const data = doc([
    {
      Sid: 'Buckets',
      Effect: 'Allow',
      Action: [
        's3:CreateBucket',
        's3:DeleteBucket',
        's3:ListBucket',
        's3:GetBucket*',
        's3:PutBucket*',
        's3:DeleteBucket*',
        's3:Get*Configuration',
        's3:Put*Configuration',
        's3:ListTagsForResource',
        's3:TagResource',
        's3:UntagResource',
        's3:PutObjectAcl',
        's3:DeleteObject',
      ],
      Resource: [`arn:aws:s3:::${P}*`],
    },
    { Sid: 'BucketsList', Effect: 'Allow', Action: 's3:ListAllMyBuckets', Resource: '*' },
    {
      // Solo control (crear, configurar, borrar). Ojo: el techo real de los datos es el límite (arriba).
      Sid: 'Tables',
      Effect: 'Allow',
      Action: [
        'dynamodb:CreateTable',
        'dynamodb:DeleteTable',
        'dynamodb:UpdateTable',
        'dynamodb:Describe*',
        'dynamodb:UpdateContinuousBackups',
        'dynamodb:UpdateTimeToLive',
        'dynamodb:UpdateContributorInsights',
        'dynamodb:TagResource',
        'dynamodb:UntagResource',
        'dynamodb:ListTagsOfResource',
        'dynamodb:GetResourcePolicy',
        'dynamodb:DeleteResourcePolicy',
      ],
      Resource: `arn:aws:dynamodb:${r}:${a}:table/${P}*`,
    },
    { Sid: 'TablesList', Effect: 'Allow', Action: 'dynamodb:ListTables', Resource: '*' },
    {
      // Los ids de CloudFront son aleatorios: se acota a la cuenta.
      Sid: 'CloudFront',
      Effect: 'Allow',
      Action: [
        'cloudfront:CreateDistribution',
        'cloudfront:CreateDistributionWithTags',
        'cloudfront:GetDistribution',
        'cloudfront:GetDistributionConfig',
        'cloudfront:UpdateDistribution',
        'cloudfront:UpdateDistributionWithStagingConfig',
        'cloudfront:DeleteDistribution',
        'cloudfront:GetConnectionGroup',
        'cloudfront:GetVpcOrigin',
        'cloudfront:TagResource',
        'cloudfront:UntagResource',
        'cloudfront:ListTagsForResource',
        'cloudfront:*OriginAccessControl',
        'cloudfront:*ResponseHeadersPolicy',
        'cloudfront:CreateFunction',
        'cloudfront:DescribeFunction',
        'cloudfront:GetFunction',
        'cloudfront:UpdateFunction',
        'cloudfront:DeleteFunction',
        'cloudfront:PublishFunction',
      ],
      Resource: `arn:aws:cloudfront::${a}:*`,
    },
    {
      Sid: 'CloudFrontList',
      Effect: 'Allow',
      Action: [
        'cloudfront:ListDistributions',
        'cloudfront:ListOriginAccessControls',
        'cloudfront:ListResponseHeadersPolicies',
        'cloudfront:ListFunctions',
      ],
      Resource: '*',
    },
    {
      Sid: 'LogGroups',
      Effect: 'Allow',
      Action: [
        'logs:CreateLogGroup',
        'logs:DeleteLogGroup',
        'logs:PutRetentionPolicy',
        'logs:DeleteRetentionPolicy',
        'logs:PutLogGroupDeletionProtection',
        'logs:TagResource',
        'logs:UntagResource',
        'logs:ListTagsForResource',
        'logs:*DataProtectionPolicy',
        'logs:*IndexPolicy',
        'logs:PutMetricFilter',
        'logs:DeleteMetricFilter',
      ],
      Resource: logGroups,
    },
    {
      Sid: 'LogsDescribe',
      Effect: 'Allow',
      Action: [
        'logs:DescribeLogGroups',
        'logs:DescribeMetricFilters',
        'logs:DescribeIndexPolicies',
        'logs:DescribeResourcePolicies',
      ],
      Resource: '*',
    },
    {
      Sid: 'Alarms',
      Effect: 'Allow',
      Action: [
        'cloudwatch:PutMetricAlarm',
        'cloudwatch:DeleteAlarms',
        'cloudwatch:TagResource',
        'cloudwatch:UntagResource',
        'cloudwatch:ListTagsForResource',
      ],
      Resource: `arn:aws:cloudwatch:${r}:${a}:alarm:${P}*`,
    },
    { Sid: 'AlarmsDescribe', Effect: 'Allow', Action: 'cloudwatch:DescribeAlarms', Resource: '*' },
    {
      Sid: 'Topics',
      Effect: 'Allow',
      Action: [
        'sns:CreateTopic',
        'sns:DeleteTopic',
        'sns:GetTopicAttributes',
        'sns:SetTopicAttributes',
        'sns:Unsubscribe',
        'sns:GetSubscriptionAttributes',
        'sns:SetSubscriptionAttributes',
        'sns:ListSubscriptionsByTopic',
        'sns:TagResource',
        'sns:UntagResource',
        'sns:ListTagsForResource',
        'sns:*DataProtectionPolicy',
      ],
      Resource: `arn:aws:sns:${r}:${a}:${P}*`,
    },
    {
      // Solo correo (la suscripción de alertas). sns:Endpoint no se fija: el correo no va en el repo.
      // SetTopicAttributes no tiene clave para el atributo: la política del tema no se puede acotar.
      Sid: 'TopicsSubscribeEmail',
      Effect: 'Allow',
      Action: 'sns:Subscribe',
      Resource: `arn:aws:sns:${r}:${a}:${P}*`,
      Condition: { StringEquals: { 'sns:Protocol': 'email' } },
    },
    {
      Sid: 'TopicsList',
      Effect: 'Allow',
      Action: ['sns:ListTopics', 'sns:ListSubscriptions'],
      Resource: '*',
    },
    {
      // https://docs.aws.amazon.com/service-authorization/latest/reference/list_budgets.html
      Sid: 'Budgets',
      Effect: 'Allow',
      Action: [
        'budgets:ViewBudget',
        'budgets:ModifyBudget',
        'budgets:TagResource',
        'budgets:UntagResource',
        'budgets:ListTagsForResource',
      ],
      Resource: `arn:aws:budgets::${a}:budget/${P}*`,
    },
  ]);

  return [
    { name: EXECUTION_POLICY_NAMES[0], document: iamPolicy },
    { name: EXECUTION_POLICY_NAMES[1], document: compute },
    { name: EXECUTION_POLICY_NAMES[2], document: data },
  ];
}

/**
 * Límite de permisos de los roles del proyecto: la UNIÓN de lo que necesitan en tiempo de ejecución
 * (Lambdas de la API, `MediaVariants`, proveedores de CDK y el build de CodeBuild), acotada al
 * prefijo `canteras-`. Las pruebas comparan cada permiso de cada rol sintetizado contra este límite.
 */
export function permissionsBoundaryPolicy(t: PolicyTarget): PolicyDocument {
  assertPolicyTarget(t);
  const { account: a, region: r } = t;
  const table = `arn:aws:dynamodb:${r}:${a}:table/${P}*`;
  const assets = `arn:aws:s3:::cdk-${CDK_QUALIFIER}-assets-${a}-${r}`;
  return doc([
    {
      Sid: 'Logs',
      Effect: 'Allow',
      Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: [
        `arn:aws:logs:${r}:${a}:log-group:${P}*`,
        `arn:aws:logs:${r}:${a}:log-group:/aws/lambda/${P}*`,
      ],
    },
    {
      Sid: 'TableItems',
      Effect: 'Allow',
      Action: [
        'dynamodb:GetItem',
        'dynamodb:BatchGetItem',
        'dynamodb:Query',
        'dynamodb:Scan',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
      ],
      Resource: [table, `${table}/index/*`],
    },
    {
      // Objetos de los buckets del proyecto, y lo que la política de bucket concede al proveedor
      // `autoDeleteObjects` de CDK y al de notificaciones (también lo recorta el límite).
      Sid: 'ProjectBuckets',
      Effect: 'Allow',
      Action: [
        's3:GetObject',
        's3:PutObject',
        's3:DeleteObject*',
        's3:List*',
        's3:GetBucket*',
        's3:PutBucketPolicy',
        's3:PutBucketNotification',
      ],
      Resource: [`arn:aws:s3:::${P}*`, `arn:aws:s3:::${P}*/*`],
    },
    {
      // El build de CodeBuild descarga su código (zip) del bucket del bootstrap.
      Sid: 'CdkAssetsRead',
      Effect: 'Allow',
      Action: ['s3:GetObject', 's3:GetObjectVersion', 's3:GetBucketAcl', 's3:GetBucketLocation'],
      Resource: [assets, `${assets}/*`],
    },
    {
      // Llaves administradas por AWS de S3 (assets) y SSM (SecureString de Turnstile).
      Sid: 'KmsViaS3AndSsm',
      Effect: 'Allow',
      Action: 'kms:Decrypt',
      Resource: `arn:aws:kms:${r}:${a}:key/*`,
      Condition: {
        StringEquals: { 'kms:ViaService': [`s3.${r}.amazonaws.com`, `ssm.${r}.amazonaws.com`] },
      },
    },
    {
      Sid: 'StartSiteBuild',
      Effect: 'Allow',
      Action: 'codebuild:StartBuild',
      Resource: `arn:aws:codebuild:${r}:${a}:project/${P}*`,
    },
    {
      Sid: 'Invalidate',
      Effect: 'Allow',
      Action: 'cloudfront:CreateInvalidation',
      Resource: `arn:aws:cloudfront::${a}:distribution/*`,
    },
    {
      Sid: 'SendEmail',
      Effect: 'Allow',
      Action: 'ses:SendEmail',
      Resource: `arn:aws:ses:${r}:${a}:identity/*`,
    },
    {
      Sid: 'Routes',
      Effect: 'Allow',
      Action: 'geo-routes:CalculateRoutes',
      Resource: `arn:aws:geo-routes:${r}::provider/default`,
    },
    {
      Sid: 'ReadParameters',
      Effect: 'Allow',
      Action: 'ssm:GetParameter',
      Resource: `arn:aws:ssm:${r}:${a}:parameter${SSM_PARAMETER_PREFIX}*`,
    },
    {
      // Aunque un rol reciba de más, nunca administra identidades ni asume otros roles.
      Sid: 'DenyEscalation',
      Effect: 'Deny',
      Action: [
        'iam:*',
        'sts:AssumeRole*',
        'sts:GetFederationToken',
        'organizations:*',
        'account:*',
      ],
      Resource: '*',
    },
  ]);
}
