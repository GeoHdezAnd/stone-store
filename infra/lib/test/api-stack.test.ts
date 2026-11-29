import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { App, Tags } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { HttpMethod, HttpRoute, HttpRouteKey } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpNoneAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import type { CfnTable, Table } from 'aws-cdk-lib/aws-dynamodb';
import { describe, expect, it } from 'vitest';

import { ApiStack, jwtIssuer, validateAllowedOrigins, validateSiteOrigins } from '../api-stack.js';
import { AuthStack } from '../auth-stack.js';
import { FLOCI_API_PORT, FLOCI_IP } from '../config.js';
import { AUDIT_SCOPE_INDEX, DataStack } from '../data-stack.js';
import { MEDIA_ENTITIES } from '@canteras/shared';
import { MediaStack } from '../media-stack.js';
import { PublishStack } from '../publish-stack.js';

const REPO = join(import.meta.dirname, '..', '..', '..');

interface BuildOptions {
  name?: 'dev' | 'prod';
  emulated?: boolean;
  allowedOrigins?: string[];
  siteDistributionId?: string;
  sesIdentityArn?: string;
  sesRecipientIdentityArns?: string[];
  siteOrigins?: string[];
  adminBaseUrl?: string;
  turnstileSecretParam?: string;
  siteBuildProjectName?: string;
}

function build(opts: BuildOptions = {}): {
  stack: ApiStack;
  auth: AuthStack;
  data: DataStack;
  media: MediaStack;
  publish: PublishStack;
} {
  const {
    name = 'dev',
    emulated = false,
    allowedOrigins,
    siteDistributionId,
    sesIdentityArn,
    sesRecipientIdentityArns,
    siteOrigins,
    adminBaseUrl,
    turnstileSecretParam,
    siteBuildProjectName,
  } = opts;
  // Se omite el bundling con esbuild para que la síntesis sea rápida; el synth real de
  // `cdk synth` sí empaqueta.
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const deploy = { name, account: undefined, region: 'us-east-1', emulated } as const;
  const auth = new AuthStack(app, 'Auth', { deploy });
  const data = new DataStack(app, 'Data', { deploy });
  const media = new MediaStack(app, 'Media', {
    skipSharpCheck: true,
    deploy,
    allowedOrigins: validateAllowedOrigins(deploy, allowedOrigins),
  });
  const publish = new PublishStack(app, 'Publish', { deploy });
  const stack = new ApiStack(app, 'Api', {
    deploy,
    userPool: auth.userPool,
    userPoolClient: auth.userPoolClient,
    mediaBucket: media.bucket,
    publishBucket: publish.bucket,
    tables: {
      stones: data.stones,
      projects: data.projects,
      finishes: data.finishes,
      services: data.services,
      settings: data.settings,
      auditLog: data.auditLog,
      publications: data.publications,
      freightConfig: data.freightConfig,
      quotes: data.quotes,
      counters: data.counters,
      postalCodes: data.postalCodes,
      routeCache: data.routeCache,
      ...(data.mailOutbox ? { mailOutbox: data.mailOutbox } : {}),
    },
    ...(allowedOrigins ? { allowedOrigins } : {}),
    ...(siteOrigins ? { siteOrigins } : {}),
    ...(adminBaseUrl ? { adminBaseUrl } : {}),
    ...(turnstileSecretParam ? { turnstileSecretParam } : {}),
    ...(siteBuildProjectName === undefined ? {} : { siteBuildProjectName }),
    ...(siteDistributionId ? { siteDistributionId } : {}),
    ...(sesIdentityArn ? { sesIdentityArn } : {}),
    ...(sesRecipientIdentityArns ? { sesRecipientIdentityArns } : {}),
  });
  Tags.of(app).add('Project', 'canteras-naturales');
  Tags.of(app).add('Env', name);
  return { stack, auth, data, media, publish };
}
const synth = (opts: BuildOptions = {}): Template => Template.fromStack(build(opts).stack);

const RECURSOS_CATALOGO = ['stones', 'projects', 'finishes', 'services'] as const;

type Props = Record<string, unknown>;
function rutas(t: Template): Props[] {
  return Object.values(t.findResources('AWS::ApiGatewayV2::Route')).map((r) => r.Properties);
}

/**
 * INVARIANTE DE SEGURIDAD. Devuelve la lista de problemas (vacía = todo bien):
 * - debe haber rutas (evita pruebas vacuosas);
 * - no puede existir `$default` ni catch-all;
 * - `GET /health` y `POST /quotes` (el formulario público) son las ÚNICAS rutas sin authorizer y
 *   deben ser públicas explícitas (NONE, sin authorizer);
 * - todas las demás: AuthorizationType JWT con AuthorizerId.
 */
export const RUTAS_PUBLICAS = ['GET /health', 'POST /quotes'] as const;

export function problemasDeSeguridad(t: Template): string[] {
  const problemas: string[] = [];
  const todas = rutas(t);
  if (todas.length === 0) problemas.push('la plantilla no tiene rutas');
  for (const r of todas) {
    const key = r['RouteKey'] as string;
    if (key === '$default') problemas.push('existe una ruta $default');
    if ((RUTAS_PUBLICAS as readonly string[]).includes(key)) {
      if (r['AuthorizationType'] !== 'NONE' || r['AuthorizerId'] !== undefined) {
        problemas.push(`${key} debe ser pública explícita (NONE, sin authorizer)`);
      }
    } else if (r['AuthorizationType'] !== 'JWT' || r['AuthorizerId'] === undefined) {
      problemas.push(`la ruta "${key}" no está protegida con JWT`);
    }
  }
  for (const publica of RUTAS_PUBLICAS) {
    if (!todas.some((r) => r['RouteKey'] === publica)) problemas.push(`falta ${publica}`);
  }
  return problemas;
}

describe('ApiStack: invariante de seguridad de las rutas', () => {
  it.each([
    ['dev', false],
    ['dev', true],
    ['prod', false],
  ] as const)('solo GET /health y POST /quotes son públicas (%s, emulado=%s)', (name, emulated) => {
    const t = synth({
      name,
      emulated,
      ...(name === 'prod' ? { allowedOrigins: ['https://admin.ejemplo.mx'] } : {}),
    });
    expect(rutas(t).length).toBeGreaterThan(0);
    expect(problemasDeSeguridad(t)).toEqual([]);
  });

  it('las rutas esperadas son exactamente las declaradas', () => {
    const keys = rutas(synth())
      .map((r) => r['RouteKey'])
      .sort();
    expect(keys).toEqual(
      [
        'ANY /admin/finishes',
        'ANY /admin/finishes/{proxy+}',
        'ANY /admin/freight',
        'ANY /admin/freight-config',
        'ANY /admin/freight-config/{proxy+}',
        'ANY /admin/freight/{proxy+}',
        'ANY /admin/me',
        'ANY /admin/me/{proxy+}',
        'ANY /admin/metrics',
        'ANY /admin/metrics/{proxy+}',
        'ANY /admin/media',
        'ANY /admin/media/{proxy+}',
        'ANY /admin/projects',
        'ANY /admin/projects/{proxy+}',
        'ANY /admin/quotes',
        'ANY /admin/quotes/{proxy+}',
        'ANY /admin/publications',
        'ANY /admin/publications/{proxy+}',
        'ANY /admin/publish',
        'ANY /admin/publish/{proxy+}',
        'ANY /admin/services',
        'ANY /admin/services/{proxy+}',
        'ANY /admin/settings',
        'ANY /admin/settings/{proxy+}',
        'ANY /admin/stones',
        'ANY /admin/stones/{proxy+}',
        'GET /health',
        'POST /quotes',
      ].sort(),
    );
  });

  it('el comprobador detecta una ruta pública extra (el test no es vacuoso)', () => {
    const { stack } = build();
    const fn = stack.healthFunction;
    new HttpRoute(stack, 'RutaPublicaIntrusa', {
      httpApi: stack.httpApi,
      routeKey: HttpRouteKey.with('/secreto', HttpMethod.GET),
      integration: new HttpLambdaIntegration('Intrusa', fn),
      authorizer: new HttpNoneAuthorizer(),
    });
    const problemas = problemasDeSeguridad(Template.fromStack(stack));
    expect(problemas.length).toBeGreaterThan(0);
    expect(problemas.join(' ')).toContain('GET /secreto');
  });

  it.each([
    ['GET', '/quotes'],
    ['POST', '/admin/x'],
    ['DELETE', '/quotes'],
    ['POST', '/quotes/{proxy+}'],
  ] as const)(
    'el comprobador detecta una ruta pública EXTRA (%s %s) junto a POST /quotes',
    (m, path) => {
      const { stack } = build();
      new HttpRoute(stack, 'RutaPublicaExtra', {
        httpApi: stack.httpApi,
        routeKey: HttpRouteKey.with(path, HttpMethod[m]),
        integration: new HttpLambdaIntegration('Extra', stack.healthFunction),
        authorizer: new HttpNoneAuthorizer(),
      });
      const problemas = problemasDeSeguridad(Template.fromStack(stack));
      expect(problemas.join(' ')).toContain(`${m} ${path}`);
      expect(problemas.join(' ')).toContain('no está protegida con JWT');
    },
  );

  it('el comprobador detecta que POST /quotes dejó de ser pública o que falta', () => {
    const rotas = rutas(synth());
    const comoPlantilla = (rs: Props[]) =>
      ({
        findResources: () => Object.fromEntries(rs.map((r, i) => [`R${i}`, { Properties: r }])),
      }) as unknown as Template;
    // Con JWT (alguien le puso el authorizer por defecto): el formulario público dejaría de servir.
    const conJwt = rotas.map((r) =>
      r['RouteKey'] === 'POST /quotes' ? { ...r, AuthorizationType: 'JWT', AuthorizerId: 'x' } : r,
    );
    expect(problemasDeSeguridad(comoPlantilla(conJwt)).join(' ')).toContain(
      'POST /quotes debe ser pública',
    );
    const sinQuotes = rotas.filter((r) => r['RouteKey'] !== 'POST /quotes');
    expect(problemasDeSeguridad(comoPlantilla(sinQuotes)).join(' ')).toContain(
      'falta POST /quotes',
    );
  });

  it('el comprobador detecta una ruta $default', () => {
    const { stack } = build();
    new HttpRoute(stack, 'Catchall', {
      httpApi: stack.httpApi,
      routeKey: HttpRouteKey.DEFAULT,
      integration: new HttpLambdaIntegration('Catchall', stack.healthFunction),
    });
    expect(problemasDeSeguridad(Template.fromStack(stack)).join(' ')).toContain('$default');
  });
});

describe('ApiStack: authorizer JWT', () => {
  it('es JWT, lee la cabecera Authorization y la audiencia es el id del cliente', () => {
    const t = synth();
    t.resourceCountIs('AWS::ApiGatewayV2::Authorizer', 1);
    t.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: { Audience: [Match.anyValue()], Issuer: Match.anyValue() },
    });
    const authz = Object.values(t.findResources('AWS::ApiGatewayV2::Authorizer'))[0]!;
    // El id del cliente llega por exportación entre stacks (referencia al cliente de AuthStack).
    expect(JSON.stringify(authz.Properties.JwtConfiguration.Audience)).toContain('AdminClient');
  });

  it('en AWS real el issuer es el de Cognito (https)', () => {
    const authz = Object.values(
      synth({ emulated: false }).findResources('AWS::ApiGatewayV2::Authorizer'),
    )[0]!;
    const issuer = JSON.stringify(authz.Properties.JwtConfiguration.Issuer);
    expect(issuer).toContain('https://cognito-idp.us-east-1.amazonaws.com/');
    expect(issuer).not.toContain(FLOCI_IP);
  });

  it('con emulador el issuer usa la IP literal de Floci', () => {
    const authz = Object.values(
      synth({ emulated: true }).findResources('AWS::ApiGatewayV2::Authorizer'),
    )[0]!;
    const issuer = JSON.stringify(authz.Properties.JwtConfiguration.Issuer);
    expect(issuer).toContain(`http://${FLOCI_IP}:${FLOCI_API_PORT}/`);
    expect(issuer).not.toContain('amazonaws.com');
  });
});

/** Exportación entre stacks -> tipo del recurso del AuthStack al que apunta su salida. */
function tipoDeExportacion(auth: Template, nombre: string): string | undefined {
  const outputs = auth.toJSON().Outputs as Record<
    string,
    { Value: { Ref?: string }; Export?: { Name: string } }
  >;
  const out = Object.values(outputs).find((o) => o.Export?.Name === nombre);
  const ref = out?.Value.Ref;
  return ref ? (auth.toJSON().Resources as Record<string, { Type: string }>)[ref]?.Type : undefined;
}

describe('ApiStack: el authorizer apunta al pool y al cliente de AuthStack (no a ids fijos)', () => {
  it.each([false, true])(
    'issuer y audiencia referencian los recursos de AuthStack (emulado=%s)',
    (emulated) => {
      const { stack, auth } = build({ emulated });
      const authTemplate = Template.fromStack(auth);
      const authz = Object.values(
        Template.fromStack(stack).findResources('AWS::ApiGatewayV2::Authorizer'),
      )[0]!;
      const { Issuer, Audience } = authz.Properties.JwtConfiguration;

      const partes = Issuer['Fn::Join']?.[1] as unknown[] | undefined;
      expect(partes, 'el issuer debe ser un Fn::Join').toBeDefined();
      const ultimo = partes![partes!.length - 1] as { 'Fn::ImportValue'?: string };
      expect(ultimo['Fn::ImportValue']).toBeDefined();
      expect(tipoDeExportacion(authTemplate, ultimo['Fn::ImportValue']!)).toBe(
        'AWS::Cognito::UserPool',
      );
      // Ninguna parte literal contiene un id de pool (us-east-1_XXXX).
      for (const p of partes!.slice(0, -1)) expect(String(p)).not.toMatch(/_[A-Za-z0-9]{6,}/);

      expect(Audience).toHaveLength(1);
      expect(tipoDeExportacion(authTemplate, Audience[0]['Fn::ImportValue'])).toBe(
        'AWS::Cognito::UserPoolClient',
      );
    },
  );
});

describe('jwtIssuer', () => {
  const pool = 'us-east-1_AbCdEf';
  it('emulado: IP literal de Floci', () => {
    expect(jwtIssuer({ emulated: true }, 'us-east-1', pool)).toBe(
      `http://${FLOCI_IP}:${FLOCI_API_PORT}/${pool}`,
    );
  });
  it('real: issuer de Cognito de la región', () => {
    expect(jwtIssuer({ emulated: false }, 'eu-west-1', pool)).toBe(
      `https://cognito-idp.eu-west-1.amazonaws.com/${pool}`,
    );
  });
});

