/**
 * Región de los scripts. Debe resolver LO MISMO que el CLI de CDK (y el AWS CLI): variables de
 * entorno y, si no hay, la `region` del perfil. Si cada uno usara otra regla, `cdk` podría
 * desplegar en una región y un script leer o escribir en otra.
 * Precedencia del CLI de CDK 2.1148.0 (`SdkProvider`, métodos `region` y `getRegionFromIni`):
 * AWS_REGION > AMAZON_REGION > AWS_DEFAULT_REGION > AMAZON_DEFAULT_REGION > perfil en
 * `credentials` > perfil en `config` > `default` en `credentials` > `default` en `config`.
 * (No cubre la opción `--profile` del CLI: usa `AWS_PROFILE`.)
 *
 * Diferencia deliberada: sin ninguna de esas fuentes, el CLI de CDK usa us-east-1; aquí el valor
 * por defecto es el del proyecto. `infra/lib/config.ts` rechaza en AWS real (con credenciales)
 * cualquier región distinta de us-east-2: exporta `AWS_REGION`.
 *
 * AWS real vive en `us-east-2` (la región del proyecto de la cuenta) y Floci se queda en `us-east-1`
 * (la guía local no cambia). Repite las constantes de `infra/lib/config.ts` porque `scripts` no
 * importa código de runtime de infra; una prueba verifica que coincidan.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const REAL_AWS_REGION = 'us-east-2';
export const EMULATOR_REGION = 'us-east-1';

/** Contenido del archivo, o `undefined` si no existe o no se puede leer. */
export type ProfileReader = (path: string) => string | undefined;

const readIfPossible: ProfileReader = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** `region` por sección de un archivo INI de AWS. Las líneas indentadas (subsecciones) se ignoran. */
function regionsBySection(content: string, isConfigFile: boolean): Map<string, string> {
  const regions = new Map<string, string>();
  let profile: string | undefined;
  for (const line of content.split(/\r?\n/)) {
    const section = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (section) {
      const name = section[1] as string;
      // En `config` los perfiles son `[profile x]` (y `[default]`); en `credentials`, `[x]`.
      profile =
        !isConfigFile || name === 'default' ? name : /^profile\s+(.+)$/.exec(name)?.[1]?.trim();
      continue;
    }
    const value = /^region\s*=\s*(.*)$/
      .exec(line)?.[1]
      ?.split(/\s+[#;]/)[0]
      ?.trim();
    if (profile !== undefined && value) regions.set(profile, value);
  }
  return regions;
}

function profileRegion(env: NodeJS.ProcessEnv, read: ProfileReader): string | undefined {
  const home = env['HOME'] || env['USERPROFILE'];
  const load = (override: string | undefined, name: string, isConfigFile: boolean) => {
    const path = override || (home ? join(home, '.aws', name) : undefined);
    const content = path === undefined ? undefined : read(path);
    return regionsBySection(content ?? '', isConfigFile);
  };
  const credentials = load(env['AWS_SHARED_CREDENTIALS_FILE'], 'credentials', false);
  const config = load(env['AWS_CONFIG_FILE'], 'config', true);
  const profile = env['AWS_PROFILE'] || env['AWS_DEFAULT_PROFILE'] || 'default';
  return (
    credentials.get(profile) ??
    config.get(profile) ??
    credentials.get('default') ??
    config.get('default')
  );
}

export function resolveScriptRegion(
  env: NodeJS.ProcessEnv,
  read: ProfileReader = readIfPossible,
): string {
  return (
    env['AWS_REGION'] ||
    env['AMAZON_REGION'] ||
    env['AWS_DEFAULT_REGION'] ||
    env['AMAZON_DEFAULT_REGION'] ||
    profileRegion(env, read) ||
    (env['AWS_ENDPOINT_URL'] ? EMULATOR_REGION : REAL_AWS_REGION)
  );
}
