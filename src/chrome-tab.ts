import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { reloginFromSavedCredentials, USER_AGENT } from "./auth.ts";
import { browserApp, credentials, siteHost, siteUrl } from "./config.ts";
import type { CisSession } from "./session.ts";
import { cookieHeader, loadSession, mergeSetCookies, saveSession } from "./session.ts";
import { assertAllowedUrl, safeFetch } from "./url.ts";

const run = promisify(execFile);

const openTabHint = () =>
  `Log in with cis_login, run pnpm signin, or open ${siteUrl()} in ${browserApp()} and sign in.`;
const appleEventsHint = () =>
  `In ${browserApp()}'s menu bar, turn on View → Developer → "Allow JavaScript from Apple Events" (one-time), then try again.`;

export class NoTabError extends Error {
  constructor() {
    super(`No open ${siteHost()} tab found. ${openTabHint()}`);
    this.name = "NoTabError";
  }
}
export class AccountNotFoundError extends Error {
  constructor(account: string, seen: string[]) {
    super(
      `No open ${siteHost()} tab is signed in as "${account}". Signed-in tabs: ${seen.length ? seen.join(", ") : "none"}. ` +
        `Open ${siteUrl()} in that account's ${browserApp()} profile and sign in, then try again.`,
    );
    this.name = "AccountNotFoundError";
  }
}
export class NotLoggedInError extends Error {
  constructor(msg?: string) {
    super(msg ?? `Your CEdX session looks logged out or expired. ${openTabHint()}`);
    this.name = "NotLoggedInError";
  }
}

/**
 * JXA (osascript -l JavaScript): find an open https tab on the CEdX host in the user's browser and
 * run `code` inside it. Same-origin, so the tab's session cookies ride along. Nothing new is opened
 * and no other tab is touched. When `account` is set, each CEdX tab is probed for its signed-in name
 * and only a tab whose name contains `account` (case-insensitive) is used: that is how one Chrome
 * with several profiles can act as different CEdX accounts.
 */
const FIND_TAB_SCRIPT = `
function run(argv) {
  const [appName, host, code, account, probe] = argv;
  const app = Application(appName);
  if (!app.running()) return JSON.stringify({ status: "no-tab" });
  const want = (account || "").trim().toLowerCase();
  const seen = [];
  for (const w of app.windows()) {
    for (const t of w.tabs()) {
      const m = /^https:\\/\\/([^/:?#]+)/.exec(t.url() || "");
      if (!m || m[1].toLowerCase() !== host) continue;
      try {
        if (want) {
          const who = String(t.execute({ javascript: probe }) || "");
          if (who && seen.indexOf(who) < 0) seen.push(who);
          if (who.toLowerCase().indexOf(want) < 0) continue;
        }
        return JSON.stringify({ status: "ok", result: String(t.execute({ javascript: code })) });
      } catch (e) {
        return JSON.stringify({ status: "error", message: String(e) });
      }
    }
  }
  if (want) return JSON.stringify({ status: "no-account", seen: seen });
  return JSON.stringify({ status: "no-tab" });
}`;

/** JXA: every open CEdX tab's signed-in name (deduplicated), across all Chrome profiles. */
const LIST_ACCOUNTS_SCRIPT = `
function run(argv) {
  const [appName, host, probe] = argv;
  const app = Application(appName);
  if (!app.running()) return JSON.stringify({ status: "ok", accounts: [] });
  const accounts = [];
  for (const w of app.windows()) {
    for (const t of w.tabs()) {
      const m = /^https:\\/\\/([^/:?#]+)/.exec(t.url() || "");
      if (!m || m[1].toLowerCase() !== host) continue;
      try {
        const who = String(t.execute({ javascript: probe }) || "");
        if (accounts.indexOf(who) < 0) accounts.push(who);
      } catch (e) {
        return JSON.stringify({ status: "error", message: String(e) });
      }
    }
  }
  return JSON.stringify({ status: "ok", accounts: accounts });
}`;

