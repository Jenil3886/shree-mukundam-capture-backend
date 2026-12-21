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

export function serviceLog(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown>,
) {
  console[level](
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      ...fields,
    }),
  );
}
