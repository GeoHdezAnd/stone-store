import {
  AccountLimitExceededException,
  CodeBuildClient,
  InvalidInputException,
  ResourceNotFoundException,
  StartBuildCommand,
} from '@aws-sdk/client-codebuild';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CODEBUILD_CLIENT_CONFIG,
  CodeBuildRebuilder,
  isValidProjectName,
  NoopRebuilder,
  REBUILD_FAILURE_REASONS,
  REBUILD_TIMEOUT_MS,
  type SiteRebuilder,
  type StartBuildClient,
} from '../site-rebuild';

const CENTINELA = 'MENSAJE_CRUDO_CENTINELA_arn:aws:iam::123456789012:role/secreto';
const INPUT = { version: 'v0007', requestId: 'req-123' };
const PROJECT = 'canteras-site-build-dev';

function build(over: { send?: StartBuildClient['send']; timeoutMs?: number } = {}) {
  const calls: { command: StartBuildCommand; signal: AbortSignal }[] = [];
  const inner: StartBuildClient['send'] = over.send ?? (async () => ({}));
  const client: StartBuildClient = {
    send: async (command, options) => {
      calls.push({ command, signal: options.abortSignal });
      return inner(command, options);
    },
  };
  const rebuilder = new CodeBuildRebuilder({
    client,
    projectName: PROJECT,
    ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }),
  });
  return { rebuilder, calls };
}

const failing = (error: unknown) =>
  build({
    send: async () => {
      throw error;
    },
  }).rebuilder.request(INPUT);

const named = (name: string): Error => Object.assign(new Error(CENTINELA), { name });
const sdk = { message: CENTINELA, $metadata: {} };

afterEach(() => {
  vi.useRealTimers();
});

describe('NoopRebuilder', () => {
  it('responde not_configured sin hacer nada', async () => {
    const noop: SiteRebuilder = new NoopRebuilder();
    expect(await noop.request(INPUT)).toEqual({ status: 'not_configured' });
  });
});

describe('CodeBuildRebuilder: la petición', () => {
  it('llama StartBuild SOLO con projectName e idempotencyToken (sin ningún override)', async () => {
    const { rebuilder, calls } = build();
    expect(await rebuilder.request(INPUT)).toEqual({ status: 'requested' });
    expect(calls).toHaveLength(1);
    const { command } = calls[0]!;
    expect(command).toBeInstanceOf(StartBuildCommand);
    expect(command.input).toStrictEqual({ projectName: PROJECT, idempotencyToken: 'req-123' });
  });

  it('pasa una señal de cancelación al cliente', async () => {
    const { rebuilder, calls } = build();
    await rebuilder.request(INPUT);
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.signal.aborted).toBe(false);
  });

  it('el cliente real no reintenta y tiene plazos de conexión y de petición bajo el total', async () => {
    expect(CODEBUILD_CLIENT_CONFIG.maxAttempts).toBe(1);
    const { connectionTimeout, requestTimeout } = CODEBUILD_CLIENT_CONFIG.requestHandler;
    expect(connectionTimeout + requestTimeout).toBeLessThanOrEqual(REBUILD_TIMEOUT_MS);
    const client = new CodeBuildClient({ ...CODEBUILD_CLIENT_CONFIG, region: 'us-east-2' });
    expect(await client.config.maxAttempts()).toBe(1);
  });

  it('el plazo total es de 3 s', () => {
    expect(REBUILD_TIMEOUT_MS).toBe(3000);
  });
});

describe('CodeBuildRebuilder: fallos (best-effort, lista cerrada de motivos)', () => {
  it.each([
    ['AccountLimitExceededException', new AccountLimitExceededException(sdk), 'busy'],
    ['ResourceNotFoundException', new ResourceNotFoundException(sdk), 'project_not_found'],
    ['InvalidInputException', new InvalidInputException(sdk), 'invalid_request'],
    ['AccessDeniedException', named('AccessDeniedException'), 'access_denied'],
    ['ThrottlingException', named('ThrottlingException'), 'throttled'],
    ['TimeoutError (plazo del cliente)', named('TimeoutError'), 'timeout'],
    ['AbortError', named('AbortError'), 'timeout'],
    ['cualquier otro error', named(CENTINELA), 'unknown'],
    ['un valor que no es Error', CENTINELA, 'unknown'],
    ['un nombre heredado de Object', named('toString'), 'unknown'],
  ])('%s -> %s, sin el mensaje crudo', async (_n, error, reason) => {
    const out = await failing(error);
    expect(out).toStrictEqual({ status: 'failed', reason });
    expect(JSON.stringify(out)).not.toContain('CENTINELA');
  });

  it('todos los motivos posibles están en la lista cerrada', () => {
    expect([...REBUILD_FAILURE_REASONS].sort()).toEqual(
      [
        'access_denied',
        'busy',
        'invalid_request',
        'project_not_found',
        'throttled',
        'timeout',
        'unknown',
      ].sort(),
    );
  });

  it('un SDK que nunca responde: timeout al cumplirse el plazo y se cancela la señal', async () => {
    const { rebuilder, calls } = build({
      send: () => new Promise(() => undefined),
      timeoutMs: 20,
    });
    expect(await rebuilder.request(INPUT)).toEqual({ status: 'failed', reason: 'timeout' });
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  it('usa el plazo de 3 s por defecto', async () => {
    vi.useFakeTimers();
    const { rebuilder } = build({ send: () => new Promise(() => undefined) });
    let done = false;
    const pending = rebuilder.request(INPUT).then((o) => {
      done = true;
      return o;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ status: 'failed', reason: 'timeout' });
  });

  it('un rechazo tardío (después del plazo) queda atendido', async () => {
    let reject: (e: Error) => void = () => undefined;
    const { rebuilder } = build({
      send: () =>
        new Promise((_r, r) => {
          reject = r;
        }),
      timeoutMs: 10,
    });
    expect(await rebuilder.request(INPUT)).toEqual({ status: 'failed', reason: 'timeout' });
    reject(new Error('tarde'));
    await new Promise((r) => setTimeout(r, 5));
  });
});

describe('nombre del proyecto', () => {
  it.each(['canteras-site-build-dev', 'ab', 'A_b-1', `a${'b'.repeat(149)}`])(
    'acepta %s',
    (name) => {
      expect(isValidProjectName(name)).toBe(true);
    },
  );

  it.each([
    '',
    'a',
    '-abc',
    '_abc',
    'a b',
    'a/b',
    'a*',
    'a.b',
    'abc\n',
    'arn:aws:codebuild:us-east-2:123456789012:project/x',
    `a${'b'.repeat(150)}`,
  ])('rechaza %j', (name) => {
    expect(isValidProjectName(name)).toBe(false);
  });

  it('el constructor rechaza un nombre no válido', () => {
    expect(
      () => new CodeBuildRebuilder({ client: { send: async () => ({}) }, projectName: 'a/b' }),
    ).toThrow(/no válido/);
  });
});
