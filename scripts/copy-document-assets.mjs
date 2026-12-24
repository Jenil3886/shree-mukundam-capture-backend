import { cp } from 'node:fs/promises';
import { URL } from 'node:url';

await cp(
  new URL('../assets/documents', import.meta.url),
  new URL('../build/assets/documents', import.meta.url),
  { recursive: true },
);
