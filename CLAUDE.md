# gitops-worker

Worker de análisis de GitOps Code Report (ADR 0007 y `docs/analysis-workers.md` en el repo `gitops`, que es el contrato de la API interna). Saca jobs de `/api/internal/analysis-jobs/**`, clona, escanea con `@getgitops/scanner` y devuelve los resultados. No accede a GitDB ni conoce usuarios. Código e identificadores en inglés, README en español. Ramas y PR sobre `development`, nunca `main` (main = producción).

## Comandos

`bun install`, `bun run lint`, `bun run typecheck`, `bun run test`, `bun run build`, `bun run format`. Ejecuta lint, typecheck y test antes de cada commit.

`@getgitops/scanner` viene de npm y `bun.lock` está commiteado (CI y Docker usan `--frozen-lockfile`). Para probar cambios del scanner sin publicarlo, compílalo en `gitops-cli` (`npm run build -w @getgitops/scanner`) y sustituye a mano `node_modules/@getgitops/scanner` por un symlink a `<gitops-cli>/packages/scanner`. No uses `bun link` ni `bun add`: tocarían `package.json` y `bun.lock`.

## Versión y release

La versión vive en `package.json` y en `src/version.ts` (un test comprueba que coinciden). Para una release: sube ambas, añade la entrada en `CHANGELOG.md`, mergea a `main` y crea el tag `vX.Y.Z`; `docker-publish.yml` publica `ghcr.io/getgitops/gitops-worker`. `nightly-image.yml` reconstruye cada día `:nightly` para refrescar la DB de Trivy.

## Estructura

- `src/config.ts`: variables de entorno validadas con zod; `ConfigError` con todos los problemas. `src/log.ts`: logs JSON con campos cerrados (`LogFields`) y `scrub`.
- `src/api.ts`: `ApiClient` (interfaz), `HttpApiClient` (reintenta red y 5xx en token/result/complete/fail; claim y heartbeat no), `ApiError`, `LeaseLostError`.
- `src/errors.ts`: `JobError`, `classifyError` (código y `retryable` para `fail`), `classifyGitFailure`.
- `src/git.ts`: `createCloner` (clone, fetch/checkout del sha, askpass, vigilancia de tamaño) y `dirSize`.
- `src/job.ts`: `processJob`, el ciclo de un job (heartbeat, timeout, fases, limpieza, log por job).
- `src/worker.ts`: `Worker` (slots, backoff, apagado ordenado). `src/health.ts`, `src/workdir.ts`, `src/scanner.ts`, `src/main.ts` (cableado).
- `test/helpers.ts`: `FakeApi`, clone y scan falsos, `captureLogger`.

## Reglas de seguridad

- Nunca ejecutes nada del repositorio clonado. Git va con hooks, submódulos, LFS y protocolos distintos de HTTPS desactivados.
- El token de clone solo va en el entorno del proceso git hijo (`GOPS_GIT_TOKEN`) leído por el script `GIT_ASKPASS`. Nunca en URL, argv, logs, mensajes de error ni resultados. Los errores que salen al log o a GitOps pasan por `scrub`.
- No añadas campos de texto libre a `LogFields` (nada de stderr de git ni salida de escáneres).
- El git hijo recibe un entorno mínimo: no le pases `process.env` entero (contiene `ANALYSIS_WORKER_TOKEN`).
- El workspace se borra siempre en `finally`. Al arrancar solo se borran las entradas con el patrón propio del worker.
- Tests con git/escáner/API inyectados; el único test con red-cero real usa repos locales `file://` (`allowedProtocols` solo en tests).