describe('ApiStack: CORS', () => {
  it('en dev usa por defecto el dashboard local (5173) y el sitio local de Astro (4321)', () => {
    synth().hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({
        AllowOrigins: ['http://localhost:5173', 'http://localhost:4321'],
      }),
    });
  });

  it('métodos y cabeceras exactos, 1 día de caché y sin credenciales', () => {
    const api = Object.values(synth().findResources('AWS::ApiGatewayV2::Api'))[0]!;
    const cors = api.Properties.CorsConfiguration;
    expect([...cors.AllowMethods].sort()).toEqual(
      ['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST', 'PUT'].sort(),
    );
    expect([...cors.AllowHeaders].sort()).toEqual(['authorization', 'content-type']);
    expect(cors.MaxAge).toBe(86400);
    expect(cors.AllowCredentials ?? false).toBe(false);
  });

  it('nunca incluye *', () => {
    for (const opts of [
      {},
      { allowedOrigins: ['https://a.mx'] },
      { name: 'prod' as const, allowedOrigins: ['https://admin.ejemplo.mx'] },
    ]) {
      const api = Object.values(synth(opts).findResources('AWS::ApiGatewayV2::Api'))[0]!;
      expect(JSON.stringify(api.Properties.CorsConfiguration)).not.toContain('*');
    }
  });

  it('acepta orígenes explícitos', () => {
    synth({
      allowedOrigins: ['https://a.mx', 'https://b.mx'],
      siteOrigins: [],
    }).hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({ AllowOrigins: ['https://a.mx', 'https://b.mx'] }),
    });
  });

  it('prod sin orígenes lanza error', () => {
    expect(() => synth({ name: 'prod' })).toThrow(/ADMIN_ORIGINS|allowedOrigins|orígenes/);
    expect(() => synth({ name: 'prod', allowedOrigins: [] })).toThrow(/orígenes/);
  });

  it.each([
    'http://localhost:5173',
    'https://localhost',
    'https://127.0.0.1',
    'http://admin.ejemplo.mx',
    '*',
    'https://*.ejemplo.mx',
    'https://admin.ejemplo.mx/ruta',
    'admin.ejemplo.mx',
  ])('prod rechaza el origen %s', (origen) => {
    expect(() => validateAllowedOrigins({ name: 'prod' }, [origen])).toThrow(/origen/i);
  });

  it.each([
    ['https://admin.ejemplo.mx@evil.com', /origen/i],
    ['https://127.0.0.2', /localhost|loopback/i],
    ['https://127.255.255.254', /localhost|loopback/i],
    ['https://[::1]', /localhost|loopback/i],
    ['https://0.0.0.0', /0\.0\.0\.0/],
    ['https://localhost.', /localhost|punto final|origen/i],
    ['https://admin.ejemplo.mx.', /punto final|origen/i],
    ['https://ADMIN.ejemplo.mx', /origen/i],
    ['https://admin.ejemplo.mx:443', /origen/i],
  ])('prod rechaza el origen engañoso %s', (origen, patron) => {
    expect(() => validateAllowedOrigins({ name: 'prod' }, [origen])).toThrow(patron);
  });

  it.each(['null', 'file:///tmp/x', 'file://'])('dev rechaza el origen %s', (origen) => {
    expect(() => validateAllowedOrigins({ name: 'dev' }, [origen])).toThrow(/origen/i);
  });

  it('prod acepta un origen válido con puerto', () => {
    expect(validateAllowedOrigins({ name: 'prod' }, ['https://admin.ejemplo.mx:8443'])).toEqual([
      'https://admin.ejemplo.mx:8443',
    ]);
  });

  it('LIMITACIÓN CONOCIDA: https://admin.ejemplo.mx.evil.com es sintácticamente válido', () => {
    // No se puede distinguir de un dominio legítimo: acertar el origen es responsabilidad de
    // quien despliega (ADMIN_ORIGINS).
    expect(() =>
      validateAllowedOrigins({ name: 'prod' }, ['https://admin.ejemplo.mx.evil.com']),
    ).not.toThrow();
  });

  it('dev también rechaza el comodín', () => {
    expect(() => validateAllowedOrigins({ name: 'dev' }, ['*'])).toThrow(/\*/);
  });
});

describe('ApiStack: Lambdas', () => {
  it('los archivos entry existen', () => {
    for (const p of [
      'services/api/src/health/handler.ts',
      'services/api/src/admin-me/handler.ts',
      'services/api/src/admin-catalog/handler.ts',
      'services/api/src/admin-media/handler.ts',
      'services/api/src/admin-settings/handler.ts',
      'services/api/src/admin-publish/handler.ts',
      'services/api/src/admin-freight/handler.ts',
      'services/api/src/admin-quotes/handler.ts',
      'services/api/src/quotes-create/handler.ts',
    ]) {
      expect(existsSync(join(REPO, p)), p).toBe(true);
    }
  });

  it('hay 10 funciones nodejs22.x, 256 MB, 10 s, handler `handler`', () => {
    const t = synth();
    t.resourceCountIs('AWS::Lambda::Function', 10);
    t.allResourcesProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      MemorySize: 256,
      Timeout: 10,
      Handler: Match.stringLikeRegexp('handler$'),
    });
  });

  it('cada función tiene su log group con retención de 1 semana (sin logRetention)', () => {
    const t = synth();
    t.resourceCountIs('AWS::Logs::LogGroup', 10);
    t.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
    t.allResourcesProperties('AWS::Lambda::Function', {
      LoggingConfig: { LogGroup: { Ref: Match.stringLikeRegexp('Logs') } },
    });
  });

  it('log groups: dev se borra, prod se conserva', () => {
    synth().allResources('AWS::Logs::LogGroup', { DeletionPolicy: 'Delete' });
    synth({ name: 'prod', allowedOrigins: ['https://admin.ejemplo.mx'] }).allResources(
      'AWS::Logs::LogGroup',
      { DeletionPolicy: 'Retain' },
    );
  });

  it('no hay custom resources (no funcionan en Floci)', () => {
    for (const emulated of [false, true]) {
      const tipos = Object.values(
        synth({ emulated }).toJSON().Resources as Record<string, { Type: string }>,
      ).map((r) => r.Type);
      expect(
        tipos.filter(
          (x) => x.startsWith('Custom::') || x === 'AWS::CloudFormation::CustomResource',
        ),
      ).toEqual([]);
    }
  });

  it('cada ruta apunta a su Lambda', () => {
    const t = synth();
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    const funciones = Object.keys(t.findResources('AWS::Lambda::Function'));
    const fnDe = (idIntegracion: string): string => {
      const uri = JSON.stringify(integraciones[idIntegracion]!.Properties.IntegrationUri);
      const f = funciones.find((id) => uri.includes(`"${id}"`));
      if (!f) throw new Error(`integración ${idIntegracion} sin Lambda`);
      return f;
    };
    const esperado: Record<string, RegExp> = {
      'GET /health': /Health/,
      'ANY /admin/me': /AdminMe/,
      'ANY /admin/me/{proxy+}': /AdminMe/,
      'ANY /admin/media': /AdminMedia/,
      'ANY /admin/media/{proxy+}': /AdminMedia/,
      'ANY /admin/settings': /AdminSettings/,
      'ANY /admin/settings/{proxy+}': /AdminSettings/,
      'ANY /admin/publish': /AdminPublish/,
      'ANY /admin/publish/{proxy+}': /AdminPublish/,
      'ANY /admin/publications': /AdminPublish/,
      'ANY /admin/publications/{proxy+}': /AdminPublish/,
      'ANY /admin/freight-config': /AdminFreight/,
      'ANY /admin/freight-config/{proxy+}': /AdminFreight/,
      'ANY /admin/freight': /AdminFreight/,
      'ANY /admin/freight/{proxy+}': /AdminFreight/,
      'POST /quotes': /QuotesCreate/,
      'ANY /admin/quotes': /AdminQuotes/,
      'ANY /admin/quotes/{proxy+}': /AdminQuotes/,
      'ANY /admin/metrics': /AdminMetrics/,
      'ANY /admin/metrics/{proxy+}': /AdminMetrics/,
      ...Object.fromEntries(
        RECURSOS_CATALOGO.flatMap((x) => [
          [`ANY /admin/${x}`, /AdminCatalog/],
          [`ANY /admin/${x}/{proxy+}`, /AdminCatalog/],
        ]),
      ),
    };
    for (const r of rutas(t)) {
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`));
      expect(idInt, String(r['RouteKey'])).toBeDefined();
      expect(fnDe(idInt!)).toMatch(esperado[r['RouteKey'] as string]!);
    }
  });
});

describe('ApiStack: etapa y salidas', () => {
  it('etapa $default con autoDeploy y throttling', () => {
    const t = synth();
    t.resourceCountIs('AWS::ApiGatewayV2::Stage', 1);
    t.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
    });
  });

  it('exporta ApiUrl y HttpApiId', () => {
    const t = synth();
    t.hasOutput('ApiUrl', { Value: Match.anyValue() });
    t.hasOutput('HttpApiId', { Value: Match.anyValue() });
  });
});

// ---------------------------------------------------------------------------------------------
// Lambda AdminCatalog: integración, entorno e IAM de mínimo privilegio.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Id lógico (en la plantilla de ApiStack) de una función por fragmento de nombre. */
function idFuncion(t: Template, fragmento: string): string {
  const ids = Object.keys(t.findResources('AWS::Lambda::Function')).filter((id) =>
    id.includes(`${fragmento}Function`),
  );
  expect(ids, `función ${fragmento}`).toHaveLength(1);
  return ids[0]!;
}

/** Sentencias de TODAS las políticas IAM adjuntas al rol de la función. */
function sentenciasDe(t: Template, fragmento: string): Json[] {
  const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, fragmento)]!;
  const rol = (fn.Properties.Role['Fn::GetAtt'] as string[])[0]!;
  const sentencias: Json[] = [];
  for (const p of Object.values(t.findResources('AWS::IAM::Policy'))) {
    const roles = (p.Properties.Roles as { Ref: string }[]).map((r) => r.Ref);
    if (!roles.includes(rol)) continue;
    const st = p.Properties.PolicyDocument.Statement as Json[];
    sentencias.push(...st);
  }
  return sentencias;
}

const lista = (x: unknown): unknown[] => (Array.isArray(x) ? x : [x]);

/** Importación entre stacks -> id lógico del recurso en DataStack al que apunta la exportación. */
function tablaDeImport(data: Template, valor: Json): string {
  const nombre = valor['Fn::ImportValue'] as string | undefined;
  if (!nombre) throw new Error(`se esperaba Fn::ImportValue, hay ${JSON.stringify(valor)}`);
  const outputs = data.toJSON().Outputs as Record<
    string,
    { Value: Json; Export?: { Name: string } }
  >;
  const out = Object.values(outputs).find((o) => o.Export?.Name === nombre);
  if (!out) throw new Error(`exportación ${nombre} no encontrada en DataStack`);
  return (out.Value['Fn::GetAtt'] as string[] | undefined)?.[0] ?? (out.Value['Ref'] as string);
}

/** Resuelve los Resource de una sentencia a ids lógicos de tablas de DataStack. */
function tablasDeSentencia(data: Template, st: Json): string[] {
  return lista(st['Resource']).map((r) => tablaDeImport(data, r as Json));
}

const CONDICION_TRANSACCION = {
  'ForAnyValue:StringEquals': { 'dynamodb:EnclosingOperation': ['TransactWriteItems'] },
};

describe('ApiStack: Lambda AdminCatalog', () => {
  it('las 8 rutas nuevas integran la Lambda AdminCatalog (y es una sola función)', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminCatalog');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    let n = 0;
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!RECURSOS_CATALOGO.some((x) => key.startsWith(`ANY /admin/${x}`))) continue;
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      n++;
    }
    expect(n).toBe(8);
  });

  it('el entorno tiene exactamente las 5 variables, como referencias a las tablas de DataStack', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminCatalog')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    expect(Object.keys(vars).sort()).toEqual(
      ['AUDIT_TABLE', 'FINISHES_TABLE', 'PROJECTS_TABLE', 'SERVICES_TABLE', 'STONES_TABLE'].sort(),
    );
    const esperado: Record<string, unknown> = {
      STONES_TABLE: data.stones,
      PROJECTS_TABLE: data.projects,
      FINISHES_TABLE: data.finishes,
      SERVICES_TABLE: data.services,
      AUDIT_TABLE: data.auditLog,
    };
    for (const [nombre, tabla] of Object.entries(esperado)) {
      const idEsperado = data.getLogicalId((tabla as Table).node.defaultChild as CfnTable);
      expect(typeof vars[nombre], nombre).toBe('object'); // no es un literal
      expect(tablaDeImport(dt, vars[nombre]!), nombre).toBe(idEsperado);
    }
  });

  it('IAM: mínimo privilegio exacto (lectura, escritura solo en transacción, auditoría append-only)', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const idDe = (tb: Table): string => data.getLogicalId(tb.node.defaultChild as CfnTable);
    const entidades = [data.stones, data.projects, data.finishes, data.services].map(idDe).sort();
    const auditoria = idDe(data.auditLog);

    const dynamo = sentenciasDe(t, 'AdminCatalog').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('dynamodb:')),
    );
    expect(dynamo.length, 'sin sentencias de DynamoDB (prueba vacuosa)').toBeGreaterThan(0);

    const lectura: Json[] = [];
    const escritura: Json[] = [];
    const audit: Json[] = [];
    for (const s of dynamo) {
      expect(s['Effect']).toBe('Allow');
      const acciones = (lista(s['Action']) as string[]).sort();
      // Nunca comodines ni DeleteItem / Query / ConditionCheckItem.
      for (const a of acciones) {
        expect(a, 'acción con comodín').not.toContain('*');
        expect([
          'dynamodb:DeleteItem',
          'dynamodb:Query',
          'dynamodb:ConditionCheckItem',
        ]).not.toContain(a);
      }
      const recursos = lista(s['Resource']);
      for (const r of recursos) expect(JSON.stringify(r)).not.toBe('"*"');
      const ids = tablasDeSentencia(dt, s);
      expect(ids.some((i) => i === auditoria) && ids.length > 1, 'auditoría mezclada').toBe(false);
      if (ids.length === 1 && ids[0] === auditoria) audit.push(s);
      else if (s['Condition'] === undefined) lectura.push(s);
      else escritura.push(s);
    }

    // Lectura: sin condición, solo las 4 entidades.
    expect(lectura).toHaveLength(1);
    expect((lista(lectura[0]!['Action']) as string[]).sort()).toEqual([
      'dynamodb:BatchGetItem',
      'dynamodb:GetItem',
      'dynamodb:Scan',
    ]);
    expect(tablasDeSentencia(dt, lectura[0]!).sort()).toEqual(entidades);

    // Escritura: Put/Update con la condición de transacción sobre las 4 entidades.
    expect(escritura).toHaveLength(1);
    expect((lista(escritura[0]!['Action']) as string[]).sort()).toEqual([
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
    ]);
    expect(escritura[0]!['Condition']).toEqual(CONDICION_TRANSACCION);
    expect(tablasDeSentencia(dt, escritura[0]!).sort()).toEqual(entidades);

    // Auditoría: solo PutItem, con la condición, sin lectura.
    expect(audit).toHaveLength(1);
    expect(lista(audit[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    expect(audit[0]!['Condition']).toEqual(CONDICION_TRANSACCION);
    expect(tablasDeSentencia(dt, audit[0]!)).toEqual([auditoria]);
  });

  it('IAM: fuera de DynamoDB solo hay permisos de logs; ninguna sentencia con comodines', () => {
    const t = synth();
    const otras = sentenciasDe(t, 'AdminCatalog').filter(
      (s) => !lista(s['Action']).some((a) => String(a).startsWith('dynamodb:')),
    );
    for (const s of otras) {
      for (const a of lista(s['Action']) as string[]) {
        expect(a, JSON.stringify(s)).toMatch(/^logs:|^xray:/);
      }
    }
    for (const s of sentenciasDe(t, 'AdminCatalog')) {
      expect(JSON.stringify(s['Action'])).not.toContain('*');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
    }
  });

  it('Health y AdminMe NO reciben permisos de DynamoDB', () => {
    const t = synth();
    for (const f of ['Health', 'AdminMe', 'AdminMedia']) {
      const todas = JSON.stringify(sentenciasDe(t, f));
      expect(todas, f).not.toContain('dynamodb');
    }
  });

  it('cada ruta tiene su Lambda::Permission acotado a esta API', () => {
    const t = synth();
    const permisos = Object.values(t.findResources('AWS::Lambda::Permission')).map(
      (p) => p.Properties,
    );
    // 1 por ruta de integración: health (1) + me (1) + catálogo (4), cada integración una vez.
    expect(permisos.length).toBeGreaterThan(0);
    for (const p of permisos) {
      expect(p['Action']).toBe('lambda:InvokeFunction');
      expect(p['Principal']).toBe('apigateway.amazonaws.com');
      expect(JSON.stringify(p['SourceArn'])).toContain('HttpApi');
      expect(JSON.stringify(p['SourceArn'])).not.toContain('"*"');
    }
    // Cada una de las 4 funciones tiene al menos un permiso.
    const fns = Object.keys(t.findResources('AWS::Lambda::Function'));
    for (const f of fns) {
      expect(
        permisos.some((p) => JSON.stringify(p['FunctionName']).includes(`"${f}"`)),
        f,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Lambda AdminMedia: URLs prefirmadas de subida. IAM mínimo: solo s3:PutObject por prefijo.
// ---------------------------------------------------------------------------------------------

describe('ApiStack: Lambda AdminMedia', () => {
  it('las 2 rutas de media integran la Lambda AdminMedia y todas son JWT', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminMedia');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    let n = 0;
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!key.startsWith('ANY /admin/media')) continue;
      expect(r['AuthorizationType'], key).toBe('JWT');
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      n++;
    }
    expect(n).toBe(2);
  });

  it('MEDIA_BUCKET referencia el bucket de MediaStack (no es un literal)', () => {
    const { stack, media } = build();
    const t = Template.fromStack(stack);
    const mt = Template.fromStack(media);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminMedia')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    expect(typeof vars['MEDIA_BUCKET']).toBe('object');
    const nombre = vars['MEDIA_BUCKET']!['Fn::ImportValue'] as string;
    const outputs = mt.toJSON().Outputs as Record<
      string,
      { Value: Json; Export?: { Name: string } }
    >;
    const out = Object.values(outputs).find((o) => o.Export?.Name === nombre);
    expect(out, 'exportación del bucket').toBeDefined();
    const idBucket = media.getLogicalId(media.bucket.node.defaultChild as never);
    expect(out!.Value['Ref']).toBe(idBucket);
  });

  it('S3_PUBLIC_ENDPOINT solo existe con emulador y apunta a localhost:<puerto de Floci>', () => {
    const vars = (emulated: boolean): Record<string, unknown> => {
      const t = synth({ emulated });
      return t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminMedia')]!.Properties
        .Environment.Variables;
    };
    expect(vars(false)['S3_PUBLIC_ENDPOINT']).toBeUndefined();
    expect(Object.keys(vars(false)).sort()).toEqual(['MEDIA_BUCKET']);
    expect(vars(true)['S3_PUBLIC_ENDPOINT']).toBe(`http://localhost:${FLOCI_API_PORT}`);
    expect(Object.keys(vars(true)).sort()).toEqual(['MEDIA_BUCKET', 'S3_PUBLIC_ENDPOINT']);
  });

  it('IAM: SOLO s3:PutObject sobre los 3 prefijos (sin Get/List/Delete, sin s3:*, sin Resource *)', () => {
    const { stack, media } = build();
    const t = Template.fromStack(stack);
    const mt = Template.fromStack(media);
    const s3 = sentenciasDe(t, 'AdminMedia').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('s3:')),
    );
    expect(s3, 'sin sentencias de S3 (prueba vacuosa)').toHaveLength(1);
    const st = s3[0]!;
    expect(st['Effect']).toBe('Allow');
    expect(lista(st['Action'])).toEqual(['s3:PutObject']);
    expect(st['Condition']).toBeUndefined();

    const recursos = lista(st['Resource']) as Json[];
    expect(recursos).toHaveLength(3);
    const nombreExport = (r: Json): string => {
      const partes = r['Fn::Join'][1] as unknown[];
      const imp = partes.find(
        (p) => typeof p === 'object' && p !== null && 'Fn::ImportValue' in p,
      ) as Json;
      return imp['Fn::ImportValue'] as string;
    };
    const sufijos = recursos.map((r) => {
      expect(JSON.stringify(r)).not.toBe('"*"');
      const partes = (r['Fn::Join'][1] as unknown[]).filter((p) => typeof p === 'string');
      return partes.join('');
    });
    expect(sufijos.sort()).toEqual(['/finishes/*', '/projects/*', '/stones/*']);
    // Y coinciden con las entidades de media de shared (si se agrega una carpeta allí, la
    // política debe seguirla; este test falla si no se deriva).
    expect(sufijos.sort()).toEqual(MEDIA_ENTITIES.map((e) => `/${e}/*`).sort());
    // Los 3 ARN parten del ARN del bucket de MediaStack.
    const outputs = mt.toJSON().Outputs as Record<
      string,
      { Value: Json; Export?: { Name: string } }
    >;
    for (const r of recursos) {
      const out = Object.values(outputs).find((o) => o.Export?.Name === nombreExport(r));
      expect(out?.Value['Fn::GetAtt']).toEqual([
        media.getLogicalId(media.bucket.node.defaultChild as never),
        'Arn',
      ]);
    }
  });

  it('IAM: ninguna sentencia de AdminMedia usa comodines, y fuera de S3 solo hay logs', () => {
    const t = synth();
    const todas = sentenciasDe(t, 'AdminMedia');
    for (const s of todas) {
      expect(JSON.stringify(s['Action'])).not.toContain('*');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      for (const a of lista(s['Action']) as string[])
        expect(a).toMatch(/^s3:PutObject$|^logs:|^xray:/);
    }
    const json = JSON.stringify(todas);
    for (const prohibida of [
      's3:GetObject',
      's3:DeleteObject',
      's3:ListBucket',
      's3:*',
      'dynamodb',
    ]) {
      expect(json).not.toContain(prohibida);
    }
  });

  it('las otras Lambdas (Health, AdminMe, AdminCatalog) no reciben permisos de S3', () => {
    const t = synth();
    for (const f of ['Health', 'AdminMe', 'AdminCatalog', 'AdminSettings']) {
      expect(JSON.stringify(sentenciasDe(t, f)), f).not.toContain('s3:');
    }
  });

  it('el bundle real de AdminMedia empaqueta S3 y el presigner (sin requires externos del SDK)', () => {
    // Sin omitir el bundling: esbuild local (sin Docker) genera el asset de cada Lambda.
    const app = new App();
    const deploy = {
      name: 'dev',
      account: undefined,
      region: 'us-east-1',
      emulated: false,
    } as const;
    const auth = new AuthStack(app, 'Auth', { deploy });
    const data = new DataStack(app, 'Data', { deploy });
    const media = new MediaStack(app, 'Media', {
      skipSharpCheck: true,
      deploy,
      allowedOrigins: ['http://localhost:5173'],
    });
    const publish = new PublishStack(app, 'Publish', { deploy });
    new ApiStack(app, 'Api', {
      deploy,
      userPool: auth.userPool,
      userPoolClient: auth.userPoolClient,
      mediaBucket: media.bucket,
      publishBucket: publish.bucket,
      tables: {
        stones: data.stones,
        projects: data.projects,
        finishes: data.finishes,
        services: data.services,
        settings: data.settings,
        auditLog: data.auditLog,
        publications: data.publications,
        freightConfig: data.freightConfig,
        quotes: data.quotes,
        counters: data.counters,
        postalCodes: data.postalCodes,
        routeCache: data.routeCache,
      },
    });
    const dir = app.synth().directory;
    const bundles = readdirSync(dir)
      .filter((d) => d.startsWith('asset.'))
      .map((d) => join(dir, d, 'index.js'))
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f, 'utf8'));
    const mediaBundle = bundles.find((b) => b.includes('media_upload_url_issued'));
    expect(mediaBundle, 'no se encontró el bundle de AdminMedia').toBeDefined();
    expect(mediaBundle).not.toMatch(
      /require\(["']@aws-sdk\/(client-s3|s3-request-presigner)["']\)/,
    );
    // Prueba de que SÍ trae el código del presigner (firma SigV4 con query-string).
    expect(mediaBundle).toContain('X-Amz-Signature');
  }, 60_000);

  it('en dev emulado y real, y en prod, la plantilla sigue sin custom resources', () => {
    const { stack } = build({ emulated: true });
    const tipos = Object.values(
      Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string }>,
    ).map((r) => r.Type);
    expect(tipos.filter((x) => x.startsWith('Custom::'))).toEqual([]);
  });
});

