import { redact } from "./redact";

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
export type LogSink = (line: string) => void;

export type Logger = {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
};

/** Structured JSON logger. Every message and field passes through redaction. */
export function createLogger(sink: LogSink = console.log, base: LogFields = {}): Logger {
  function write(level: LogLevel, message: string, fields?: LogFields) {
    sink(
      JSON.stringify({
        ts: new Date().toISOString(),
        level,
        message: redact.string(message),
        ...(redact.value({ ...base, ...fields }) as LogFields),
      }),
    );
  }

  return {
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
    child: (fields) => createLogger(sink, { ...base, ...fields }),
  };
}
