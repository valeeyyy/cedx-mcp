export const ALLOWED_HOST = "student.ciputra.ac.id";

export class HostNotAllowedError extends Error {}

/**
 * Throws unless `url` is an https URL on exactly student.ciputra.ac.id
 * (no other host, subdomain, port, or credentials in the URL).
 * Relative paths are resolved against `base` first.
 */
export function assertAllowedUrl(url: string, base = `https://${ALLOWED_HOST}/`): URL {
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    throw new HostNotAllowedError(`URL tidak valid: ${url}`);
  }
  if (parsed.protocol !== "https:") {
    throw new HostNotAllowedError(`Hanya https yang diizinkan (dapat: ${parsed.protocol})`);
  }
  if (parsed.hostname.toLowerCase() !== ALLOWED_HOST || parsed.port !== "") {
    throw new HostNotAllowedError(`Host tidak diizinkan: ${parsed.host}. Hanya ${ALLOWED_HOST}.`);
  }
  if (parsed.username || parsed.password) {
    throw new HostNotAllowedError("URL tidak boleh memuat kredensial.");
  }
  if (base !== `https://${ALLOWED_HOST}/`) {
    // base itself must be allowed too
    assertAllowedUrl(base);
  }
  return parsed;
}

export type SafeResponse = { status: number; url: string; body: string; headers: Headers };

/**
 * fetch() that only talks to student.ciputra.ac.id: the URL and every redirect hop are checked,
 * redirects are followed by hand, and `onCookies` receives each hop's Set-Cookie headers
 * (so the next hop carries them) before `cookie()` is read again.
 */
export async function safeFetch(
  url: string,
  init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string | FormData },
  cookies: { header: () => string; onSetCookies: (setCookies: string[]) => void },
  maxRedirects = 8,
): Promise<SafeResponse> {
  let current = assertAllowedUrl(url).toString();
  let method = init.method ?? "GET";
  let body = init.body;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const headers: Record<string, string> = { ...(hop === 0 ? init.headers : {}) };
    if (hop > 0 && init.headers?.["User-Agent"]) headers["User-Agent"] = init.headers["User-Agent"];
    const cookie = cookies.header();
    if (cookie) headers.Cookie = cookie;
    if (method === "GET") delete headers["Content-Type"];
    const res = await fetch(current, { method, headers, body: method === "POST" ? body : undefined, redirect: "manual" });
    cookies.onSetCookies(res.headers.getSetCookie());
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      current = assertAllowedUrl(location, current).toString(); // refuses a redirect off the allowed host
      if (res.status !== 307 && res.status !== 308) {
        method = "GET";
        body = undefined;
      }
      await res.arrayBuffer().catch(() => undefined);
      continue;
    }
    return { status: res.status, url: current, body: await res.text(), headers: res.headers };
  }
  throw new Error("Too many redirects from CEdX.");
}

export function isAllowedUrl(url: string): boolean {
  try {
    assertAllowedUrl(url);
    return true;
  } catch {
    return false;
  }
}