describe('ApiStack: Lambda AdminSettings', () => {
  const RUTAS = ['ANY /admin/settings', 'ANY /admin/settings/{proxy+}'];

  it('las 2 rutas de settings integran la Lambda AdminSettings y son JWT', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminSettings');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    let n = 0;
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!key.startsWith('ANY /admin/settings')) continue;
      expect(RUTAS).toContain(key);
      expect(r['AuthorizationType'], key).toBe('JWT');
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      n++;
    }
    expect(n).toBe(2);
  });

  it('el entorno tiene exactamente SETTINGS_TABLE y AUDIT_TABLE, como referencias a DataStack', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminSettings')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    expect(Object.keys(vars).sort()).toEqual(['AUDIT_TABLE', 'SETTINGS_TABLE']);
    const esperado: Record<string, unknown> = {
      SETTINGS_TABLE: data.settings,
      AUDIT_TABLE: data.auditLog,
    };
    for (const [nombre, tabla] of Object.entries(esperado)) {
      const idEsperado = data.getLogicalId((tabla as Table).node.defaultChild as CfnTable);
      expect(typeof vars[nombre], nombre).toBe('object'); // no es un literal
      expect(tablaDeImport(dt, vars[nombre]!), nombre).toBe(idEsperado);
    }
  });

  it('IAM EXACTA: GetItem en Settings; PutItem en Settings y en AuditLog solo dentro de una transacción', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const idDe = (tb: Table): string => data.getLogicalId(tb.node.defaultChild as CfnTable);
    const settings = idDe(data.settings);
    const auditoria = idDe(data.auditLog);

    const dynamo = sentenciasDe(t, 'AdminSettings').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('dynamodb:')),
    );
    expect(dynamo, 'sin sentencias de DynamoDB (prueba vacuosa)').toHaveLength(3);

    const lectura: Json[] = [];
    const escrituraSettings: Json[] = [];
    const escrituraAudit: Json[] = [];
    for (const s of dynamo) {
      expect(s['Effect']).toBe('Allow');
      for (const a of lista(s['Action']) as string[]) expect(a).not.toContain('*');
      for (const r of lista(s['Resource'])) expect(JSON.stringify(r)).not.toBe('"*"');
      const ids = tablasDeSentencia(dt, s);
      expect(ids, 'una sola tabla por sentencia').toHaveLength(1);
      const [tabla] = ids;
      if (lista(s['Action']).includes('dynamodb:GetItem')) {
        lectura.push(s);
        expect(tabla).toBe(settings);
      } else if (tabla === settings) escrituraSettings.push(s);
      else if (tabla === auditoria) escrituraAudit.push(s);
      else throw new Error(`sentencia sobre una tabla inesperada: ${String(tabla)}`);
    }

    // Defensa en profundidad: solo las tres filas conocidas (PUBLIC, MAIL y QUOTING, el IVA por
    // defecto). Este es el ÚNICO rol que puede leer o escribir la fila QUOTING.
    const SOLO_FILAS_CONOCIDAS = {
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PUBLIC', 'MAIL', 'QUOTING'] },
    };
    // Lectura: SOLO GetItem (sin Scan, BatchGetItem ni Query), limitada a esas dos filas.
    expect(lectura).toHaveLength(1);
    expect(lista(lectura[0]!['Action'])).toEqual(['dynamodb:GetItem']);
    expect(lectura[0]!['Condition']).toEqual(SOLO_FILAS_CONOCIDAS);
    // Escritura de Settings: SOLO PutItem, dentro de una transacción y solo esas dos filas.
    expect(escrituraSettings).toHaveLength(1);
    expect(lista(escrituraSettings[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    expect(escrituraSettings[0]!['Condition']).toEqual({
      ...CONDICION_TRANSACCION,
      ...SOLO_FILAS_CONOCIDAS,
    });
    // Auditoría append-only: SOLO PutItem, dentro de una transacción.
    expect(escrituraAudit).toHaveLength(1);
    expect(lista(escrituraAudit[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    expect(escrituraAudit[0]!['Condition']).toEqual(CONDICION_TRANSACCION);
  });

  it('IAM: fuera de DynamoDB solo logs; sin S3, tablas de catálogo ni comodines', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const todas = sentenciasDe(t, 'AdminSettings');
    for (const s of todas) {
      expect(JSON.stringify(s['Action'])).not.toContain('*');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      const acciones = lista(s['Action']) as string[];
      if (!acciones.some((a) => a.startsWith('dynamodb:'))) {
        for (const a of acciones) expect(a).toMatch(/^logs:|^xray:/);
      }
    }
    expect(JSON.stringify(todas)).not.toContain('s3:');
    const catalogo = [data.stones, data.projects, data.finishes, data.services].map((tb) =>
      data.getLogicalId(tb.node.defaultChild as CfnTable),
    );
    for (const s of todas) {
      if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
      for (const id of tablasDeSentencia(dt, s)) expect(catalogo).not.toContain(id);
    }
  });

  it('las otras Lambdas (Health, AdminMe, AdminCatalog, AdminMedia) NO ganan permisos sobre Settings', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const settings = data.getLogicalId(data.settings.node.defaultChild as CfnTable);
    for (const f of ['Health', 'AdminMe', 'AdminCatalog', 'AdminMedia']) {
      for (const s of sentenciasDe(t, f)) {
        if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
        expect(tablasDeSentencia(dt, s), f).not.toContain(settings);
      }
      const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
      const vars = Object.keys(fn.Properties.Environment?.Variables ?? {});
      expect(vars, f).not.toContain('SETTINGS_TABLE');
    }
  });

  it('el bundle real de AdminSettings empaqueta zod y shared; solo el SDK de AWS queda externo (lo trae el runtime)', () => {
    const app = new App();
    const deploy = {
      name: 'dev',
      account: undefined,
      region: 'us-east-1',
      emulated: false,
    } as const;
    const auth = new AuthStack(app, 'Auth', { deploy });
    const data = new DataStack(app, 'Data', { deploy });
    const media = new MediaStack(app, 'Media', {
      skipSharpCheck: true,
      deploy,
      allowedOrigins: ['http://localhost:5173'],
    });
    const publish = new PublishStack(app, 'Publish', { deploy });
    new ApiStack(app, 'Api', {
      deploy,
      userPool: auth.userPool,
      userPoolClient: auth.userPoolClient,
      mediaBucket: media.bucket,
      publishBucket: publish.bucket,
      tables: {
        stones: data.stones,
        projects: data.projects,
        finishes: data.finishes,
        services: data.services,
        settings: data.settings,
        auditLog: data.auditLog,
        publications: data.publications,
        freightConfig: data.freightConfig,
        quotes: data.quotes,
        counters: data.counters,
        postalCodes: data.postalCodes,
        routeCache: data.routeCache,
      },
    });
    const dir = app.synth().directory;
    const bundles = readdirSync(dir)
      .filter((d) => d.startsWith('asset.'))
      .map((d) => join(dir, d, 'index.js'))
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f, 'utf8'));
    const bundle = bundles.find((b) => b.includes('settings_write'));
    expect(bundle, 'no se encontró el bundle de AdminSettings').toBeDefined();
    const externos = [...(bundle as string).matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]!);
    for (const e of externos) expect(e, `require externo ${e}`).toMatch(/^@aws-sdk\/|^node:/);
    expect(bundle).not.toContain('@canteras/shared');
  }, 60_000);
});

