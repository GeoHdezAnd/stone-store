import { App, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it, vi } from 'vitest';

import { PERMISSIONS_BOUNDARY_NAME, ROLE_PATH } from '../bootstrap-policies.js';
import type { DeployEnv } from '../config.js';
import { applyRoleGuards } from '../role-guards.js';
import { allResources, synthApp } from './synth-helpers.js';

vi.setConfig({ testTimeout: 60_000 });

const real: DeployEnv = {
  name: 'dev',
  account: '123456789012',
  region: 'us-east-2',
  emulated: false,
};
const emulated: DeployEnv = {
  name: 'dev',
  account: '000000000000',
  region: 'us-east-1',
  emulated: true,
};

// Un stack mínimo con un rol de `iam.Role` y otro de un proveedor de recurso personalizado de CDK
// (`autoDeleteObjects`, que crea un `CfnResource` de tipo AWS::IAM::Role sin pasar por `iam.Role`).
function sample(deploy: DeployEnv, guard: boolean): Record<string, unknown> {
  const app = new App();
  const stack = new Stack(app, 'canteras-prueba-dev', {
    env: { account: deploy.account!, region: deploy.region },
  });
  new iam.Role(stack, 'Rol', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
  new s3.Bucket(stack, 'Cubeta', { autoDeleteObjects: true, removalPolicy: RemovalPolicy.DESTROY });
  if (guard) applyRoleGuards(app, deploy);
  return Template.fromStack(stack).toJSON() as Record<string, unknown>;
}

describe('guardas de roles (límite de permisos y ruta)', () => {
  it('en AWS real ponen el límite y la ruta a TODOS los roles, incluidos los de proveedores de CDK', () => {
    const t = Template.fromJSON(sample(real, true));
    const roles = t.findResources('AWS::IAM::Role');
    expect(Object.keys(roles).length).toBe(2);
    for (const r of Object.values(roles)) {
      expect(r.Properties.Path).toBe(ROLE_PATH);
      expect(JSON.stringify(r.Properties.PermissionsBoundary)).toContain(
        `:policy/${PERMISSIONS_BOUNDARY_NAME}`,
      );
    }
  });

  it('con el emulador no cambian nada (la plantilla es idéntica a la de sin guardas)', () => {
    expect(sample(emulated, true)).toEqual(sample(emulated, false));
  });

  it('la app completa para Floci no lleva límite ni ruta en ningún rol', async () => {
    const s = await synthApp('emulated');
    const roles = allResources(s).filter((x) => x.resource.Type === 'AWS::IAM::Role');
    expect(roles.length).toBeGreaterThan(5);
    for (const { stack, id, resource } of roles) {
      expect(resource.Properties?.['PermissionsBoundary'], `${stack}/${id}`).toBeUndefined();
      expect(resource.Properties?.['Path'], `${stack}/${id}`).toBeUndefined();
    }
  });
});