/** In-tab code returning the signed-in name from the dashboard ("Hi, NAME"), or "" if logged out. */
const PROBE_ACCOUNT_CODE = `(function () {
  try {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", "/student_dashboard", false);
    xhr.send(null);
    var m = /Hi,\\s*([^<&"]+?)\\s*[<&"]/i.exec(xhr.responseText || "");
    return m ? m[1] : "";
  } catch (e) { return ""; }
})()`;

const ScriptResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), result: z.string() }),
  z.object({ status: z.literal("error"), message: z.string() }),
  z.object({ status: z.literal("no-tab") }),
  z.object({ status: z.literal("no-account"), seen: z.array(z.string()) }),
]);

const InTabResultSchema = z.object({
  ok: z.boolean(),
  status: z.number().optional(),
  url: z.string().optional(),
  body: z.string().optional(),
  error: z.string().optional(),
});

/** Marks of the CEdX login page, used to detect a logged-out session. */
const LOGIN_MARKERS = ["Please login to proceed", 'id="login-form"', "front/authenticate"];

export function looksLoggedOut(status: number, url: string, body: string): boolean {
  if (status === 401 || status === 403) return true;
  if (/\/\?red=/.test(url)) return true;
  return LOGIN_MARKERS.filter((m) => body.includes(m)).length >= 2;
}

/**
 * Same-origin request inside the logged-in CEdX tab. Prefers jQuery.ajax (as the portal's own pages do)
 * and falls back to a plain XMLHttpRequest. Synchronous because AppleScript's `execute javascript`
 * cannot await promises. The form body is encoded in Node and passed as a JSON string literal.
 */
export function buildInTabCode(method: "GET" | "POST", url: string, body: string): string {
  const a = JSON.stringify({ method, url, body });
  return `(function () {
    try {
      var a = ${a};
      if (typeof jQuery !== "undefined") {
        var r = jQuery.ajax({ url: a.url, type: a.method, data: a.body, async: false, dataType: "text", cache: false,
          headers: { "X-Requested-With": "XMLHttpRequest" } });
        return JSON.stringify({ ok: true, status: r.status, url: a.url, body: r.responseText || "" });
      }
      var xhr = new XMLHttpRequest();
      xhr.open(a.method, a.url, false);
      xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
      if (a.method === "POST") xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
      xhr.send(a.method === "POST" ? a.body : null);
      return JSON.stringify({ ok: true, status: xhr.status, url: xhr.responseURL || a.url, body: xhr.responseText || "" });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e) });
    }
  })()`;
}

export interface CisResponse {
  status: number;
  url: string;
  body: string;
}

export type FormFields = Record<string, unknown>;

/** Form-encodes like jQuery's $.param: a nested object becomes key[sub]=value (e.g. data_booking[stc]); an array repeats the key. */
export function encodeForm(data: FormFields): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (const item of v) params.append(k, String(item));
    } else if (typeof v === "object") {
      for (const [sub, sv] of Object.entries(v as Record<string, unknown>)) {
        if (sv !== undefined && sv !== null) params.append(`${k}[${sub}]`, String(sv));
      }
    } else {
      params.append(k, String(v));
    }
  }
  return params.toString();
}

function jarOf(session: CisSession) {
  return { header: () => cookieHeader(session), onSetCookies: (c: string[]) => void mergeSetCookies(session, c) };
}

