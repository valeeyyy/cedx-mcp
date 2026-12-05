import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loginWithCredentials } from "./auth.ts";
import { cisRequest, listAccounts } from "./chrome-tab.ts";
import { credentials } from "./config.ts";
import { attr, cellParts, cellText, firstMatch, rawRows, studentName } from "./html.ts";
import { log, redact } from "./redact.ts";
import { loadSession } from "./session.ts";

/** Optional account selector shared by every tool. */
export const ACCOUNT_ARG = z
  .string()
  .optional()
  .describe(
    "Which CEdX account to act as, matched against the signed-in name (saved login or each open CEdX tab; case-insensitive, partial, e.g. 'Marsha'). " +
      "Omit to use the saved login, then the first CEdX tab found. cis_status lists the names.",
  );

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** JSON tool result; passes through redaction so no password, cookie or token can leak. */
export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: redact(JSON.stringify(data, null, 2)) }] };
}

/** Wraps a tool handler: errors become a redacted isError result instead of a raw exception. */
export function handler<A>(fn: (args: A) => Promise<ToolResult>): (args: A) => Promise<ToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      const msg = redact(e instanceof Error ? e.message : String(e));
      log("tool error:", msg);
      return { content: [{ type: "text", text: msg }], isError: true };
    }
  };
}

function num(s: string | undefined): number | null {
  if (s == null) return null;
  const t = s.trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// ---------- academic page ----------

export type AcademicParams = { reg: string; major_code: string; std_year: string; flag: string };

/** The /student_info/academic page posts these to get_tab_<tab>; read them from its inline load_tab() script. */
export function parseAcademicParams(html: string): AcademicParams | null {
  const block = /function\s+load_tab\s*\([^)]*\)\s*\{[\s\S]*?var\s+dt\s*=\s*\{([\s\S]*?)\}/.exec(html)?.[1];
  if (!block) return null;
  const get = (k: string) => new RegExp(`\\b${k}\\s*:\\s*'([^']*)'`).exec(block)?.[1];
  const reg = get("reg");
  if (!reg) return null;
  return { reg, major_code: get("major_code") ?? "", std_year: get("std_year") ?? "", flag: get("flag") ?? "stu" };
}

async function academicTab(tab: string, account?: string): Promise<string> {
  const page = await cisRequest("/student_info/academic", { method: "GET", account });
  const params = parseAcademicParams(page.body);
  if (!params) throw new Error("Could not read the academic parameters (reg/major_code) from /student_info/academic.");
  const res = await cisRequest(`/index.php/student_info/get_tab_${tab}`, { data: params, account });
  return res.body;
}

// ---------- transcript ----------

export interface Course {
  code: string;
  name: string;
  period: string;
  credits: number;
  grade: string | null;
  gradeQuality: number | null;
  inProgress: boolean;
  note?: string;
}

export const DEFAULT_GRADE_SCALE: Record<string, number> = {
  A: 4.0, "A-": 3.75, "B+": 3.5, B: 3.0, "B-": 2.75, "C+": 2.38, C: 2.0, D: 1.0, E: 0.0,
};

export function parseTranscript(html: string): { courses: Course[]; gradeScale: Record<string, number>; portalSummary: Record<string, string> } {
  const courses: Course[] = [];
  for (const raw of rawRows(html, { tableId: "score_table" })) {
    const r = raw.map(cellText);
    if (r.length < 4 || !/^[A-Z]{2,}\d/.test(r[0] ?? "")) continue;
    const full = r.length >= 6;
    const grade = full && r[4] ? r[4] : null;
    const course: Course = {
      code: r[0]!,
      name: r[1] ?? "",
      period: r[2] ?? "",
      credits: num(r[3]) ?? 0,
      grade,
      gradeQuality: full ? num(r[5]) : null,
      inProgress: grade === "T" || grade == null,
    };
    if (!full && r[4]) course.note = r[4]; // e.g. "Resolve your financial issue first"
    courses.push(course);
  }

  const gradeScale: Record<string, number> = {};
  for (const m of html.matchAll(/<li>\s*<span[^>]*>\s*([A-Z][+-]?)\s*<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/gi)) {
    const v = num(cellText(m[2] ?? "").replace(/^:\s*/, ""));
    if (v !== null) gradeScale[m[1]!] = v;
  }

  const portalSummary: Record<string, string> = {};
  for (const m of html.matchAll(/<strong>([^<]+)<\/strong>\s*<\/td>\s*<td[^>]*>\s*:?\s*([^<]*)<\/td>/gi)) {
    portalSummary[cellText(m[1] ?? "")] = cellText(m[2] ?? "").replace(/^:\s*/, "");
  }
  return { courses, gradeScale: Object.keys(gradeScale).length ? gradeScale : { ...DEFAULT_GRADE_SCALE }, portalSummary };
}

export interface GpaResult {
  gpa: number | null;
  creditsCounted: number;
  qualityPoints: number;
  coursesCounted: number;
  excluded: Array<{ code: string; period: string; reason: string }>;
}

/**
 * Cumulative GPA (IPK) = Σ(credits × grade point) / Σ credits.
 * - Only grades on the scale count; "T" (in progress) and missing grades are left out.
 * - A course taken more than once counts once: its latest graded attempt (highest period).
 */
export function computeGpa(rows: Array<Pick<Course, "code" | "period" | "credits" | "grade"> & { note?: string }>, scale = DEFAULT_GRADE_SCALE): GpaResult {
  const excluded: GpaResult["excluded"] = [];
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (!r.grade) {
      excluded.push({ code: r.code, period: r.period, reason: r.note ?? "no grade yet" });
    } else if (r.grade === "T" || !(r.grade in scale)) {
      excluded.push({ code: r.code, period: r.period, reason: `grade ${r.grade} is not counted` });
    } else if (r.credits <= 0) {
      excluded.push({ code: r.code, period: r.period, reason: "0 credits" });
    } else {
      const prev = latest.get(r.code);
      if (!prev || r.period.localeCompare(prev.period) > 0) {
        if (prev) excluded.push({ code: prev.code, period: prev.period, reason: "retaken, latest grade used" });
        latest.set(r.code, r);
      } else {
        excluded.push({ code: r.code, period: r.period, reason: "retaken, latest grade used" });
      }
    }
  }
  let credits = 0;
  let quality = 0;
  for (const r of latest.values()) {
    credits += r.credits;
    quality += r.credits * scale[r.grade as string]!;
  }
  return {
    gpa: credits > 0 ? Math.round((quality / credits) * 100) / 100 : null,
    creditsCounted: credits,
    qualityPoints: Math.round(quality * 100) / 100,
    coursesCounted: latest.size,
    excluded,
  };
}