describe('ApiStack: Lambda AdminPublish', () => {
  const RUTAS = [
    'ANY /admin/publish',
    'ANY /admin/publish/{proxy+}',
    'ANY /admin/publications',
    'ANY /admin/publications/{proxy+}',
  ];
  const ARN_INDICE = `/index/${AUDIT_SCOPE_INDEX}`;

  it('las 4 rutas de publicación integran la Lambda AdminPublish y todas son JWT', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminPublish');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    const vistas: string[] = [];
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!key.startsWith('ANY /admin/publi')) continue;
      expect(r['AuthorizationType'], key).toBe('JWT');
      expect(r['AuthorizerId'], key).toBeDefined();
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      vistas.push(key);
    }
    expect(vistas.sort()).toEqual([...RUTAS].sort());
  });

  it('la invariante de seguridad sigue verde con las rutas nuevas (solo GET /health y POST /quotes son públicas)', () => {
    for (const emulated of [false, true]) {
      expect(problemasDeSeguridad(synth({ emulated }))).toEqual([]);
    }
  });

  it('el entorno referencia las tablas y el bucket (no literales); SITE_DISTRIBUTION_ID solo si se pasa', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminPublish')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    expect(Object.keys(vars).sort()).toEqual(
      [
        'AUDIT_SCOPE_INDEX',
        'AUDIT_TABLE',
        'FINISHES_TABLE',
        'PROJECTS_TABLE',
        'PUBLICATIONS_TABLE',
        'PUBLISH_BUCKET',
        'SERVICES_TABLE',
        'SETTINGS_TABLE',
        'STONES_TABLE',
      ].sort(),
    );
    expect(vars['AUDIT_SCOPE_INDEX']).toBe(AUDIT_SCOPE_INDEX);
    const esperado: Record<string, unknown> = {
      STONES_TABLE: data.stones,
      PROJECTS_TABLE: data.projects,
      FINISHES_TABLE: data.finishes,
      SERVICES_TABLE: data.services,
      SETTINGS_TABLE: data.settings,
      PUBLICATIONS_TABLE: data.publications,
      AUDIT_TABLE: data.auditLog,
    };
    for (const [nombre, tabla] of Object.entries(esperado)) {
      const idEsperado = data.getLogicalId((tabla as Table).node.defaultChild as CfnTable);
      expect(typeof vars[nombre], nombre).toBe('object');
      expect(tablaDeImport(dt, vars[nombre]!), nombre).toBe(idEsperado);
    }
    expect(typeof vars['PUBLISH_BUCKET']).toBe('object');

    const conSitio = synth({ siteDistributionId: 'E1ABCDEF' });
    const v2 = conSitio.findResources('AWS::Lambda::Function')[idFuncion(conSitio, 'AdminPublish')]!
      .Properties.Environment.Variables as Record<string, unknown>;
    expect(v2['SITE_DISTRIBUTION_ID']).toBe('E1ABCDEF');
  });

  it('PUBLISH_BUCKET apunta al bucket de PublishStack (no al de media)', () => {
    const { stack, publish } = build();
    const t = Template.fromStack(stack);
    const pt = Template.fromStack(publish);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminPublish')]!;
    const nombre = fn.Properties.Environment.Variables['PUBLISH_BUCKET'][
      'Fn::ImportValue'
    ] as string;
    const outputs = pt.toJSON().Outputs as Record<
      string,
      { Value: Json; Export?: { Name: string } }
    >;
    const out = Object.values(outputs).find((o) => o.Export?.Name === nombre);
    expect(out, 'exportación del bucket de publicación').toBeDefined();
    expect(out!.Value['Ref']).toBe(publish.getLogicalId(publish.bucket.node.defaultChild as never));
  });

  /** Sentencias de DynamoDB agrupadas por tabla de DataStack. */
  function dynamoPorTabla(sitio?: string) {
    const { stack, data } = build(sitio ? { siteDistributionId: sitio } : {});
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const porId = new Map<string, Json[]>();
    const sobreIndice: Json[] = [];
    for (const s of sentenciasDe(t, 'AdminPublish')) {
      if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
      const recursos = lista(s['Resource']);
      if (recursos.some((r) => JSON.stringify(r).includes(ARN_INDICE))) {
        sobreIndice.push(s);
        continue;
      }
      const ids = tablasDeSentencia(dt, s);
      expect(ids, 'una sola tabla por sentencia (salvo las 4 entidades)').not.toHaveLength(0);
      for (const id of ids) porId.set(id, [...(porId.get(id) ?? []), s]);
    }
    const idDe = (tb: Table): string => data.getLogicalId(tb.node.defaultChild as CfnTable);
    return { t, data, porId, sobreIndice, idDe, stack };
  }

  it('IAM DynamoDB EXACTA: Scan en las 4 entidades; GetItem de Settings solo la clave PUBLIC', () => {
    const { data, porId, idDe } = dynamoPorTabla();
    for (const tb of [data.stones, data.projects, data.finishes, data.services]) {
      const ss = porId.get(idDe(tb))!;
      expect(ss, 'entidad').toHaveLength(1);
      expect(lista(ss[0]!['Action'])).toEqual(['dynamodb:Scan']);
      expect(ss[0]!['Condition']).toBeUndefined();
    }
    const settings = porId.get(idDe(data.settings))!;
    expect(settings).toHaveLength(1);
    expect(lista(settings[0]!['Action'])).toEqual(['dynamodb:GetItem']);
    // La fila MAIL (plantillas de correo) NO se puede leer con este rol.
    expect(settings[0]!['Condition']).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PUBLIC'] },
    });
    // La fila QUOTING (IVA por defecto) tampoco: no debe poder publicarse.
    expect(JSON.stringify(settings[0])).not.toContain('QUOTING');
  });

  it('IAM DynamoDB EXACTA: Publications lee con GetItem/BatchGetItem y escribe PutItem solo en transacción', () => {
    const { data, porId, idDe } = dynamoPorTabla();
    const ss = porId.get(idDe(data.publications))!;
    expect(ss).toHaveLength(2);
    const lectura = ss.find((s) => s['Condition'] === undefined)!;
    const escritura = ss.find((s) => s['Condition'] !== undefined)!;
    expect((lista(lectura['Action']) as string[]).sort()).toEqual([
      'dynamodb:BatchGetItem',
      'dynamodb:GetItem',
    ]);
    expect(lista(escritura['Action'])).toEqual(['dynamodb:PutItem']);
    expect(escritura['Condition']).toEqual(CONDICION_TRANSACCION);
  });

  it('IAM DynamoDB EXACTA: AuditLog solo PutItem en transacción; el índice solo Query', () => {
    const { data, porId, idDe, sobreIndice } = dynamoPorTabla();
    const audit = porId.get(idDe(data.auditLog))!;
    expect(audit).toHaveLength(1);
    expect(lista(audit[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    expect(audit[0]!['Condition']).toEqual(CONDICION_TRANSACCION);
    // Query solo sobre el GSI disperso (no sobre la tabla base): sin lectura de antes/después.
    expect(sobreIndice).toHaveLength(1);
    expect(lista(sobreIndice[0]!['Action'])).toEqual(['dynamodb:Query']);
    expect(lista(sobreIndice[0]!['Resource'])).toHaveLength(1);
    expect(sobreIndice[0]!['Condition']).toBeUndefined();
  });

  it('IAM DynamoDB: ninguna otra tabla (ni Counters) y ninguna acción de más', () => {
    const { data, porId, idDe } = dynamoPorTabla();
    const permitidas = [
      data.stones,
      data.projects,
      data.finishes,
      data.services,
      data.settings,
      data.publications,
      data.auditLog,
    ].map(idDe);
    expect([...porId.keys()].sort()).toEqual([...permitidas].sort());
    expect(porId.has(idDe(data.counters))).toBe(false);
    for (const ss of porId.values()) {
      for (const s of ss) {
        expect(s['Effect']).toBe('Allow');
        for (const a of lista(s['Action']) as string[]) {
          expect(a).not.toContain('*');
          expect(a).not.toMatch(/DeleteItem|UpdateItem|BatchWriteItem|TransactWriteItems|Query$/);
        }
      }
    }
  });

  it('IAM S3: solo GetObject y PutObject bajo published/* del bucket de publicación; sin listado ni borrado', () => {
    const { t } = dynamoPorTabla();
    const s3 = sentenciasDe(t, 'AdminPublish').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('s3:')),
    );
    expect(s3).toHaveLength(1);
    expect((lista(s3[0]!['Action']) as string[]).sort()).toEqual(['s3:GetObject', 's3:PutObject']);
    const recursos = lista(s3[0]!['Resource']);
    expect(recursos).toHaveLength(1);
    const texto = JSON.stringify(recursos[0]);
    expect(texto).toContain('/published/*');
    expect(texto).not.toBe('"*"');
    // Sin acceso al prefijo de fotos ni a la raíz del bucket.
    expect(texto).not.toMatch(/stones|projects|finishes/);
    expect(JSON.stringify(s3)).not.toMatch(/s3:(List|Delete)|s3:\*/);
  });

  it('IAM: sin CloudFront cuando no hay distribución; con ella, CreateInvalidation sobre ESA distribución', () => {
    const sin = dynamoPorTabla();
    expect(JSON.stringify(sentenciasDe(sin.t, 'AdminPublish'))).not.toContain('cloudfront:');

    const con = dynamoPorTabla('E1ABCDEF');
    const cf = sentenciasDe(con.t, 'AdminPublish').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('cloudfront:')),
    );
    expect(cf).toHaveLength(1);
    expect(lista(cf[0]!['Action'])).toEqual(['cloudfront:CreateInvalidation']);
    const recurso = JSON.stringify(cf[0]!['Resource']);
    expect(recurso).toContain('distribution/E1ABCDEF');
    expect(recurso).not.toContain('distribution/*');
  });

  it('IAM: fuera de DynamoDB, S3 y CloudFront solo logs; sin comodines', () => {
    const { t } = dynamoPorTabla('E1ABCDEF');
    for (const s of sentenciasDe(t, 'AdminPublish')) {
      expect(JSON.stringify(s['Action'])).not.toContain('*');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      const acciones = lista(s['Action']) as string[];
      if (!acciones.some((a) => /^(dynamodb|s3|cloudfront):/.test(a))) {
        for (const a of acciones) expect(a).toMatch(/^logs:|^xray:/);
      }
    }
  });

  it('las otras Lambdas NO ganan permisos sobre Publications, el bucket de publicación ni CloudFront', () => {
    const { stack, data } = build({ siteDistributionId: 'E1ABCDEF' });
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const pub = data.getLogicalId(data.publications.node.defaultChild as CfnTable);
    for (const f of ['Health', 'AdminMe', 'AdminCatalog', 'AdminMedia', 'AdminSettings']) {
      const ss = sentenciasDe(t, f);
      expect(JSON.stringify(ss), f).not.toContain('cloudfront:');
      expect(JSON.stringify(ss), f).not.toContain('/published/');
      for (const s of ss) {
        if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
        if (JSON.stringify(s['Resource']).includes(ARN_INDICE))
          throw new Error(`${f} lee el índice`);
        expect(tablasDeSentencia(dt, s), f).not.toContain(pub);
      }
      const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
      const vars = Object.keys(fn.Properties.Environment?.Variables ?? {});
      for (const v of ['PUBLISH_BUCKET', 'PUBLICATIONS_TABLE', 'SITE_DISTRIBUTION_ID']) {
        expect(vars, `${f} ${v}`).not.toContain(v);
      }
    }
  });
});

describe('ApiStack: throttling por ruta de media', () => {
  it('la etapa $default limita las 2 rutas de media a 1 rps / ráfaga 2 y conserva el default 10/20', () => {
    const t = synth();
    const stage = Object.values(t.findResources('AWS::ApiGatewayV2::Stage'))[0]!;
    expect(stage.Properties.DefaultRouteSettings).toEqual({
      ThrottlingRateLimit: 10,
      ThrottlingBurstLimit: 20,
    });
    expect(stage.Properties.RouteSettings).toEqual({
      'ANY /admin/media': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 2 },
      'ANY /admin/media/{proxy+}': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 2 },
      'POST /quotes': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 2 },
      'ANY /admin/metrics': { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 },
      'ANY /admin/metrics/{proxy+}': { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 },
    });
  });

  it('las claves de RouteSettings coinciden exactamente con las rutas reales de media', () => {
    const t = synth();
    const stage = Object.values(t.findResources('AWS::ApiGatewayV2::Stage'))[0]!;
    const reales = rutas(t)
      .map((r) => r['RouteKey'] as string)
      .filter((k) => k.startsWith('ANY /admin/media'))
      .sort();
    expect(reales).toHaveLength(2);
    expect(Object.keys(stage.Properties.RouteSettings).sort()).toEqual(
      [...reales, 'POST /quotes', 'ANY /admin/metrics', 'ANY /admin/metrics/{proxy+}'].sort(),
    );
  });
});

describe('ApiStack: Lambda AdminFreight', () => {
  const RUTAS = [
    'ANY /admin/freight-config',
    'ANY /admin/freight-config/{proxy+}',
    'ANY /admin/freight',
    'ANY /admin/freight/{proxy+}',
  ];

  it('las 4 rutas de flete integran la Lambda AdminFreight y todas son JWT', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminFreight');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    const vistas: string[] = [];
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!key.startsWith('ANY /admin/freight')) continue;
      expect(r['AuthorizationType'], key).toBe('JWT');
      expect(r['AuthorizerId'], key).toBeDefined();
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      vistas.push(key);
    }
    expect(vistas.sort()).toEqual([...RUTAS].sort());
  });

  it('la invariante de seguridad sigue verde con las rutas nuevas (solo GET /health y POST /quotes son públicas)', () => {
    for (const emulated of [false, true]) {
      expect(problemasDeSeguridad(synth({ emulated }))).toEqual([]);
    }
  });

  it('el entorno referencia las 3 tablas (no literales)', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminFreight')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    expect(Object.keys(vars).sort()).toEqual([
      'AUDIT_TABLE',
      'FREIGHT_CONFIG_TABLE',
      'STONES_TABLE',
    ]);
    const esperado: Record<string, unknown> = {
      FREIGHT_CONFIG_TABLE: data.freightConfig,
      STONES_TABLE: data.stones,
      AUDIT_TABLE: data.auditLog,
    };
    for (const [nombre, tabla] of Object.entries(esperado)) {
      expect(tablaDeImport(dt, vars[nombre]!), nombre).toBe(
        data.getLogicalId((tabla as { node: { defaultChild: CfnTable } }).node.defaultChild),
      );
    }
  });

  function dynamoPorTabla() {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const porId = new Map<string, Json[]>();
    for (const s of sentenciasDe(t, 'AdminFreight')) {
      if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
      const ids = tablasDeSentencia(dt, s);
      expect(ids, 'una sola tabla por sentencia').toHaveLength(1);
      porId.set(ids[0]!, [...(porId.get(ids[0]!) ?? []), s]);
    }
    const idDe = (tb: Table): string => data.getLogicalId(tb.node.defaultChild as CfnTable);
    return { t, data, porId, idDe };
  }

  it('IAM EXACTA: FreightConfig lee con GetItem/BatchGetItem y escribe PutItem solo en transacción', () => {
    const { data, porId, idDe } = dynamoPorTabla();
    const ss = porId.get(idDe(data.freightConfig))!;
    expect(ss).toHaveLength(2);
    const lectura = ss.find((s) => s['Condition'] === undefined)!;
    const escritura = ss.find((s) => s['Condition'] !== undefined)!;
    expect((lista(lectura['Action']) as string[]).sort()).toEqual([
      'dynamodb:BatchGetItem',
      'dynamodb:GetItem',
    ]);
    expect(lista(escritura['Action'])).toEqual(['dynamodb:PutItem']);
    expect(escritura['Condition']).toEqual(CONDICION_TRANSACCION);
  });

  it('IAM EXACTA: Stones solo BatchGetItem (sin escritura, Scan ni Query)', () => {
    const { data, porId, idDe } = dynamoPorTabla();
    const ss = porId.get(idDe(data.stones))!;
    expect(ss).toHaveLength(1);
    expect(lista(ss[0]!['Action'])).toEqual(['dynamodb:BatchGetItem']);
    expect(ss[0]!['Condition']).toBeUndefined();
  });

  it('IAM EXACTA: AuditLog solo PutItem en transacción', () => {
    const { data, porId, idDe } = dynamoPorTabla();
    const ss = porId.get(idDe(data.auditLog))!;
    expect(ss).toHaveLength(1);
    expect(lista(ss[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    expect(ss[0]!['Condition']).toEqual(CONDICION_TRANSACCION);
  });

  it('IAM: solo esas 3 tablas, sin Counters, sin comodines y sin Scan/Query/Update/Delete', () => {
    const { t, data, porId, idDe } = dynamoPorTabla();
    expect([...porId.keys()].sort()).toEqual(
      [data.freightConfig, data.stones, data.auditLog].map(idDe).sort(),
    );
    expect(porId.has(idDe(data.counters))).toBe(false);
    for (const s of sentenciasDe(t, 'AdminFreight')) {
      expect(s['Effect']).toBe('Allow');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      for (const a of lista(s['Action']) as string[]) {
        expect(a).not.toContain('*');
        expect(a).not.toMatch(
          /Scan|Query|UpdateItem|DeleteItem|BatchWriteItem|TransactWriteItems|^s3:|^cloudfront:/,
        );
        // Fuera de DynamoDB solo logs.
        if (!a.startsWith('dynamodb:')) expect(a).toMatch(/^logs:|^xray:/);
      }
    }
  });

  it('las otras Lambdas NO ganan permisos sobre FreightConfig ni reciben su variable', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fc = data.getLogicalId(data.freightConfig.node.defaultChild as CfnTable);
    for (const f of [
      'Health',
      'AdminMe',
      'AdminCatalog',
      'AdminMedia',
      'AdminSettings',
      'AdminPublish',
      'AdminQuotes',
      'AdminMetrics',
    ]) {
      for (const s of sentenciasDe(t, f)) {
        if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
        if (lista(s['Resource']).some((r) => JSON.stringify(r).includes('/index/'))) continue;
        expect(tablasDeSentencia(dt, s), f).not.toContain(fc);
      }
      const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
      expect(Object.keys(fn.Properties.Environment?.Variables ?? {}), f).not.toContain(
        'FREIGHT_CONFIG_TABLE',
      );
    }
  });

  it('las rutas de administración de flete usan el throttling de la etapa (sin límite propio por ruta)', () => {
    const t = synth();
    const stage = Object.values(t.findResources('AWS::ApiGatewayV2::Stage'))[0]!;
    const keys = Object.keys(stage.Properties.RouteSettings ?? {});
    expect(keys.some((k) => k.includes('/admin/freight'))).toBe(false);
  });
});

