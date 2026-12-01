# Canteras Naturales

Sitio y tienda de cotizaciones de una cantera familiar de Puebla, México. Es un proyecto académico y de portafolio: el negocio es ficticio y todos los datos son de ejemplo.

## Estructura

- `apps/`: frontends: el sitio público (`apps/web`, Astro) y el dashboard del dueño (`apps/admin`, Vite + React).
- `packages/`: código compartido (dominio, UI). Son paquetes internos: se consumen directo desde `src/index.ts`, sin compilar ni generar `dist`.
- `services/`: Lambdas y API (TypeScript).
- `infra/`: infraestructura como código con AWS CDK.
- `content/`: seed inicial del catálogo (JSON).
- `scripts/`: scripts de apoyo (importaciones, cargas).

Regla de dependencias: `apps` y `services` dependen de `packages`; `packages` no depende de nada del repo; `infra` puede usar `@canteras/shared` (solo constantes y tipos), pero nunca `apps` ni `services`. El lint la hace cumplir, incluidos `import()` dinámicos y `require()`.

## Requisitos

Node `22.23.4` exacto, según `.nvmrc` (`engines.node`: `^22.12.0 || >=24`). En CI hay que usar `node-version-file: .nvmrc` en `actions/setup-node`.

## Comandos

```sh
npm ci            # instalación limpia desde package-lock.json
npm run lint
npm run typecheck # tsc --noEmit por workspace; no genera archivos
npm run test
npm run build     # solo workspaces que definan `build`
```

## Estado

Orden de fases (el dashboard del dueño va antes que el sitio público; detalle en [CLAUDE.md](./CLAUDE.md), sección 11):

1. **Fundamentos e infraestructura de hosting**:
   - [x] T0: repo, workspaces, TypeScript, lint con reglas de dependencias, pruebas y esqueleto de `infra`.
   - [x] T1: `SiteStack` en CDK (S3 privado + CloudFront con OAC) con página provisional, probado en Floci. Lo que Floci no verifica (rechazo de lectura directa al bucket, OAC real) se comprueba en el hito de salida a AWS real.
   - [x] T2: CI con GitHub Actions (`ci.yml`, sin AWS). El despliegue continuo con OIDC se retiró: los despliegues son manuales.
2. [x] Autenticación y dashboard: catálogo y configuración (Cognito, DynamoDB, API de administración, `apps/admin`).
3. [x] Dashboard: publicar, tarifas y solicitudes.
4. [x] Sitio público y formulario de cotización.

**Hito: salida a AWS real** (en curso): el bootstrap acotado y el despliegue manual de la infraestructura (`dev`) están hechos; faltan el smoke test, los datos, los usuarios y la publicación de los sitios.

5. [x] Flete automático.
6. [x] Dashboard: métricas y operación.

Las fases marcadas están implementadas y se probaron en Floci durante el desarrollo; no todo se volvió a probar ahí después de los cambios más recientes. El MFA del dashboard no se ha probado en el navegador. En AWS real (`dev`, `us-east-2`) la infraestructura está desplegada desde el 2026-11-29, todavía sin datos ni aplicación publicada.

## Desarrollo local con Floci

Floci es un emulador local de AWS. Se usa en las fases 1 a 4; AWS real solo en el hito de salida (después del MVP) y para lo que el emulador no cubre.

```sh
docker compose up -d        # desde la raíz; usa docker-compose.yml
curl localhost:4566/_floci/health

export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
       AWS_DEFAULT_REGION=us-east-1 AWS_ENDPOINT_URL=http://localhost:4566

# Desde infra/ (donde vive cdk.json):
npx cdk bootstrap aws://000000000000/us-east-1   # solo la primera vez o si se pierde el estado
# Hay varios stacks (canteras-site-dev, canteras-data-dev, canteras-api-dev…): indica siempre cuál.
npx cdk diff canteras-site-dev && npx cdk deploy canteras-site-dev --require-approval never

# Desde la raíz: publicar la página provisional
npx tsx scripts/sync-site.ts

unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION AWS_ENDPOINT_URL
```

Verificar CloudFront en Floci: `curl -H "Host: <dominio>.cloudfront.net" http://localhost:4566/`. Antes de `cdk destroy`, vacía el bucket a mano (con Floci se apaga `autoDeleteObjects`).

La guía paso a paso para levantar Floci, sembrar datos y probar la API, el dashboard y el formulario es `docs/levantar-y-probar.md`: es un documento **local, no publicado** (`docs/` no se versiona en git).

Nunca combines estas variables con credenciales reales: `infra/lib/config.ts` lo rechaza. Límites conocidos y detalles en la sección 9.2 de [CLAUDE.md](./CLAUDE.md).

### Datos de ejemplo

Tablas de DynamoDB (`canteras-data-dev`) y carga de los datos ficticios de `content/` (ver [content/README.md](./content/README.md)):

```sh
# Desde infra/:
npx cdk diff canteras-data-dev && npx cdk deploy canteras-data-dev --require-approval never

# Desde la raíz (no sobrescribe lo que ya exista; se puede repetir):
npx tsx scripts/seed.ts
```

## CI, despliegue y reconstrucción del sitio

> **Estado (2026-11-29):** los stacks de `dev` están desplegados en AWS real. De ahí solo se comprobó que `GET /health` responde, que `GET /admin/me` sin sesión responde 401, que los 16 roles de los stacks llevan el límite de permisos y que la tabla de datos tiene su política de stack. **Faltan** el smoke test (mínimo privilegio en ejecución, entre otros) y un primer build real en CodeBuild.

