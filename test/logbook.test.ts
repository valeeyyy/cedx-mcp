import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkLogbookDate, parseLogbookPage, parseStudents, pickAbsent, resolveClass, toIsoDate } from "../src/logbook.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("logbook page: token, upload url, classes, media, history", () => {
  const p = parseLogbookPage(fixture("logbook.html"));
  assert.equal(p.stc, "cccccccccccccccccccccccccccccccc");
  assert.equal(p.uploadUrl, "https://student.ciputra.ac.id/student_assistant/upload_file/user-uuid_20261205161013");
  assert.equal(p.period, "2026-1 (Odd)");
  assert.equal(p.classes[0]!.value, "class-1");
  assert.deepEqual(p.media.map((m) => m.label), ["Zoom", "Tatap Muka (Offline)", "Other"]);
  assert.equal(p.history.length, 1);
  assert.deepEqual(p.history[0], {
    transactionNo: "UC-26090015",
    subject: "IMT01504101 - Basic Programming / Response / SGD - A / (Tuesday / 07:30:00 - 10:00:00)",
    date: "2026-09-15",
    time: "07:30:00 - 10:00:00",
    media: "Tatap Muka (Offline)",
    activity: "lab week 1",
    attachmentUrl: "https://student.ciputra.ac.id/index.php/file/get/sis/student_assistant/x.jpeg",
    status: "Final Approve",
  });
});

test("logbook page refuses an upload form pointing off the portal", () => {
  const html = fixture("logbook.html").replace("https://student.ciputra.ac.id/student_assistant/upload_file", "https://evil.example.com/upload_file");
  assert.throws(() => parseLogbookPage(html), /Host/);
});

test("students from get_pertemuan, and absent picking", () => {
  const s = parseStudents(fixture("logbook_students.html"));
  assert.deepEqual(s, [
    { nis: "1076000000001", name: "Mahasiswa Satu", field: "student[s-1]" },
    { nis: "1076000000002", name: "Mahasiswa Dua", field: "student[s-2]" },
  ]);
  assert.deepEqual(pickAbsent(s, ["1076000000002"]).map((x) => x.field), ["student[s-2]"]);
  assert.deepEqual(pickAbsent(s, ["satu"]).map((x) => x.field), ["student[s-1]"]);
  assert.throws(() => pickAbsent(s, ["Mahasiswa"]), /several students/);
  assert.throws(() => pickAbsent(s, ["Nobody"]), /No student/);
});

test("class lookup", () => {
  const p = parseLogbookPage(fixture("logbook.html"));
  assert.equal(resolveClass(p.classes, "basic programming").value, "class-1");
  assert.throws(() => resolveClass(p.classes, "Calculus"), /No logbook class/);
});

test("logbook date rules: weekdays, not future, max 2 days late", () => {
  assert.equal(checkLogbookDate("2026-12-04", "2026-12-05"), null); // Friday, 1 day late
  assert.match(checkLogbookDate("2026-12-05", "2026-12-05") ?? "", /Saturday/);
  assert.match(checkLogbookDate("2026-12-07", "2026-12-05") ?? "", /future/);
  assert.match(checkLogbookDate("2026-12-02", "2026-12-07") ?? "", /up to 2 days/);
  assert.match(checkLogbookDate("4 Dec", "2026-12-05") ?? "", /YYYY-MM-DD/);
  assert.equal(toIsoDate("3 Des 2026"), "2026-12-03");
  assert.equal(toIsoDate("whatever"), "whatever");
});