async function fetchWithSession(
  session: CisSession,
  url: string,
  options: { method?: "GET" | "POST"; data?: FormFields } = {},
): Promise<CisResponse> {
  const method = options.method ?? (options.data ? "POST" : "GET");
  const before = JSON.stringify(session.cookies);
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Referer: `${siteUrl()}/student_dashboard`,
  };
  let target = url;
  let body: string | undefined;
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    headers["X-Requested-With"] = "XMLHttpRequest";
    headers.Origin = siteUrl();
    body = encodeForm(options.data ?? {});
  } else if (options.data) {
    const u = new URL(url);
    for (const [k, v] of new URLSearchParams(encodeForm(options.data))) u.searchParams.append(k, v);
    target = u.toString();
  }
  const res = await safeFetch(target, { method, headers, body }, jarOf(session));
  if (JSON.stringify(session.cookies) !== before) await saveSession(session);
  if (looksLoggedOut(res.status, res.url, res.body)) {
    throw new NotLoggedInError("Your saved CEdX session has expired. Call cis_login or run pnpm signin.");
  }
  return { status: res.status, url: res.url, body: res.body };
}

/** Saved session, renewed from .env when missing or expired. Null when neither is available. */
export async function savedOrRenewedSession(): Promise<CisSession | null> {
  return (await loadSession()) ?? (await reloginFromSavedCredentials());
}

/** Throws unless a saved login (or .env credentials) exists; for writes that cannot run in a tab. */
export async function requireSavedLogin(account?: string): Promise<void> {
  let session = await loadSession();
  if (!session && credentials()) session = await reloginFromSavedCredentials();
  if (!session) {
    throw new NotLoggedInError("This needs a saved CEdX login (.env, pnpm signin, or cis_login); a browser tab is not enough.");
  }
  if (account && !session.fullName.toLowerCase().includes(account.trim().toLowerCase())) {
    throw new NotLoggedInError(
      `The saved login is "${session.fullName}", not "${account}". Log in as that account (cis_login / pnpm signin) to use this tool for it.`,
    );
  }
}

/**
 * Uploads a file (multipart/form-data) to CEdX with the saved login. File uploads cannot go through
 * the open-browser-tab path, so this needs a session from .env / cis_login / pnpm signin.
 */
export async function cisUpload(url: string, field: string, file: { name: string; type: string; bytes: Uint8Array }): Promise<CisResponse> {
  const attempt = async (session: CisSession): Promise<CisResponse> => {
    const form = new FormData();
    form.append(field, new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
    const res = await safeFetch(
      url,
      { method: "POST", headers: { "User-Agent": USER_AGENT, Referer: `${siteUrl()}/student_assistant/logbook` }, body: form },
      jarOf(session),
    );
    await saveSession(session);
    if (looksLoggedOut(res.status, res.url, res.body)) throw new NotLoggedInError("Your saved CEdX session has expired.");
    return { status: res.status, url: res.url, body: res.body };
  };
  assertAllowedUrl(url);
  const session = await loadSession();
  try {
    if (!session) throw new NotLoggedInError("Uploading a file needs a saved CEdX login. Call cis_login or run pnpm signin.");
    return await attempt(session);
  } catch (err) {
    if (!(err instanceof NotLoggedInError)) throw err;
    const renewed = await reloginFromSavedCredentials();
    if (!renewed) throw err;
    return await attempt(renewed);
  }
}

/** Executes a request in an open browser tab via AppleScript (macOS fallback). */
async function cisRequestInTab(url: string, options: { method?: "GET" | "POST"; data?: FormFields; account?: string }): Promise<CisResponse> {
  const method = options.method ?? (options.data ? "POST" : "GET");
  const code = buildInTabCode(method, url, encodeForm(options.data ?? {}));
  let stdout: string;
  try {
    ({ stdout } = await run(
      "osascript",
      ["-l", "JavaScript", "-e", FIND_TAB_SCRIPT, browserApp(), siteHost(), code, options.account ?? "", PROBE_ACCOUNT_CODE],
      { timeout: 60_000, maxBuffer: 128 * 1024 * 1024 },
    ));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/-1743|not authori[sz]ed/i.test(message)) {
      throw new Error(`macOS blocked controlling ${browserApp()}. Allow it in System Settings → Privacy & Security → Automation, then retry.`);
    }
    throw new Error(`Could not talk to ${browserApp()}: ${message.slice(0, 300)}`);
  }

  const outer = ScriptResultSchema.parse(JSON.parse(stdout));
  if (outer.status === "no-tab") throw new NoTabError();
  if (outer.status === "no-account") throw new AccountNotFoundError(options.account ?? "", outer.seen);
  if (outer.status === "error") {
    if (/Apple Events/i.test(outer.message)) throw new Error(appleEventsHint());
    throw new Error(`${browserApp()} refused the request: ${outer.message}`);
  }

  const inner = InTabResultSchema.parse(JSON.parse(outer.result));
  if (!inner.ok) throw new Error(inner.error ?? "Request failed inside the browser tab.");
  const body = inner.body ?? "";
  const finalUrl = inner.url || url;
  if (looksLoggedOut(inner.status ?? 200, finalUrl, body)) throw new NotLoggedInError();
  return { status: inner.status ?? 0, url: finalUrl, body };
}

