import { describe, expect, it } from 'vitest';
import { ApiError, ApiNetworkError, HttpApiClient, LeaseLostError } from '../src/api.js';

function client(
  responses: Array<Response | Error>,
  calls: Array<{ url: string; init: RequestInit }> = [],
) {
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next as Response;
  }) as unknown as typeof fetch;
  return new HttpApiClient({
    baseUrl: 'https://gitops.test',
    workerToken: 'secret',
    workerId: 'w-1',
    fetch: fetchFn,
    sleep: async () => {},
  });
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('HttpApiClient', () => {
  it('sends auth, worker id and JSON on every POST; 204 means no job', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const c = client([new Response(null, { status: 204 })], calls);
    expect(await c.claim()).toBeNull();
    expect(calls[0]?.url).toBe('https://gitops.test/api/internal/analysis-jobs/claim');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(calls[0]?.init.method).toBe('POST');
    expect(headers).toMatchObject({
      Authorization: 'Bearer secret',
      'X-Worker-Id': 'w-1',
      'Content-Type': 'application/json',
    });
  });

  it('retries 5xx and network errors on result, then succeeds', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const c = client(
      [new ApiNetworkError('x'), json(503, {}), json(200, { analysisId: 'a' })],
      calls,
    );
    await c.result('j1', { tool: 'trivy', status: 'completed', result: {} });
    expect(calls).toHaveLength(3);
  });

  it('gives up after the attempts and throws the last error', async () => {
    const c = client([json(500, {}), json(500, {}), json(502, { error: 'x' })]);
    await expect(c.complete('j1')).rejects.toMatchObject({ status: 502 });
  });

  it('does not retry 4xx', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const c = client([json(400, { error: 'invalid_request' }), json(200, {})], calls);
    await expect(c.complete('j1')).rejects.toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(1);
  });

  it('maps 409 lease_lost, and never retries claim or heartbeat', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const c = client([json(409, { error: 'lease_lost' }), json(500, {})], calls);
    await expect(c.heartbeat('j1')).rejects.toBeInstanceOf(LeaseLostError);
    await expect(c.claim()).rejects.toMatchObject({ status: 500 });
    expect(calls).toHaveLength(2);
  });

  it('returns the token and keeps provider details', async () => {
    const c = client([json(200, { token: 'ghs_x', expiresAt: 'z' })]);
    expect(await c.token('j1')).toBe('ghs_x');
    const c2 = client([json(422, { error: 'provider_refused', detail: 'suspended' })]);
    await expect(c2.token('j1')).rejects.toMatchObject({ status: 422, detail: 'suspended' });
  });
});
