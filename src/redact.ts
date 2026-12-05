/**
 * Secrets the process has seen this run (password, cookie values, stc tokens).
 * Any text that leaves the server (tool output, errors, stderr) passes through redact().
 */
const secrets = new Set<string>();

export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 4) secrets.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  // Belt and braces: anything that looks like a cookie header or token assignment.
  out = out.replace(/(ci_session=)[^;\s"']+/gi, "$1[REDACTED]");
  out = out.replace(/(\bstc["']?\s*[:=]\s*["']?)[a-f0-9]{16,}/gi, "$1[REDACTED]");
  out = out.replace(/(password["']?\s*[:=]\s*["']?)[^&\s"']+/gi, "$1[REDACTED]");
  return out;
}

export function log(...parts: unknown[]): void {
  const text = parts.map((p) => (p instanceof Error ? p.message : typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  process.stderr.write(`[cis] ${redact(text)}\n`);
}
