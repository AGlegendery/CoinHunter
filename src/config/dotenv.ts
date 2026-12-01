import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Minimal, dependency-free `.env` reader for foreground commands.
 *
 * Reads KEY=VALUE lines from `<cwd>/.env`, ignoring comments and blank lines.
 * Values in the real process environment always win, so CI/container overrides
 * are never silently replaced by a file. Nothing here logs or returns a value to
 * the operator; the wallet-secret guard in `parseEnv` still runs on the merged map.
 */
export function readEnvFile(cwd: string = process.cwd()): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(resolve(cwd, '.env'), 'utf8');
  } catch {
    return {};
  }

  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;

    const assignment = line.startsWith('export ') ? line.slice(7) : line;
    const equals = assignment.indexOf('=');
    if (equals < 1) continue;

    const key = assignment.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = assignment.slice(equals + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(' #');
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    values[key] = value;
  }
  return values;
}
