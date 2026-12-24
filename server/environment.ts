export type EnvironmentMode = 'development' | 'production' | 'test';

export function environmentMode(value = process.env.NODE_ENV): EnvironmentMode {
  if (value === 'development' || value === 'production' || value === 'test')
    return value;
  throw new Error(
    'Set NODE_ENV to development, production, or test in the backend environment.',
  );
}

export function isProduction() {
  return environmentMode() === 'production';
}

export function isLoopbackMongoUri(uri: string) {
  try {
    const url = new URL(uri);
    return (
      url.protocol === 'mongodb:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}
