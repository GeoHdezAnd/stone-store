/**
 * Valida el ensamblado de CDK antes de un despliegue manual e imprime SOLO su hash.
 *
 * Uso (desde la raíz): npx tsx scripts/assembly.ts infra/cdk.out
 * Variables: APP_ENV, AWS_ACCOUNT_ID, AWS_REGION. Si EXPECTED_ASSEMBLY_HASH está definida (aunque
 * sea vacía), además exige que coincida (hash visto en el diff). La lógica vive en assembly-lib.ts.
 */
import { checkAssemblyHash, inspectAssembly } from './assembly-lib';
import { resolveScriptRegion } from './region-lib';

function fail(messages: readonly string[]): never {
  for (const message of messages) console.error(`ERROR: ${message}`);
  process.exit(1);
}

const [dir, ...rest] = process.argv.slice(2);
if (dir === undefined || rest.length > 0) {
  fail(['Uso: npx tsx scripts/assembly.ts <carpeta cdk.out>']);
}

const { problems, hash } = inspectAssembly(dir, {
  appEnv: process.env['APP_ENV'] ?? 'dev',
  account: process.env['AWS_ACCOUNT_ID'] ?? '',
  region: resolveScriptRegion(process.env),
});
if (hash === undefined) fail(problems);

const reviewed = process.env['EXPECTED_ASSEMBLY_HASH'];
if (reviewed !== undefined) {
  const problem = checkAssemblyHash(hash, reviewed);
  if (problem !== undefined) fail([problem]);
}
console.log(hash);
