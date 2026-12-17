// @summary Reports a blocked filesystem path once until an access to it succeeds again
import type { Logger, LogInput } from "@diligent/logging";

/** Path setup runs on every request, so a lasting block would otherwise log on each one. */
const blocked = new Set<string>();

export function warnBlocked(logger: Logger, event: string, path: string, input: LogInput): void {
  const key = `${event}\0${path}`;
  if (blocked.has(key)) return;
  blocked.add(key);
  logger.warn(event, input);
}

export function clearBlocked(event: string, path: string): void {
  blocked.delete(`${event}\0${path}`);
}
