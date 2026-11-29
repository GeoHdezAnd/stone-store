/**
 * Código fuente que construye CodeBuild: un zip de `git archive HEAD`, es decir, SOLO archivos
 * versionados y tal como están en el último commit (nunca `docs/`, `.env` ni temporales locales).
 * CDK lo sube como asset al bucket del bootstrap.
 *
 * Exige el árbol limpio: si no, lo desplegado no correspondería a ningún commit. Para sintetizar
 * durante el desarrollo existe `-c skipSiteSource=true`, que produce un proyecto NO desplegable.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** Contexto de CDK: `-c skipSiteSource=true` (solo para `synth`; NUNCA para desplegar). */
export const SKIP_SITE_SOURCE_CONTEXT = 'skipSiteSource';

/**
 * Marca que queda en el buildspec del proyecto sin código. `scripts/assembly-lib.ts` rechaza un
 * ensamblado que la contenga (hay prueba de paridad).
 */
export const SITE_SOURCE_PLACEHOLDER = 'CANTERAS_NO_DESPLEGABLE_SIN_CODIGO_DEL_SITIO';

/** Ejecuta git en la raíz del repositorio y devuelve la salida estándar. */
export type GitRunner = (args: string[]) => string;

export const gitIn =
  (repoRoot: string): GitRunner =>
  (args) =>
    execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

/** Rutas que no deben viajar al build aunque alguien las versionara por error. */
export function isForbiddenSourcePath(path: string): boolean {
  if (path.startsWith('docs/') || path.startsWith('.generated/')) return true;
  const name = basename(path);
  return name.startsWith('.env') && name !== '.env.example';
}

const realPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

export interface SiteSourceOptions {
  readonly repoRoot: string;
  readonly git?: GitRunner;
}

/**
 * Crea el zip en una carpeta temporal NUEVA (nada de ejecuciones anteriores puede colarse) y
 * devuelve su ruta. Lanza si no es la raíz de un repositorio, si el árbol no está limpio o si HEAD
 * versiona una ruta prohibida.
 */
export function createSiteSourceZip(options: SiteSourceOptions): string {
  const { repoRoot } = options;
  const git = options.git ?? gitIn(repoRoot);

  // Sin esto, git subiría al repositorio padre y empaquetaría otro proyecto.
  const toplevel = git(['rev-parse', '--show-toplevel']).trim();
  if (realPath(toplevel) !== realPath(repoRoot)) {
    throw new Error('La carpeta del proyecto no es la raíz del repositorio de git.');
  }

  // `--untracked-files=normal` explícito: `status.showUntrackedFiles=no` ocultaría archivos nuevos.
  const changes = git(['status', '--porcelain', '--untracked-files=normal'])
    .split('\n')
    .filter((line) => line.trim() !== '');
  if (changes.length > 0) {
    throw new Error(
      `El árbol de trabajo no está limpio (${changes.length} cambios). El build del sitio usa ` +
        '`git archive HEAD`: haz commit antes de sintetizar para desplegar. Solo para sintetizar ' +
        `durante el desarrollo: -c ${SKIP_SITE_SOURCE_CONTEXT}=true (NO sirve para desplegar).`,
    );
  }

  // `status` NO ve los cambios de un archivo marcado `assume-unchanged` o `skip-worktree`: se
  // sintetizaría desde el archivo modificado y el build usaría el de HEAD. `ls-files -v` marca los
  // primeros con minúscula y los segundos con `S`; solo se acepta `H`.
  // https://git-scm.com/docs/git-ls-files y https://git-scm.com/docs/git-update-index
  const flagged = git(['ls-files', '-v', '-z'])
    .split('\0')
    .filter((entry) => entry !== '' && !entry.startsWith('H '))
    .map((entry) => entry.slice(2));
  if (flagged.length > 0) {
    throw new Error(
      `Hay archivos marcados assume-unchanged o skip-worktree (o sin fusionar): ${flagged.join()}. ` +
        'Quita las marcas (git update-index --no-assume-unchanged --no-skip-worktree <archivo>).',
    );
  }

  const files = git(['ls-tree', '-r', '--full-tree', '--name-only', '-z', 'HEAD'])
    .split('\0')
    .filter((file) => file !== '');
  if (files.length === 0) throw new Error('HEAD está vacío: no hay código que empaquetar.');
  const forbidden = files.filter(isForbiddenSourcePath);
  if (forbidden.length > 0) {
    throw new Error(`El repositorio versiona rutas que no pueden ir al build: ${forbidden.join()}`);
  }

  const zip = join(mkdtempSync(join(tmpdir(), 'canteras-site-source-')), 'site-source.zip');
  try {
    git(['archive', '--format=zip', `--output=${zip}`, 'HEAD']);
  } catch (error) {
    rmSync(dirname(zip), { recursive: true, force: true });
    throw error;
  }
  return zip;
}
