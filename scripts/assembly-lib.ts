/**
 * Revisa el ensamblado de CDK (`cdk.out`) antes de desplegarlo a mano y calcula su hash. Solo lee
 * archivos locales: sin AWS.
 *
 * Para qué sirve el hash: el SHA de git NO cubre las variables de entorno (orígenes CORS, ids de
 * distribución, ARN de SES…), que cambian la plantilla sin cambiar el código. El hash cubre las
 * plantillas, las propiedades de cada stack y el contenido de sus assets: sirve para comprobar que
 * lo que se despliega (`cdk deploy --app cdk.out`) es exactamente lo que se vio en el diff.
 *
 * Además rechaza lo que haría peligroso desplegar el ensamblado.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';

import { DEPLOY_AREAS } from './preflight-lib';

/**
 * Marca del proyecto de CodeBuild sintetizado con `-c skipSiteSource=true` (no trae el código del
 * sitio). Repite `SITE_SOURCE_PLACEHOLDER` de `infra/lib/site-source.ts` (hay prueba de paridad).
 */
export const SITE_SOURCE_PLACEHOLDER = 'CANTERAS_NO_DESPLEGABLE_SIN_CODIGO_DEL_SITIO';

export interface AssemblyOptions {
  readonly appEnv: string;
  readonly account: string;
  readonly region: string;
}

export interface AssemblyResult {
  readonly problems: string[];
  /** Solo si no hay problemas. */
  readonly hash: string | undefined;
}

interface Artifact {
  type?: string;
  environment?: string;
  properties?: { templateFile?: string; file?: string; stackName?: string };
  dependencies?: string[];
}

interface Manifest {
  artifacts?: Record<string, Artifact>;
  missing?: unknown[];
}

interface FileAsset {
  source?: { path?: unknown; executable?: unknown };
  destinations?: unknown;
}

interface AssetManifest {
  files?: Record<string, FileAsset>;
  dockerImages?: Record<string, unknown>;
}

interface Resource {
  Type?: string;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
  Properties?: { DeletionProtectionEnabled?: unknown };
}

interface Template {
  Resources?: Record<string, Resource>;
}

/** En `prod` ninguna tabla se puede borrar por accidente (`infra/lib/data-stack.ts`). */
const isProtectedTable = (table: Resource): boolean =>
  table.Properties?.DeletionProtectionEnabled === true &&
  table.DeletionPolicy === 'Retain' &&
  table.UpdateReplacePolicy === 'Retain';

/** JSON con las claves ordenadas: el mismo contenido da siempre el mismo texto. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

const staysInside = (path: string): boolean =>
  !isAbsolute(path) && !normalize(path).split(sep).includes('..');

class UnsafeLinkError extends Error {}

/**
 * Hash de un archivo o de un árbol (rutas ordenadas y su contenido). Un enlace simbólico solo se
 * acepta DENTRO del árbol (npm crea `node_modules/.bin/*`) y aporta su destino; uno que salga del
 * asset metería archivos del runner en el zip, y la raíz del asset no puede ser un enlace.
 */
function hashPath(root: string, relativePath = ''): string {
  const path = join(root, relativePath);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(path);
    const resolved = join(dirname(relativePath), target);
    if (relativePath === '' || isAbsolute(target) || !staysInside(resolved)) {
      throw new UnsafeLinkError();
    }
    return sha256(`enlace:${target}`);
  }
  if (stat.isFile()) return sha256(readFileSync(path));
  if (!stat.isDirectory()) throw new Error('El asset contiene algo que no es archivo ni carpeta.');
  return sha256(
    stable(
      readdirSync(path)
        .sort()
        .map((name) => [name, hashPath(root, join(relativePath, name))]),
    ),
  );
}

/** Lo que `-c packSharp=true` instala en el paquete de la Lambda de variantes (linux arm64). */
const SHARP_PACKAGES = ['sharp', '@img/sharp-linux-arm64'];

const hasSharp = (assetDir: string): boolean =>
  SHARP_PACKAGES.every((name) => existsSync(join(assetDir, 'node_modules', name, 'package.json')));

