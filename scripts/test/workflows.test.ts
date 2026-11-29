import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Invariantes de seguridad de los workflows (el repositorio es PÚBLICO). GitHub Actions solo
// verifica el código: los despliegues son manuales y el sitio lo reconstruye CodeBuild. Se
// comprueban sobre el texto, sin los comentarios; `actionlint` valida aparte la sintaxis.
const DIR = resolve(import.meta.dirname, '..', '..', '.github', 'workflows');
const read = (name: string): string =>
  readFileSync(resolve(DIR, name), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

const ci = read('ci.yml');

describe('workflows de GitHub', () => {
  it('solo existe ci.yml', () => {
    expect(readdirSync(DIR)).toEqual(['ci.yml']);
  });

  it('las actions de terceros van fijadas por SHA de commit', () => {
    const uses = [...ci.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/@[0-9a-f]{40}$/);
  });

  it('sin AWS, sin OIDC, sin secretos y sin despliegues', () => {
    expect(ci).not.toMatch(/id-token|secrets\.|vars\.|configure-aws-credentials|environment:/);
    expect(ci).not.toMatch(/cdk (deploy|diff)|sync-site|AWS_/);
    expect(ci).toMatch(/\npermissions:\n {2}contents: read\n/);
    expect(ci).not.toMatch(/contents: write|pull_request_target/);
  });

  it('construye el dashboard y el sitio', () => {
    expect(ci).toContain('npm run build -w @canteras/admin');
    expect(ci).toContain('npm run build -w @canteras/web');
  });

  it('sintetiza sin empaquetar sharp ni el código del sitio', () => {
    expect(ci).toContain('npx cdk synth --quiet -c skipSharpCheck=true -c skipSiteSource=true');
  });
});
