import type { PublishTables } from './repository';
import { isValidProjectName } from './site-rebuild';

export interface PublishConfig {
  tables: PublishTables;
  bucket: string;
  /** Sin valor = no se invalida CloudFront (`NoopInvalidator`). */
  siteDistributionId: string | undefined;
  /**
   * Proyecto de CodeBuild que reconstruye el sitio. Sin valor (falta la variable, está mal formada
   * o es emulador) = `NoopRebuilder`.
   */
  siteRebuildProject: string | undefined;
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Falta la variable de entorno ${name}.`);
  }
  return value;
}

function loadSiteRebuildProject(env: Record<string, string | undefined>): string | undefined {
  // El emulador no tiene CodeBuild: aunque llegue la variable, no se dispara nada.
  if (env['AWS_ENDPOINT_URL']) return undefined;
  const name = env['SITE_REBUILD_PROJECT'];
  // Mal formado: no se dispara (la publicación sigue funcionando y avisa not_configured).
  return name !== undefined && isValidProjectName(name) ? name : undefined;
}

/** Lee las variables de entorno; si falta alguna obligatoria lanza un error claro. */
export function loadConfig(env: Record<string, string | undefined>): PublishConfig {
  const distribution = env['SITE_DISTRIBUTION_ID'];
  return {
    tables: {
      stones: required(env, 'STONES_TABLE'),
      projects: required(env, 'PROJECTS_TABLE'),
      finishes: required(env, 'FINISHES_TABLE'),
      services: required(env, 'SERVICES_TABLE'),
      settings: required(env, 'SETTINGS_TABLE'),
      publications: required(env, 'PUBLICATIONS_TABLE'),
      auditLog: required(env, 'AUDIT_TABLE'),
      auditScopeIndex: required(env, 'AUDIT_SCOPE_INDEX'),
    },
    bucket: required(env, 'PUBLISH_BUCKET'),
    siteDistributionId:
      distribution === undefined || distribution === '' ? undefined : distribution,
    siteRebuildProject: loadSiteRebuildProject(env),
  };
}
