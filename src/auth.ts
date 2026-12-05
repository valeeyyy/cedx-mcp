import { credentials, siteUrl } from "./config.ts";
import { firstMatch, studentName } from "./html.ts";
import { registerSecret } from "./redact.ts";
import type { CisSession } from "./session.ts";
import { cookieHeader, emptySession, mergeSetCookies, saveSession } from "./session.ts";
import { safeFetch } from "./url.ts";

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Logs in again with CIS_USERNAME / CIS_PASSWORD from .env. Returns the new session, or null when they are not set. */
export async function reloginFromSavedCredentials(): Promise<CisSession | null> {
  const creds = credentials();
  if (!creds) return null;
  return loginWithCredentials(creds.username, creds.password);
}

function jarOf(session: CisSession) {
  return { header: () => cookieHeader(session), onSetCookies: (c: string[]) => void mergeSetCookies(session, c) };
}

/**
 * Logs in to the Ciputra CEdX portal using username and password, exactly like the login form:
 *  1. GET /                    -> ci_session cookie + hidden `stc` token
 *  2. POST /front/authenticate (stc, username, password)
 *  3. read the student's name from the dashboard ("Hi, NAME")
 * Saves the session cookies to ~/.config/cis-mcp/session.json (mode 600) on success.
 */
export async function loginWithCredentials(username: string, password: string): Promise<CisSession> {
  const trimmedUser = username.trim();
  if (!trimmedUser) throw new Error("Username cannot be empty.");
  if (!password) throw new Error("Password cannot be empty.");
  registerSecret(password);

  const site = siteUrl();
  const jar = emptySession(trimmedUser);
  const headers = { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

  // 1. Login page: initial ci_session cookie and stc token.
  const initial = await safeFetch(`${site}/`, { headers }, jarOf(jar));
  if (initial.status >= 400) throw new Error(`Failed to load CEdX login page (HTTP ${initial.status}).`);
  if (!jar.cookies.ci_session) throw new Error("Could not acquire initial CEdX session cookie.");
  if (/id=["']modalCaptcha["']|g-recaptcha/i.test(initial.body)) {
    throw new Error("CEdX is asking for a captcha. Sign in once in the browser, then try again later.");
  }
  const stc = firstMatch(initial.body, /name=["']stc["']\s+value=["']([^"']+)["']/i);
  if (!stc) throw new Error("Could not extract security token (stc) from CEdX login page.");
  registerSecret(stc);

  // 2. Submit credentials.
  const auth = await safeFetch(
    `${site}/front/authenticate`,
    {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", Referer: `${site}/`, Origin: site },
      body: new URLSearchParams({ stc, username: trimmedUser, password }).toString(),
    },
    jarOf(jar),
  );

  const errorMsg = firstMatch(auth.body, /id=["']login-message["'][^>]*>([\s\S]*?)<\/div>/i)?.replace(/<[^>]+>/g, "").trim();
  if (errorMsg && !/Use your CEdX account to log in|Please login to proceed/i.test(errorMsg)) {
    throw new Error(`CEdX login failed: ${errorMsg}`);
  }

  // 3. Verify on the dashboard and read the name.
  let name = studentName(auth.body);
  if (!name) {
    const dash = await safeFetch(`${site}/student_dashboard`, { headers }, jarOf(jar));
    name = studentName(dash.body);
  }
  if (!name) throw new Error("CEdX login failed. Incorrect username or password, or the session was rejected.");

  jar.fullName = name;
  await saveSession(jar);
  return jar;
}
