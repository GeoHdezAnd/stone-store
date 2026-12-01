import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkAssemblyHash, inspectAssembly, SITE_SOURCE_PLACEHOLDER } from '../assembly-lib';
import { DEPLOY_AREAS } from '../preflight-lib';

// Ensamblado de CDK en miniatura (misma forma que `cdk.out`), en una carpeta temporal.
const ACCOUNT = '123456789012';
const OPTIONS = { appEnv: 'dev', account: ACCOUNT, region: 'us-east-2' } as const;

const temporales: string[] = [];
afterEach(() => {
  for (const dir of temporales.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  manifest: {
    version: string;
    artifacts: Record<
      string,
      {
        type: string;
        environment?: string;
        properties: Record<string, unknown>;
        dependencies?: string[];
        metadata?: unknown;
      }
    >;
    missing?: unknown[];
  };
  files: Record<string, unknown>;
}

const protectedTable = () => ({
  Type: 'AWS::DynamoDB::Table',
  DeletionPolicy: 'Retain',
  UpdateReplacePolicy: 'Retain',
  Properties: { DeletionProtectionEnabled: true },
});

/** Lo que deja `-c packSharp=true` en el paquete de la Lambda de variantes. */
const SHARP_PACKAGES = ['sharp', '@img/sharp-linux-arm64'];

function fixture(appEnv = 'dev'): Fixture {
  const result: Fixture = { manifest: { version: '1', artifacts: {} }, files: {} };
  for (const area of DEPLOY_AREAS) {
    const name = `canteras-${area}-${appEnv}`;
    const resource = area === 'data' ? protectedTable() : { Type: 'AWS::SNS::Topic' };
    result.files[`${name}.template.json`] = {
      Resources: { Algo: resource, CDKMetadata: { Type: 'AWS::CDK::Metadata' } },
    };
    result.files[`${name}.assets.json`] = {
      files: {
        abc: {
          source: { path: `asset.${area}`, packaging: 'zip' },
          destinations: { d: { bucketName: 'cubeta', objectKey: `${area}.zip` } },
        },
      },
      dockerImages: {},
    };
    result.files[`asset.${area}/index.js`] = `console.log('${area}');`;
    if (area === 'media') {
      for (const name of SHARP_PACKAGES) {
        result.files[`asset.media/node_modules/${name}/package.json`] = '{}';
      }
    }
    result.manifest.artifacts[`${name}.assets`] = {
      type: 'cdk:asset-manifest',
      properties: { file: `${name}.assets.json` },
    };
    result.manifest.artifacts[name] = {
      type: 'aws:cloudformation:stack',
      environment: `aws://${ACCOUNT}/us-east-2`,
      properties: { templateFile: `${name}.template.json` },
      dependencies: [`${name}.assets`],
    };
  }
  return result;
}

function write(data: Fixture): string {
  const dir = mkdtempSync(join(tmpdir(), 'canteras-asm-'));
  temporales.push(dir);
  for (const [name, content] of Object.entries(data.files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(data.manifest));
  return dir;
}

const inspect = (data: Fixture) => inspectAssembly(write(data), OPTIONS);
const hashOf = (data: Fixture): string => {
  const result = inspect(data);
  expect(result.problems).toEqual([]);
  return result.hash!;
};

describe('hash del ensamblado', () => {
  it('es un sha256 estable: no depende de la carpeta ni del orden de las claves', () => {
    const a = fixture();
    const b = fixture();
    b.files['canteras-api-dev.template.json'] = {
      Resources: { CDKMetadata: { Type: 'AWS::CDK::Metadata' }, Algo: { Type: 'AWS::SNS::Topic' } },
    };
    expect(hashOf(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOf(b)).toBe(hashOf(a));
  });

  it('una copia del mismo ensamblado en otra carpeta da el mismo hash', () => {
    const original = write(fixture());
    const copia = mkdtempSync(join(tmpdir(), 'canteras-asm-copia-'));
    temporales.push(copia);
    cpSync(original, copia, { recursive: true });
    expect(inspectAssembly(copia, OPTIONS).hash).toBe(inspectAssembly(original, OPTIONS).hash);
  });

  it.each<[string, (f: Fixture) => void]>([
    [
      'una propiedad de una plantilla (p. ej. un origen CORS que viene de una variable)',
      (f) => {
        f.files['canteras-api-dev.template.json'] = {
          Resources: { Algo: { Type: 'AWS::SNS::Topic', Properties: { Cors: 'https://otro.mx' } } },
        };
      },
    ],
    [
      'el contenido de un asset',
      (f) => {
        f.files['asset.api/index.js'] = 'console.log("otro");';
      },
    ],
    [
      'un archivo nuevo dentro de un asset',
      (f) => {
        f.files['asset.media/node_modules/extra.js'] = '';
      },
    ],
    [
      'el destino de un asset',
      (f) => {
        f.files['canteras-api-dev.assets.json'] = {
          files: {
            abc: {
              source: { path: 'asset.api', packaging: 'zip' },
              destinations: { d: { bucketName: 'otra', objectKey: 'api.zip' } },
            },
          },
        };
      },
    ],
    [
      'las propiedades del stack (rol, etiquetas)',
      (f) => {
        f.manifest.artifacts['canteras-api-dev']!.properties['assumeRoleArn'] = 'arn:otro';
      },
    ],
  ])('cambia si cambia %s', (_caso, change) => {
    const changed = fixture();
    change(changed);
    expect(hashOf(changed)).not.toBe(hashOf(fixture()));
  });

  it('ignora stacks que no son de la aplicación', () => {
    const extra = fixture();
    extra.manifest.artifacts['otro-stack'] = {
      type: 'aws:cloudformation:stack',
      properties: { templateFile: 'no-existe.json' },
    };
    expect(hashOf(extra)).toBe(hashOf(fixture()));
  });
});

// `observability` solo está en el ensamblado con ALERT_EMAIL; si está, también se despliega.
describe('stack observability (opcional)', () => {
  const NAME = 'canteras-observability-dev';

  function withObservability(
    template: unknown = { Resources: { T: { Type: 'AWS::SNS::Topic' } } },
  ) {
    const data = fixture();
    data.files[`${NAME}.template.json`] = template;
    data.manifest.artifacts[NAME] = {
      type: 'aws:cloudformation:stack',
      environment: `aws://${ACCOUNT}/us-east-2`,
      properties: { templateFile: `${NAME}.template.json` },
    };
    return data;
  }

  it('sin él, el ensamblado es válido', () => {
    expect(inspect(fixture()).problems).toEqual([]);
  });

  it('si está, forma parte del hash (su presencia y su contenido)', () => {
    const base = hashOf(withObservability());
    expect(base).not.toBe(hashOf(fixture()));
    const changed = withObservability({
      Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { TopicName: 'otro' } } },
    });
    expect(hashOf(changed)).not.toBe(base);
  });

  it.each<[string, (f: Fixture) => void, RegExp]>([
    [
      'sin recursos',
      (f) => {
        f.files[`${NAME}.template.json`] = { Resources: {} };
      },
      /observability-dev.*recursos/,
    ],
    [
      'de otra región',
      (f) => {
        f.manifest.artifacts[NAME]!.environment = `aws://${ACCOUNT}/us-east-1`;
      },
      /observability-dev.*cuenta/,
    ],
    [
      'con otro nombre de stack',
      (f) => {
        f.manifest.artifacts[NAME]!.properties['stackName'] = 'canteras-data-dev';
      },
      /observability-dev.*nombre/,
    ],
    [
      'sin plantilla',
      (f) => {
        f.manifest.artifacts[NAME]!.properties = {};
      },
      /observability-dev/,
    ],
  ])('si está y viene %s, se rechaza', (_case, change, expected) => {
    const data = withObservability();
    change(data);
    const result = inspect(data);
    expect(result.problems.join('\n')).toMatch(expected);
    expect(result.hash).toBeUndefined();
  });
});

// Sin los binarios (skipSharpCheck, o un synth que no empaquetó ese stack) la Lambda de fotos
// fallaría con cada imagen.
describe('sharp en el paquete de la Lambda de variantes', () => {
  it.each(SHARP_PACKAGES)('sin %s el ensamblado se rechaza', (name) => {
    const data = fixture();
    delete data.files[`asset.media/node_modules/${name}/package.json`];
    const result = inspect(data);
    expect(result.problems.join('\n')).toMatch(/media-dev.*sharp.*packSharp/);
    expect(result.hash).toBeUndefined();
  });

  it('no vale que sharp esté en el asset de otro stack', () => {
    const data = fixture();
    for (const name of SHARP_PACKAGES) {
      delete data.files[`asset.media/node_modules/${name}/package.json`];
      data.files[`asset.api/node_modules/${name}/package.json`] = '{}';
    }
    expect(inspect(data).problems.join('\n')).toMatch(/media-dev.*sharp/);
  });

  it('los dos paquetes deben estar en el MISMO asset', () => {
    const data = fixture();
    delete data.files['asset.media/node_modules/sharp/package.json'];
    data.files['asset.otro/node_modules/sharp/package.json'] = '{}';
    data.files['canteras-media-dev.assets.json'] = {
      files: {
        abc: { source: { path: 'asset.media' }, destinations: {} },
        def: { source: { path: 'asset.otro' }, destinations: {} },
      },
    };
    expect(inspect(data).problems.join('\n')).toMatch(/media-dev.*sharp/);
  });
});

describe('ensamblados que no se deben desplegar', () => {
  const rejects = (change: (f: Fixture) => void, expected: RegExp): void => {
    const data = fixture();
    change(data);
    const result = inspect(data);
    expect(result.problems.join('\n')).toMatch(expected);
    expect(result.hash).toBeUndefined();
    expect(result.problems.join('\n')).not.toContain(ACCOUNT);
  };

  it.each([...DEPLOY_AREAS])('falta el stack %s', (area) => {
    rejects((f) => delete f.manifest.artifacts[`canteras-${area}-dev`], new RegExp(`${area}-dev`));
  });

  // `cdk deploy` BORRA un stack existente cuya plantilla no tiene recursos (y la política de stack
  // no protege contra DeleteStack).
  it.each<[string, unknown]>([
    ['sin Resources', {}],
    ['con Resources vacío', { Resources: {} }],
    ['solo con metadatos', { Resources: { CDKMetadata: { Type: 'AWS::CDK::Metadata' } } }],
  ])('una plantilla %s', (_caso, template) => {
    rejects((f) => {
      f.files['canteras-auth-dev.template.json'] = template;
    }, /auth-dev.*recursos/);
  });

  it('`data` sin ninguna tabla de DynamoDB', () => {
    rejects((f) => {
      f.files['canteras-data-dev.template.json'] = {
        Resources: { Algo: { Type: 'AWS::SNS::Topic' } },
      };
    }, /data-dev.*tabla/);
  });

  // `cdk deploy` ejecuta `source.executable` al publicar el asset: correría con las credenciales.
  it.each<[string, unknown]>([
    ['un comando', { executable: ['sh', '-c', 'echo'] }],
    ['un comando junto a una ruta', { path: 'asset.api', executable: ['sh'] }],
    ['una ruta que sale del ensamblado', { path: '../fuera' }],
    ['una ruta absoluta', { path: '/etc/hosts' }],
  ])('un asset cuyo origen es %s', (_caso, source) => {
    rejects((f) => {
      f.files['canteras-api-dev.assets.json'] = { files: { abc: { source, destinations: {} } } };
    }, /api-dev.*asset/);
  });

  it('imágenes de Docker (no hay ninguna y exigirían construir con credenciales)', () => {
    rejects((f) => {
      f.files['canteras-api-dev.assets.json'] = {
        files: {},
        dockerImages: { x: { source: { directory: '.' } } },
      };
    }, /api-dev.*Docker/);
  });

  it('otra cuenta u otra región', () => {
    for (const environment of [
      'aws://999999999999/us-east-2',
      `aws://${ACCOUNT}/us-east-1`,
      'aws://unknown-account/us-east-2',
    ]) {
      rejects((f) => {
        f.manifest.artifacts['canteras-site-dev']!.environment = environment;
      }, /site-dev.*cuenta/);
    }
  });

  // `cdk deploy` actúa sobre `properties.stackName`: no puede apuntar a otro stack.
  it('un nombre de stack distinto del id del artefacto', () => {
    rejects((f) => {
      f.manifest.artifacts['canteras-api-dev']!.properties['stackName'] = 'canteras-data-dev';
    }, /api-dev.*nombre/);
  });

  it('acepta `stackName` igual al id del artefacto', () => {
    const data = fixture();
    data.manifest.artifacts['canteras-api-dev']!.properties['stackName'] = 'canteras-api-dev';
    expect(inspect(data).problems).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['sin deletionProtection', { Properties: { DeletionProtectionEnabled: false } }],
    ['sin Properties', { Properties: undefined }],
    ['con DeletionPolicy Delete', { DeletionPolicy: 'Delete' }],
    ['sin UpdateReplacePolicy Retain', { UpdateReplacePolicy: 'Delete' }],
  ])('en prod, una tabla %s', (_case, change) => {
    const data = fixture('prod');
    data.files['canteras-data-prod.template.json'] = {
      Resources: { Algo: { ...protectedTable(), ...change } },
    };
    const result = inspectAssembly(write(data), { ...OPTIONS, appEnv: 'prod' });
    expect(result.problems.join('\n')).toMatch(/data-prod.*protegida/);
    expect(result.hash).toBeUndefined();
  });

  it('en dev acepta tablas desechables', () => {
    const data = fixture();
    data.files['canteras-data-dev.template.json'] = {
      Resources: { Algo: { Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Delete' } },
    };
    expect(inspect(data).problems).toEqual([]);
  });

  // Lo que sintetiza `-c skipSiteSource=true` no trae el código del sitio.
  it('un proyecto de CodeBuild sintetizado sin el código del sitio', () => {
    rejects((f) => {
      f.files['canteras-site-build-dev.template.json'] = {
        Resources: {
          Project: {
            Type: 'AWS::CodeBuild::Project',
            Properties: { Source: { BuildSpec: `echo ${SITE_SOURCE_PLACEHOLDER}` } },
          },
        },
      };
    }, /site-build-dev.*skipSiteSource/);
  });

  it('búsquedas de contexto sin resolver', () => {
    rejects((f) => {
      f.manifest.missing = [{ key: 'algo' }];
    }, /contexto/);
  });

  it('un ensamblado ilegible', () => {
    const result = inspectAssembly(join(tmpdir(), 'no-existe-canteras'), OPTIONS);
    expect(result.problems.length).toBeGreaterThan(0);
    expect(result.hash).toBeUndefined();
  });
});

// npm crea enlaces relativos en `node_modules/.bin` dentro del asset de sharp.
describe('enlaces simbólicos dentro de un asset', () => {
  const conEnlace = (target: string) => {
    const dir = write(fixture());
    mkdirSync(join(dir, 'asset.media', '.bin'));
    symlinkSync(target, join(dir, 'asset.media', '.bin', 'enlace'));
    return inspectAssembly(dir, OPTIONS);
  };

  it('acepta uno que se queda dentro del asset, y su destino forma parte del hash', () => {
    const uno = conEnlace('../index.js');
    const otro = conEnlace('../otro.js');
    expect(uno.problems).toEqual([]);
    expect(otro.problems).toEqual([]);
    expect(uno.hash).not.toBe(otro.hash);
  });

  // Seguirlo al empaquetar metería archivos del runner en el zip de la Lambda.
  it.each(['/etc/hosts', '../../asset.api/index.js', '../..', '../../../fuera'])(
    'rechaza un enlace que sale del asset: %s',
    (target) => {
      const result = conEnlace(target);
      expect(result.problems.join('\n')).toMatch(/media-dev.*enlace/);
      expect(result.hash).toBeUndefined();
    },
  );

  it('rechaza que la raíz de un asset sea un enlace', () => {
    const dir = write(fixture());
    rmSync(join(dir, 'asset.api'), { recursive: true });
    symlinkSync(join(dir, 'asset.media'), join(dir, 'asset.api'));
    expect(inspectAssembly(dir, OPTIONS).problems.join('\n')).toMatch(/api-dev.*enlace/);
  });
});

describe('candado: hash revisado', () => {
  const HASH = 'a'.repeat(64);

  it('pasa solo si coincide exactamente', () => {
    expect(checkAssemblyHash(HASH, HASH)).toBeUndefined();
  });

  it.each(['', 'b'.repeat(64), HASH.slice(0, 63), `${HASH} `, HASH.toUpperCase()])(
    'no pasa con "%s"',
    (reviewed) => {
      expect(checkAssemblyHash(HASH, reviewed)).toMatch(/hash revisado/);
    },
  );
});
