import { readFileSync } from 'node:fs';

function packageVersion() {
  for (const path of ['../package.json', '../../package.json']) {
    try {
      const { version } = JSON.parse(
        readFileSync(new URL(path, import.meta.url), 'utf8'),
      );
      if (typeof version === 'string') return version;
    } catch {
      // Source and compiled modules have different directory depths.
    }
  }
  return 'unknown';
}

export const applicationVersion = packageVersion();

export function errorDetails(error: unknown) {
  const type = error instanceof Error ? error.name : 'UnknownError';
  const code =
    error && typeof error === 'object' && 'code' in error
      ? error.code
      : undefined;
  return {
    errorType: /^\w{1,64}$/.test(type) ? type : 'UnknownError',
    ...(typeof code === 'number' ||
    (typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code))
      ? { errorCode: code }
      : {}),
  };
}

export function serviceLogLine(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown>,
) {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    version: applicationVersion,
    event,
    ...fields,
  });
}

export function serviceLog(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown>,
) {
  console[level](serviceLogLine(level, event, fields));
}