| Qué                      | Cómo                                                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Verificación             | `ci.yml` en cada PR y push a `main` o `release/dev`: typecheck, lint, formato, pruebas, build del dashboard y del sitio y `cdk synth`. Sin AWS. |
| Despliegue               | **Manual**, desde tu máquina, con `cdk diff` antes de `cdk deploy`.                                                                             |
| Reconstrucción del sitio | Al publicar o revertir, la Lambda `AdminPublish` llama `StartBuild` del proyecto de CodeBuild `canteras-site-build-<env>` (solo AWS real).      |

El paso a paso, las variables y el smoke test están en `docs/plan-aws-real.md`, una guía **local, no publicada** (`docs/` no se versiona en git).

Ningún workflow del repositorio usa credenciales de AWS. El despliegue continuo con OIDC se retiró porque las políticas (SCP) de la experiencia nueva de AWS niegan `iam:*Provider*` ([fuente](https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html)).

**Región:** AWS real usa `us-east-2` (región del proyecto de la cuenta). Floci se queda en `us-east-1`. En AWS real exporta `AWS_REGION=us-east-2`: sin ninguna variable ni región en el perfil, el CLI de CDK usa `us-east-1`.

### Reconstrucción del sitio

AWS CodeBuild ejecuta un build en un contenedor temporal (aquí ARM pequeño, Node 22, máximo 20 minutos) y se paga por minuto; verifica la capa gratuita y los precios en <https://aws.amazon.com/codebuild/pricing/>.

- La Lambda manda solo el nombre del proyecto y un token de idempotencia. Es _best-effort_: publicar nunca falla por esto.
- El build (`scripts/site-build.ts`) lee la versión publicada, construye `apps/web` con `CATALOG_REQUIRED=1`, sube con `sync-site`, invalida CloudFront y vuelve a comprobar la versión (hasta 3 intentos; si sigue atrasado, falla).
- Solo corre un build a la vez. Si ya hay uno, el dashboard sugiere volver a publicar en unos minutos.
- Un build fallido dispara la alarma `canteras-<env>-site-build-failed` (stack `observability`). Los detalles están en el grupo de logs del proyecto.
- El código del build es un zip de `git archive HEAD`: solo lo versionado en el último commit. **Un cambio del sitio llega a CodeBuild al volver a desplegar `canteras-site-build-<env>`** (no al hacer push).

### Antes de desplegar en AWS real

```sh
npx tsx scripts/preflight.ts synth   # variables que cambian las plantillas (no llama a AWS)
npx tsx scripts/preflight.ts live    # antes de ACTUALIZAR: stacks, distribuciones y política de `data`
```

- Todo `cdk synth/diff/deploy` contra AWS real necesita `-c packSharp=true` y **el árbol de git limpio** (incluidos los archivos sin seguimiento).
- Para solo sintetizar durante el desarrollo: `cdk synth -c skipSharpCheck=true -c skipSiteSource=true`. **Nunca** despliegues con esas dos opciones.
- Para desplegar exactamente lo que revisaste: sintetiza (`cdk synth -c packSharp=true`), guarda el hash de `npx tsx scripts/assembly.ts infra/cdk.out`, revisa con `cdk diff --app cdk.out` y, antes de `cdk deploy --app cdk.out -e …`, exporta ese hash en `EXPECTED_ASSEMBLY_HASH` y vuelve a correr `assembly.ts`.

### Protección de las tablas

En `prod` todas las tablas de DynamoDB llevan `deletionProtection` y `RETAIN`. En `dev` (AWS real y Floci) son desechables: se borran con el stack, junto con sus datos. En `prod`, además, hay que aplicar una vez la [política de stack](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/protect-stack-resources.html) de `infra/policies/data-stack-policy.json`, que niega reemplazarlas o quitarlas en una actualización. Se aplica desde la raíz en cuanto exista el stack de datos:

```sh
aws cloudformation set-stack-policy --region us-east-2 --stack-name canteras-data-prod \
  --stack-policy-body file://infra/policies/data-stack-policy.json
```

### Crear y destruir `dev`

`dev` es una demo: `npm run env:up` la crea y `npm run env:down` la borra **con todos sus datos y usuarios, sin recuperación**. Solo funcionan con `dev` en AWS real, comparan la cuenta de tus credenciales con `EXPECTED_AWS_ACCOUNT` y piden confirmación escrita. Requieren el bootstrap ya hecho.

```sh
export AWS_PROFILE=<perfil> EXPECTED_AWS_ACCOUNT=<cuenta de 12 dígitos>
# Solo para env:up
export OWNER_EMAIL=<correo> ALERT_EMAIL=<correo> SES_IDENTITY_ARN=<arn> \
  TURNSTILE_SECRET_PARAM=/canteras/dev/turnstile-secret PUBLIC_TURNSTILE_SITE_KEY=<clave de sitio>
npm run env:up    # muestra el diff antes de cada uno de sus dos despliegues
npm run env:down
```

- `env:up` necesita el árbol de git limpio y red. Al terminar quedan pasos manuales: el dominio en Turnstile, la confirmación del correo de SNS, el MFA y **Publicar** desde el dashboard.
- `env:down` se detiene si las tablas desplegadas todavía están protegidas. En un entorno creado antes de este cambio, despliega primero `canteras-data-dev`.
- Se conservan el bootstrap de CDK, el parámetro de Turnstile y la identidad de SES. Revisa en la consola que no queden recursos `canteras-*`.

## Convenciones

- Textos visibles, comentarios, documentación y nombres de pruebas, en español de México. Identificadores, archivos y claves de JSON, en inglés.
- Los commits son convencionales y los redacta el dueño del repositorio.
- Versiones de dependencias fijadas (sin `^` ni `~`).

El plan completo del proyecto está en [CLAUDE.md](./CLAUDE.md).
