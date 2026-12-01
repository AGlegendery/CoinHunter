/**
 * Secret handling helpers.
 *
 * Rules:
 *  - never print a credential, even truncated, unless at most the last 4 chars
 *  - query parameters that look like credentials are stripped from URLs before
 *    they reach logs or error details
 */

const SECRET_QUERY_PARAM = /^(api[-_]?key|key|token|secret|password|auth|authorization|signature)$/i;

export function maskSecret(value: string, visible = 4): string {
  if (value.length <= visible) return '***';
  return `***${value.slice(-visible)}`;
}

export function redactUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  for (const key of [...url.searchParams.keys()]) {
    if (SECRET_QUERY_PARAM.test(key)) {
      url.searchParams.set(key, '***');
    }
  }
  return url.toString();
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  // Build the literals from fragments so this file never matches its own scan.
  { name: 'pump-fun-live-key', pattern: new RegExp('pf_' + 'live_[A-Za-z0-9]{8,}') },
  { name: 'openai-style-key', pattern: new RegExp('s' + 'k-[A-Za-z0-9]{20,}') },
  { name: 'pem-private-key', pattern: new RegExp('-{5}BEGIN [A-Z ]*PRIVATE ' + 'KEY-{5}') },
  { name: 'solana-secret-key-array', pattern: new RegExp('\\[(?:\\s*\\d{1,3}\\s*,){63}\\s*\\d{1,3}\\s*\\]') },
];

export interface SecretFinding {
  readonly pattern: string;
  readonly line: number;
  readonly preview: string;
}

/**
 * Scans arbitrary text for credential shapes. Used by the repository secret
 * scan script and by the log-redaction test.
 */
export function findSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line)) {
        findings.push({ pattern: name, line: index + 1, preview: maskSecret(line.trim().slice(0, 40)) });
      }
    }
  }
  return findings;
}

export function redactSecretsInText(text: string): string {
  let output = text;
  for (const { pattern } of SECRET_PATTERNS) {
    output = output.replace(new RegExp(pattern.source, 'g'), '***REDACTED***');
  }
  return output;
}
