import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { assertAllowedUrl } from "./url.ts";

/** Project root (one level above src/). */
export const PROJECT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Path of the project's .env file (copy .env.example to create it). CIS_ENV_FILE overrides it (tests). */
export const ENV_FILE = process.env.CIS_ENV_FILE ?? join(PROJECT_DIR, ".env");

function readEnvFile(): Record<string, string | undefined> {
  try {
    return parseEnv(readFileSync(ENV_FILE, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Reads a setting: a real environment variable wins, otherwise the value in .env.
 * .env is re-read on every call, so editing it takes effect without restarting the server.
 */
export function setting(name: string): string | undefined {
  const fromEnv = process.env[name];
  const value = fromEnv !== undefined && fromEnv !== "" ? fromEnv : readEnvFile()[name];
  return value === "" ? undefined : value;
}

function flag(name: string): boolean {
  return /^(1|true|yes|ya|on)$/i.test(setting(name) ?? "");
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

/** Portal origin. Must be https://student.ciputra.ac.id; anything else is rejected. */
export function siteUrl(): string {
  const url = (setting("CIS_SITE_URL") ?? "https://student.ciputra.ac.id").replace(/\/+$/, "");
  return assertAllowedUrl(url).origin;
}

export function siteHost(): string {
  return new URL(siteUrl()).host;
}

/** The user's everyday browser; requests can reuse its open, logged-in CEdX tab. Any Chromium browser with AppleScript works. */
export function browserApp(): string {
  return setting("CIS_BROWSER_APP") ?? "Google Chrome";
}

export function configDir(): string {
  return expandHome(setting("CIS_CONFIG_DIR") ?? join(homedir(), ".config", "cis-mcp"));
}

export function sessionFile(): string {
  return join(configDir(), "session.json");
}

/** Reserved for downloads (not used by v0.1 tools). */
export function downloadDir(): string {
  return expandHome(setting("CIS_DOWNLOAD_DIR") ?? join(homedir(), "Downloads", "cis"));
}

/** Universitas Ciputra is in WIB (UTC+7, no DST). */
export const TIMEZONE = "Asia/Jakarta";

/** CEdX login from CIS_USERNAME / CIS_PASSWORD. When set, an expired session is renewed automatically. */
export function credentials(): { username: string; password: string } | null {
  const username = setting("CIS_USERNAME");
  const password = setting("CIS_PASSWORD");
  return username && password ? { username, password } : null;
}

/** CIS_AUTO_APPROVE_BOOKINGS=true: cis_book_room submits without the macOS confirmation dialog. */
export function autoApproveBookings(): boolean {
  return flag("CIS_AUTO_APPROVE_BOOKINGS");
}

/** CIS_AUTO_APPROVE_LOGBOOK=true: cis_logbook_submit skips the macOS dialog (needed where it cannot be shown, e.g. Linux). */
export function autoApproveLogbook(): boolean {
  return flag("CIS_AUTO_APPROVE_LOGBOOK");
}

/** CIS_AUTO_APPROVE_SURVEY=true: cis_survey_fill submits without the macOS confirmation dialog. */
export function autoApproveSurvey(): boolean {
  return flag("CIS_AUTO_APPROVE_SURVEY");
}
