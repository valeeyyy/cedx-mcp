import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point config at a throwaway .env and config dir before any src module reads them.
const tmp = mkdtempSync(join(tmpdir(), "cis-test-"));
const envFile = join(tmp, ".env");
writeFileSync(envFile, "CIS_USERNAME=from-file\nCIS_AUTO_APPROVE_BOOKINGS=ya\n");
process.env.CIS_ENV_FILE = envFile;
process.env.CIS_CONFIG_DIR = join(tmp, "config");
delete process.env.CIS_USERNAME;
delete process.env.CIS_PASSWORD;
delete process.env.CIS_AUTO_APPROVE_BOOKINGS;

const { safeFetch, HostNotAllowedError } = await import("../src/url.ts");
const { redact, registerSecret } = await import("../src/redact.ts");
const { encodeForm, looksLoggedOut, buildInTabCode } = await import("../src/chrome-tab.ts");
const config = await import("../src/config.ts");
const session = await import("../src/session.ts");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replaces fetch with a scripted list of responses and records the requests. */
function mockFetch(responses: Array<{ status: number; headers?: Record<string, string>; body?: string; setCookie?: string[] }>) {
  const calls: Array<{ url: string; method: string; cookie: string | undefined }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), method: init?.method ?? "GET", cookie: headers.Cookie });
    const r = responses.shift();
    if (!r) throw new Error("unexpected request");
    const h = new Headers(r.headers);
    for (const c of r.setCookie ?? []) h.append("set-cookie", c);
    return new Response(r.body ?? "", { status: r.status, headers: h });
  }) as typeof fetch;
  return calls;
}

test("safeFetch follows same-host redirects and carries new cookies", async () => {
  const s = session.emptySession("u");
  const calls = mockFetch([
    { status: 303, headers: { location: "/student_dashboard" }, setCookie: ["tokencis=abc123; path=/"] },
    { status: 200, body: "ok" },
  ]);
  const res = await safeFetch("https://student.ciputra.ac.id/front/authenticate", { method: "POST", body: "x=1" }, {
    header: () => session.cookieHeader(s),
    onSetCookies: (c) => void session.mergeSetCookies(s, c),
  });
  assert.equal(res.body, "ok");
  assert.equal(res.url, "https://student.ciputra.ac.id/student_dashboard");
  assert.equal(calls[1]!.method, "GET"); // 303 turns POST into GET
  assert.equal(calls[1]!.cookie, "tokencis=abc123");
});

test("safeFetch refuses a redirect off the portal before requesting it", async () => {
  const calls = mockFetch([{ status: 302, headers: { location: "https://evil.example.com/steal" } }]);
  await assert.rejects(
    safeFetch("https://student.ciputra.ac.id/", {}, { header: () => "", onSetCookies: () => {} }),
    HostNotAllowedError,
  );
  assert.equal(calls.length, 1);
});

test("safeFetch refuses an off-portal URL without any request", async () => {
  const calls = mockFetch([]);
  await assert.rejects(safeFetch("https://evil.example.com/", {}, { header: () => "", onSetCookies: () => {} }), HostNotAllowedError);
  assert.equal(calls.length, 0);
});

test("redact hides registered secrets, cookies, tokens and passwords", () => {
  registerSecret("hunter2-secret");
  const out = redact("pw hunter2-secret; Cookie: ci_session=deadbeef; stc: 0123456789abcdef0123; password=xyz&next=1");
  assert.ok(!out.includes("hunter2-secret"));
  assert.ok(!out.includes("deadbeef"));
  assert.ok(!out.includes("0123456789abcdef0123"));
  assert.ok(!out.includes("xyz"));
  assert.match(out, /next=1/);
});

test("encodeForm matches jQuery $.param for nested objects and arrays", () => {
  assert.equal(
    encodeForm({ data_booking: { stc: "a", slot_start: 4, skip: undefined }, flagSubmit: "W", ids: [1, 2], none: null }),
    "data_booking%5Bstc%5D=a&data_booking%5Bslot_start%5D=4&flagSubmit=W&ids=1&ids=2",
  );
});

test("logged-out detection", () => {
  assert.equal(looksLoggedOut(403, "https://student.ciputra.ac.id/x", ""), true);
  assert.equal(looksLoggedOut(200, "https://student.ciputra.ac.id/?red=student_dashboard", ""), true);
  assert.equal(looksLoggedOut(200, "https://student.ciputra.ac.id/", 'Please login to proceed <form id="login-form">'), true);
  assert.equal(looksLoggedOut(200, "https://student.ciputra.ac.id/student_dashboard", "Hi, MARSHA"), false);
});

test("in-tab code embeds the request as a JSON literal", () => {
  const code = buildInTabCode("POST", "/booking/x", 'a="b"&c=</script>');
  assert.ok(code.includes(JSON.stringify({ method: "POST", url: "/booking/x", body: 'a="b"&c=</script>' })));
});

test("settings: real env vars win over .env, which is re-read on every call", () => {
  assert.equal(config.setting("CIS_USERNAME"), "from-file");
  assert.equal(config.autoApproveBookings(), true);
  process.env.CIS_USERNAME = "from-env";
  assert.equal(config.setting("CIS_USERNAME"), "from-env");
  delete process.env.CIS_USERNAME;
  writeFileSync(envFile, "CIS_USERNAME=changed\n");
  assert.equal(config.setting("CIS_USERNAME"), "changed");
  assert.equal(config.autoApproveBookings(), false);
  assert.equal(config.credentials(), null); // no password
});

test("session file is written with mode 600 and expired cookies are dropped", async () => {
  const s = session.emptySession("u");
  session.mergeSetCookies(s, ["ci_session=one; path=/", "tokencis=t1"]);
  assert.equal(session.cookieHeader(s), "ci_session=one; tokencis=t1");
  assert.equal(session.mergeSetCookies(s, ["tokencis=deleted; expires=Thu, 01 Jan 1970 00:00:01 GMT"]), true);
  assert.equal(session.cookieHeader(s), "ci_session=one");
  await session.saveSession(s);
  assert.equal(statSync(config.sessionFile()).mode & 0o777, 0o600);
  assert.equal((await session.loadSession())?.ciSession, "one");
  assert.equal(await session.clearSession(), true);
  assert.equal(await session.loadSession(), null);
});
