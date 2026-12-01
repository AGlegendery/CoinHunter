import { cpSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * tsc does not copy .sql assets. Keep migrations next to the compiled client so
 * `dist/database/client.js` resolves the same relative directory as source.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, 'src', 'database', 'migrations');
const target = join(root, 'dist', 'database', 'migrations');

if (!existsSync(source)) {
  console.error(`Missing migrations directory: ${source}`);
  process.exit(1);
}

cpSync(source, target, { recursive: true });
console.log(`Copied migrations to ${target}`);
