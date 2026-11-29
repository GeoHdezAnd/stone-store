import { join } from 'node:path';

import { parseRenderArgs, renderBootstrapPolicies } from '../lib/bootstrap-render.js';

// Genera las políticas del bootstrap de AWS real (límite de permisos y política de ejecución) para
// una cuenta, en un directorio temporal, e imprime los comandos que corre el dueño. No llama a AWS.
//
// Uso (desde la raíz):
//   npx tsx infra/bin/bootstrap-policies.ts --account <12 dígitos> --out "$(mktemp -d)" [--profile canteras]
// Guía: docs/plan-aws-real.md, sección 3, fase 1.

try {
  const args = parseRenderArgs(process.argv.slice(2));
  const { files, commands } = renderBootstrapPolicies({
    ...args,
    repoRoot: join(import.meta.dirname, '..', '..'),
  });
  console.log(
    `Políticas escritas (no las subas al repositorio):\n${files.map((f) => `  ${f}`).join('\n')}`,
  );
  console.log(
    '\nComandos (revísalos antes de correrlos; el bootstrap va desde la raíz del repo):\n',
  );
  console.log(commands.join('\n\n'));
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
