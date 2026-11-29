import { Annotations, Aws, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { type IDistribution } from 'aws-cdk-lib/aws-cloudfront';
import {
  BuildEnvironmentVariableType,
  BuildSpec,
  ComputeType,
  LinuxArmBuildImage,
  Project,
  Source,
  type BuildEnvironmentVariable,
} from 'aws-cdk-lib/aws-codebuild';
import { Policy, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { type IBucket } from 'aws-cdk-lib/aws-s3';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { type Construct } from 'constructs';

import { publishBucketName } from './bucket-names.js';
import { siteBuildProjectName, type DeployEnv } from './config.js';
import { SITE_SOURCE_PLACEHOLDER, SKIP_SITE_SOURCE_CONTEXT } from './site-source.js';

/** La clave de SITIO de Turnstile es pública. `test-pass` es solo del emulador. */
const SITE_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

export interface SiteBuildStackProps extends StackProps {
  readonly deploy: DeployEnv;
  /** Bucket del sitio público (de `SiteStack`): el build sube ahí. */
  readonly siteBucket: Pick<IBucket, 'bucketName' | 'bucketArn'>;
  /** Distribución del sitio (de `SiteStack`): el build la invalida y toma de ella las URLs. */
  readonly distribution: Pick<IDistribution, 'distributionId' | 'distributionDomainName'>;
  /** URL base de la API pública (la salida `ApiUrl`), sin «/» final. */
  readonly apiUrl: string;
  /** Clave de SITIO de Turnstile (`PUBLIC_TURNSTILE_SITE_KEY`). Sin ella el build falla. */
  readonly turnstileSiteKey?: string;
  /**
   * Zip de `git archive HEAD` (ver `site-source.ts`). Sin él (`-c skipSiteSource=true`) el proyecto
   * se sintetiza SIN código y su build falla a propósito: no es desplegable.
   */
  readonly sourceZipPath?: string;
}

/**
 * Reconstrucción del sitio público (solo AWS real).
 *
 * AWS CodeBuild (servicio nuevo): ejecuta un build en un contenedor temporal que AWS crea y borra;
 * aquí construye `apps/web` con el catálogo publicado, lo sube al bucket del sitio e invalida
 * CloudFront. Se paga por minuto de build (verifica la capa gratuita y los precios en
 * https://aws.amazon.com/codebuild/pricing/). Lo arranca la Lambda `AdminPublish` con `StartBuild`.
 *
 * No hay webhooks ni disparadores, y el buildspec va EN LÍNEA (aquí): el zip del código no puede
 * cambiar los pasos del build.
 *
 * Rol del proyecto: se arma A MANO y se entrega inmutable a CDK (`withoutPolicyUpdates`), para que
 * no agregue permisos por su cuenta (con un origen S3 daría `s3:List*` sobre todo el bucket de
 * assets). La prueba fija la lista exacta de acciones. NOTA: la experiencia nueva de AWS dice que
 * el código de un proyecto puede acceder por defecto a sus recursos: el mínimo privilegio real se
 * comprueba en el smoke test (docs/plan-aws-real.md).
 */
export class SiteBuildStack extends Stack {
  public constructor(scope: Construct, id: string, props: SiteBuildStackProps) {
    const { deploy, siteBucket, distribution, apiUrl, turnstileSiteKey, sourceZipPath, ...rest } =
      props;
    super(scope, id, rest);

    if (deploy.emulated) {
      throw new Error('El proyecto de CodeBuild no se crea con el emulador (Floci).');
    }
    if (
      turnstileSiteKey !== undefined &&
      (!SITE_KEY_RE.test(turnstileSiteKey) || turnstileSiteKey === 'test-pass')
    ) {
      throw new Error(
        'PUBLIC_TURNSTILE_SITE_KEY debe ser la clave de sitio real de Turnstile (no `test-pass`).',
      );
    }
    if (turnstileSiteKey === undefined) {
      Annotations.of(this).addWarning(
        'Sin PUBLIC_TURNSTILE_SITE_KEY el build del sitio fallará: expórtala antes de desplegar ' +
          '(un redespliegue sin ella la QUITA del proyecto).',
      );
    }

    const logGroup = new LogGroup(this, 'Logs', {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: deploy.name === 'prod' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    const asset =
      sourceZipPath === undefined ? undefined : new Asset(this, 'Source', { path: sourceZipPath });

    // `aws:SourceAccount` evita que CodeBuild lo use en nombre de otra cuenta («confused deputy»):
    // https://docs.aws.amazon.com/codebuild/latest/userguide/setting-up-service-role.html
    const role = new Role(this, 'Role', {
      assumedBy: new ServicePrincipal('codebuild.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    });
    const allow = (actions: string[], resource: string): PolicyStatement =>
      new PolicyStatement({ actions, resources: [resource] });
    const publishArn = `arn:${Aws.PARTITION}:s3:::${publishBucketName(deploy.name)}`;
    const policy = new Policy(this, 'RolePolicy', {
      statements: [
        // `aws s3 sync --delete` hacia el bucket del sitio: listar, subir y borrar. El `/*` es
        // necesario (los nombres de los archivos del build cambian en cada uno).
        allow(['s3:ListBucket'], siteBucket.bucketArn),
        allow(['s3:PutObject', 's3:DeleteObject'], `${siteBucket.bucketArn}/*`),
        // Solo la distribución del sitio.
        allow(
          ['cloudfront:CreateInvalidation'],
          this.formatArn({
            service: 'cloudfront',
            region: '',
            resource: 'distribution',
            resourceName: distribution.distributionId,
          }),
        ),
        // La versión vigente del catálogo, leída sin la caché de CloudFront.
        allow(['s3:GetObject'], `${publishArn}/published/catalog.json`),
        // El zip del código: SOLO ese objeto del bucket de assets, más la verificación del dueño del
        // bucket que recomienda AWS (GetBucketAcl y GetBucketLocation):
        // https://docs.aws.amazon.com/codebuild/latest/userguide/auth-and-access-control-iam-access-control-identity-based.html
        ...(asset === undefined
          ? []
          : [
              allow(
                ['s3:GetObject', 's3:GetObjectVersion'],
                asset.bucket.arnForObjects(asset.s3ObjectKey),
              ),
              allow(['s3:GetBucketAcl', 's3:GetBucketLocation'], asset.bucket.bucketArn),
            ]),
        // `logGroupArn` termina en `:*` (los flujos de log del grupo).
        allow(['logs:CreateLogStream', 'logs:PutLogEvents'], logGroup.logGroupArn),
      ],
    });
    role.attachInlinePolicy(policy);

    const plain = (value: string): BuildEnvironmentVariable => ({
      type: BuildEnvironmentVariableType.PLAINTEXT,
      value,
    });
    const siteUrl = `https://${distribution.distributionDomainName}`;

    const project = new Project(this, 'Project', {
      projectName: siteBuildProjectName(deploy.name),
      description: `Reconstruye y publica el sitio de Canteras Naturales (${deploy.name})`,
      role: role.withoutPolicyUpdates(),
      ...(asset === undefined
        ? {}
        : { source: Source.s3({ bucket: asset.bucket, path: asset.s3ObjectKey }) }),
      buildSpec: BuildSpec.fromObject({
        version: '0.2',
        phases:
          asset === undefined
            ? { build: { commands: [`echo ${SITE_SOURCE_PLACEHOLDER}`, 'exit 1'] } }
            : {
                // Node 22 en la imagen elegida:
                // https://docs.aws.amazon.com/codebuild/latest/userguide/available-runtimes.html
                install: {
                  'runtime-versions': { nodejs: 22 },
                  // Sin scripts de npm: el rol del build está al alcance de cualquier proceso.
                  commands: ['npm ci --ignore-scripts'],
                },
                build: { commands: ['npx --no-install tsx scripts/site-build.ts'] },
              },
      }),
      environment: {
        // `aws/codebuild/amazonlinux-aarch64-standard:3.0` (Amazon Linux 2023, ARM):
        // https://docs.aws.amazon.com/codebuild/latest/userguide/ec2-compute-images.html
        buildImage: LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: ComputeType.SMALL,
        privileged: false,
      },
      environmentVariables: {
        APP_ENV: plain(deploy.name),
        CATALOG_URL: plain(`${siteUrl}/published/catalog.json`),
        PUBLIC_SITE_URL: plain(siteUrl),
        PUBLIC_API_URL: plain(apiUrl),
        ...(turnstileSiteKey === undefined
          ? {}
          : { PUBLIC_TURNSTILE_SITE_KEY: plain(turnstileSiteKey) }),
        PUBLISH_BUCKET: plain(publishBucketName(deploy.name)),
        SYNC_BUCKET: plain(siteBucket.bucketName),
        SYNC_DISTRIBUTION_ID: plain(distribution.distributionId),
      },
      // Uno a la vez: dos builds simultáneos se pisarían con `s3 sync --delete`. Al llegar al
      // límite, los nuevos se rechazan (no se encolan); el build vigente relee el catálogo al final.
      // https://docs.aws.amazon.com/codebuild/latest/userguide/create-project.html
      concurrentBuildLimit: 1,
      timeout: Duration.minutes(20),
      logging: { cloudWatch: { logGroup } },
      grantReportGroupPermissions: false,
    });
    // El proyecto no debe existir (ni poder arrancar) antes que sus permisos.
    project.node.addDependency(policy);

    if (asset === undefined) {
      Annotations.of(this).addWarning(
        `Sintetizado con ${SKIP_SITE_SOURCE_CONTEXT}: NO sirve para desplegar, el proyecto no tiene el ` +
          'código del sitio y todo build fallaría.',
      );
    }
  }
}
