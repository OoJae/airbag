/**
 * JSON-lines logger. One object per line on stdout (stderr for warn and above),
 * `bigint` values as decimal strings, `Uint8Array` as hex. `alarm()` is an error
 * line with `alarm: <kind>` so a log shipper can page on it.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogSink {
  write(line: string, level: LogLevel): void;
}

export const consoleSink: LogSink = {
  write(line, level) {
    (RANK[level] >= RANK.warn ? process.stderr : process.stdout).write(line + '\n');
  },
};

/** Captures lines in memory (tests). */
export class MemorySink implements LogSink {
  readonly lines: Record<string, unknown>[] = [];
  write(line: string): void {
    this.lines.push(JSON.parse(line) as Record<string, unknown>);
  }
  find(msg: string): Record<string, unknown> | undefined {
    return this.lines.find((l) => l.msg === msg);
  }
}

function toJson(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (v instanceof Error) return { name: v.name, message: v.message };
  return v;
}

export function stringify(o: unknown): string {
  return JSON.stringify(o, (_k, v) => toJson(v));
}

export class Logger {
  constructor(
    readonly svc: string,
    private readonly level: LogLevel = 'info',
    private readonly sink: LogSink = consoleSink,
    private readonly base: Record<string, unknown> = {},
  ) {}

  child(fields: Record<string, unknown>): Logger {
    return new Logger(this.svc, this.level, this.sink, { ...this.base, ...fields });
  }

  private emit(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (RANK[level] < RANK[this.level]) return;
    this.sink.write(stringify({ ts: new Date().toISOString(), level, svc: this.svc, msg, ...this.base, ...(fields ?? {}) }), level);
  }

  debug(msg: string, f?: Record<string, unknown>): void {
    this.emit('debug', msg, f);
  }
  info(msg: string, f?: Record<string, unknown>): void {
    this.emit('info', msg, f);
  }
  warn(msg: string, f?: Record<string, unknown>): void {
    this.emit('warn', msg, f);
  }
  error(msg: string, f?: Record<string, unknown>): void {
    this.emit('error', msg, f);
  }
  /** An operator page: `alarm` names the condition (e.g. `no_full_print`). */
  alarm(kind: string, msg: string, f?: Record<string, unknown>): void {
    this.emit('error', msg, { alarm: kind, ...(f ?? {}) });
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
