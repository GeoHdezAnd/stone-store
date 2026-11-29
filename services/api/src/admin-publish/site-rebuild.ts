// Pide a AWS CodeBuild que reconstruya el sitio público tras publicar o revertir el catálogo.
// API: StartBuild (https://docs.aws.amazon.com/codebuild/latest/APIReference/API_StartBuild.html).
//
// StartBuild lleva SOLO `projectName` e `idempotencyToken`, sin ningún override: el buildspec, la
// imagen, el origen y las variables viven en el proyecto (infra). El build lee por su cuenta la
// versión vigente del catálogo, así que la Lambda no tiene que mandarle nada.
//
// BEST-EFFORT: `request` nunca lanza. El resultado de fallo lleva un `reason` de una lista cerrada;
// jamás el mensaje crudo de un error (puede traer ARN, cuenta u otros detalles internos).
import { StartBuildCommand } from '@aws-sdk/client-codebuild';

export const REBUILD_FAILURE_REASONS = [
  'busy',
  'access_denied',
  'project_not_found',
  'invalid_request',
  'throttled',
  'timeout',
  'unknown',
] as const;

export type RebuildFailureReason = (typeof REBUILD_FAILURE_REASONS)[number];

export type RebuildOutcome =
  | { status: 'requested' }
  | { status: 'not_configured' }
  | { status: 'failed'; reason: RebuildFailureReason };

export interface SiteRebuilder {
  request(input: { version: string; requestId: string }): Promise<RebuildOutcome>;
}

/** Sin configuración (o con emulador): no hace nada y lo informa. */
export class NoopRebuilder implements SiteRebuilder {
  async request(): Promise<RebuildOutcome> {
    return { status: 'not_configured' };
  }
}

/** Lo mínimo que se usa de `CodeBuildClient` (se inyecta para probar sin red). */
export interface StartBuildClient {
  send(command: StartBuildCommand, options: { abortSignal: AbortSignal }): Promise<unknown>;
}

/** Plazo TOTAL del pedido de reconstrucción. */
export const REBUILD_TIMEOUT_MS = 3000;

/** 1 intento × (1 s de conexión + 2 s de petición): mismo patrón que `CLOUDFRONT_CLIENT_CONFIG`. */
export const CODEBUILD_CLIENT_CONFIG = {
  maxAttempts: 1,
  requestHandler: { requestTimeout: 2000, connectionTimeout: 1000 },
} as const;

/** Patrón del nombre de un proyecto (API CreateProject, campo `name`: de 2 a 150 caracteres). */
const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,149}$/;

export const isValidProjectName = (value: string): boolean => PROJECT_NAME_PATTERN.test(value);

/**
 * Nombre del error del SDK -> motivo. `busy` sale de `AccountLimitExceededException`, el único error
 * de límite que documenta StartBuild. La documentación solo dice que, al llegar a
 * `concurrentBuildLimit`, los builds nuevos «se rechazan y no se ejecutan»; NO nombra la excepción,
 * así que esta correspondencia se confirma en el smoke test de AWS real. Esa misma excepción cubre
 * también los límites de la CUENTA (p. ej. una cuota en cero).
 */
const REASON_BY_ERROR = new Map<string, RebuildFailureReason>([
  ['AccountLimitExceededException', 'busy'],
  ['AccessDeniedException', 'access_denied'],
  ['ResourceNotFoundException', 'project_not_found'],
  ['InvalidInputException', 'invalid_request'],
  ['ThrottlingException', 'throttled'],
  ['TimeoutError', 'timeout'],
  ['AbortError', 'timeout'],
]);

function reasonOf(error: unknown): RebuildFailureReason {
  return (error instanceof Error ? REASON_BY_ERROR.get(error.name) : undefined) ?? 'unknown';
}

export interface CodeBuildRebuilderDeps {
  client: StartBuildClient;
  /** Nombre del proyecto de CodeBuild que construye y publica el sitio. */
  projectName: string;
  timeoutMs?: number;
}

export class CodeBuildRebuilder implements SiteRebuilder {
  constructor(private readonly deps: CodeBuildRebuilderDeps) {
    if (!isValidProjectName(deps.projectName)) {
      throw new Error('Nombre de proyecto de reconstrucción no válido.');
    }
  }

  async request(input: { version: string; requestId: string }): Promise<RebuildOutcome> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<RebuildOutcome>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ status: 'failed', reason: 'timeout' });
      }, this.deps.timeoutMs ?? REBUILD_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.start(input.requestId, controller.signal), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** No lanza nunca: cada rama devuelve un resultado. */
  private async start(requestId: string, abortSignal: AbortSignal): Promise<RebuildOutcome> {
    try {
      await this.deps.client.send(
        new StartBuildCommand({
          projectName: this.deps.projectName,
          idempotencyToken: requestId,
        }),
        { abortSignal },
      );
      return { status: 'requested' };
    } catch (error) {
      return { status: 'failed', reason: reasonOf(error) };
    }
  }
}
