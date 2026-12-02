import { createServer, type Server } from 'node:http';

export interface HealthSource {
  isAlive(): boolean;
  isReady(): boolean;
}

/** `/healthz`: the loop is alive. `/readyz`: also accepting work and GitOps reachable. */
export function createHealthServer(source: HealthSource): Server {
  return createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const send = (status: number, body: string) => {
      res.writeHead(status, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'method not allowed');
    if (path === '/healthz') return source.isAlive() ? send(200, 'ok') : send(503, 'not alive');
    if (path === '/readyz') return source.isReady() ? send(200, 'ready') : send(503, 'not ready');
    return send(404, 'not found');
  });
}
