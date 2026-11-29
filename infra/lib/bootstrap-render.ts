import { existsSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import {
  PERMISSIONS_BOUNDARY_NAME,
  assertPolicyTarget,
  executionPolicies,
  permissionsBoundaryPolicy,
  policyArn,
} from './bootstrap-policies.js';
import { REAL_AWS_REGION } from './config.js';

/**
 * Genera los JSON de las políticas del bootstrap para UNA cuenta, fuera del repositorio (llevan el id
 * de cuenta y no se versionan), y los comandos que corre el dueño. No llama a AWS.
 */

export interface RenderArgs {
  account: string;
  outDir: string;
  profile: string;
}

export function parseRenderArgs(argv: readonly string[]): RenderArgs {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || !['--account', '--out', '--profile'].includes(flag)) {
      throw new Error(`Argumento desconocido: ${String(flag)}`);
    }
    if (value === undefined || value.startsWith('--')) throw new Error(`Falta el valor de ${flag}`);
    values[flag.slice(2)] = value;
  }
  const { account, out, profile = 'canteras' } = values;
  if (account === undefined || out === undefined) {
    throw new Error(
      'Uso: --account <12 dígitos> --out <directorio vacío fuera del repo> [--profile <perfil>]',
    );
  }
  if (!/^[A-Za-z0-9_-]+$/.test(profile)) throw new Error(`Perfil inválido: "${profile}"`);
  return { account, outDir: out, profile };
}

export interface RenderResult {
  files: string[];
  commands: string[];
}

export function renderBootstrapPolicies(opts: RenderArgs & { repoRoot: string }): RenderResult {
  const target = { account: opts.account, region: REAL_AWS_REGION };
  assertPolicyTarget(target);

  const out = resolve(opts.outDir);
  if (!existsSync(out) || !statSync(out).isDirectory()) {
    throw new Error(`El directorio ${out} no existe (créalo con: mktemp -d).`);
  }
  const rel = relative(realpathSync(opts.repoRoot), realpathSync(out));
  if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))) {
    throw new Error(
      'El directorio de salida está dentro del repositorio: usa uno temporal (mktemp -d).',
    );
  }
  if (readdirSync(out).length > 0) throw new Error(`El directorio ${out} no está vacío.`);

  // Descripciones solo en ASCII: IAM no documenta qué caracteres admite y no se pueden cambiar
  // después (https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreatePolicy.html).
  const policies = [
    {
      name: PERMISSIONS_BOUNDARY_NAME,
      description: 'Permissions boundary de los roles de Canteras Naturales',
      document: permissionsBoundaryPolicy(target),
    },
    ...executionPolicies(target).map((p) => ({
      ...p,
      description:
        'Permisos del rol de CloudFormation del bootstrap de CDK para Canteras Naturales',
    })),
  ];

  const files: string[] = [];
  const commands: string[] = [];
  for (const p of policies) {
    const file = join(out, `${p.name}.json`);
    writeFileSync(file, `${JSON.stringify(p.document, null, 2)}\n`, { flag: 'wx' });
    files.push(file);
    commands.push(
      `aws iam create-policy --profile ${opts.profile} --policy-name ${p.name} ` +
        `--description "${p.description}" --policy-document file://${file}`,
    );
  }
  const execArns = policies
    .filter((p) => p.name !== PERMISSIONS_BOUNDARY_NAME)
    .map((p) => `--cloudformation-execution-policies ${policyArn(opts.account, p.name)}`);
  commands.push(
    `npx cdk bootstrap aws://${opts.account}/${REAL_AWS_REGION} --profile ${opts.profile} ${execArns.join(' ')}`,
  );
  return { files, commands };
}
