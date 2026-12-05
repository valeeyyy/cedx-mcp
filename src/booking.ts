import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cisRequest } from "./chrome-tab.ts";
import { attr, cellParts, cellText, firstMatch, optionsIn, rawRows, selectOptions, studentName } from "./html.ts";
import { requireApproval } from "./approval.ts";
import { ACCOUNT_ARG, handler, jsonResult } from "./tools.ts";
import { autoApproveBookings, TIMEZONE } from "./config.ts";

/** Fallbacks seen on the live portal (Universitas Ciputra Surabaya / "Meeting Room" item type). */
const DEFAULT_COS = "f8c82c9f-65aa-11e5-96cc-0cc47a018ff3";
const DEFAULT_MEETING_ROOM = "c4b4d976-1348-11e9-ac47-000d3aa02732";

/** Role -> { title_id, os_id } fallback; the live values are read from the booking page's title_os map. */
const ROLES: Record<string, { titleId: string; osId: string }> = {
  "Student S1": { titleId: "dfa22580-4c92-11e6-9f2d-0006f6e60e1a", osId: "25638a65-65ab-11e5-96cc-0cc47a018ff3" },
  "BAA Student Assistant": { titleId: "0d2935d2-bef3-11e9-8da5-000d3aa02732", osId: "d2dacd81-7bc6-11e5-88e1-0cc47a018ff1" },
};

const PURPOSES: Record<string, string> = {
  A: "Lecture (Class, Exam, Consultation, Mentoring)",
  B: "UKM",
  C: "Student Activity (Meeting, Competition, Commitee, etc)",
  D: "Major / Dept Activity",
  E: "Accreditation, Audit, Ranking, etc",
  F: "Room Maintenance",
  XXX: "Other",
};

// ---------- pure parsers (tested with fixtures) ----------

export interface BookingPage {
  cosId: string;
  cosName: string;
  /** Hidden `stc` of #form_booking (sent inside data_booking). */
  formStc: string;
  /** `stc` literal the page's submit_booking() sends next to data_booking. */
  submitStc: string;
  /** title name -> { titleId, osId } */
  roles: Record<string, { titleId: string; osId: string }>;
}

