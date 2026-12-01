import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../src/core/logger.js';
import { findSecrets, maskSecret, redactSecretsInText, redactUrl } from '../src/core/redact.js';

const ROOT = process.cwd();
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'data', 'coverage']);
const TEXT_EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.json', '.md', '.sql', '.yml', '.yaml', '.example', '.txt']);

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), files);
      continue;
    }
    const stats = statSync(join(dir, entry.name));
    if (stats.size > 512 * 1024) continue;
    const extension = entry.name.includes('.') ? entry.name.slice(entry.name.lastIndexOf('.')) : '';
    if (!TEXT_EXTENSIONS.has(extension) && !entry.name.startsWith('.env')) continue;
    files.push(join(dir, entry.name));
  }
  return files;
}

// Fragments keep this file from matching its own scan.
const FAKE_PUMP_KEY = ['pf', 'live', 'A'.repeat(24)].join('_');
const FAKE_OPENAI_KEY = ['s' + 'k', 'B'.repeat(32)].join('-');
const FAKE_PEM = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ');
const FAKE_SECRET_ARRAY = `[${Array.from({ length: 64 }, () => '7').join(',')}]`;

describe('secret detection', () => {
  it('detects credential shapes', () => {
    expect(findSecrets(`key=${FAKE_PUMP_KEY}`)).toHaveLength(1);
    expect(findSecrets(FAKE_OPENAI_KEY)).toHaveLength(1);
    expect(findSecrets(FAKE_PEM)).toHaveLength(1);
    expect(findSecrets(`secretKey: ${FAKE_SECRET_ARRAY}`)).toHaveLength(1);
  });

  it('does not flag ordinary text', () => {
    expect(findSecrets('API_KEY= (empty)\nsee docs.pump.fun for details')).toHaveLength(0);
  });

  it('masks secrets down to the last characters', () => {
    expect(maskSecret('abcdefghij')).toBe('***ghij');
    expect(maskSecret('abc')).toBe('***');
  });

  it('strips credential query parameters from urls', () => {
    const redacted = redactUrl('https://example.test/x?api-key=secret123&foo=bar');
    expect(redacted).toContain('api-key=***');
    expect(redacted).toContain('foo=bar');
    expect(redacted).not.toContain('secret123');
  });

  it('redacts secrets inside log text', () => {
    const cleaned = redactSecretsInText(`failed with ${FAKE_PUMP_KEY}`);
    expect(cleaned).not.toContain(FAKE_PUMP_KEY);
    expect(cleaned).toContain('***REDACTED***');
  });
});

describe('logger redaction', () => {
  it('never writes api keys or tokens to the sink', () => {
    const { logger, lines } = createMemoryLogger('info');
    logger.info({ apiKey: 'super-secret-api-key', nested: { token: 'nested-token-value' } }, 'request');
    const output = lines.join('\n');
    expect(output).toContain('request');
    expect(output).not.toContain('super-secret-api-key');
    expect(output).not.toContain('nested-token-value');
  });
});

describe('repository hygiene', () => {
  it('contains no credential shapes anywhere in the working tree', () => {
    const findings: string[] = [];
    for (const file of walk(ROOT)) {
      const buffer = readFileSync(file);
      if (buffer.includes(0)) continue;
      for (const finding of findSecrets(buffer.toString('utf8'))) {
        findings.push(`${relative(ROOT, file)}:${finding.line} [${finding.pattern}]`);
      }
    }
    expect(findings).toEqual([]);
  });

  it('does not depend on any transaction-signing library', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const forbidden = ['@solana/web3.js', '@solana/spl-token', 'bs58', 'tweetnacl', 'ethers', 'viem', 'solana-keygen'];
    expect(all.filter((name) => forbidden.includes(name))).toEqual([]);
  });

  it('ships an example env file with no filled credentials', () => {
    const text = readFileSync('.env.example', 'utf8');
    const secretish = /(API_KEY|BOT_TOKEN|SECRET|PRIVATE|PASSPHRASE|MNEMONIC)/;
    const assignments = text
      .split(/\r?\n/)
      .filter((line) => line.includes('=') && !line.trimStart().startsWith('#'));
    for (const line of assignments) {
      const name = line.slice(0, line.indexOf('=')).trim();
      const value = line.slice(line.indexOf('=') + 1).trim();
      if (secretish.test(name)) {
        expect(value, `${name} must be empty in .env.example`).toBe('');
      }
    }
    expect(assignments.length).toBeGreaterThan(5);
  });
});
