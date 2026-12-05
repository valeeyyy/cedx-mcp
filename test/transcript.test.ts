import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeGpa, DEFAULT_GRADE_SCALE, parseAcademicParams, parseSchedule, parseTranscript } from "../src/tools.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("parses every transcript row, including the financially blocked one", () => {
  const t = parseTranscript(fixture("transcript.html"));
  assert.equal(t.courses.length, 6);
  assert.deepEqual(t.courses[0], {
    code: "IMT01503101",
    name: "Operating System",
    period: "20251",
    credits: 3,
    grade: "A",
    gradeQuality: 12,
    inProgress: false,
  });
  const t5 = t.courses[4]!;
  assert.equal(t5.grade, "T");
  assert.equal(t5.inProgress, true);
  const blocked = t.courses[5]!;
  assert.equal(blocked.grade, null);
  assert.equal(blocked.gradeQuality, null);
  assert.equal(blocked.note, "Resolve your financial issue first");
});

test("reads the grade scale legend and the portal summary", () => {
  const t = parseTranscript(fixture("transcript.html"));
  assert.equal(t.gradeScale["A"], 4);
  assert.equal(t.gradeScale["A-"], 3.75);
  assert.equal(t.gradeScale["C+"], 2.38);
  assert.equal(t.gradeScale["T"], 0);
  assert.equal(t.portalSummary["Completed Cum. GPA"], "3.69");
  assert.equal(t.portalSummary["Completed Cum. Credits"], "9");
});

test("IPK: latest attempt wins, T and missing grades are left out", () => {
  const t = parseTranscript(fixture("transcript.html"));
  const g = computeGpa(t.courses, t.gradeScale);
  // A(3×4) + B+(4×3.5) + A-(2×3.75, retake of C) = 12 + 14 + 7.5 = 33.5 over 9 credits
  assert.equal(g.creditsCounted, 9);
  assert.equal(g.qualityPoints, 33.5);
  assert.equal(g.gpa, 3.72);
  assert.equal(g.coursesCounted, 3);
  assert.deepEqual(g.excluded.map((e) => `${e.code}@${e.period}`).sort(), ["IMT01502999@20252", "UNC00502016@20251", "UNC00502018@20252"]);
});

test("IPK edge cases", () => {
  assert.equal(computeGpa([]).gpa, null);
  assert.equal(computeGpa([{ code: "X", period: "20251", credits: 3, grade: "T" }]).gpa, null);
  const all = computeGpa(
    [
      { code: "A1", period: "20251", credits: 2, grade: "A" },
      { code: "A2", period: "20251", credits: 2, grade: "E" },
      { code: "A3", period: "20251", credits: 4, grade: "C+" },
    ],
    DEFAULT_GRADE_SCALE,
  );
  assert.equal(all.gpa, 2.19); // (8 + 0 + 9.52) / 8
  // an earlier period listed after a later one must not replace it
  const order = computeGpa([
    { code: "R", period: "20252", credits: 3, grade: "B" },
    { code: "R", period: "20241", credits: 3, grade: "D" },
  ]);
  assert.equal(order.gpa, 3);
});

test("academic page parameters for get_tab_* requests", () => {
  assert.deepEqual(parseAcademicParams(fixture("academic.html")), {
    reg: "00000000-1111-2222-3333-444444444444",
    major_code: "IMT",
    std_year: "2025",
    flag: "stu",
  });
  assert.equal(parseAcademicParams("<html></html>"), null);
});

test("weekly schedule", () => {
  const s = parseSchedule(fixture("schedule.html"));
  assert.equal(s.period, "2026-1 (Odd) (Sep 2026 - Feb 2027)");
  assert.equal(s.weekStartDate, "2026-11-30");
  assert.equal(s.classes.length, 2);
  assert.deepEqual(s.classes[0], {
    code: "IMT01504301",
    name: "Statistics",
    class: "A",
    day: "Monday",
    date: "2026-11-30",
    start: "07:30",
    end: "10:50",
    room: "Studio 2 - SIFT (A508)",
  });
  assert.equal(s.classes[1]!.status, "Online");
  const reordered = fixture("schedule.html").replace('<input name="first_date" id="first_date" type="hidden" value="2026-11-30">', '<input value="2026-11-30" type="hidden" name="first_date">');
  assert.equal(parseSchedule(reordered).weekStartDate, "2026-11-30");
});