/** The booking page issues fresh tokens on every load; the portal answers "Invalid access" to stale ones. */
export function parseBookingPage(html: string): BookingPage {
  const cos = selectOptions(html, "dest_cos_id");
  const chosen = cos.find((o) => o.selected) ?? cos[0];
  const form = html.slice(Math.max(0, html.search(/id=["']form_booking["']/i)));
  const titleOsRaw = firstMatch(html, /title_os\s*:\s*(\{[^}]*\})/);
  let titleOs: Record<string, string> = {};
  try {
    titleOs = titleOsRaw ? (JSON.parse(titleOsRaw) as Record<string, string>) : {};
  } catch {
    titleOs = {};
  }
  const roles: BookingPage["roles"] = {};
  for (const o of selectOptions(html, "title_id")) {
    roles[o.label] = { titleId: o.value, osId: titleOs[o.value] ?? ROLES[o.label]?.osId ?? "" };
  }
  return {
    cosId: chosen?.value ?? "",
    cosName: chosen?.label ?? "",
    formStc: firstMatch(form, /name=["']stc["'][^>]*value=["']([^"']+)["']/i) ?? firstMatch(form, /value=["']([^"']+)["'][^>]*name=["']stc["']/i) ?? "",
    submitStc: firstMatch(html, /submit_booking"[\s\S]*?\bstc\s*:\s*'([^']+)'/) ?? "",
    roles,
  };
}

export interface Room {
  barcode: string;
  name: string;
  hourcode: string;
  bookwfcode: string;
  capacity: number | null;
}

/** Options from /booking/getItemBarcode. */
export function parseRooms(html: string): Room[] {
  return optionsIn(html)
    .filter((o) => o.value)
    .map((o) => ({
      barcode: o.value,
      name: o.label,
      hourcode: attr(o.tag, "hourcode") ?? "",
      bookwfcode: attr(o.tag, "bookwfcode") ?? "",
      capacity: attr(o.tag, "capacity") ? Number(attr(o.tag, "capacity")) : null,
    }));
}

/** A library room is one of the A225x collaboration/study rooms. */
export function isLibrary(r: Room): boolean {
  return /A22\d|Collaboration|Study Room|Discussion/i.test(r.name);
}

export function resolveRoom(rooms: Room[], query: string): Room {
  const q = query.trim().toLowerCase();
  const exact = rooms.find((r) => r.barcode === query.trim());
  if (exact) return exact;
  const byCode = rooms.filter((r) => r.name.toLowerCase().includes(`(${q})`));
  if (byCode.length === 1) return byCode[0]!;
  const matches = rooms.filter((r) => r.name.toLowerCase().includes(q));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new Error(`No room matches "${query}". Use cis_list_library_rooms to see names.`);
  throw new Error(`"${query}" matches several rooms: ${matches.map((r) => r.name).join(", ")}. Be more specific.`);
}

export interface Slot {
  no: number;
  time: string; // HH:MM
}

/** Options from /booking/get_slot_by_barcode: slot number -> start time. */
export function parseSlots(html: string): Slot[] {
  return optionsIn(html)
    .filter((o) => o.value)
    .map((o) => ({ no: Number(o.value), time: o.label.slice(0, 5) }))
    .sort((a, b) => a.no - b.no);
}

type Occupant = { book_date?: string; days?: string; slot_start: string; slot_end: string; trx_no?: string; need?: string | null };

export interface BookingFilterJson {
  book_name?: Array<Record<string, string | null>>;
  data_booking_filter?: Occupant[];
  data_booking_warning?: Occupant[];
  data_booking_excel?: Occupant[];
  data_slot?: Array<{ slot_no: string; slot_time: string }>;
  data_date?: string[];
  is_employee?: Record<string, string | number>;
}

export type OccupantKind = "approved" | "pending" | "class";

export interface RoomDay {
  date: string;
  slots: Array<{ slot: number; start: string; end: string; booked: boolean; kind?: OccupantKind; trxNo?: string; need?: string }>;
  bookings: Array<{ kind: OccupantKind; trxNo?: string; need?: string; start: string; end: string; slotStart: number; slotEnd: number }>;
}

/**
 * One day's occupancy from /booking/get_booking_filter. Approved bookings (data_booking_filter),
 * pending requests (data_booking_warning) and weekly classes (data_booking_excel) all take their
 * slots. A booking with slot_start=s, slot_end=e occupies slots s..e-1, as the portal grid draws it.
 */
export function buildRoomDay(json: BookingFilterJson, date: string): RoomDay {
  const slots: Slot[] = (json.data_slot ?? [])
    .map((s) => ({ no: Number(s.slot_no), time: String(s.slot_time).slice(0, 5) }))
    .sort((a, b) => a.no - b.no);
  const endOf = (i: number): string => {
    if (i + 1 < slots.length) return slots[i + 1]!.time;
    const [h = 0, m = 0] = slots[i]!.time.split(":").map(Number);
    const t = h * 60 + m + 50;
    return `${String(Math.floor(t / 60) % 24).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  };
  const timeOf = (no: number): string => {
    const i = slots.findIndex((s) => s.no === no);
    if (i >= 0) return slots[i]!.time;
    const last = slots.length - 1;
    return last >= 0 && no === slots[last]!.no + 1 ? endOf(last) : `slot ${no}`;
  };
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const bookings: RoomDay["bookings"] = [];
  const add = (list: Occupant[] | undefined, kind: OccupantKind, matches: (o: Occupant) => boolean) => {
    for (const o of list ?? []) {
      if (!matches(o)) continue;
      const s = Number(o.slot_start);
      const e = Number(o.slot_end);
      bookings.push({ kind, trxNo: o.trx_no, need: o.need ?? undefined, slotStart: s, slotEnd: e, start: timeOf(s), end: timeOf(e) });
    }
  };
  add(json.data_booking_filter, "approved", (o) => o.book_date === date);
  add(json.data_booking_warning, "pending", (o) => o.book_date === date);
  add(json.data_booking_excel, "class", (o) => Number(o.days) === weekday);
  bookings.sort((a, b) => a.slotStart - b.slotStart);
  return {
    date,
    slots: slots.map((s, i) => {
      const hit = bookings.find((b) => s.no >= b.slotStart && s.no < b.slotEnd);
      return { slot: s.no, start: s.time, end: endOf(i), booked: !!hit, ...(hit ? { kind: hit.kind, trxNo: hit.trxNo, need: hit.need } : {}) };
    }),
    bookings,
  };
}

export interface HistoryRow {
  trxNo: string;
  item: string;
  floor?: string;
  startDate: string;
  endDate: string;
  day: string;
  time: string;
  need: string;
  participant: string;
  purpose: string;
  requester: string;
  wfId: string | null;
}

/** Rows of #booking_history_table on /booking_history/data (every requester's bookings are listed). */
export function parseBookingHistory(html: string): HistoryRow[] {
  const out: HistoryRow[] = [];
  for (const raw of rawRows(html, { tableId: "booking_history_table" })) {
    if (raw.length < 11) continue;
    const t = (i: number) => cellText(raw[i] ?? "");
    const item = cellParts(raw[1] ?? "");
    const [startDate = "", endDate] = t(2).split(/\s+-\s+/);
    out.push({
      trxNo: t(0),
      item: item[0] ?? t(1),
      floor: item[1]?.replace(/[()]/g, "").replace(/^Floor\s*/i, "") || undefined,
      startDate,
      endDate: endDate ?? startDate,
      day: t(3),
      time: t(4),
      need: t(5),
      participant: t(6),
      purpose: t(7),
      requester: t(10),
      wfId: firstMatch(raw.join(" "), /show_modal\('([^']+)'\)/),
    });
  }
  return out;
}

export interface ApprovalStep {
  created: string;
  modified: string | null;
  status: string;
  docStatus: string;
  title: string;
  name: string | null;
  reason: string | null;
}

export function parseApprovalHistory(json: unknown): ApprovalStep[] {
  if (!Array.isArray(json)) return [];
  return json.map((h: Record<string, string | null>) => ({
    created: h.created_date ?? "",
    modified: h.doc_status === "W" ? null : (h.modified_date ?? null),
    status: h.status ?? "",
    docStatus: h.doc_status ?? "",
    title: h.title ?? "",
    name: h.name ?? null,
    reason: h.reason ?? null,
  }));
}

/** Overall status = the last step of the approval workflow. */
export function overallStatus(steps: ApprovalStep[]): string {
  return steps.length ? steps[steps.length - 1]!.status || "Unknown" : "Unknown";
}

export function todayWib(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export interface BookingRequest {
  room: Room;
  date: string;
  slotStart: string;
  slotEnd: string;
  participant: number;
  need: string;
  filter: BookingFilterJson;
  slots: Slot[];
  now?: Date;
}

/** Checks a request against the portal's student rules and the room's day. Returns the slot numbers. */
export function validateBooking(req: BookingRequest): { slotStartNo: number; slotEndNo: number } {
  const { room, date, filter, slots } = req;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Date must be YYYY-MM-DD, got "${date}".`);
  if (!req.need.trim()) throw new Error("need (what the room is for) is required.");
  const find = (time: string) => slots.find((s) => s.time === time.trim().slice(0, 5));
  const start = find(req.slotStart);
  const end = find(req.slotEnd);
  const times = slots.map((s) => s.time).join(", ");
  if (!start) throw new Error(`"${req.slotStart}" is not a slot boundary for this room. Slots: ${times}`);
  if (!end) throw new Error(`"${req.slotEnd}" is not a slot boundary for this room. Slots: ${times}`);
  if (end.no <= start.no) throw new Error("slotEnd must be after slotStart.");

  const info = filter.book_name?.[0] ?? {};
  const limits = filter.is_employee ?? {};
  const maxSlots = Number(limits.slot_max_std ?? info.slot_max_std ?? 0);
  if (maxSlots > 0 && end.no - start.no > maxSlots) throw new Error(`Students can book at most ${maxSlots} slots at a time.`);
  if (room.capacity && req.participant > room.capacity) throw new Error(`${room.name} holds at most ${room.capacity} people.`);

  const now = req.now ?? new Date();
  const ahead = daysBetween(todayWib(now), date);
  const dayLimit = Number(info.day_limit_std ?? 0);
  if (ahead < 0) throw new Error(`${date} is in the past.`);
  if (dayLimit > 0 && ahead > dayLimit) throw new Error(`Students can only book up to ${dayLimit} day(s) ahead (today${dayLimit === 1 ? " or tomorrow" : ""}).`);
  if (new Date(`${date}T${start.time}:00+07:00`).getTime() < now.getTime()) throw new Error("That start time has already passed.");

  const day = buildRoomDay(filter, date);
  const clash = day.slots.filter((s) => s.slot >= start.no && s.slot < end.no && s.booked);
  if (clash.length) throw new Error(`Already taken: ${clash.map((s) => `${s.start}-${s.end} (${s.kind}${s.trxNo ? ` ${s.trxNo}` : ""})`).join(", ")}`);
  return { slotStartNo: start.no, slotEndNo: end.no };
}

/** The submit_booking form, mirroring FormData(#form_booking) plus the fields the page's submit_booking() adds. */
export function bookingForm(p: {
  page: BookingPage;
  room: Room;
  itemType: string;
  role: { titleId: string; osId: string };
  purpose: string;
  participant: number;
  need: string;
  equipment: string;
  date: string;
  slotStartNo: number;
  slotEndNo: number;
}): Record<string, unknown> {
  return {
    data_booking: {
      stc: p.page.formStc,
      cek_klik: "0",
      item_id: p.itemType,
      barcode_id: p.room.barcode,
      title_id: p.role.titleId,
      purpose_code: p.purpose,
      participant: String(p.participant),
      need: p.need,
      equipment: p.equipment,
      start_date: p.date,
      end_date: p.date,
      day: String(new Date(`${p.date}T00:00:00Z`).getUTCDay()), // 0=Sun..6=Sat, the booking "day" select
      slot_start: String(p.slotStartNo),
      slot_end: String(p.slotEndNo),
      room_id: "",
      other_location: "",
      cos_id: p.page.cosId,
      os_id: p.role.osId,
      item: p.itemType,
      hour_code: p.room.hourcode,
      trx_code: p.room.bookwfcode,
      active_status: 1,
    },
    stc: p.page.submitStc || p.page.formStc,
    flagSubmit: "W",
  };
}

// ---------- portal calls ----------

async function bookingContext(account?: string): Promise<{ page: BookingPage; itemType: string }> {
  const res = await cisRequest("/booking/booking_list", { method: "GET", account });
  const page = parseBookingPage(res.body);
  if (!page.cosId) page.cosId = DEFAULT_COS;
  let itemType = DEFAULT_MEETING_ROOM;
  const types = optionsIn((await cisRequest("/booking/get_item_type", { data: { dest_cos_id: page.cosId }, account })).body).filter((o) => o.value);
  const meeting = types.find((t) => /meeting room/i.test(t.label)) ?? types[0];
  if (meeting) itemType = meeting.value;
  return { page, itemType };
}

async function getRooms(cosId: string, itemType: string, account?: string): Promise<Room[]> {
  const res = await cisRequest("/index.php/booking/getItemBarcode", { data: { cos_id: cosId, item_id: itemType }, account });
  return parseRooms(res.body);
}

async function getFilter(cosId: string, itemType: string, room: Room, date: string, account?: string): Promise<BookingFilterJson> {
  const res = await cisRequest("/index.php/booking/get_booking_filter", {
    data: { cos_id: cosId, book_type: itemType, book_name: room.barcode, start_date_filter: date },
    account,
  });
  try {
    return JSON.parse(res.body) as BookingFilterJson;
  } catch {
    throw new Error("Could not read the schedule response from CEdX.");
  }
}

async function getSlots(cosId: string, itemType: string, room: Room, account?: string): Promise<Slot[]> {
  const res = await cisRequest("/index.php/booking/get_slot_by_barcode", {
    data: { cos_id: cosId, barcode_id: room.barcode, book_type: itemType },
    account,
  });
  return parseSlots(res.body);
}

export function registerBookingTools(server: McpServer): void {
  server.registerTool(
    "cis_list_library_rooms",
    {
      title: "List bookable rooms",
      description: "Lists the bookable library rooms (A225 Collaboration / Study rooms) with capacity. Set all=true to include every meeting room.",
      inputSchema: {
        all: z.boolean().default(false).describe("Include all meeting rooms, not just the library rooms"),
        account: ACCOUNT_ARG,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ all, account }) => {
      const { page, itemType } = await bookingContext(account);
      const rooms = await getRooms(page.cosId, itemType, account);
      return jsonResult({
        campus: page.cosName || undefined,
        rooms: (all ? rooms : rooms.filter(isLibrary)).map((r) => ({ room: r.name, capacity: r.capacity, barcode: r.barcode })),
      });
    }),
  );

  server.registerTool(
    "cis_room_schedule",
    {
      title: "Room booking schedule",
      description:
        "Shows a room's schedule for a date: every 50-minute slot and whether it is taken by an approved booking, a pending request, or a weekly class. " +
        "Pass a room name or code (e.g. 'A225B', 'Collaboration Room') or its barcode.",
      inputSchema: {
        room: z.string().describe("Room name, code or barcode from cis_list_library_rooms"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date as YYYY-MM-DD"),
        account: ACCOUNT_ARG,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ room, date, account }) => {
      const { page, itemType } = await bookingContext(account);
      const r = resolveRoom(await getRooms(page.cosId, itemType, account), room);
      const filter = await getFilter(page.cosId, itemType, r, date, account);
      const info = filter.book_name?.[0] ?? {};
      return jsonResult({
        room: r.name,
        capacity: r.capacity,
        ...buildRoomDay(filter, date),
        studentLimits: {
          maxSlotsPerBooking: Number(filter.is_employee?.slot_max_std ?? info.slot_max_std ?? 0) || null,
          maxDaysAhead: Number(info.day_limit_std ?? 0) || null,
        },
      });
    }),
  );

  server.registerTool(
    "cis_my_bookings",
    {
      title: "My room bookings",
      description: "Lists your own room-booking requests (newest first) with their approval status (from Booking Histories).",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20).describe("How many of your most recent bookings to return"),
        account: ACCOUNT_ARG,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ limit, account }) => {
      const res = await cisRequest("/index.php/booking_history/data", { method: "GET", account });
      const me = studentName(res.body);
      if (!me) throw new Error("Could not tell who is signed in on the booking history page.");
      const mine = parseBookingHistory(res.body).filter((r) => r.requester.toLowerCase().includes(me.toLowerCase()));
      const bookings = [];
      for (const r of mine.slice(0, limit)) {
        let steps: ApprovalStep[] = [];
        if (r.wfId) {
          const h = await cisRequest("/index.php/booking_history/get_approval_history", { data: { wf_id: r.wfId }, account });
          try {
            steps = parseApprovalHistory(JSON.parse(h.body));
          } catch {
            steps = [];
          }
        }
        const { wfId: _wf, requester: _req, ...rest } = r;
        bookings.push({ ...rest, status: overallStatus(steps), approval: steps });
      }
      return jsonResult({ name: me, total: mine.length, shown: bookings.length, bookings });
    }),
  );

  server.registerTool(
    "cis_book_room",
    {
      title: "Book a room",
      description:
        "Requests a room booking (submitted for Library approval, status 'Waiting Approval'). It is checked first against the room's day " +
        "(approved, pending and class slots), the student limits (max 2 slots, today or tomorrow) and the room capacity. Unless " +
        "CIS_AUTO_APPROVE_BOOKINGS is on in .env, a native macOS confirmation dialog must be approved; if declined, nothing is booked. " +
        "Times are slot boundaries from cis_room_schedule, e.g. 07:30 to 09:10 is two slots. dryRun validates without booking.",
      inputSchema: {
        room: z.string().describe("Room name, code (A225B) or barcode"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date as YYYY-MM-DD"),
        slotStart: z.string().describe("Start slot, e.g. 07:30"),
        slotEnd: z.string().describe("End slot boundary, e.g. 09:10"),
        need: z.string().min(1).describe("What the room is for"),
        participant: z.number().int().positive().describe("Number of people"),
        purpose: z.enum(["A", "B", "C", "D", "E", "F", "XXX"]).default("C").describe("Purpose code; C = Student Activity"),
        role: z.enum(["Student S1", "BAA Student Assistant"]).default("Student S1"),
        equipment: z.string().default("").describe("Equipment needed, if any"),
        dryRun: z.boolean().default(false).describe("Validate only: nothing is booked"),
        account: ACCOUNT_ARG,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    handler(async ({ room, date, slotStart, slotEnd, need, participant, purpose, role, equipment, dryRun, account }) => {
      const ctx = await bookingContext(account);
      const r = resolveRoom(await getRooms(ctx.page.cosId, ctx.itemType, account), room);
      const [filter, slots] = await Promise.all([
        getFilter(ctx.page.cosId, ctx.itemType, r, date, account),
        getSlots(ctx.page.cosId, ctx.itemType, r, account),
      ]);
      const { slotStartNo, slotEndNo } = validateBooking({ room: r, date, slotStart, slotEnd, participant, need, filter, slots });

      // The portal's own overlap check (read-only).
      const check = await cisRequest("/index.php/booking/check_booking", {
        data: { cos_id: ctx.page.cosId, barcode_id: r.barcode, start_date: date, end_date: date, slot_start: slotStartNo, slot_end: slotEndNo, day: new Date(`${date}T00:00:00Z`).getUTCDay(), id: "" },
        account,
      });
      let overlap: unknown = [];
      try {
        overlap = JSON.parse(check.body);
      } catch {
        overlap = check.body.slice(0, 200);
      }
      if (!Array.isArray(overlap) || overlap.length) throw new Error(`CEdX reports an overlapping booking: ${JSON.stringify(overlap).slice(0, 300)}`);

      const plan = {
        room: r.name,
        date,
        time: `${slots.find((s) => s.no === slotStartNo)!.time} - ${slots.find((s) => s.no === slotEndNo)!.time}`,
        slots: slotEndNo - slotStartNo,
        participant,
        need,
        purpose: PURPOSES[purpose],
        role,
        ...(equipment ? { equipment } : {}),
      };
      if (dryRun) return jsonResult({ booked: false, dryRun: true, valid: true, plan });

      const autoApproved = autoApproveBookings();
      const approved =
        autoApproved ||
        (await requireApproval({
          title: "CEdX: confirm room booking",
          confirmLabel: "Book",
          summary: `Book ${r.name} on ${date}, ${plan.time}?`,
          detail: `Purpose: ${plan.purpose}\nFor: ${need}\nPeople: ${participant}\nAs: ${role}${account ? `\nAccount: ${account}` : ""}`,
        }));
      if (!approved) return jsonResult({ booked: false, cancelled: true, reason: "The confirmation dialog was not approved. Nothing was booked.", plan });

      // Fresh tokens right before submitting: the portal rejects a stale stc with "Invalid access".
      const fresh = parseBookingPage((await cisRequest("/booking/booking_list", { method: "GET", account })).body);
      if (!fresh.formStc) throw new Error("Could not read the booking form token (stc) from the CEdX booking page.");
      fresh.cosId ||= ctx.page.cosId;
      const roleIds = fresh.roles[role] ?? ROLES[role]!;
      const res = await cisRequest("/index.php/booking/submit_booking", {
        data: bookingForm({ page: fresh, room: r, itemType: ctx.itemType, role: roleIds, purpose, participant, need, equipment, date, slotStartNo, slotEndNo }),
        account,
      });
      let result: unknown;
      try {
        result = JSON.parse(res.body);
      } catch {
        result = cellText(res.body).slice(0, 300);
      }
      const ok = Array.isArray(result) && result[0] === "ok";
      return jsonResult({
        booked: ok,
        autoApproved,
        status: ok ? "submitted for approval (waiting)" : "not booked",
        ...(ok ? {} : { response: result }),
        plan,
        next: ok ? "Check cis_my_bookings to see the request and its approval status." : undefined,
      });
    }),
  );
}
