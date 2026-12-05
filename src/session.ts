import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { sessionFile, siteUrl } from "./config.ts";
import { registerSecret } from "./redact.ts";

export const CisSessionSchema = z.object({
  siteUrl: z.string(),
  ciSession: z.string().min(1),
  /** Every cookie the portal has set (ci_session, tokencis, reddata, ...). Login state lives in tokencis. */
  cookies: z.record(z.string(), z.string()).default({}),
  username: z.string(),
  fullName: z.string(),
  createdAt: z.string(),
});

export type CisSession = z.infer<typeof CisSessionSchema>;

export function emptySession(username: string): CisSession {
  return { siteUrl: siteUrl(), ciSession: "-", cookies: {}, username, fullName: "", createdAt: new Date().toISOString() };
}

/** Builds the Cookie header from all stored cookies, falling back to ci_session alone for old session files. */
export function cookieHeader(session: CisSession): string {
  const jar = { ci_session: session.ciSession, ...session.cookies };
  return Object.entries(jar)
    .filter(([, v]) => v && v !== "-")
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/** Merges Set-Cookie headers into the session (deleting expired cookies). Returns true when anything changed. */
export function mergeSetCookies(session: CisSession, setCookies: string[]): boolean {
  let changed = false;
  for (const c of setCookies) {
    const [pair = "", ...attrs] = c.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired =
      value === "deleted" ||
      attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a)) ||
      attrs.some((a) => /^\s*expires\s*=\s*Thu, 01 Jan 1970/i.test(a));
    if (expired) {
      if (name in session.cookies) {
        delete session.cookies[name];
        changed = true;
      }
      continue;
    }
    registerSecret(value);
    if (session.cookies[name] === value) continue;
    session.cookies[name] = value;
    if (name === "ci_session") session.ciSession = value;
    changed = true;
  }
  return changed;
}

export async function saveSession(session: CisSession): Promise<void> {
  const file = sessionFile();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(session, null, 2), { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600); // writeFile keeps the old mode of an existing file
}

export async function loadSession(): Promise<CisSession | null> {
  try {
    const raw = await readFile(sessionFile(), "utf8");
    const parsed = CisSessionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    for (const v of Object.values(parsed.data.cookies)) registerSecret(v);
    return parsed.data;
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<boolean> {
  try {
    await rm(sessionFile());
    return true;
  } catch {
    return false;
  }
}