describe('ApiStack: Lambda AdminQuotes', () => {
  const RUTAS = ['ANY /admin/quotes', 'ANY /admin/quotes/{proxy+}'];

  it('las 2 rutas de solicitudes integran la Lambda AdminQuotes y son JWT', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminQuotes');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    const vistas: string[] = [];
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!key.startsWith('ANY /admin/quotes')) continue;
      expect(r['AuthorizationType'], key).toBe('JWT');
      expect(r['AuthorizerId'], key).toBeDefined();
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      vistas.push(key);
    }
    expect(vistas.sort()).toEqual([...RUTAS].sort());
  });

  it('la invariante de seguridad sigue verde (solo GET /health y POST /quotes son públicas)', () => {
    for (const emulated of [false, true])
      expect(problemasDeSeguridad(synth({ emulated }))).toEqual([]);
  });

  it('el entorno referencia las tablas y nombra los 2 índices', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminQuotes')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    expect(Object.keys(vars).sort()).toEqual([
      'AUDIT_TABLE',
      'QUOTES_BY_DATE_INDEX',
      'QUOTES_BY_STATUS_INDEX',
      'QUOTES_TABLE',
      'SETTINGS_TABLE',
    ]);
    expect(vars['QUOTES_BY_STATUS_INDEX']).toBe('byStatus');
    expect(vars['QUOTES_BY_DATE_INDEX']).toBe('byDate');
    expect(tablaDeImport(dt, vars['QUOTES_TABLE']!)).toBe(
      data.getLogicalId(data.quotes.node.defaultChild as CfnTable),
    );
    expect(tablaDeImport(dt, vars['AUDIT_TABLE']!)).toBe(
      data.getLogicalId(data.auditLog.node.defaultChild as CfnTable),
    );
  });

  function sentencias() {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const ss = sentenciasDe(t, 'AdminQuotes').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('dynamodb:')),
    );
    const idDe = (tb: Table): string => data.getLogicalId(tb.node.defaultChild as CfnTable);
    return { t, dt, data, ss, idDe };
  }

  it('IAM EXACTA: GetItem en la tabla, Query solo en los 2 índices, PutItem solo en transacción', () => {
    const { dt, data, ss, idDe } = sentencias();
    const delIndice = ss.filter((s) => lista(s['Action']).includes('dynamodb:Query'));
    expect(delIndice).toHaveLength(1);
    expect(lista(delIndice[0]!['Action'])).toEqual(['dynamodb:Query']);
    expect(delIndice[0]!['Condition']).toBeUndefined();
    const recursos = lista(delIndice[0]!['Resource']).map((r) => JSON.stringify(r));
    expect(recursos).toHaveLength(2);
    expect(recursos.some((r) => r.includes('/index/byStatus'))).toBe(true);
    expect(recursos.some((r) => r.includes('/index/byDate'))).toBe(true);

    const deTabla = ss.filter((s) => !lista(s['Action']).includes('dynamodb:Query'));
    const quotes = deTabla.filter((s) => tablasDeSentencia(dt, s)[0] === idDe(data.quotes));
    expect(quotes).toHaveLength(2);
    const lectura = quotes.find((s) => s['Condition'] === undefined)!;
    const escritura = quotes.find((s) => s['Condition'] !== undefined)!;
    expect(lista(lectura['Action'])).toEqual(['dynamodb:GetItem']);
    expect(lista(escritura['Action'])).toEqual(['dynamodb:PutItem']);
    expect(escritura['Condition']).toEqual(CONDICION_TRANSACCION);

    const audit = deTabla.filter((s) => tablasDeSentencia(dt, s)[0] === idDe(data.auditLog));
    expect(audit).toHaveLength(1);
    expect(lista(audit[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    expect(audit[0]!['Condition']).toEqual(CONDICION_TRANSACCION);
  });

  it('IAM: solo Quotes, AuditLog y Settings (sin Counters ni Stones), sin comodines, sin Scan/Update/Delete/S3/SES por defecto', () => {
    const { t, dt, data, ss, idDe } = sentencias();
    const tablas = new Set(
      ss
        .filter((s) => !lista(s['Action']).includes('dynamodb:Query'))
        .map((s) => tablasDeSentencia(dt, s)[0]),
    );
    expect([...tablas].sort()).toEqual(
      [idDe(data.quotes), idDe(data.auditLog), idDe(data.settings)].sort(),
    );
    for (const s of sentenciasDe(t, 'AdminQuotes')) {
      expect(s['Effect']).toBe('Allow');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      for (const a of lista(s['Action']) as string[]) {
        expect(a).not.toContain('*');
        expect(a).not.toMatch(
          /Scan|UpdateItem|DeleteItem|BatchWriteItem|BatchGetItem|TransactWriteItems|^s3:|^ses:|^cloudfront:/,
        );
        if (!a.startsWith('dynamodb:')) expect(a).toMatch(/^logs:|^xray:/);
      }
    }
  });

  it('las otras Lambdas NO ganan permisos sobre Quotes ni reciben su variable', () => {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const q = data.getLogicalId(data.quotes.node.defaultChild as CfnTable);
    for (const f of [
      'Health',
      'AdminMe',
      'AdminCatalog',
      'AdminMedia',
      'AdminSettings',
      'AdminPublish',
      'AdminFreight',
    ]) {
      for (const s of sentenciasDe(t, f)) {
        if (!lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'))) continue;
        expect(JSON.stringify(s['Resource']), f).not.toContain('/index/byStatus');
        expect(JSON.stringify(s['Resource']), f).not.toContain('/index/byDate');
        if (lista(s['Resource']).some((r) => JSON.stringify(r).includes('/index/'))) continue;
        expect(tablasDeSentencia(dt, s), f).not.toContain(q);
      }
      const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
      expect(Object.keys(fn.Properties.Environment?.Variables ?? {}), f).not.toContain(
        'QUOTES_TABLE',
      );
    }
  });

  it('usa el throttling de la etapa (sin límite propio por ruta de administración)', () => {
    const stage = Object.values(synth().findResources('AWS::ApiGatewayV2::Stage'))[0]!;
    expect(
      Object.keys(stage.Properties.RouteSettings ?? {}).some((k) => k.includes('/admin/quotes')),
    ).toBe(false);
  });
});

describe('ApiStack: CORS expone las cabeceras del CSV', () => {
  it('exposeHeaders incluye x-export-truncated, x-export-skipped y content-disposition', () => {
    const api = Object.values(synth().findResources('AWS::ApiGatewayV2::Api'))[0]!;
    const cors = api.Properties.CorsConfiguration as { ExposeHeaders?: string[] };
    expect([...(cors.ExposeHeaders ?? [])].sort()).toEqual([
      'content-disposition',
      'x-export-skipped',
      'x-export-truncated',
    ]);
  });
});

describe('ApiStack: AdminQuotes envía cotizaciones (3.3b)', () => {
  const IDENTIDAD = 'arn:aws:ses:us-east-1:123456789012:identity/ventas@example.com';
  // Sentencias de DynamoDB sobre TABLAS (sin la de Query, que apunta a ARNs de índice).
  const dyn = (ss: Json[]) =>
    ss.filter(
      (s) =>
        lista(s['Action']).some((a) => String(a).startsWith('dynamodb:')) &&
        !lista(s['Action']).includes('dynamodb:Query'),
    );

  function conEntorno(opts: BuildOptions) {
    const { stack, data } = build(opts);
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminQuotes')]!;
    const vars = fn.Properties.Environment.Variables as Record<string, Json>;
    return { t, dt, data, vars, ss: sentenciasDe(t, 'AdminQuotes') };
  }

  it('Settings: solo GetItem y únicamente las filas MAIL y PUBLIC (LeadingKeys)', () => {
    const { dt, data, ss } = conEntorno({});
    const id = data.getLogicalId(data.settings.node.defaultChild as CfnTable);
    const deSettings = dyn(ss).filter((s) => tablasDeSentencia(dt, s)[0] === id);
    expect(deSettings).toHaveLength(1);
    expect(lista(deSettings[0]!['Action'])).toEqual(['dynamodb:GetItem']);
    expect(deSettings[0]!['Condition']).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PUBLIC', 'MAIL'] },
    });
    // El IVA por defecto (fila QUOTING) solo lo preselecciona el dashboard: AdminQuotes no la lee.
    expect(JSON.stringify(deSettings[0])).not.toContain('QUOTING');
  });

  it('sin identidad SES ni emulador: sin transporte, sin permisos de SES (la ruta responde mail_not_configured)', () => {
    const { vars, ss } = conEntorno({});
    expect(vars['MAIL_TRANSPORT']).toBeUndefined();
    expect(vars['MAIL_OUTBOX_TABLE']).toBeUndefined();
    expect(JSON.stringify(ss)).not.toContain('ses:');
  });

  it('con identidad SES: MAIL_TRANSPORT=ses y ses:SendEmail SOLO sobre esa identidad', () => {
    const { vars, ss } = conEntorno({ sesIdentityArn: IDENTIDAD });
    expect(vars['MAIL_TRANSPORT']).toBe('ses');
    const ses = ss.filter((s) => lista(s['Action']).some((a) => String(a).startsWith('ses:')));
    expect(ses).toHaveLength(1);
    expect(lista(ses[0]!['Action'])).toEqual(['ses:SendEmail']);
    expect(ses[0]!['Resource']).toBe(IDENTIDAD);
    expect(ses[0]!['Effect']).toBe('Allow');
  });

  it('las otras Lambdas nunca reciben ses: ni MAIL_TRANSPORT', () => {
    const { stack } = build({ sesIdentityArn: IDENTIDAD });
    const t = Template.fromStack(stack);
    for (const f of [
      'Health',
      'AdminMe',
      'AdminCatalog',
      'AdminMedia',
      'AdminSettings',
      'AdminPublish',
      'AdminFreight',
    ]) {
      expect(JSON.stringify(sentenciasDe(t, f)), f).not.toContain('ses:');
      const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
      expect(Object.keys(fn.Properties.Environment?.Variables ?? {}), f).not.toContain(
        'MAIL_TRANSPORT',
      );
    }
  });

  it('una identidad SES con formato inválido (o comodín) se rechaza al sintetizar', () => {
    for (const bad of [
      '*',
      'arn:aws:ses:us-east-1:123456789012:*',
      'ventas@example.com',
      'arn:aws:s3:::bucket',
    ]) {
      expect(() => build({ sesIdentityArn: bad }), bad).toThrow(/identidad/i);
    }
  });

  it('con emulador: outbox en DynamoDB (PutItem solo en esa tabla) y sin permisos de SES', () => {
    const { vars, ss, dt, data } = conEntorno({ emulated: true, sesIdentityArn: IDENTIDAD });
    expect(vars['MAIL_TRANSPORT']).toBe('outbox');
    expect(tablaDeImport(dt, vars['MAIL_OUTBOX_TABLE']!)).toBe(
      data.getLogicalId(data.mailOutbox!.node.defaultChild as CfnTable),
    );
    expect(JSON.stringify(ss)).not.toContain('ses:');
    const out = dyn(ss).filter(
      (s) =>
        tablasDeSentencia(dt, s)[0] ===
        data.getLogicalId(data.mailOutbox!.node.defaultChild as CfnTable),
    );
    expect(out).toHaveLength(1);
    expect(lista(out[0]!['Action'])).toEqual(['dynamodb:PutItem']);
  });

  it('sesRecipientIdentityArns (sandbox): se agregan al mismo permiso ses:SendEmail, vacía por defecto', () => {
    const dest = 'arn:aws:ses:us-east-1:123456789012:identity/cliente@example.com';
    const { ss } = conEntorno({ sesIdentityArn: IDENTIDAD, sesRecipientIdentityArns: [dest] });
    const ses = ss.filter((s) => lista(s['Action']).some((a) => String(a).startsWith('ses:')));
    expect(ses).toHaveLength(1);
    expect(lista(ses[0]!['Action'])).toEqual(['ses:SendEmail']);
    expect(lista(ses[0]!['Resource'])).toEqual([IDENTIDAD, dest]);
    // Por defecto (vacía): solo la identidad del remitente.
    const base = conEntorno({ sesIdentityArn: IDENTIDAD, sesRecipientIdentityArns: [] }).ss.filter(
      (s) => lista(s['Action']).some((a) => String(a).startsWith('ses:')),
    );
    expect(base[0]!['Resource']).toBe(IDENTIDAD);
  });

  it('sesRecipientIdentityArns se valida igual que el remitente (sin comodines) y no aplica con emulador', () => {
    for (const bad of [
      '*',
      'arn:aws:ses:us-east-1:123456789012:identity/*',
      'cliente@example.com',
    ]) {
      expect(
        () => build({ sesIdentityArn: IDENTIDAD, sesRecipientIdentityArns: [bad] }),
        bad,
      ).toThrow(/identidad/i);
    }
    const emu = conEntorno({
      emulated: true,
      sesIdentityArn: IDENTIDAD,
      sesRecipientIdentityArns: ['arn:aws:ses:us-east-1:123456789012:identity/cliente@example.com'],
    });
    expect(JSON.stringify(emu.ss)).not.toContain('ses:');
  });

  it('la ruta de envío (POST /admin/quotes/{id}/send) cae bajo las rutas JWT existentes', () => {
    expect(problemasDeSeguridad(synth({ sesIdentityArn: IDENTIDAD }))).toEqual([]);
    const keys = rutas(synth()).map((r) => r['RouteKey']);
    expect(keys).toContain('ANY /admin/quotes/{proxy+}');
  });
});

// ---------------------------------------------------------------------------------------------
// Lambda QuotesCreate: `POST /quotes` PÚBLICO (sin authorizer) que escribe en la base y manda correos.
// ---------------------------------------------------------------------------------------------

