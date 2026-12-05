import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCompleted, parseList } from "../src/survey.ts";

test("completed surveys come from the get_complete_survey JSON, titled like the page does", () => {
  const items = parseCompleted([
    { id: "s-1", survey: "Teaching Evaluation", target_desc: "Calculus", subtarget_desc: null, start_date: "2026-10-26 00:00", end_date: "15 Nov 2026 23:59", surv_stat: "Finished   ", type: "S" },
    { id: "s-2", survey: "Campus Survey", target_desc: "ignored", start_date: "2026-01-01 00:00", end_date: "", surv_stat: "Expired", type: "O" },
    { nope: true },
  ]);
  assert.deepEqual(items, [
    { id: "s-1", title: "Teaching Evaluation - Calculus", period: "2026-10-26 00:00 to 15 Nov 2026 23:59", status: "Finished" },
    { id: "s-2", title: "Campus Survey", period: "2026-01-01 00:00", status: "Expired" },
  ]);
  assert.deepEqual(parseCompleted("<html>"), []);
});

test("empty active pane", () => {
  const html = '<div id="active" role="tabpanel"><div class="py-3"> Currently no survey available. </div></div><div id="nonactive" role="tabpanel"><table><tbody id="dataComplete"></tbody></table></div>';
  assert.deepEqual(parseList(html), { active: [], completed: [] });
});
