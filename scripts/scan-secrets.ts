import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { findSecrets } from '../src/core/redact.js';

/**
 * Repository secret scan.
 *
 * Checks the working tree for credential shapes (wallet secrets, API keys,
 * PEM blocks, 64-byte Solana secret key arrays). Run with `npm run scan:secrets`.
 * Exits 1 on any finding.
 */

const ROOT = process.cwd();
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'data', 'coverage']);
const MAX_BYTES = 512 * 1024;
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.sql',
  '.yml',
  '.yaml',
  '.env',
  '.example',
  '.txt',
  '.sh',
]);

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.env.example') {
      if (entry.isDirectory()) continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, files);
      continue;
    }
    const stats = statSync(full);
    if (stats.size > MAX_BYTES) continue;
    const extension = entry.name.includes('.') ? entry.name.slice(entry.name.lastIndexOf('.')) : '';
    if (!TEXT_EXTENSIONS.has(extension) && !entry.name.startsWith('.env')) continue;
    files.push(full);
  }
  return files;
}

const findings: { file: string; line: number; pattern: string; preview: string }[] = [];

for (const file of walk(ROOT)) {
  const buffer = readFileSync(file);
  if (buffer.includes(0)) continue; // binary
  const text = buffer.toString('utf8');
  for (const finding of findSecrets(text)) {
    findings.push({ file: relative(ROOT, file), ...finding });
  }
}

if (findings.length === 0) {
  console.log('Secret scan: clean (no credential shapes found).');
  process.exit(0);
}

console.error(`Secret scan: ${findings.length} potential finding(s)`);
for (const finding of findings) {
  console.error(`  ${finding.file}:${finding.line} [${finding.pattern}] ${finding.preview}`);
}
process.exit(1);
