import { AspectPriority, Aspects, CfnResource, Stack, type App, type IAspect } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IConstruct } from 'constructs';

import { PERMISSIONS_BOUNDARY_NAME, ROLE_PATH } from './bootstrap-policies.js';
import type { DeployEnv } from './config.js';

/** Pone la ruta del proyecto a todo `AWS::IAM::Role`, venga de `iam.Role` o de un `CfnResource`. */
class RolePath implements IAspect {
  visit(node: IConstruct): void {
    if (CfnResource.isCfnResource(node) && node.cfnResourceType === 'AWS::IAM::Role') {
      node.addPropertyOverride('Path', ROLE_PATH);
    }
  }
}

/**
 * Solo en AWS real: a TODOS los roles de todos los stacks les pone el límite de permisos
 * `canteras-permissions-boundary` y la ruta `/canteras/`, que es lo que exige la política de
 * ejecución del bootstrap (`bootstrap-policies.ts`). Sin esto, CloudFormation no puede crearlos.
 *
 * `iam.PermissionsBoundary.of(...).apply` es un aspecto que cubre cualquier `CfnResource` de tipo
 * `AWS::IAM::Role`, incluidos los proveedores de recursos personalizados de CDK
 * (`autoDeleteObjects`), que no pasan por `iam.Role` ni leen el contexto
 * `@aws-cdk/core:permissionsBoundary` (aws-cdk-lib 2.276.0, `aws-iam/lib/permissions-boundary.js`).
 *
 * Con el emulador no hace nada: Floci no aplica IAM y sus plantillas quedan como antes.
 */
export function applyRoleGuards(app: App, deploy: DeployEnv): void {
  if (deploy.emulated) return;
  for (const stack of app.node.children) {
    if (!Stack.isStack(stack)) continue;
    const boundary = iam.ManagedPolicy.fromManagedPolicyName(
      stack,
      'CanterasPermissionsBoundary',
      PERMISSIONS_BOUNDARY_NAME,
    );
    iam.PermissionsBoundary.of(stack).apply(boundary);
    Aspects.of(stack).add(new RolePath(), { priority: AspectPriority.MUTATING });
  }
}
