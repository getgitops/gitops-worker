import { HttpApiClient } from './api.js';
import { ConfigError, loadConfig } from './config.js';
import { createCloner } from './git.js';
import { createHealthServer } from './health.js';
import { processJob } from './job.js';
import { createLogger } from './log.js';
import { scanWithPackage } from './scanner.js';
import { VERSION } from './version.js';
import { prepareWorkdir } from './workdir.js';
import { Worker } from './worker.js';

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : String(error));
  process.exit(1);
}

const log = createLogger(config.logLevel);
const removed = await prepareWorkdir(config.workdir);
if (removed > 0)
  log.info('removed leftovers from previous run', { tools: { removed: String(removed) } });

const api = new HttpApiClient({
  baseUrl: config.apiUrl,
  workerToken: config.workerToken,
  workerId: config.workerId,
});
const deps = {
  api,
  log,
  config,
  clone: createCloner({ workdir: config.workdir }),
  scan: scanWithPackage,
};
const worker = new Worker({
  api,
  log,
  config,
  run: (claim, shutdown, extra) => processJob(deps, claim, shutdown, extra),
});

const server = createHealthServer(worker);
server.listen(config.port, () => {
  log.info(`gitops-worker ${VERSION} started`, {
    workerId: config.workerId,
    port: config.port,
    tools: { concurrency: String(config.concurrency) },
  });
});
worker.start();

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void worker.stop().then(() => {
      server.close();
      process.exit(0);
    });
  });
}
