import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  EXECUTION_POLICY_NAMES,
  PERMISSIONS_BOUNDARY_NAME,
  executionPolicies,
  permissionsBoundaryPolicy,
} from '../bootstrap-policies.js';
import { parseRenderArgs, renderBootstrapPolicies } from '../bootstrap-render.js';

const A = '123456789012';
const repoRoot = join(import.meta.dirname, '..', '..', '..');

describe('argumentos de bin/bootstrap-policies.ts', () => {
  it('lee --account, --out y --profile (por defecto canteras)', () => {
    expect(parseRenderArgs(['--account', A, '--out', '/tmp/x'])).toEqual({
      account: A,
      outDir: '/tmp/x',
      profile: 'canteras',
    });
    expect(parseRenderArgs(['--account', A, '--out', '/tmp/x', '--profile', 'otro'])).toMatchObject(
      { profile: 'otro' },
    );
  });

  it.each([
    [[]],
    [['--account', A]],
    [['--out', '/tmp/x']],
    [['--account', A, '--out']],
    [['--account', A, '--out', '/tmp/x', '--otra', 'y']],
    [['--account', A, '--out', '/tmp/x', '--profile', 'con espacio']],
  ])('rechaza %j', (argv) => {
    expect(() => parseRenderArgs(argv)).toThrow();
  });
});

describe('renderBootstrapPolicies', () => {
  const fresh = (): string => mkdtempSync(join(tmpdir(), 'canteras-politicas-'));

  it('escribe el límite y las políticas de ejecución tal como las genera el código', () => {
    const out = fresh();
    const result = renderBootstrapPolicies({
      account: A,
      outDir: out,
      profile: 'canteras',
      repoRoot,
    });
    const names = [PERMISSIONS_BOUNDARY_NAME, ...EXECUTION_POLICY_NAMES];
    expect(readdirSync(out).sort()).toEqual(names.map((n) => `${n}.json`).sort());
    expect(
      JSON.parse(readFileSync(join(out, `${PERMISSIONS_BOUNDARY_NAME}.json`), 'utf8')),
    ).toEqual(permissionsBoundaryPolicy({ account: A, region: 'us-east-2' }));
    for (const p of executionPolicies({ account: A, region: 'us-east-2' })) {
      expect(JSON.parse(readFileSync(join(out, `${p.name}.json`), 'utf8'))).toEqual(p.document);
    }
    // Comandos para el dueño: primero el límite, luego las de ejecución, y el bootstrap con TODAS.
    expect(result.commands[0]).toContain(`--policy-name ${PERMISSIONS_BOUNDARY_NAME}`);
    expect(result.commands.filter((c) => c.startsWith('aws iam create-policy'))).toHaveLength(
      names.length,
    );
    const bootstrap = result.commands.at(-1)!;
    expect(bootstrap).toContain(`npx cdk bootstrap aws://${A}/us-east-2 --profile canteras`);
    for (const n of EXECUTION_POLICY_NAMES) {
      expect(bootstrap).toContain(
        `--cloudformation-execution-policies arn:aws:iam::${A}:policy/${n}`,
      );
    }
    expect(bootstrap).not.toContain('AdministratorAccess');
    expect(bootstrap).not.toContain('permissions-boundary');
    for (const c of result.commands) expect(c).toContain('--profile canteras');
  });

  it('se niega a escribir dentro del repositorio (los archivos llevan el id de cuenta)', () => {
    expect(() =>
      renderBootstrapPolicies({
        account: A,
        outDir: join(repoRoot, 'infra'),
        profile: 'canteras',
        repoRoot,
      }),
    ).toThrow(/repositorio/);
  });

  it('exige un directorio existente y vacío', () => {
    expect(() =>
      renderBootstrapPolicies({
        account: A,
        outDir: join(fresh(), 'no-existe'),
        profile: 'canteras',
        repoRoot,
      }),
    ).toThrow();
    const used = fresh();
    writeFileSync(join(used, 'otro.json'), '{}');
    expect(() =>
      renderBootstrapPolicies({ account: A, outDir: used, profile: 'canteras', repoRoot }),
    ).toThrow(/vac/);
    const nested = fresh();
    mkdirSync(join(nested, 'sub'));
    expect(() =>
      renderBootstrapPolicies({ account: A, outDir: nested, profile: 'canteras', repoRoot }),
    ).toThrow(/vac/);
  });

  it('valida la cuenta antes de escribir nada', () => {
    const out = fresh();
    expect(() =>
      renderBootstrapPolicies({
        account: '000000000000',
        outDir: out,
        profile: 'canteras',
        repoRoot,
      }),
    ).toThrow();
    expect(readdirSync(out)).toEqual([]);
  });
});