describe('ApiStack: Lambda QuotesCreate (ruta pública)', () => {
  const IDENTIDAD = 'arn:aws:ses:us-east-1:123456789012:identity/ventas@example.com';
  const PARAM = '/canteras/dev/turnstile-secret';
  const OTRAS = [
    'Health',
    'AdminMe',
    'AdminCatalog',
    'AdminMedia',
    'AdminSettings',
    'AdminPublish',
    'AdminFreight',
    'AdminQuotes',
  ];

  function conEntorno(opts: BuildOptions = {}) {
    const { stack, data } = build(opts);
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'QuotesCreate')]!;
    const vars = (fn.Properties.Environment?.Variables ?? {}) as Record<string, Json>;
    return { t, dt, data, vars, ss: sentenciasDe(t, 'QuotesCreate') };
  }
  const idDe = (data: DataStack, tb: Table): string =>
    data.getLogicalId(tb.node.defaultChild as CfnTable);
  const esDynamo = (s: Json): boolean =>
    lista(s['Action']).some((a) => String(a).startsWith('dynamodb:'));

  it('`POST /quotes` es la única ruta de la Lambda, es pública explícita y no lleva authorizer', () => {
    const t = synth();
    const fn = idFuncion(t, 'QuotesCreate');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    const suyas = rutas(t).filter((r) => {
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      return JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri).includes(`"${fn}"`);
    });
    expect(suyas.map((r) => r['RouteKey'])).toEqual(['POST /quotes']);
    expect(suyas[0]!['AuthorizationType']).toBe('NONE');
    expect(suyas[0]!['AuthorizerId']).toBeUndefined();
  });

  it('el empaquetado incluye todo el SDK (versiones fijadas, incluido SSM)', () => {
    // `[]` = sin externos: no depende de la versión del SDK del runtime.
    const t = synth();
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'QuotesCreate')]!;
    expect(fn.Properties.Handler).toMatch(/handler$/);
    expect(fn.Properties.Runtime).toBe('nodejs22.x');
  });

  it('el entorno tiene exactamente las 7 tablas (como referencias, no literales) y ROUTE_PROVIDER', () => {
    const { vars, dt, data } = conEntorno();
    expect(Object.keys(vars).sort()).toEqual(
      [
        'COUNTERS_TABLE',
        'FREIGHT_CONFIG_TABLE',
        'POSTAL_CODES_TABLE',
        'QUOTES_TABLE',
        'ROUTE_CACHE_TABLE',
        'ROUTE_PROVIDER',
        'SETTINGS_TABLE',
        'STONES_TABLE',
      ].sort(),
    );
    const esperado: Record<string, Table> = {
      QUOTES_TABLE: data.quotes,
      COUNTERS_TABLE: data.counters,
      STONES_TABLE: data.stones,
      FREIGHT_CONFIG_TABLE: data.freightConfig,
      SETTINGS_TABLE: data.settings,
      POSTAL_CODES_TABLE: data.postalCodes,
      ROUTE_CACHE_TABLE: data.routeCache,
    };
    for (const [nombre, tabla] of Object.entries(esperado)) {
      expect(typeof vars[nombre], nombre).toBe('object');
      expect(tablaDeImport(dt, vars[nombre]!), nombre).toBe(idDe(data, tabla));
    }
  });

  it('IAM EXACTA de DynamoDB: 8 sentencias, ninguna de más', () => {
    const { dt, data, ss } = conEntorno();
    const dyn = ss.filter(esDynamo);
    const resumen = dyn
      .map((s) => ({
        tabla: tablasDeSentencia(dt, s),
        acciones: [...lista(s['Action'])].sort(),
        efecto: s['Effect'],
        condicion: s['Condition'] ?? null,
      }))
      .sort((a, b) => String(a.tabla).localeCompare(String(b.tabla)));
    const esperado = [
      {
        tabla: [idDe(data, data.quotes)],
        acciones: ['dynamodb:PutItem'],
        efecto: 'Allow',
        condicion: null,
      },
      {
        tabla: [idDe(data, data.counters)],
        acciones: ['dynamodb:UpdateItem'],
        efecto: 'Allow',
        condicion: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['folio#*', 'rate#*'] },
        },
      },
      {
        tabla: [idDe(data, data.counters)],
        acciones: ['dynamodb:GetItem'],
        efecto: 'Allow',
        condicion: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['folio#*'] } },
      },
      {
        tabla: [idDe(data, data.stones)],
        acciones: ['dynamodb:BatchGetItem'],
        efecto: 'Allow',
        condicion: null,
      },
      {
        tabla: [idDe(data, data.freightConfig)],
        acciones: ['dynamodb:GetItem'],
        efecto: 'Allow',
        condicion: null,
      },
      {
        tabla: [idDe(data, data.settings)],
        acciones: ['dynamodb:GetItem'],
        efecto: 'Allow',
        condicion: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PUBLIC'] } },
      },
      {
        tabla: [idDe(data, data.postalCodes)],
        acciones: ['dynamodb:GetItem'],
        efecto: 'Allow',
        condicion: null,
      },
      {
        tabla: [idDe(data, data.routeCache)],
        acciones: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        efecto: 'Allow',
        condicion: null,
      },
    ].sort((a, b) => String(a.tabla).localeCompare(String(b.tabla)));
    expect(resumen).toEqual(esperado);
  });

  it('Quotes: SOLO PutItem (sin Get/Query/Scan/Update/Delete)', () => {
    const { dt, data, ss } = conEntorno();
    const q = ss.filter(
      (s) => esDynamo(s) && tablasDeSentencia(dt, s).includes(idDe(data, data.quotes)),
    );
    expect(q).toHaveLength(1);
    expect(lista(q[0]!['Action'])).toEqual(['dynamodb:PutItem']);
    // Ningún ARN de índice.
    expect(JSON.stringify(q[0]!['Resource'])).not.toContain('/index/');
  });

  it('Counters: UpdateItem solo en `folio#*` y `rate#*`, y GetItem solo en `folio#*` (nunca sin condición ni con `*` solo)', () => {
    const { dt, data, ss } = conEntorno();
    const c = ss.filter(
      (s) => esDynamo(s) && tablasDeSentencia(dt, s).includes(idDe(data, data.counters)),
    );
    expect(c).toHaveLength(2);
    const porAccion = new Map(c.map((s) => [lista(s['Action']).join(','), s]));
    expect([...porAccion.keys()].sort()).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    for (const [accion, esperadas] of [
      ['dynamodb:UpdateItem', ['folio#*', 'rate#*']],
      ['dynamodb:GetItem', ['folio#*']],
    ] as const) {
      const cond = porAccion.get(accion)!['Condition'] as Json;
      expect(cond, accion).toBeDefined();
      expect(Object.keys(cond)).toEqual(['ForAllValues:StringLike']);
      const claves = cond['ForAllValues:StringLike']['dynamodb:LeadingKeys'] as string[];
      expect(claves, accion).toEqual(esperadas);
      expect(claves.every((k) => /^(folio|rate)#/.test(k) && k !== '*')).toBe(true);
    }
    // Ninguna otra acción (Put, Delete, Query, Scan, BatchWrite...) sobre Counters.
    const acciones = c.flatMap((s) => lista(s['Action']));
    expect(acciones.sort()).toEqual(['dynamodb:GetItem', 'dynamodb:UpdateItem']);
  });

  it('Settings: solo la fila PUBLIC (nunca MAIL)', () => {
    const { dt, data, ss } = conEntorno();
    const st = ss.filter(
      (s) => esDynamo(s) && tablasDeSentencia(dt, s).includes(idDe(data, data.settings)),
    );
    expect(st).toHaveLength(1);
    expect(st[0]!['Condition']).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PUBLIC'] },
    });
    expect(JSON.stringify(st[0])).not.toContain('MAIL');
    expect(JSON.stringify(st[0])).not.toContain('QUOTING');
  });

  it('sin comodines ni acciones peligrosas; fuera de DynamoDB solo hay logs y la ruta de Location (sin SES, SSM ni S3 por defecto)', () => {
    const { ss } = conEntorno();
    for (const s of ss) {
      expect(s['Effect']).toBe('Allow');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      for (const a of lista(s['Action']) as string[]) {
        expect(a).not.toContain('*');
        expect(a).not.toMatch(
          /Scan|Query|DeleteItem|BatchWriteItem|TransactWriteItems|ConditionCheckItem|^s3:|^ses:|^ssm:|^kms:|^cloudfront:|^sns:|^lambda:/,
        );
        if (!a.startsWith('dynamodb:'))
          expect(a).toMatch(/^logs:|^xray:|^geo-routes:CalculateRoutes$/);
      }
    }
  });

  describe('estimado de flete guardado en la solicitud (PostalCodes, RouteCache, Location)', () => {
    const arnPlano = (r: unknown): string =>
      JSON.stringify(r)
        .replace(/\{"Ref":"AWS::Partition"\}/g, '"aws"')
        .replace(/\{"Ref":"AWS::Region"\}/g, '"us-east-1"')
        .replace(/^\{"Fn::Join":\["",\[(.*)\]\]\}$/, '$1')
        .replace(/","/g, '')
        .replace(/^"|"$/g, '');

    it("ROUTE_PROVIDER es 'location' en AWS real (dev y prod) y 'haversine' con emulador", () => {
      expect(conEntorno({ emulated: false }).vars['ROUTE_PROVIDER']).toBe('location');
      expect(
        conEntorno({ name: 'prod', allowedOrigins: ['https://admin.ejemplo.mx'] }).vars[
          'ROUTE_PROVIDER'
        ],
      ).toBe('location');
      expect(conEntorno({ emulated: true }).vars['ROUTE_PROVIDER']).toBe('haversine');
    });

    it('PostalCodes: SOLO GetItem; RouteCache: SOLO GetItem y PutItem (sin Scan/Query/Update/Delete)', () => {
      const { dt, data, ss } = conEntorno();
      const accionesDe = (tb: Table) =>
        ss
          .filter((s) => esDynamo(s) && tablasDeSentencia(dt, s).includes(idDe(data, tb)))
          .flatMap((s) => lista(s['Action']) as string[])
          .sort();
      expect(accionesDe(data.postalCodes)).toEqual(['dynamodb:GetItem']);
      expect(accionesDe(data.routeCache)).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem']);
    });

    it('AWS real: geo-routes:CalculateRoutes SOLO sobre arn:aws:geo-routes:<región>::provider/default', () => {
      for (const opts of [
        {},
        { name: 'prod' as const, allowedOrigins: ['https://admin.ejemplo.mx'] },
      ]) {
        const { ss } = conEntorno(opts);
        const geo = ss.filter((s) => lista(s['Action']).some((a) => String(a).startsWith('geo-')));
        expect(geo).toHaveLength(1);
        expect(geo[0]!['Effect']).toBe('Allow');
        expect(lista(geo[0]!['Action'])).toEqual(['geo-routes:CalculateRoutes']);
        expect(geo[0]!['Condition']).toBeUndefined();
        const recursos = lista(geo[0]!['Resource']);
        expect(recursos).toHaveLength(1);
        expect(arnPlano(recursos[0])).toBe('arn:aws:geo-routes:us-east-1::provider/default');
      }
    });

    it('con emulador NO existe ningún permiso de geo-routes', () => {
      const { ss } = conEntorno({ emulated: true });
      expect(JSON.stringify(ss)).not.toContain('geo-');
    });
  });

  describe('captcha (Turnstile)', () => {
    describe('TURNSTILE_ALLOWED_HOSTNAMES (hostname de siteverify)', () => {
      it('con Turnstile real: SOLO los hostnames de SITE_ORIGINS (sin esquema ni puerto y sin el dashboard)', () => {
        const { vars } = conEntorno({
          turnstileSecretParam: PARAM,
          siteOrigins: ['https://www.ejemplo.mx', 'https://sitio.ejemplo.mx:8443'],
          allowedOrigins: ['https://admin.ejemplo.mx'],
        });
        expect(vars['TURNSTILE_ALLOWED_HOSTNAMES']).toBe('www.ejemplo.mx,sitio.ejemplo.mx');
      });

      it('en dev sin SITE_ORIGINS usa el origen local del sitio (localhost)', () => {
        const { vars } = conEntorno({ turnstileSecretParam: PARAM });
        expect(vars['TURNSTILE_ALLOWED_HOSTNAMES']).toBe('localhost');
      });

      it('sin verificador real (sin parámetro o con emulador) no existe', () => {
        expect(conEntorno().vars['TURNSTILE_ALLOWED_HOSTNAMES']).toBeUndefined();
        expect(
          conEntorno({ emulated: true, turnstileSecretParam: PARAM }).vars[
            'TURNSTILE_ALLOWED_HOSTNAMES'
          ],
        ).toBeUndefined();
      });

      it('en prod sin SITE_ORIGINS no hay lista (el sitio aún no existe) y no se inventa una', () => {
        const { vars } = conEntorno({
          name: 'prod',
          allowedOrigins: ['https://admin.ejemplo.mx'],
          turnstileSecretParam: '/canteras/prod/turnstile',
        });
        expect(vars['TURNSTILE_ALLOWED_HOSTNAMES']).toBeUndefined();
      });
    });

    it('con emulador: TURNSTILE_MODE=fake y NINGÚN permiso de SSM (aunque se pida un parámetro)', () => {
      for (const turnstileSecretParam of [undefined, PARAM]) {
        const { vars, ss } = conEntorno({
          emulated: true,
          ...(turnstileSecretParam ? { turnstileSecretParam } : {}),
        });
        expect(vars['TURNSTILE_MODE']).toBe('fake');
        expect(vars['TURNSTILE_SECRET_PARAM']).toBeUndefined();
        expect(JSON.stringify(ss)).not.toContain('ssm:');
      }
    });

    it('en AWS real el modo falso NO existe nunca (con o sin parámetro, dev o prod)', () => {
      for (const o of [
        {},
        { turnstileSecretParam: PARAM },
        { name: 'prod' as const, allowedOrigins: ['https://admin.ejemplo.mx'] },
        {
          name: 'prod' as const,
          allowedOrigins: ['https://admin.ejemplo.mx'],
          turnstileSecretParam: '/canteras/prod/turnstile',
        },
      ]) {
        const { vars } = conEntorno(o);
        expect(vars['TURNSTILE_MODE'], JSON.stringify(o)).toBeUndefined();
      }
    });

    it('en AWS real sin parámetro: ni variable ni permiso de SSM (la ruta falla cerrado)', () => {
      const { vars, ss } = conEntorno();
      expect(vars['TURNSTILE_SECRET_PARAM']).toBeUndefined();
      expect(JSON.stringify(ss)).not.toContain('ssm:');
    });

    it('en AWS real con parámetro: la variable lleva SOLO el nombre y ssm:GetParameter solo su ARN', () => {
      const { vars, ss } = conEntorno({ turnstileSecretParam: PARAM });
      expect(vars['TURNSTILE_SECRET_PARAM']).toBe(PARAM);
      const ssm = ss.filter((s) => lista(s['Action']).some((a) => String(a).startsWith('ssm:')));
      expect(ssm).toHaveLength(1);
      expect(lista(ssm[0]!['Action'])).toEqual(['ssm:GetParameter']);
      expect(ssm[0]!['Condition']).toBeUndefined();
      const recurso = JSON.stringify(ssm[0]!['Resource']);
      expect(recurso).toContain(':ssm:');
      // Región y cuenta de ESTE stack (referencias de CloudFormation o literales), nunca `*`.
      expect(recurso).toMatch(/AWS::Region|us-east-1/);
      expect(recurso).toMatch(/AWS::AccountId|\d{12}/);
      expect(recurso).toContain(`:parameter${PARAM}`);
      expect(recurso).not.toContain('*');
      expect(lista(ssm[0]!['Resource'])).toHaveLength(1);
    });

    it.each([
      '*',
      '/*',
      '/canteras/*',
      'sin-barra',
      '/a//b',
      '/termina/',
      '/con espacio',
      '/',
      '',
      '/a/b?c',
    ])('rechaza el nombre de parámetro %j al sintetizar', (nombre) => {
      if (nombre === '') {
        // Vacío = no configurado: no es un error (el helper de build lo omite).
        expect(() => build({})).not.toThrow();
        return;
      }
      expect(() => build({ turnstileSecretParam: nombre })).toThrow(
        /TURNSTILE_SECRET_PARAM|parámetro/i,
      );
    });

    it('en AWS real exige que el parámetro viva bajo /canteras/ (el límite de permisos solo deja leer ahí)', () => {
      expect(() => build({ turnstileSecretParam: '/otra/ruta/secreto' })).toThrow(/\/canteras\//);
      expect(() => build({ turnstileSecretParam: '/canteras-x/secreto' })).toThrow(/\/canteras\//);
      expect(() => build({ turnstileSecretParam: PARAM })).not.toThrow();
      // Con el emulador no hay límite de permisos: se conserva el comportamiento de siempre.
      expect(() =>
        build({ emulated: true, turnstileSecretParam: '/otra/ruta/secreto' }),
      ).not.toThrow();
    });

    it('ningún secreto en variables de entorno de ninguna Lambda', () => {
      for (const o of [
        {},
        { turnstileSecretParam: PARAM },
        { emulated: true },
        { siteBuildProjectName: BUILD_PROJECT },
      ]) {
        const { stack } = build({ sesIdentityArn: IDENTIDAD, ...o });
        const t = Template.fromStack(stack);
        for (const [id, fn] of Object.entries(t.findResources('AWS::Lambda::Function'))) {
          const vars = (fn.Properties.Environment?.Variables ?? {}) as Record<string, unknown>;
          for (const [k, v] of Object.entries(vars)) {
            // Son el NOMBRE de un parámetro SSM, no su valor.
            if (k === 'TURNSTILE_SECRET_PARAM') continue;
            expect(k, `${id} ${k}`).not.toMatch(/PASSWORD|TOKEN|API_?KEY|PRIVATE|CREDENTIAL/i);
            expect(k, `${id} ${k}`).not.toMatch(/SECRET/i);
            expect(JSON.stringify(v), `${id} ${k}`).not.toMatch(/0x4AAAA|sk_live|AKIA[A-Z0-9]{12}/);
          }
        }
      }
    });
  });

  describe('correo', () => {
    it('sin identidad SES ni emulador: sin transporte y sin permisos de SES', () => {
      const { vars, ss } = conEntorno();
      expect(vars['MAIL_TRANSPORT']).toBeUndefined();
      expect(vars['MAIL_OUTBOX_TABLE']).toBeUndefined();
      expect(JSON.stringify(ss)).not.toContain('ses:');
    });

    it('con identidad SES: MAIL_TRANSPORT=ses y ses:SendEmail SOLO sobre esa identidad', () => {
      const { vars, ss } = conEntorno({ sesIdentityArn: IDENTIDAD });
      expect(vars['MAIL_TRANSPORT']).toBe('ses');
      const ses = ss.filter((s) => lista(s['Action']).some((a) => String(a).startsWith('ses:')));
      expect(ses).toHaveLength(1);
      expect(lista(ses[0]!['Action'])).toEqual(['ses:SendEmail']);
      expect(ses[0]!['Resource']).toBe(IDENTIDAD);
    });

    it('sesRecipientIdentityArns se agrega al mismo permiso (sandbox)', () => {
      const dest = 'arn:aws:ses:us-east-1:123456789012:identity/cliente@example.com';
      const { ss } = conEntorno({ sesIdentityArn: IDENTIDAD, sesRecipientIdentityArns: [dest] });
      const ses = ss.filter((s) => lista(s['Action']).some((a) => String(a).startsWith('ses:')));
      expect(ses).toHaveLength(1);
      expect(lista(ses[0]!['Resource'])).toEqual([IDENTIDAD, dest]);
    });

    it('con emulador: outbox (PutItem solo en MailOutbox), sin SES', () => {
      const { vars, ss, dt, data } = conEntorno({ emulated: true, sesIdentityArn: IDENTIDAD });
      expect(vars['MAIL_TRANSPORT']).toBe('outbox');
      const outbox = idDe(data, data.mailOutbox!);
      expect(tablaDeImport(dt, vars['MAIL_OUTBOX_TABLE']!)).toBe(outbox);
      expect(JSON.stringify(ss)).not.toContain('ses:');
      const out = ss.filter((s) => esDynamo(s) && tablasDeSentencia(dt, s).includes(outbox));
      expect(out).toHaveLength(1);
      expect(lista(out[0]!['Action'])).toEqual(['dynamodb:PutItem']);
      expect(tablasDeSentencia(dt, out[0]!)).toEqual([outbox]);
    });

    it('el outbox existe solo con emulador (en AWS real no hay variable ni permiso sobre él)', () => {
      const { vars, ss } = conEntorno({ sesIdentityArn: IDENTIDAD });
      expect(vars['MAIL_OUTBOX_TABLE']).toBeUndefined();
      expect(JSON.stringify(ss)).not.toContain('MailOutbox');
    });

    it('identidades con formato inválido se rechazan (sin comodines)', () => {
      for (const bad of ['*', 'arn:aws:ses:us-east-1:123456789012:*', 'ventas@example.com']) {
        expect(() => build({ sesIdentityArn: bad }), bad).toThrow(/identidad/i);
        expect(
          () => build({ sesIdentityArn: IDENTIDAD, sesRecipientIdentityArns: [bad] }),
          bad,
        ).toThrow(/identidad/i);
      }
    });
  });

  describe('ADMIN_BASE_URL', () => {
    it('sin ella no hay variable; con ella pasa tal cual', () => {
      expect(conEntorno().vars['ADMIN_BASE_URL']).toBeUndefined();
      expect(conEntorno({ adminBaseUrl: 'https://admin.ejemplo.mx' }).vars['ADMIN_BASE_URL']).toBe(
        'https://admin.ejemplo.mx',
      );
      expect(conEntorno({ adminBaseUrl: 'http://localhost:5173' }).vars['ADMIN_BASE_URL']).toBe(
        'http://localhost:5173',
      );
    });

    it.each([
      'http://admin.ejemplo.mx',
      'javascript:alert(1)',
      'admin.ejemplo.mx',
      'https://admin.ejemplo.mx/ruta',
      'https://a@admin.ejemplo.mx',
    ])('rechaza %s', (u) => {
      expect(() => build({ adminBaseUrl: u })).toThrow(/ADMIN_BASE_URL/);
    });
  });

  describe('las demás Lambdas no ganan nada', () => {
    it('ninguna otra Lambda toca Counters ni recibe variables de captcha, enlace o contador', () => {
      for (const opts of [
        {},
        { turnstileSecretParam: PARAM, adminBaseUrl: 'https://admin.ejemplo.mx' },
      ]) {
        const { stack, data } = build({ sesIdentityArn: IDENTIDAD, ...opts });
        const t = Template.fromStack(stack);
        const dt = Template.fromStack(data);
        const contadores = idDe(data, data.counters);
        for (const f of OTRAS) {
          for (const s of sentenciasDe(t, f)) {
            if (!esDynamo(s)) continue;
            if (lista(s['Resource']).some((r) => JSON.stringify(r).includes('/index/'))) continue;
            expect(tablasDeSentencia(dt, s), f).not.toContain(contadores);
          }
          const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
          const vars = Object.keys(fn.Properties.Environment?.Variables ?? {});
          for (const v of [
            'COUNTERS_TABLE',
            'TURNSTILE_MODE',
            'TURNSTILE_SECRET_PARAM',
            'TURNSTILE_ALLOWED_HOSTNAMES',
            'ADMIN_BASE_URL',
          ]) {
            expect(vars, `${f} ${v}`).not.toContain(v);
          }
        }
      }
    });

    it('ninguna otra Lambda de la lista recibe geo-routes, ROUTE_PROVIDER ni acceso a PostalCodes/RouteCache', () => {
      for (const emulated of [false, true]) {
        const { stack, data } = build({ emulated });
        const t = Template.fromStack(stack);
        const dt = Template.fromStack(data);
        const ocultas = [idDe(data, data.postalCodes), idDe(data, data.routeCache)];
        for (const f of OTRAS) {
          expect(JSON.stringify(sentenciasDe(t, f)), f).not.toContain('geo-');
          for (const s of sentenciasDe(t, f)) {
            if (!esDynamo(s)) continue;
            if (lista(s['Resource']).some((r) => JSON.stringify(r).includes('/index/'))) continue;
            for (const tabla of tablasDeSentencia(dt, s)) expect(ocultas, f).not.toContain(tabla);
          }
          const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
          const vars = Object.keys(fn.Properties.Environment?.Variables ?? {});
          for (const v of ['ROUTE_PROVIDER', 'POSTAL_CODES_TABLE', 'ROUTE_CACHE_TABLE']) {
            expect(vars, `${f} ${v}`).not.toContain(v);
          }
        }
      }
    });

    it('ninguna otra Lambda recibe ssm: ni escritura directa (no transaccional) sobre Quotes', () => {
      const { stack, data } = build({ turnstileSecretParam: PARAM, sesIdentityArn: IDENTIDAD });
      const t = Template.fromStack(stack);
      const dt = Template.fromStack(data);
      const quotes = idDe(data, data.quotes);
      for (const f of OTRAS) {
        expect(JSON.stringify(sentenciasDe(t, f)), f).not.toContain('ssm:');
        for (const s of sentenciasDe(t, f)) {
          if (!esDynamo(s) || !lista(s['Action']).includes('dynamodb:PutItem')) continue;
          if (lista(s['Resource']).some((r) => JSON.stringify(r).includes('/index/'))) continue;
          if (tablasDeSentencia(dt, s).includes(quotes)) {
            expect(
              s['Condition'],
              `${f}: PutItem sobre Quotes debe ser solo en transacción`,
            ).toEqual(CONDICION_TRANSACCION);
          }
        }
      }
    });
  });

  describe('throttling por ruta', () => {
    it('POST /quotes limitada a 1 rps / ráfaga 2 y la etapa conserva 10/20', () => {
      const stage = Object.values(synth().findResources('AWS::ApiGatewayV2::Stage'))[0]!;
      expect(stage.Properties.DefaultRouteSettings).toEqual({
        ThrottlingRateLimit: 10,
        ThrottlingBurstLimit: 20,
      });
      expect(stage.Properties.RouteSettings['POST /quotes']).toEqual({
        ThrottlingRateLimit: 1,
        ThrottlingBurstLimit: 2,
      });
    });

    it('la clave coincide exactamente con la ruta real', () => {
      const t = synth();
      const stage = Object.values(t.findResources('AWS::ApiGatewayV2::Stage'))[0]!;
      const reales = rutas(t)
        .map((r) => r['RouteKey'] as string)
        .filter((k) => k.includes('/quotes') && !k.includes('/admin/'));
      expect(reales).toEqual(['POST /quotes']);
      expect(Object.keys(stage.Properties.RouteSettings)).toContain(reales[0]);
    });
  });
});