export function inspectAssembly(dir: string, options: AssemblyOptions): AssemblyResult {
  const problems: string[] = [];
  const parts: string[] = [];
  try {
    const manifest = readJson<Manifest>(join(dir, 'manifest.json'));
    if ((manifest.missing ?? []).length > 0) {
      problems.push('El ensamblado tiene búsquedas de contexto sin resolver.');
    }
    // `observability` solo se sintetiza con ALERT_EMAIL: si está, se revisa y entra en el hash.
    const hasObservability =
      manifest.artifacts?.[`canteras-observability-${options.appEnv}`] !== undefined;
    for (const area of [...DEPLOY_AREAS, ...(hasObservability ? ['observability'] : [])]) {
      const name = `canteras-${area}-${options.appEnv}`;
      const artifact = manifest.artifacts?.[name];
      const templateFile = artifact?.properties?.templateFile;
      if (artifact?.type !== 'aws:cloudformation:stack' || templateFile === undefined) {
        problems.push(`Falta el stack ${name} en el ensamblado.`);
        continue;
      }
      // `cdk deploy` actúa sobre `properties.stackName`: no puede apuntar a otro stack.
      const stackName = artifact.properties?.stackName;
      if (stackName !== undefined && stackName !== name) {
        problems.push(`${name} tiene un nombre de stack distinto del id de su artefacto.`);
      }
      // El mensaje no repite la cuenta.
      if (artifact.environment !== `aws://${options.account}/${options.region}`) {
        problems.push(`${name} se sintetizó para otra cuenta o región.`);
      }

      const template = readJson<Template>(join(dir, templateFile));
      const types = Object.values(template.Resources ?? {})
        .map((resource) => resource.Type ?? '')
        .filter((type) => type !== 'AWS::CDK::Metadata');
      // `cdk deploy` BORRA un stack existente si su plantilla no tiene recursos, y la política de
      // stack no protege contra DeleteStack.
      if (types.length === 0) {
        problems.push(`${name} no tiene recursos: desplegarlo podría borrar el stack.`);
      }
      if (area === 'data' && !types.includes('AWS::DynamoDB::Table')) {
        problems.push(`${name} no tiene ninguna tabla de DynamoDB.`);
      }
      const unprotected =
        options.appEnv === 'prod' &&
        Object.values(template.Resources ?? {}).some(
          (resource) => resource.Type === 'AWS::DynamoDB::Table' && !isProtectedTable(resource),
        );
      if (unprotected) {
        problems.push(`${name} tiene una tabla no protegida (faltan deletionProtection o Retain).`);
      }
      if (JSON.stringify(template).includes(SITE_SOURCE_PLACEHOLDER)) {
        problems.push(
          `${name} se sintetizó con skipSiteSource: no trae el código del sitio y no se despliega.`,
        );
      }

      const assets: unknown[] = [];
      let sharpPacked = false;
      for (const dependency of artifact.dependencies ?? []) {
        const file = manifest.artifacts?.[dependency];
        if (file?.type !== 'cdk:asset-manifest' || file.properties?.file === undefined) continue;
        const assetManifest = readJson<AssetManifest>(join(dir, file.properties.file));
        if (Object.keys(assetManifest.dockerImages ?? {}).length > 0) {
          problems.push(`${name} incluye imágenes de Docker.`);
        }
        for (const [id, asset] of Object.entries(assetManifest.files ?? {}).sort(([a], [b]) =>
          a < b ? -1 : 1,
        )) {
          const path = asset.source?.path;
          // `source.executable` es un comando que el CLI EJECUTA al publicar, ya con credenciales.
          if (asset.source?.executable !== undefined || typeof path !== 'string') {
            problems.push(
              `${name} tiene un asset que no es un archivo local (ejecuta un comando).`,
            );
          } else if (!staysInside(path)) {
            problems.push(`${name} tiene un asset con una ruta fuera del ensamblado.`);
          } else {
            try {
              assets.push({ id, asset, content: hashPath(join(dir, path)) });
              sharpPacked ||= hasSharp(join(dir, path));
            } catch (error) {
              if (!(error instanceof UnsafeLinkError)) throw error;
              problems.push(`${name} tiene un asset con un enlace que sale de su carpeta.`);
            }
          }
        }
      }

      // Con skipSharpCheck (o si este stack no se empaquetó) la Lambda fallaría con cada foto.
      if (area === 'media' && !sharpPacked) {
        problems.push(
          `${name} no trae los binarios de sharp: sintetiza todos los stacks con -c packSharp=true ` +
            '(nunca despliegues lo sintetizado con skipSharpCheck).',
        );
      }

      parts.push(
        stable({
          name,
          environment: artifact.environment,
          properties: artifact.properties,
          dependencies: artifact.dependencies,
          template,
          assets,
        }),
      );
    }
  } catch (error) {
    // Solo el nombre: el mensaje podría citar contenido de una plantilla.
    problems.push(
      `No se pudo leer el ensamblado (${error instanceof Error ? error.name : 'Error'}).`,
    );
  }
  return problems.length > 0
    ? { problems, hash: undefined }
    : { problems, hash: sha256(parts.join('\n')) };
}

/** `undefined` si el hash revisado es exactamente el del ensamblado; si no, el mensaje de error. */
export function checkAssemblyHash(actual: string, reviewed: string): string | undefined {
  return actual === reviewed
    ? undefined
    : 'El ensamblado no coincide con el hash revisado: cambió el código o alguna variable desde el diff. Sintetiza y revisa el diff de nuevo.';
}