/**
 * Make a request to CEdX using the saved session (renewed from .env when it expires) or, as a
 * macOS fallback, through an open browser tab. Only https://student.ciputra.ac.id is ever contacted.
 * `path` is relative to the site root, e.g. "/index.php/student_info/get_tab_transcript_close".
 */
export async function cisRequest(
  path: string,
  options: { method?: "GET" | "POST"; data?: FormFields; account?: string } = {},
): Promise<CisResponse> {
  const url = assertAllowedUrl(path, `${siteUrl()}/`).toString();

  // Without a specific account, use the saved session (or log in from .env) first.
  if (!options.account) {
    const session = await loadSession();
    if (session) {
      try {
        return await fetchWithSession(session, url, options);
      } catch (err) {
        if (!(err instanceof NotLoggedInError)) throw err;
        // Session expired: renew it from saved credentials, else fall back to the browser.
      }
    }
    const renewed = await reloginFromSavedCredentials();
    if (renewed) return await fetchWithSession(renewed, url, options);
  } else {
    // A named account may be the saved one.
    const session = await loadSession();
    if (session && session.fullName.toLowerCase().includes(options.account.trim().toLowerCase())) {
      try {
        return await fetchWithSession(session, url, options);
      } catch (err) {
        if (!(err instanceof NotLoggedInError)) throw err;
        const renewed = await reloginFromSavedCredentials();
        if (renewed) return await fetchWithSession(renewed, url, options);
      }
    }
  }

  if (process.platform === "darwin") {
    try {
      return await cisRequestInTab(url, options);
    } catch (tabErr) {
      if (options.account) throw tabErr;
      throw new NotLoggedInError(
        `You are not logged in to CEdX. Call cis_login, run pnpm signin, or fill CIS_USERNAME/CIS_PASSWORD in .env. (${(tabErr as Error).message})`,
      );
    }
  }
  throw new NotLoggedInError("You are not logged in to CEdX. Call cis_login, run pnpm signin, or fill CIS_USERNAME/CIS_PASSWORD in .env.");
}

/** Signed-in name of every open CEdX tab across all browser profiles ("" means that tab is logged out). macOS only. */
export async function listAccounts(): Promise<string[]> {
  if (process.platform !== "darwin") return [];
  let stdout: string;
  try {
    ({ stdout } = await run("osascript", ["-l", "JavaScript", "-e", LIST_ACCOUNTS_SCRIPT, browserApp(), siteHost(), PROBE_ACCOUNT_CODE], {
      timeout: 30_000,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not talk to ${browserApp()}: ${message.slice(0, 300)}`);
  }
  const out = JSON.parse(stdout) as { status: string; accounts?: string[]; message?: string };
  if (out.status === "error") {
    if (/Apple Events/i.test(out.message ?? "")) throw new Error(appleEventsHint());
    throw new Error(`${browserApp()} refused the request: ${out.message}`);
  }
  return out.accounts ?? [];
}

