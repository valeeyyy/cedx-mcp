import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  bookingForm,
  buildRoomDay,
  isLibrary,
  overallStatus,
  parseApprovalHistory,
  parseBookingHistory,
  parseBookingPage,
  parseRooms,
  parseSlots,
  resolveRoom,
  validateBooking,
  type BookingFilterJson,
} from "../src/booking.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const filter = () => JSON.parse(fixture("booking_filter.json")) as BookingFilterJson;
const rooms = () => parseRooms(fixture("items.html"));
const slots = () => parseSlots(fixture("slots.html"));
const now = new Date("2026-12-06T09:00:00+07:00"); // Sunday morning WIB; 2026-12-07 is "tomorrow"

test("booking page: campus, both stc tokens, roles from title_os", () => {
  const p = parseBookingPage(fixture("booking_list.html"));
  assert.equal(p.cosId, "cos-1");
  assert.equal(p.cosName, "Universitas Ciputra Surabaya");
  assert.equal(p.formStc, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(p.submitStc, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.deepEqual(p.roles["Student S1"], { titleId: "title-s1", osId: "os-s1" });
});

test("rooms: library filter, capacity, lookup by code or name", () => {
  const r = rooms();
  assert.deepEqual(
    r.filter(isLibrary).map((x) => [x.name, x.capacity, x.hourcode, x.bookwfcode]),
    [
      ["Collaboration Room (A225A)", 8, "B50A", "AA31"],
      ["Study Room (A225B)", 3, "B50A", "AA31"],
    ],
  );
  assert.equal(resolveRoom(r, "a225b").barcode, "room-b");
  assert.equal(resolveRoom(r, "Collaboration").barcode, "room-a");
  assert.equal(resolveRoom(r, "room-x").name, "Meeting Room (A301)");
  assert.throws(() => resolveRoom(r, "Room"), /several rooms/);
  assert.throws(() => resolveRoom(r, "Z999"), /No room matches/);
});

test("room day: approved, pending and class slots on that date only", () => {
  const day = buildRoomDay(filter(), "2026-12-07");
  assert.deepEqual(
    day.slots.map((s) => [s.start, s.end, s.booked, s.kind ?? null]),
    [
      ["07:30", "08:20", true, "class"], // weekly class on Mondays (days=1)
      ["08:20", "09:10", true, "approved"], // UC-1 covers slots 2..3
      ["09:10", "10:00", true, "approved"],
      ["10:00", "10:50", false, null], // slot_end is exclusive
      ["10:50", "11:40", true, "pending"], // UC-3 waiting for approval still takes the slot
    ],
  );
  assert.equal(day.bookings.length, 3);
  const other = buildRoomDay(filter(), "2026-12-08");
  assert.equal(other.slots[0]!.trxNo, "UC-2");
  assert.equal(other.slots[4]!.booked, false);
});

test("validateBooking: accepts a free slot and returns slot numbers", () => {
  const room = resolveRoom(rooms(), "A225B");
  const ok = validateBooking({ room, date: "2026-12-07", slotStart: "10:00", slotEnd: "10:50", participant: 2, need: "Belajar", filter: filter(), slots: slots(), now });
  assert.deepEqual(ok, { slotStartNo: 4, slotEndNo: 5 });
});

test("validateBooking: rejects clashes, limits, capacity and bad times", () => {
  const room = resolveRoom(rooms(), "A225B");
  const base = { room, date: "2026-12-07", slotStart: "10:00", slotEnd: "10:50", participant: 2, need: "x", filter: filter(), slots: slots(), now };
  assert.throws(() => validateBooking({ ...base, slotStart: "08:20", slotEnd: "09:10" }), /Already taken.*approved UC-1/);
  assert.throws(() => validateBooking({ ...base, slotStart: "10:00", slotEnd: "11:40" }), /not a slot boundary/);
  assert.throws(() => validateBooking({ ...base, slotStart: "07:30", slotEnd: "10:00" }), /at most 2 slots/);
  assert.throws(() => validateBooking({ ...base, slotEnd: "10:00" }), /after slotStart/);
  assert.throws(() => validateBooking({ ...base, participant: 4 }), /at most 3 people/);
  assert.throws(() => validateBooking({ ...base, slotStart: "10:15" }), /not a slot boundary/);
  assert.throws(() => validateBooking({ ...base, date: "2026-12-09" }), /up to 1 day/);
  assert.throws(() => validateBooking({ ...base, date: "2026-12-05" }), /in the past/);
  assert.throws(() => validateBooking({ ...base, now: new Date("2026-12-07T10:30:00+07:00") }), /already passed/);
  assert.throws(() => validateBooking({ ...base, need: "  " }), /need/);
});

test("bookingForm mirrors the page's submit_booking payload", () => {
  const page = parseBookingPage(fixture("booking_list.html"));
  const room = resolveRoom(rooms(), "A225B");
  const form = bookingForm({
    page,
    room,
    itemType: "type-meeting",
    role: page.roles["Student S1"]!,
    purpose: "C",
    participant: 2,
    need: "Belajar",
    equipment: "",
    date: "2026-12-07",
    slotStartNo: 4,
    slotEndNo: 5,
  });
  const db = form.data_booking as Record<string, unknown>;
  assert.equal(form.stc, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal(form.flagSubmit, "W");
  assert.equal(db.stc, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(db.barcode_id, "room-b");
  assert.equal(db.title_id, "title-s1");
  assert.equal(db.os_id, "os-s1");
  assert.equal(db.day, "1"); // Monday
  assert.equal(db.slot_start, "4");
  assert.equal(db.slot_end, "5");
  assert.equal(db.hour_code, "B50A");
  assert.equal(db.trx_code, "AA31");
});

test("booking history rows and approval status", () => {
  const rows = parseBookingHistory(fixture("booking_history.html"));
  assert.equal(rows.length, 2);
  assert.deepEqual(
    { trx: rows[0]!.trxNo, item: rows[0]!.item, floor: rows[0]!.floor, start: rows[0]!.startDate, time: rows[0]!.time, wf: rows[0]!.wfId },
    { trx: "UC-2612000001", item: "Study Room (A225C)", floor: "2", start: "2026-12-06", time: "15:50:00 - 17:30:00", wf: "wf-1" },
  );
  assert.match(rows[0]!.requester, /^Budi Santoso/);
  const steps = parseApprovalHistory([
    { created_date: "2026-12-05 00:00:25", modified_date: "x", status: "Create", doc_status: "C", title: "Student S1", name: null, reason: null },
    { created_date: "2026-12-05 00:00:25", modified_date: "x", status: "Waiting Approval", doc_status: "W", title: "Admin", name: null, reason: null },
  ]);
  assert.equal(overallStatus(steps), "Waiting Approval");
  assert.equal(steps[1]!.modified, null);
  assert.equal(overallStatus(parseApprovalHistory("nope")), "Unknown");
});
