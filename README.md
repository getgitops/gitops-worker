# gitops-worker

Worker de análisis de GitOps Code Report (descubrimiento de repositorios, getgitops/gitops#150). Pide trabajos a GitOps, clona el repositorio, ejecuta Trivy, Syft y Gitleaks con [`@getgitops/scanner`](https://github.com/getgitops/gitops-cli/tree/main/packages/scanner) y devuelve los resultados. No tiene acceso a GitDB ni identidad de usuario: solo conoce la API interna descrita en `docs/analysis-workers.md` del repo `gitops` y el [ADR 0007](https://github.com/getgitops/gitops/blob/main/docs/adr/0007-repo-discovery.md).

## Estado

`@getgitops/scanner` (0.1.0) aún no está publicado en npm. Hasta entonces `bun install` falla en CI y el `docker build` también. Para desarrollar en local, compila el paquete en `gitops-cli` y enlázalo a mano:

```sh
(cd ../gitops-cli && npm run build -w @getgitops/scanner)
bun install            # falla por el scanner: instala sin esa dependencia, p. ej. quitándola un momento de package.json
mkdir -p node_modules/@getgitops
ln -s "$PWD/../gitops-cli/packages/scanner" node_modules/@getgitops/scanner
```

`bun.lock` no se commitea por la misma razón. Cuando el paquete esté en npm: `bun install`, commit de `bun.lock` y pasar CI y Dockerfile a `--frozen-lockfile`.

## Cómo funciona

```
claim -> token -> clone -> runScan -> result (uno por herramienta) -> complete
                               \-> fail (cualquier error irrecuperable)
```

Cada slot (`WORKER_CONCURRENCY`) hace `claim`; con `204` espera con backoff exponencial y jitter (de `WORKER_POLL_INTERVAL_SECONDS` hasta 30 s). Durante un job envía `heartbeat` cada `heartbeatSeconds`; si GitOps contesta `409 lease_lost`, aborta el job y no envía nada más.

Clone: `git clone --depth 1 --single-branch --branch <ref> --no-tags`. Si el job trae `sha` y no es el HEAD, `git fetch --depth 1 origin <sha>` y `git checkout --detach <sha>`. Con `sha: null` se resuelve el HEAD y se envía como `commit` en el primer `result`.

| Situación                                  | `fail`                                                      |
| ------------------------------------------ | ----------------------------------------------------------- |
| Repo mayor que `WORKER_MAX_REPO_MB`        | `repo_too_large`, no retryable                              |
| Rama o sha inexistente                     | `ref_not_found`, no retryable                               |
| Clone fallido por red (o desconocido)      | `clone_failed`, retryable                                   |
| Repo no encontrado o acceso denegado       | `clone_failed`, no retryable                                |
| Token `502`                                | `provider_unavailable`, retryable                           |
| Token `409 repository_unavailable` / `422` | `repository_unavailable` / `provider_refused`, no retryable |
| Red o 5xx de GitOps tras los reintentos    | `network`, retryable                                        |
| Pasa `WORKER_JOB_TIMEOUT_SECONDS`          | `job_timeout`, no retryable                                 |
| SIGTERM y vence el plazo de gracia         | `worker_shutdown`, retryable                                |
| Error inesperado                           | `worker_error`, retryable                                   |

Los envíos a GitOps (`token`, `result`, `complete`, `fail`) se reintentan 3 veces con backoff ante errores de red o 5xx. Un `result` repetido que da `409 already_reported` se da por bueno.

## Configuración

| Variable                        | Defecto                  | Significado                                                                          |
| ------------------------------- | ------------------------ | ------------------------------------------------------------------------------------ |
| `GITOPS_API_URL`                | (obligatoria)            | Base de GitOps, p. ej. `https://cloud.dev.getgitops.com`                             |
| `ANALYSIS_WORKER_TOKEN`         | (obligatoria)            | Secreto compartido con GitOps                                                        |
| `WORKER_ID`                     | `hostname-pid`           | `X-Worker-Id`, patrón `^[a-zA-Z0-9._:-]{1,64}$`                                      |
| `WORKER_CONCURRENCY`            | 2                        | Jobs a la vez                                                                        |
| `WORKER_MAX_REPO_MB`            | 500                      | Tamaño máximo del repo clonado                                                       |
| `WORKER_JOB_TIMEOUT_SECONDS`    | 900                      | Tiempo total por job                                                                 |
| `WORKER_TOOL_TIMEOUT_SECONDS`   | 600                      | Tiempo por herramienta                                                               |
| `WORKER_WORKDIR`                | `<tmpdir>/gitops-worker` | Workspaces `<jobId>-<random>`. Se limpia al arrancar: no lo compartas entre réplicas |
| `WORKER_POLL_INTERVAL_SECONDS`  | 5                        | Base del backoff con `204` (1 a 30)                                                  |
| `WORKER_SHUTDOWN_GRACE_SECONDS` | 60                       | Plazo de gracia al apagar                                                            |
| `PORT`                          | 3000                     | Healthcheck                                                                          |
| `LOG_LEVEL`                     | `info`                   | `debug`, `info`, `warn`, `error`, `silent`                                           |
| `GOPS_TOOLS_DIR`                | `~/.gitops-cli/tools`    | Binarios preinstalados (la imagen Docker lo fija)                                    |

Si falta algo obligatorio o un valor no es válido, el proceso sale con código 1 y lista los problemas. Ver `.env.example`.

## Ejecución local

```sh
cp .env.example .env   # rellena GITOPS_API_URL y ANALYSIS_WORKER_TOKEN
set -a; . ./.env; set +a
bun run dev
```

La primera vez, el scanner descarga Trivy, Syft y Gitleaks (versión fijada, SHA-256 verificado). Necesitas `git` en el `PATH`.

## Docker

```sh
docker build -t gitops-worker .
docker run --rm -p 3000:3000 -e GITOPS_API_URL=... -e ANALYSIS_WORKER_TOKEN=... gitops-worker
```

Imagen `node:22-alpine` multi-stage con `git`, los binarios de Trivy, Syft y Gitleaks en `/opt/gops-tools` (instalados con `installAllTools()` del scanner) y la DB de Trivy precargada en `/opt/trivy-cache`. Corre como el usuario `node` y tiene `HEALTHCHECK` sobre `/healthz`.

La DB de Trivy envejece, así que `.github/workflows/nightly-image.yml` reconstruye la imagen cada día (cron) y publica `ghcr.io/getgitops/gitops-worker:nightly`. Las releases `v*.*.*` publican `ghcr.io/getgitops/gitops-worker:<versión>` (`docker-publish.yml`). Aunque la imagen tenga la DB vieja, Trivy la refresca solo al arrancar un escaneo (la caché es escribible).

## Healthcheck y logs

- `GET /healthz`: 200 si el bucle está vivo.
- `GET /readyz`: 200 si acepta trabajo y GitOps responde; 503 al apagarse.
- Un log JSON por job (`job finished`) con `jobId`, repositorio, ref, commit, intento, resultado, `code`, duración por fase (`claimMs`, `tokenMs`, `cloneMs`, `scanMs`, `uploadMs`), `repoSizeBytes` y hallazgos por herramienta. Nunca incluye tokens.

## Escalado

Añade réplicas: cada una es un proceso independiente con su `WORKER_ID` y su `WORKER_WORKDIR`. GitOps reparte los jobs por `claim` y reencola los de un worker que muere (3 intentos). La capacidad total es réplicas x `WORKER_CONCURRENCY`; dimensiona disco para `WORKER_CONCURRENCY x WORKER_MAX_REPO_MB` por réplica. GitOps corre una sola réplica mientras la cola esté en memoria.

## Seguridad

Modelo de amenazas en el ADR 0007. En este repo:

- El código del repositorio es no confiable y nunca se ejecuta: sin hooks, submódulos, LFS ni scripts de instalación; solo HTTPS (`protocol.allow=never` salvo https); `core.symlinks=false`; `GIT_TERMINAL_PROMPT=0`; HOME y config de git aisladas.
- El token de instalación va por `GIT_ASKPASS` (script temporal `0700` fuera del workspace, usuario `x-access-token`, token en el entorno del proceso git). Nunca en URL, argv ni logs; se borra en `finally`.
- El git hijo no hereda el entorno del worker (no ve `ANALYSIS_WORKER_TOKEN`).
- Límite de tamaño medido cada 2 s durante el clone y al acabar, sin seguir symlinks; si se supera, se mata git (`repo_too_large`).
- Límites de tiempo por job y por herramienta, usuario sin privilegios en Docker, workspace borrado siempre.
- Gitleaks se ejecuta con `--redact`.
- No expongas `/api/internal/**` de GitOps a internet si puedes evitarlo.
