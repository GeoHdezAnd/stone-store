import { readFileSync } from 'node:fs';

import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';

import { DataStack } from '../data-stack.js';

// Política de stack de CloudFormation que se aplica a mano a `canteras-data-<env>` y que
// `scripts/preflight.ts` exige antes de que CI toque ese stack. Fuente:
// https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/protect-stack-resources.html
interface Statement {
  Effect: string;
  Action: string | string[];
  Principal: string;
  Resource: string;
  Condition?: { StringEquals: { ResourceType: string[] } };
}

const statements = (
  JSON.parse(
    readFileSync(new URL('../../policies/data-stack-policy.json', import.meta.url), 'utf8'),
  ) as { Statement: Statement[] }
).Statement;
const deny = statements.filter((s) => s.Effect === 'Deny');

describe('política de stack de `data`', () => {
  it('niega reemplazar y borrar tablas de DynamoDB, para cualquier id lógico', () => {
    expect(deny).toEqual([
      {
        Effect: 'Deny',
        Action: ['Update:Replace', 'Update:Delete'],
        Principal: '*',
        Resource: '*',
        Condition: {
          StringEquals: {
            ResourceType: ['AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable'],
          },
        },
      },
    ]);
  });

  it('permite el resto de actualizaciones', () => {
    expect(statements.filter((s) => s.Effect === 'Allow')).toEqual([
      { Effect: 'Allow', Action: 'Update:*', Principal: '*', Resource: '*' },
    ]);
    expect(statements).toHaveLength(2);
  });

  it.each(['dev', 'prod'] as const)(
    'cubre todos los recursos de DynamoDB de DataStack (%s)',
    (name) => {
      const template = Template.fromStack(
        new DataStack(new App(), 'Datos', {
          deploy: { name, account: undefined, region: 'us-east-2', emulated: false },
        }),
      );
      const types = Object.values(template.toJSON().Resources as Record<string, { Type: string }>)
        .map((r) => r.Type)
        .filter((t) => t.startsWith('AWS::DynamoDB::'));
      expect(types.length).toBeGreaterThan(0);
      for (const type of types) {
        expect(deny[0]?.Condition?.StringEquals.ResourceType).toContain(type);
      }
    },
  );
});