describe('ApiStack: CORS del sitio público (SITE_ORIGINS)', () => {
  const origenes = (t: Template): string[] =>
    (
      Object.values(t.findResources('AWS::ApiGatewayV2::Api'))[0]!.Properties
        .CorsConfiguration as Json
    )['AllowOrigins'];

  it('se UNE a la lista del dashboard, sin duplicados y conservando el orden', () => {
    const t = synth({
      name: 'prod',
      allowedOrigins: ['https://admin.ejemplo.mx'],
      siteOrigins: ['https://www.ejemplo.mx', 'https://admin.ejemplo.mx'],
    });
    expect(origenes(t)).toEqual(['https://admin.ejemplo.mx', 'https://www.ejemplo.mx']);
  });

  it('en dev, con SITE_ORIGINS explícito, reemplaza el origen por defecto del sitio (4321)', () => {
    expect(origenes(synth({ siteOrigins: ['https://sitio.ejemplo.mx'] }))).toEqual([
      'http://localhost:5173',
      'https://sitio.ejemplo.mx',
    ]);
  });

  it('en prod sin SITE_ORIGINS solo queda el dashboard (el sitio aún no llama a la API)', () => {
    expect(origenes(synth({ name: 'prod', allowedOrigins: ['https://admin.ejemplo.mx'] }))).toEqual(
      ['https://admin.ejemplo.mx'],
    );
  });

  it('nunca incluye *', () => {
    for (const o of [{}, { siteOrigins: ['https://a.mx'] }]) {
      expect(JSON.stringify(origenes(synth(o)))).not.toContain('*');
    }
  });

  it.each([
    'http://localhost:4321',
    'https://localhost:4321',
    'http://sitio.ejemplo.mx',
    '*',
    'https://*.ejemplo.mx',
    'https://sitio.ejemplo.mx/ruta',
    'sitio.ejemplo.mx',
    'https://127.0.0.1',
    'https://sitio.ejemplo.mx@evil.com',
    'null',
  ])('prod rechaza el origen del sitio %s', (o) => {
    expect(() =>
      synth({ name: 'prod', allowedOrigins: ['https://admin.ejemplo.mx'], siteOrigins: [o] }),
    ).toThrow(/origen/i);
    expect(() => validateSiteOrigins({ name: 'prod' }, [o])).toThrow(/origen/i);
  });

  it.each(['*', 'https://*.ejemplo.mx', 'null', 'file:///x', 'sitio.ejemplo.mx'])(
    'dev también rechaza %s',
    (o) => {
      expect(() => validateSiteOrigins({ name: 'dev' }, [o])).toThrow(/origen/i);
    },
  );

  it('validateSiteOrigins: dev por defecto 4321; prod sin valor = vacío; explícito se respeta', () => {
    expect(validateSiteOrigins({ name: 'dev' }, undefined)).toEqual(['http://localhost:4321']);
    expect(validateSiteOrigins({ name: 'prod' }, undefined)).toEqual([]);
    expect(validateSiteOrigins({ name: 'prod' }, [])).toEqual([]);
    expect(validateSiteOrigins({ name: 'dev' }, [])).toEqual([]);
    expect(validateSiteOrigins({ name: 'prod' }, ['https://www.ejemplo.mx'])).toEqual([
      'https://www.ejemplo.mx',
    ]);
  });

  it('allowHeaders sigue incluyendo content-type (el formulario manda JSON)', () => {
    const api = Object.values(synth().findResources('AWS::ApiGatewayV2::Api'))[0]!;
    expect(api.Properties.CorsConfiguration.AllowHeaders).toContain('content-type');
  });

  it('el CORS del sitio público cubre `POST /quotes` (el formulario manda POST desde el sitio)', () => {
    const t = synth({
      name: 'prod',
      allowedOrigins: ['https://admin.ejemplo.mx'],
      siteOrigins: ['https://www.ejemplo.mx'],
    });
    const cors = Object.values(t.findResources('AWS::ApiGatewayV2::Api'))[0]!.Properties
      .CorsConfiguration as Json;
    expect(cors['AllowOrigins']).toContain('https://www.ejemplo.mx');
    expect(cors['AllowMethods']).toContain('POST');
  });
});

