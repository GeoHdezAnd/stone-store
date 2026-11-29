// Evaluador mínimo de políticas IAM para las pruebas (no es el de AWS). Implementa solo lo que usan
// las políticas de `bootstrap-policies.ts`, con la lógica documentada en
// https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html:
// un `Deny` explícito gana; si no, hace falta un `Allow`; si no, se niega implícitamente.
// Operadores: StringEquals, StringNotEquals, StringLike, StringNotLike, ArnLike, ArnNotLike y Null
// (https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html).
// Un operador negado con la clave ausente en la petición se cumple; uno positivo, no.
// Cualquier otro operador LANZA, para que una política nueva no se evalúe a medias.

export type Values = string | string[];

export interface EvalStatement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action?: Values;
  NotAction?: Values;
  Resource?: Values;
  NotResource?: Values;
  Condition?: Record<string, Record<string, Values | boolean>>;
}

export interface EvalPolicy {
  Statement: EvalStatement[];
}

export interface EvalRequest {
  action: string;
  resource: string;
  context?: Record<string, string>;
}

export type Decision = 'allow' | 'explicitDeny' | 'implicitDeny';

const list = (v: Values | undefined): string[] => (v === undefined ? [] : [v].flat());

/** Comodines de IAM: `*` (cualquier secuencia) y `?` (un carácter). */
export function globToRegExp(pattern: string, caseInsensitive = false): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^${escaped.replace(/\*/g, '.*').replace(/\?/g, '[^*]')}$`,
    caseInsensitive ? 'i' : '',
  );
}

// Las acciones no distinguen mayúsculas; los ARN sí.
export const actionMatches = (pattern: string, action: string): boolean =>
  globToRegExp(pattern, true).test(action);
const resourceMatches = (pattern: string, resource: string): boolean =>
  globToRegExp(pattern).test(resource);

function conditionHolds(
  op: string,
  key: string,
  expected: Values | boolean,
  ctx: Record<string, string>,
): boolean {
  const actual = ctx[key];
  if (op === 'Null') {
    const wantsNull = expected === true || expected === 'true';
    return wantsNull ? actual === undefined : actual !== undefined;
  }
  const values = list(expected as Values);
  const like = (v: string): boolean => values.some((p) => globToRegExp(p).test(v));
  switch (op) {
    case 'StringEquals':
      return actual !== undefined && values.includes(actual);
    case 'StringNotEquals':
      return actual === undefined || !values.includes(actual);
    case 'StringLike':
    case 'ArnLike':
      return actual !== undefined && like(actual);
    case 'StringNotLike':
    case 'ArnNotLike':
      return actual === undefined || !like(actual);
    default:
      throw new Error(`Operador de condición no soportado por el evaluador de pruebas: ${op}`);
  }
}

function statementApplies(s: EvalStatement, req: EvalRequest): boolean {
  const ctx = req.context ?? {};
  const actionOk =
    s.Action !== undefined
      ? list(s.Action).some((p) => actionMatches(p, req.action))
      : !list(s.NotAction).some((p) => actionMatches(p, req.action));
  if (!actionOk) return false;
  const resourceOk =
    s.Resource !== undefined
      ? list(s.Resource).some((p) => resourceMatches(p, req.resource))
      : !list(s.NotResource).some((p) => resourceMatches(p, req.resource));
  if (!resourceOk) return false;
  for (const [op, keys] of Object.entries(s.Condition ?? {})) {
    for (const [key, expected] of Object.entries(keys)) {
      if (!conditionHolds(op, key, expected, ctx)) return false;
    }
  }
  return true;
}

export function evaluate(policies: EvalPolicy[], req: EvalRequest): Decision {
  const statements = policies.flatMap((p) => p.Statement);
  if (statements.some((s) => s.Effect === 'Deny' && statementApplies(s, req)))
    return 'explicitDeny';
  if (statements.some((s) => s.Effect === 'Allow' && statementApplies(s, req))) return 'allow';
  return 'implicitDeny';
}

/**
 * `true` si algún `Allow` cubre TODAS las acciones del patrón `action` (que puede llevar `*`), sin
 * mirar recursos ni condiciones. Sirve para comprobar que un permiso con comodín de un rol de CDK
 * (p. ej. `s3:GetBucket*`) cabe entero en el límite: el patrón del límite debe ser igual o un prefijo
 * con `*`.
 */
export function allowCoversActionPattern(policy: EvalPolicy, action: string): boolean {
  const covers = (p: string): boolean => {
    if (!action.includes('*')) return actionMatches(p, action);
    if (p.toLowerCase() === action.toLowerCase()) return true;
    return p.endsWith('*') && action.toLowerCase().startsWith(p.slice(0, -1).toLowerCase());
  };
  return policy.Statement.some((s) => s.Effect === 'Allow' && list(s.Action).some(covers));
}
