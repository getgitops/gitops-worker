# Changelog

## 0.1.0

- Primera versión del worker de análisis (getgitops/gitops#160, ADR 0007).
- Bucle con `WORKER_CONCURRENCY` slots: `claim`, `token`, clone superficial, `runScan` de `@getgitops/scanner`, un `result` por herramienta y `complete`/`fail`, según `docs/analysis-workers.md` de GitOps.
- Heartbeat durante el job; `409 lease_lost` aborta y no envía nada más.
- Clone endurecido: `--depth 1`, sin submódulos, LFS ni hooks, solo HTTPS, token por `GIT_ASKPASS` (nunca en URL, argv ni logs), límite de tamaño con `repo_too_large`.
- Timeout total del job, limpieza del workspace en `finally` y al arrancar, reintentos con backoff hacia GitOps.
- Apagado ordenado: plazo de gracia y `fail` con `worker_shutdown` (retryable).
- `/healthz`, `/readyz` y un log JSON por job con duraciones por fase.
- Imagen Docker con Trivy, Syft, Gitleaks y la DB de Trivy; reconstrucción nocturna.