describe('ApiStack: Lambda AdminMetrics (resumen del dashboard, solo lectura)', () => {
  const RUTAS = ['ANY /admin/metrics', 'ANY /admin/metrics/{proxy+}'];

  function conEntorno() {
    const { stack, data } = build();
    const t = Template.fromStack(stack);
    const dt = Template.fromStack(data);
    const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminMetrics')]!;
    const vars = (fn.Properties.Environment?.Variables ?? {}) as Record<string, Json>;
    const ss = sentenciasDe(t, 'AdminMetrics').filter((s) =>
      lista(s['Action']).some((a) => String(a).startsWith('dynamodb:')),
    );
    const idDe = (tb: Table): string => data.getLogicalId(tb.node.defaultChild as CfnTable);
    return { t, dt, data, vars, ss, idDe };
  }

  it('las 2 rutas integran la Lambda AdminMetrics y son JWT', () => {
    const t = synth();
    const fn = idFuncion(t, 'AdminMetrics');
    const integraciones = t.findResources('AWS::ApiGatewayV2::Integration');
    const vistas: string[] = [];
    for (const r of rutas(t)) {
      const key = r['RouteKey'] as string;
      if (!key.startsWith('ANY /admin/metrics')) continue;
      expect(r['AuthorizationType'], key).toBe('JWT');
      expect(r['AuthorizerId'], key).toBeDefined();
      const target = JSON.stringify(r['Target']);
      const idInt = Object.keys(integraciones).find((id) => target.includes(`"${id}"`))!;
      expect(JSON.stringify(integraciones[idInt]!.Properties.IntegrationUri), key).toContain(
        `"${fn}"`,
      );
      vistas.push(key);
    }
    expect(vistas.sort()).toEqual([...RUTAS].sort());
  });

  it('la invariante de seguridad sigue verde (no hay rutas públicas nuevas)', () => {
    for (const emulated of [false, true])
      expect(problemasDeSeguridad(synth({ emulated }))).toEqual([]);
  });

  it('el entorno trae solo las 3 variables (sin el índice por fecha) y referencia las tablas de DataStack', () => {
    const { dt, data, vars, idDe } = conEntorno();
    expect(Object.keys(vars).sort()).toEqual([
      'POSTAL_CODES_TABLE',
      'QUOTES_BY_STATUS_INDEX',
      'QUOTES_TABLE',
    ]);
    expect(vars['QUOTES_BY_STATUS_INDEX']).toBe('byStatus');
    expect(tablaDeImport(dt, vars['QUOTES_TABLE']!)).toBe(idDe(data.quotes));
    expect(tablaDeImport(dt, vars['POSTAL_CODES_TABLE']!)).toBe(idDe(data.postalCodes));
  });

  it('IAM EXACTA: Query SOLO sobre el índice byStatus de Quotes y BatchGetItem SOLO sobre PostalCodes', () => {
    const { dt, data, ss, idDe } = conEntorno();
    expect(ss).toHaveLength(2);
    const query = ss.find((s) => lista(s['Action']).includes('dynamodb:Query'))!;
    expect(lista(query['Action'])).toEqual(['dynamodb:Query']);
    expect(query['Condition']).toBeUndefined();
    const recursos = lista(query['Resource']).map((r) => JSON.stringify(r));
    expect(recursos).toHaveLength(1);
    expect(recursos[0]).toContain('/index/byStatus');
    expect(recursos.some((r) => r.includes('/index/byDate'))).toBe(false);
    // Todos los recursos son índices: ninguno es la tabla base.
    expect(recursos.every((r) => r.includes('/index/'))).toBe(true);

    const batch = ss.find((s) => lista(s['Action']).includes('dynamodb:BatchGetItem'))!;
    expect(lista(batch['Action'])).toEqual(['dynamodb:BatchGetItem']);
    expect(batch['Condition']).toBeUndefined();
    expect(tablasDeSentencia(dt, batch)).toEqual([idDe(data.postalCodes)]);
  });

  it('IAM: sin Scan, PutItem, UpdateItem, DeleteItem, GetItem, transacciones ni acceso a otros servicios', () => {
    const { t } = conEntorno();
    for (const s of sentenciasDe(t, 'AdminMetrics')) {
      expect(s['Effect']).toBe('Allow');
      expect(JSON.stringify(s['Resource'])).not.toBe('"*"');
      for (const a of lista(s['Action']) as string[]) {
        expect(a).not.toContain('*');
        expect(a).not.toMatch(
          /Scan|PutItem|UpdateItem|DeleteItem|BatchWriteItem|dynamodb:GetItem$|TransactWriteItems|TransactGetItems|^s3:|^ses:|^cloudfront:|^cognito/,
        );
        if (!a.startsWith('dynamodb:')) expect(a).toMatch(/^logs:|^xray:/);
      }
    }
  });

  it('no gana permisos sobre otras tablas (AuditLog, Settings, Counters, Stones...)', () => {
    const { dt, data, ss, idDe } = conEntorno();
    const tablas = ss
      .filter((s) => !lista(s['Action']).includes('dynamodb:Query'))
      .flatMap((s) => tablasDeSentencia(dt, s));
    expect(tablas).toEqual([idDe(data.postalCodes)]);
  });

  it('throttling propio por ruta: 2 rps / ráfaga 5, y la etapa conserva 10/20', () => {
    const stage = Object.values(synth().findResources('AWS::ApiGatewayV2::Stage'))[0]!;
    expect(stage.Properties.DefaultRouteSettings).toEqual({
      ThrottlingRateLimit: 10,
      ThrottlingBurstLimit: 20,
    });
    for (const k of RUTAS) {
      expect(stage.Properties.RouteSettings[k], k).toEqual({
        ThrottlingRateLimit: 2,
        ThrottlingBurstLimit: 5,
      });
    }
  });

  it('las otras Lambdas NO reciben las variables del resumen ni permisos de lectura de PostalCodes por él', () => {
    const { stack } = build();
    const t = Template.fromStack(stack);
    for (const f of ['Health', 'AdminMe', 'AdminCatalog', 'AdminMedia', 'AdminSettings']) {
      const fn = t.findResources('AWS::Lambda::Function')[idFuncion(t, f)]!;
      const vars = Object.keys(fn.Properties.Environment?.Variables ?? {});
      expect(vars, f).not.toContain('POSTAL_CODES_TABLE');
      expect(vars, f).not.toContain('QUOTES_BY_STATUS_INDEX');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// AdminPublish: reconstrucción del sitio con CodeBuild (solo AWS real).
// ---------------------------------------------------------------------------------------------

const BUILD_PROJECT = 'canteras-site-build-dev';

/**
 * TODAS las claves `codebuild:` que la referencia de autorización de IAM lista para
 * `codebuild:StartBuild`, salvo las que llevan una variable en el nombre (`…/${name}.value`), que no
 * se pueden escribir sin un nombre concreto. Transcritas de la fila `StartBuild` de
 * https://docs.aws.amazon.com/service-authorization/latest/reference/list_codebuild.html
 * (consultada el 2026-11-28).
 */
const OVERRIDE_KEYS = [
  'codebuild:artifacts',
  'codebuild:artifacts.bucketOwnerAccess',
  'codebuild:artifacts.encryptionDisabled',
  'codebuild:artifacts.location',
  'codebuild:autoRetryLimit',
  'codebuild:cache',
  'codebuild:cache.location',
  'codebuild:cache.modes',
  'codebuild:cache.type',
  'codebuild:encryptionKey',
  'codebuild:environment',
  'codebuild:environment.certificate',
  'codebuild:environment.computeType',
  'codebuild:environment.environmentVariables',
  'codebuild:environment.environmentVariables.name',
  'codebuild:environment.environmentVariables.value',
  'codebuild:environment.fleet.fleetArn',
  'codebuild:environment.image',
  'codebuild:environment.imagePullCredentialsType',
  'codebuild:environment.privilegedMode',
  'codebuild:environment.registryCredential',
  'codebuild:environment.registryCredential.credential',
  'codebuild:environment.registryCredential.credentialProvider',
  'codebuild:environment.type',
  'codebuild:logsConfig',
  'codebuild:logsConfig.s3Logs',
  'codebuild:logsConfig.s3Logs.bucketOwnerAccess',
  'codebuild:logsConfig.s3Logs.encryptionDisabled',
  'codebuild:logsConfig.s3Logs.location',
  'codebuild:logsConfig.s3Logs.status',
  'codebuild:secondaryArtifacts',
  'codebuild:secondaryArtifacts.artifactIdentifier',
  'codebuild:secondaryArtifacts.bucketOwnerAccess',
  'codebuild:secondaryArtifacts.encryptionDisabled',
  'codebuild:secondaryArtifacts.location',
  'codebuild:secondarySources',
  'codebuild:secondarySources.auth.resource',
  'codebuild:secondarySources.auth.type',
  'codebuild:secondarySources.buildStatusConfig.context',
  'codebuild:secondarySources.buildStatusConfig.targetUrl',
  'codebuild:secondarySources.buildspec',
  'codebuild:secondarySources.insecureSsl',
  'codebuild:secondarySources.location',
  'codebuild:secondarySources.sourceIdentifier',
  'codebuild:serviceRole',
  'codebuild:source',
  'codebuild:source.auth.resource',
  'codebuild:source.auth.type',
  'codebuild:source.buildStatusConfig.context',
  'codebuild:source.buildStatusConfig.targetUrl',
  'codebuild:source.buildspec',
  'codebuild:source.insecureSsl',
  'codebuild:source.location',
];

describe('ApiStack: AdminPublish reconstruye el sitio', () => {
  const varsPublish = (t: Template) =>
    t.findResources('AWS::Lambda::Function')[idFuncion(t, 'AdminPublish')]!.Properties.Environment
      .Variables as Record<string, unknown>;
  const codebuild = (t: Template, fn = 'AdminPublish') =>
    sentenciasDe(t, fn).filter((st) =>
      lista(st['Action']).some((a) => String(a).startsWith('codebuild:')),
    );
  const withProject = () => synth({ siteBuildProjectName: BUILD_PROJECT });
  const isProjectArn = (resource: unknown) => {
    const text = JSON.stringify(resource);
    expect(lista(resource)).toHaveLength(1);
    expect(text).toContain(':codebuild:');
    expect(text).toMatch(/AWS::AccountId|\d{12}/);
    expect(text).toContain(`:project/${BUILD_PROJECT}"`);
    expect(text).not.toContain('*');
  };

  it('sin la prop: ni variable ni permisos de CodeBuild', () => {
    const t = synth();
    expect(Object.keys(varsPublish(t)).filter((k) => k.startsWith('SITE_REBUILD_'))).toEqual([]);
    expect(codebuild(t)).toEqual([]);
  });

  it('en AWS real: UNA variable con el nombre del proyecto', () => {
    const v = varsPublish(withProject());
    expect(v['SITE_REBUILD_PROJECT']).toBe(BUILD_PROJECT);
    expect(Object.keys(v).filter((k) => k.startsWith('SITE_REBUILD_'))).toEqual([
      'SITE_REBUILD_PROJECT',
    ]);
  });

  it('el único Allow es codebuild:StartBuild sobre el ARN EXACTO del proyecto', () => {
    const allows = codebuild(withProject()).filter((st) => st['Effect'] === 'Allow');
    expect(allows).toHaveLength(1);
    expect(lista(allows[0]!['Action'])).toEqual(['codebuild:StartBuild']);
    expect(allows[0]!['Condition']).toBeUndefined();
    isProjectArn(allows[0]!['Resource']);
  });

  it('sin iam:PassRole, sin SSM ni KMS en AdminPublish', () => {
    const text = JSON.stringify(sentenciasDe(withProject(), 'AdminPublish'));
    for (const forbidden of ['iam:', 'ssm:', 'kms:', 'codebuild:*']) {
      expect(text).not.toContain(forbidden);
    }
  });

  it('defensa en profundidad: un Deny por cada override, con UNA sola clave y operador Null=false', () => {
    const denies = codebuild(withProject()).filter((st) => st['Effect'] === 'Deny');
    const keys = denies.map((st) => {
      expect(lista(st['Action'])).toEqual(['codebuild:StartBuild']);
      // `*`: más corto (el rol tiene un tope de tamaño) y más estricto.
      expect(st['Resource']).toBe('*');
      const condition = st['Condition'] as Record<string, Record<string, string>>;
      expect(Object.keys(condition)).toEqual(['Null']);
      // Varias claves en un mismo bloque se unen con AND: el Deny casi nunca aplicaría.
      const entries = Object.entries(condition['Null']!);
      expect(entries).toHaveLength(1);
      expect(entries[0]![1]).toBe('false');
      return entries[0]![0];
    });
    expect(keys.sort()).toEqual(OVERRIDE_KEYS);
    expect(keys).toHaveLength(53);
  });

  it('nunca niega por una clave que existe sin override (etiquetas o contexto global)', () => {
    const text = JSON.stringify(codebuild(withProject()));
    expect(text).not.toMatch(/aws:/);
    expect(text).not.toContain('${');
  });

  // Tope de IAM: la SUMA de las políticas inline de un rol no pasa de 10 240 caracteres (sin contar
  // espacios): https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html
  // Un synth no lo comprueba: el despliegue fallaría.
  it('las políticas inline de AdminPublish caben en el tope del rol (10 240 caracteres)', () => {
    const t = synth({ siteBuildProjectName: BUILD_PROJECT, siteDistributionId: 'E1ABCDEF234567' });
    // Cada referencia se sustituye por un ARN largo (peor caso).
    const worstCase = 'arn:aws:dynamodb:us-east-2:123456789012:table/' + 'x'.repeat(100);
    const flatten = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(flatten);
      if (typeof value !== 'object' || value === null) return value;
      const record = value as Record<string, unknown>;
      if ('Fn::Join' in record) {
        const [separator, parts] = record['Fn::Join'] as [string, unknown[]];
        return parts.map((part) => String(flatten(part))).join(separator);
      }
      if ('Fn::ImportValue' in record || 'Fn::GetAtt' in record) return worstCase;
      if ('Ref' in record) return 'us-gov-west-1x';
      return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, flatten(v)]));
    };
    const documents = Object.entries(t.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith('AdminPublish'))
      .map(([, p]) => JSON.stringify(flatten(p.Properties.PolicyDocument)));
    expect(documents.length).toBeGreaterThan(0);
    const total = documents.reduce((sum, d) => sum + d.replace(/\s/g, '').length, 0);
    expect(total).toBeLessThan(10_240);
  });

  it('ningún Deny es incondicional (bloquearía el StartBuild sin overrides)', () => {
    for (const st of codebuild(withProject()).filter((s) => s['Effect'] === 'Deny')) {
      expect(st['Condition']).toBeDefined();
    }
  });

  it('con emulador: ni variable ni permisos, aunque se pase la prop', () => {
    const t = synth({ emulated: true, siteBuildProjectName: BUILD_PROJECT });
    expect(Object.keys(varsPublish(t)).filter((k) => k.startsWith('SITE_REBUILD_'))).toEqual([]);
    expect(codebuild(t)).toEqual([]);
  });

  it('en prod también se puede configurar (su proyecto lleva su nombre)', () => {
    const t = synth({
      name: 'prod',
      allowedOrigins: ['https://admin.ejemplo.mx'],
      siteBuildProjectName: 'canteras-site-build-prod',
    });
    expect(varsPublish(t)['SITE_REBUILD_PROJECT']).toBe('canteras-site-build-prod');
  });

  it('ninguna otra Lambda recibe la variable ni permisos de CodeBuild', () => {
    const t = withProject();
    for (const [id, fn] of Object.entries(t.findResources('AWS::Lambda::Function'))) {
      if (id.includes('AdminPublish')) continue;
      const vars = Object.keys(fn.Properties.Environment?.Variables ?? {});
      expect(vars, id).not.toContain('SITE_REBUILD_PROJECT');
    }
    const policies = Object.entries(t.findResources('AWS::IAM::Policy'))
      .filter(([id]) => !id.includes('AdminPublish'))
      .map(([, p]) => p);
    expect(JSON.stringify(policies)).not.toContain('codebuild:');
  });

  it.each(['', 'a', '*', 'canteras-*', 'a/b', 'a b'])(
    'rechaza al sintetizar el nombre de proyecto %j',
    (siteBuildProjectName) => {
      expect(() => build({ siteBuildProjectName })).toThrow(/proyecto de CodeBuild/);
    },
  );
});

describe('ApiStack: orden entre la etapa y sus rutas', () => {
  // En AWS real, la etapa se rechaza (404) si RouteSettings nombra una ruta que aún no existe.
  it('la etapa depende de cada ruta nombrada en RouteSettings', () => {
    const template = synth();
    const [stage] = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'));
    const routes = Object.entries(template.findResources('AWS::ApiGatewayV2::Route'));
    const expected = Object.keys(stage?.Properties.RouteSettings ?? {}).map(
      (key) => routes.find(([, route]) => route.Properties.RouteKey === key)?.[0],
    );

    expect(expected.length).toBeGreaterThan(0);
    expect(expected).not.toContain(undefined);
    expect(stage?.DependsOn ?? []).toEqual(expect.arrayContaining(expected as string[]));
  });
});
