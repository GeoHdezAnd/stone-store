/**
 * Comprobaciones previas a un `cdk diff/deploy` MANUAL en AWS real. Nunca imprime valores.
 *
 * Uso: npx tsx scripts/preflight.ts <synth|live>
 *   synth  variables que cambian la plantilla (no llama a AWS).
 *   live   contra AWS (solo lectura), antes de ACTUALIZAR: los stacks existen y se pueden
 *          actualizar, las variables apuntan a las distribuciones reales y, en `prod`, `data` tiene
 *          su política de stack.
 * La lógica vive en preflight-lib.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  CloudFormationClient,
  DescribeStacksCommand,
  GetStackPolicyCommand,
} from '@aws-sdk/client-cloudformation';

import { checkLive, checkVariables, parsePreflightMode, type StackReader } from './preflight-lib';
import { resolveScriptRegion } from './region-lib';

const POLICY_FILE = resolve(
  import.meta.dirname,
  '..',
  'infra',
  'policies',
  'data-stack-policy.json',
);

function cloudFormationReader(): StackReader {
  const client = new CloudFormationClient({ region: resolveScriptRegion(process.env) });
  return {
    describe: async (stackName) => {
      try {
        const { Stacks } = await client.send(new DescribeStacksCommand({ StackName: stackName }));
        const stack = Stacks?.[0];
        if (stack === undefined) return undefined;
        return {
          status: stack.StackStatus ?? '',
          outputs: Object.fromEntries(
            (stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']),
          ),
        };
      } catch (error) {
        // CloudFormation responde ValidationError («… does not exist») si el stack no existe.
        if (error instanceof Error && error.message.includes('does not exist')) return undefined;
        throw error;
      }
    },
    stackPolicy: async (stackName) => {
      const out = await client.send(new GetStackPolicyCommand({ StackName: stackName }));
      return out.StackPolicyBody;
    },
  };
}

async function main(): Promise<void> {
  const mode = parsePreflightMode(process.argv.slice(2));
  const problems =
    mode === 'live'
      ? await checkLive(process.env, cloudFormationReader(), readFileSync(POLICY_FILE, 'utf8'))
      : checkVariables(process.env);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`ERROR: ${problem}`);
    process.exit(1);
  }
  console.log(`Preflight (${mode}): sin problemas.`);
}

main().catch((error: unknown) => {
  // Solo el mensaje de uso es nuestro; de lo demás se imprime únicamente el nombre.
  const message = error instanceof Error ? error.message : '';
  console.error(
    message.startsWith('Uso:')
      ? message
      : `ERROR: preflight interrumpido (${error instanceof Error ? error.name : 'Error'}).`,
  );
  process.exit(1);
});
