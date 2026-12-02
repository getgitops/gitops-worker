import type { ScanToolName } from './api.js';

export type ScanToolResult =
  | { tool: string; status: 'completed'; result: unknown; durationMs: number }
  | { tool: string; status: 'failed'; error: string; durationMs: number };

export interface ScanRequest {
  path: string;
  tools: ScanToolName[];
  timeoutMs: number;
  signal: AbortSignal;
  redact: boolean;
  logger: { info(msg: string): void; error(msg: string): void };
}

/** The scanner as the worker uses it. Injected, so tests never load the real package. */
export type ScanFn = (request: ScanRequest) => Promise<ScanToolResult[]>;

/** Real implementation: `@getgitops/scanner` (Trivy, Syft, Gitleaks). Loaded lazily. */
export const scanWithPackage: ScanFn = async (request) => {
  const { runScan } = await import('@getgitops/scanner');
  return runScan(request);
};
