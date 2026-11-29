import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSiteSourceZip, isForbiddenSourcePath, type GitRunner } from '../site-source.js';

// Las pruebas NO ejecutan git: se inyecta un doble que responde y registra cada llamada. El
// comportamiento real de `git archive` se comprueba al sintetizar un árbol limpio.
const ROOT = '/repo-de-prueba';

function fakeGit(
  over: {
    toplevel?: string;
    status?: string;
    files?: string[];
    /** Líneas de `ls-files -v` (etiqueta, espacio y ruta). */
    index?: string[];
    failOn?: string;
  } = {},
) {
  const calls: string[][] = [];
  const git: GitRunner = (args) => {
    calls.push(args);
    const verb = args[0] as string;
    if (verb === over.failOn) throw new Error(`git ${verb} falló`);
    if (verb === 'rev-parse') return `${over.toplevel ?? ROOT}\n`;
    if (verb === 'status') return over.status ?? '';
    if (verb === 'ls-files') {
      return (over.index ?? ['H package.json']).map((line) => `${line}\0`).join('');
    }
    if (verb === 'ls-tree') {
      return (over.files ?? ['package.json', 'apps/web/.env.example'])
        .map((f) => `${f}\0`)
        .join('');
    }
    return '';
  };
  return { git, calls };
}

const outDirs: string[] = [];
const create = (git: GitRunner) => {
  const zip = createSiteSourceZip({ repoRoot: ROOT, git });
  outDirs.push(join(zip, '..'));
  return zip;
};

afterEach(() => {
  for (const dir of outDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('createSiteSourceZip', () => {
  it('empaqueta SOLO lo versionado en HEAD con `git archive`', () => {
    const { git, calls } = fakeGit();
    const zip = create(git);
    expect(calls.at(-1)).toEqual(['archive', '--format=zip', `--output=${zip}`, 'HEAD']);
    expect(zip.endsWith('site-source.zip')).toBe(true);
  });

  it('cada llamada escribe en una carpeta temporal NUEVA y vacía (nada sobra de antes)', () => {
    const first = create(fakeGit().git);
    const second = create(fakeGit().git);
    expect(first).not.toBe(second);
    for (const zip of [first, second]) {
      expect(zip.startsWith(join(tmpdir(), 'canteras-site-source-'))).toBe(true);
    }
    const own = mkdtempSync(join(tmpdir(), 'canteras-prueba-'));
    outDirs.push(own);
    expect(first.startsWith(own)).toBe(false);
  });

  it('pide los archivos sin seguimiento aunque la configuración de git los oculte', () => {
    const { git, calls } = fakeGit();
    create(git);
    expect(calls).toContainEqual(['status', '--porcelain', '--untracked-files=normal']);
  });

  it.each([' M infra/bin/app.ts\n', '?? nuevo.ts\n', 'A  x\n D y\n'])(
    'con el árbol sucio (%j) falla y no empaqueta',
    (status) => {
      const { git, calls } = fakeGit({ status });
      expect(() => create(git)).toThrow(/no está limpio[\s\S]*skipSiteSource/);
      expect(calls.map((c) => c[0])).not.toContain('archive');
    },
  );

  it('revisa las marcas del índice de TODOS los archivos', () => {
    const { git, calls } = fakeGit();
    create(git);
    expect(calls).toContainEqual(['ls-files', '-v', '-z']);
  });

  // Con estas marcas `git status` sale vacío aunque el archivo haya cambiado: la infraestructura se
  // sintetizaría desde el archivo modificado y el build usaría el de HEAD.
  // https://git-scm.com/docs/git-ls-files (opción -v) y https://git-scm.com/docs/git-update-index
  it.each([
    ['assume-unchanged', 'h infra/lib/api-stack.ts'],
    ['skip-worktree', 'S infra/lib/api-stack.ts'],
    ['ambas', 's infra/lib/api-stack.ts'],
    ['una etiqueta distinta de H', 'M infra/lib/api-stack.ts'],
  ])('falla con un archivo marcado como %s aunque status salga vacío', (_case, line) => {
    const { git, calls } = fakeGit({ status: '', index: ['H package.json', line] });
    expect(() => create(git)).toThrow(/assume-unchanged[\s\S]*infra\/lib\/api-stack\.ts/);
    expect(calls.map((c) => c[0])).not.toContain('archive');
  });

  it('si la carpeta no es la raíz del repositorio (p. ej. una copia dentro de otro), falla', () => {
    const { git, calls } = fakeGit({ toplevel: '/otro-repo' });
    expect(() => create(git)).toThrow(/raíz del repositorio/);
    expect(calls.map((c) => c[0])).toEqual(['rev-parse']);
  });

  it.each(['rev-parse', 'status', 'ls-files', 'ls-tree', 'archive'])(
    'si `git %s` falla, falla',
    (failOn) => {
      expect(() => create(fakeGit({ failOn }).git)).toThrow();
    },
  );

  it.each(['docs/siguiente-sesion.md', '.env', 'apps/web/.env.production', '.generated/x.sh'])(
    'si HEAD versiona %s, falla y no empaqueta',
    (file) => {
      const { git, calls } = fakeGit({ files: ['package.json', file] });
      expect(() => create(git)).toThrow(file);
      expect(calls.map((c) => c[0])).not.toContain('archive');
    },
  );

  it('si `git archive` falla no deja la carpeta temporal', () => {
    const { git, calls } = fakeGit({ failOn: 'archive' });
    expect(() => create(git)).toThrow();
    const output = calls
      .at(-1)!
      .find((a) => a.startsWith('--output='))!
      .slice('--output='.length);
    expect(existsSync(dirname(output))).toBe(false);
  });

  it('si HEAD no tiene archivos, falla', () => {
    expect(() => create(fakeGit({ files: [] }).git)).toThrow(/vacío|sin archivos/);
  });
});

describe('isForbiddenSourcePath', () => {
  it.each(['docs/a.md', '.env', '.env.local', 'a/b/.env', 'a/.envrc', '.generated/a'])(
    'prohíbe %s',
    (path) => {
      expect(isForbiddenSourcePath(path)).toBe(true);
    },
  );

  it.each(['apps/web/.env.example', 'README.md', 'apps/web/src/env.d.ts', 'content/docs.json'])(
    'permite %s',
    (path) => {
      expect(isForbiddenSourcePath(path)).toBe(false);
    },
  );
});