// ---------- schedule ----------

export interface ScheduleEntry {
  code: string;
  name: string;
  class: string;
  day: string;
  date: string | null;
  start: string | null;
  end: string | null;
  room: string;
  status?: string;
}

export function parseSchedule(html: string): { period: string | null; weekStartDate: string | null; classes: ScheduleEntry[] } {
  const selected = /<option\b([^>]*\bselected\b[^>]*)>([^<]+)<\/option>/i.exec(html);
  const rows = rawRows(html, { tableId: "schedule_week_table" });
  const classes: ScheduleEntry[] = [];
  for (const raw of rows) {
    if (raw.length < 6) continue;
    const when = cellText(raw[4]!);
    const m = /(\d{4}-\d{2}-\d{2})\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/.exec(when);
    const roomParts = cellParts(raw[5]!);
    classes.push({
      code: cellText(raw[0]!),
      name: cellText(raw[1]!),
      class: cellText(raw[2]!),
      day: cellText(raw[3]!),
      date: m?.[1] ?? firstMatch(when, /(\d{4}-\d{2}-\d{2})/),
      start: m?.[2] ?? null,
      end: m?.[3] ?? null,
      room: roomParts[0] ?? "",
      ...(roomParts[1] ? { status: roomParts[1] } : {}),
    });
  }
  return {
    period: selected ? cellText(selected[2] ?? "") : null,
    // attribute order varies, so find the tag first and read value from it
    weekStartDate: attr(html.match(/<input\b[^>]*\bname=["']first_date["'][^>]*>/i)?.[0] ?? "", "value") ?? null,
    classes,
  };
}

// ---------- tools ----------

export function registerCoreTools(server: McpServer): void {
  server.registerTool(
    "cis_login",
    {
      title: "Log in to CEdX",
      description:
        "Logs in to the Ciputra CEdX student portal (student.ciputra.ac.id) and saves the session to ~/.config/cis-mcp/session.json (mode 600). " +
        "Without arguments it uses CIS_USERNAME / CIS_PASSWORD from .env (preferred, so the password never passes through the chat).",
      inputSchema: {
        username: z.string().optional().describe("CEdX username (or student email / NIM). Empty = CIS_USERNAME from .env"),
        password: z.string().optional().describe("CEdX password. Empty = CIS_PASSWORD from .env"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    handler(async ({ username, password }) => {
      const saved = credentials();
      const u = username || saved?.username;
      const p = password || saved?.password;
      if (!u || !p) throw new Error("No username/password given and none in .env (CIS_USERNAME / CIS_PASSWORD).");
      const session = await loginWithCredentials(u, p);
      return jsonResult({ loggedIn: true, fullName: session.fullName, username: session.username, sessionSaved: true });
    }),
  );

  server.registerTool(
    "cis_status",
    {
      title: "CEdX login status",
      description:
        "Checks whether you are logged in to CEdX and returns the signed-in student's name. " +
        "Checks the saved login first, then open browser tabs across Chrome profiles.",
      inputSchema: { account: ACCOUNT_ARG },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ account }) => {
      let tabAccounts: string[] = [];
      try {
        tabAccounts = (await listAccounts()).filter((a) => a !== "");
      } catch {
        // Browser not reachable; only the saved login counts.
      }
      try {
        const res = await cisRequest("/student_dashboard", { method: "GET", account });
        const session = await loadSession();
        const name = studentName(res.body);
        const viaSaved = !!session && (!account || session.fullName.toLowerCase().includes(account.toLowerCase()));
        return jsonResult({
          loggedIn: !!name,
          name,
          method: viaSaved ? "saved login" : "browser tab",
          ...(viaSaved ? { username: session!.username, sessionSavedAt: session!.createdAt } : {}),
          signedInTabs: tabAccounts,
        });
      } catch (e) {
        return jsonResult({ loggedIn: false, signedInTabs: tabAccounts, hint: (e as Error).message });
      }
    }),
  );

  server.registerTool(
    "cis_get_transcript",
    {
      title: "Academic transcript",
      description:
        "Returns the full academic transcript (code, name, period, credits, grade, grade quality) plus a computed cumulative GPA (IPK): " +
        "grade 'T' (in progress) and missing grades are left out, and a retaken course counts once with its latest grade. " +
        "The portal's own summary is returned alongside for comparison.",
      inputSchema: { account: ACCOUNT_ARG },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ account }) => {
      const t = parseTranscript(await academicTab("transcript_close", account));
      const gpa = computeGpa(t.courses, t.gradeScale);
      return jsonResult({
        courses: t.courses,
        summary: {
          totalSubjects: t.courses.length,
          totalCredits: t.courses.reduce((s, c) => s + c.credits, 0),
          gradedCredits: gpa.creditsCounted,
          cumulativeGpa: gpa.gpa,
          excludedFromGpa: gpa.excluded,
        },
        gradeScale: t.gradeScale,
        portalSummary: t.portalSummary,
      });
    }),
  );

  server.registerTool(
    "cis_get_schedule",
    {
      title: "Class schedule",
      description: "Returns this week's class schedule: subject code and name, class, day, date, start/end time and room, for the current study period.",
      inputSchema: { account: ACCOUNT_ARG },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ account }) => jsonResult(parseSchedule(await academicTab("schedule", account)))),
  );
}

