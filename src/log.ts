import type { LogLevel } from './config.js';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface PhaseDurations {
  claimMs?: number;
  tokenMs?: number;
  cloneMs?: number;
  scanMs?: number;
  uploadMs?: number;
}

/**
 * Fields allowed in a log line. Deliberately a closed set: never add tokens, clone URLs, headers,
 * scanner output or git stderr here.
 */
export interface LogFields {
  jobId?: string;
  repository?: string;
  ref?: string;
  commit?: string;
  attempt?: number;
  trigger?: string;
  slot?: number;
  outcome?: string;
  code?: string;
  retryable?: boolean;
  durationMs?: number;
  phases?: PhaseDurations;
  repoSizeBytes?: number;
  findings?: Record<string, number>;
  tools?: Record<string, string>;
  apiStatus?: number;
  workerId?: string;
  error?: string;
  port?: number;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export type LogSink = (line: string) => void;

export function createLogger(
  level: LogLevel,
  sink: LogSink = (line) => process.stdout.write(line + '\n'),
): Logger {
  const emit =
    (lvl: Exclude<LogLevel, 'silent'>) =>
    (msg: string, fields: LogFields = {}) => {
      if (ORDER[lvl] < ORDER[level]) return;
      sink(JSON.stringify({ level: lvl, time: new Date().toISOString(), msg, ...fields }));
    };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}

/** Replaces every occurrence of the given secrets and anything that looks like a credential. */
export function scrub(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('[redacted]');
  return out
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})/g, '[redacted]');
}
