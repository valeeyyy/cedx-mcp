import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cisRequest } from "./chrome-tab.ts";
import { cellText, decodeEntities } from "./html.ts";
import { requireApproval } from "./approval.ts";
import { ACCOUNT_ARG, handler, jsonResult } from "./tools.ts";
import { autoApproveSurvey } from "./config.ts";

const SURVEY_PATH = "/index.php/survey/index";
const MAX_SECTIONS = 20;

interface SurveyListItem {
  id: string;
  title: string;
  period: string;
  status: string;
}

interface Choice {
  value: string;
  label: string;
}

interface Question {
  id: string;
  field: string; // e.g. answers[uuid][]
  number: number;
  text: string;
  kind: "scale" | "radio" | "checkbox" | "select" | "text";
  required: boolean;
  choices: Choice[];
  /** Scale end labels, as shown left of the first and right of the last choice. */
  left?: string;
  right?: string;
}

interface Section {
  stc: string;
  title: string;
  section: number;
  sections: number;
  description: string;
  questions: Question[];
}

interface Pick {
  questionId: string;
  number: number;
  question: string;
  answer: string | null;
  value?: string | string[];
  why: string;
}

// Words that mark the favourable or unfavourable end of a scale or option (Indonesian and English).
const POSITIVE = /\b(setuju|agree|penting|important|puas|satisf|baik|good|excellent|great|sangat|very|always|selalu|mudah|easy|sesuai|relevan|useful|bermanfaat|tinggi|high|jelas|clear|helpful|membantu|yes|ya)\w*/i;
const NEGATIVE = /\b(tidak|tak|not|never|tidak pernah|kurang|buruk|bad|poor|jelek|sulit|difficult|hard|rendah|low|jarang|rarely|disagree|unimportant|unsatisf|dissatisf|unclear|no)\b|\b(dis|un)(agree|important|satisf|clear|helpful)/i;

/** +1 for a favourable label, -1 for an unfavourable one, 0 when it says neither. */
function sentiment(label: string): number {
  if (NEGATIVE.test(label)) return -1;
  if (POSITIVE.test(label)) return 1;
  return 0;
}

export function parseList(html: string): { active: SurveyListItem[]; completed: SurveyListItem[] } {
  const pane = (id: string): string => {
    const start = html.search(new RegExp(`<div id=["']${id}["'][^>]*role=["']tabpanel`, "i"));
    if (start < 0) return "";
    const rest = html.slice(start + 1);
    const next = rest.search(/<div id=["']\w+["'][^>]*role=["']tabpanel/i);
    return next >= 0 ? rest.slice(0, next) : rest;
  };
  const items = (scope: string): SurveyListItem[] => {
    const out: SurveyListItem[] = [];
    const re = /<a\b[^>]*href=["'][^"']*\/survey\/index\/([0-9a-f-]{36})["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(scope))) {
      const inner = m[2] ?? "";
      const [titleHtml, restHtml = ""] = inner.split(/<i class=["']fa fa-clock[^>]*><\/i>/i);
      const status = cellText(/<span class=["']badge[^>]*>([\s\S]*?)<\/span>/i.exec(restHtml)?.[1] ?? "");
      out.push({
        id: m[1]!,
        title: cellText(titleHtml ?? ""),
        period: cellText(restHtml.replace(/<h4[\s\S]*$/i, "")),
        status,
      });
    }
    return out;
  };
  return { active: items(pane("active")), completed: items(pane("nonactive")) };
}

/**
 * The "completed / expired" tab is filled by the page's JavaScript from POST survey/get_complete_survey,
 * so the static HTML never has those rows. This mirrors how the page builds each row's title.
 */
export function parseCompleted(json: unknown): SurveyListItem[] {
  if (!Array.isArray(json)) return [];
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return json
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && typeof v.id === "string")
    .map((v) => ({
      id: v.id as string,
      title: [str(v.survey), v.type !== "O" ? str(v.target_desc) : "", v.type !== "O" ? str(v.subtarget_desc) : ""].filter(Boolean).join(" - "),
      period: [str(v.start_date), str(v.end_date)].filter(Boolean).join(" to "),
      status: str(v.surv_stat),
    }));
}

async function listSurveys(account?: string): Promise<{ active: SurveyListItem[]; completed: SurveyListItem[] }> {
  const page = parseList((await cisRequest(SURVEY_PATH, { method: "GET", account })).body);
  const res = await cisRequest("/index.php/survey/get_complete_survey", { data: {}, account });
  let completed = page.completed;
  try {
    completed = parseCompleted(JSON.parse(res.body));
  } catch {
    // not JSON (e.g. an error page): keep whatever the static HTML had
  }
  return { active: page.active, completed };
}

function inputAttr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}=["']([^"']*)["']`, "i").exec(tag);
  return m ? decodeEntities(m[1]!) : undefined;
}

function parseQuestion(block: string, number: number): Question | null {
  const answersAt = block.indexOf("<!-- ANSWERS -->");
  const text = cellText(/<!-- QUESTION -->([\s\S]*?)<!-- ANSWERS -->/.exec(block)?.[1] ?? "");
  const answers = answersAt >= 0 ? block.slice(answersAt) : block;
  const fieldMatch = /name=["'](answers\[([^\]]+)\]\[\])["']/.exec(answers);
  if (!fieldMatch) return null;
  const field = fieldMatch[1]!;
  const id = fieldMatch[2]!;
  const required = new RegExp(`name=["']${field.replace(/[[\]]/g, "\\$&")}["'][^>]*\\brequired\\b`).test(answers);

  const select = /<select\b[^>]*name=["']answers\[[^\]]+\]\[\]["'][^>]*>([\s\S]*?)<\/select>/i.exec(answers);
  if (select) {
    const choices = [...(select[1] ?? "").matchAll(/<option\b[^>]*value=["']([^"']*)["'][^>]*>([\s\S]*?)<\/option>/gi)]
      .filter((o) => o[1])
      .map((o) => ({ value: o[1]!, label: cellText(o[2] ?? "") }));
    return { id, field, number, text, kind: "select", required, choices };
  }

  const inputs = [...answers.matchAll(/<input\b[^>]*name=["']answers\[[^\]]+\]\[\]["'][^>]*>/gi)].map((m) => ({ tag: m[0], at: m.index! }));
  if (/<textarea\b[^>]*name=["']answers\[/i.test(answers) || inputs.every((i) => !/type=["'](radio|checkbox)["']/i.test(i.tag))) {
    return { id, field, number, text, kind: "text", required, choices: [] };
  }

  const type = /type=["']checkbox["']/i.test(inputs[0]!.tag) ? "checkbox" : "radio";
  const choices: Choice[] = inputs.map(({ tag, at }) => {
    // The visible label is whatever text follows the input up to the end of its <label>.
    const after = answers.slice(at + tag.length);
    const end = after.search(/<\/label>/i);
    return { value: inputAttr(tag, "value") ?? "", label: cellText(end >= 0 ? after.slice(0, end) : after.slice(0, 300)) };
  });

  // A scale has plain end labels in sibling <div>s before the first and after the last choice.
  const scale = /<!-- SCALE -->/.test(answers);
  if (type === "radio" && scale) {
    const firstAt = answers.search(/<label\b/i);
    const lastEnd = answers.lastIndexOf("</label>");
    const left = cellText(answers.slice(answers.indexOf("<!-- SCALE -->"), firstAt));
    const afterLast = answers.slice(lastEnd + 8);
    const right = cellText(afterLast.slice(0, Math.max(0, afterLast.search(/<\/div>\s*<\/div>\s*<\/div>/i))));
    return { id, field, number, text, kind: "scale", required, choices, left, right };
  }
  return { id, field, number, text, kind: type, required, choices };
}

export function parseSection(html: string): Section | null {
  const form = /<form id=["']main-survey-form["'][\s\S]*?<\/form>/i.exec(html)?.[0];
  if (!form) return null;
  const header = /<div id=["']header["'][\s\S]*?(?=<div id=["']question-)/i.exec(form)?.[0] ?? "";
  const progress = /Section (\d+) of (\d+)/i.exec(header);
  const blocks = form.split(/<div id=["']question-\d+["']/i).slice(1);
  const questions = blocks.map((b, i) => parseQuestion(b, i + 1)).filter((q): q is Question => q != null);
  return {
    stc: inputAttr(/<input\b[^>]*name=["']stc["'][^>]*>/i.exec(form)?.[0] ?? "", "value") ?? "",
    title: cellText(/<span class=["']fw-bold["']>([\s\S]*?)<\/span>\s*<\/div>/i.exec(header)?.[1] ?? ""),
    section: Number(progress?.[1] ?? 1),
    sections: Number(progress?.[2] ?? 1),
    description: cellText(/<div class=["']pt-3["']>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/i.exec(header)?.[1] ?? "").slice(0, 600),
    questions,
  };
}

/** Picks the most favourable answer for a question, explaining which end of the scale that is. */
export function bestAnswer(q: Question): Pick {
  const base = { questionId: q.id, number: q.number, question: q.text };
  if (q.kind === "scale") {
    // A negatively worded statement ("the lecturer was often late") flips which end is favourable.
    if (sentiment(q.text) < 0) return { ...base, answer: null, why: "The statement is worded negatively, so agreeing may be unfavourable; give an answer" };
    const l = sentiment(q.left ?? "");
    const r = sentiment(q.right ?? "");
    const first = q.choices[0]!;
    const last = q.choices[q.choices.length - 1]!;
    if (l > r) return { ...base, answer: first.label, value: first.value, why: `Left end "${q.left}" is the favourable one` };
    if (r > l) return { ...base, answer: last.label, value: last.value, why: `Right end "${q.right}" is the favourable one` };
    return { ...base, answer: null, why: `Cannot tell which end is favourable ("${q.left}" … "${q.right}"); give an answer` };
  }
  if (q.kind === "radio" || q.kind === "select") {
    const scored = q.choices.map((c) => ({ c, s: sentiment(c.label) }));
    const top = Math.max(...scored.map((x) => x.s));
    const best = scored.filter((x) => x.s === top);
    if (top > 0 && best.length === 1) return { ...base, answer: best[0]!.c.label, value: best[0]!.c.value, why: "Most favourable option" };
    return { ...base, answer: null, why: `No single best option among: ${q.choices.map((c) => c.label).join(" | ")}; give an answer` };
  }
  if (q.kind === "checkbox") {
    return { ...base, answer: null, why: `Multiple choice (${q.choices.map((c) => c.label).join(" | ")}); give the answers` };
  }
  return { ...base, answer: null, why: q.required ? "Required free-text answer; give the text" : "Optional free text; left blank" };
}

/** Applies a caller-supplied answer (choice label, choice number, value, or free text). */
function overrideAnswer(q: Question, given: string): Pick {
  const base = { questionId: q.id, number: q.number, question: q.text };
  if (q.kind === "text") return { ...base, answer: given, value: given, why: "Given text" };
  const wanted = given.split(/\s*;\s*/).filter(Boolean);
  const found = wanted.map((w) => {
    const lw = w.toLowerCase();
    return q.choices.find((c) => c.value === w || c.label.toLowerCase() === lw) ?? q.choices.find((c) => c.label.toLowerCase().includes(lw));
  });
  if (found.some((f) => !f)) throw new Error(`Question ${q.number} ("${q.text.slice(0, 80)}"): no choice matches "${given}". Choices: ${q.choices.map((c) => c.label).join(" | ")}`);
  const picked = found as Choice[];
  if (q.kind !== "checkbox" && picked.length > 1) throw new Error(`Question ${q.number} takes one answer, got "${given}".`);
  return {
    ...base,
    answer: picked.map((c) => c.label).join("; "),
    value: q.kind === "checkbox" ? picked.map((c) => c.value) : picked[0]!.value,
    why: "Given answer",
  };
}

export function plan(section: Section, answers: Record<string, string>, defaultText?: string): { picks: Pick[]; missing: Pick[] } {
  const picks = section.questions.map((q) => {
    const given = answers[q.id] ?? answers[String(q.number)];
    if (given != null) return overrideAnswer(q, given);
    if (q.kind === "text" && q.required && defaultText) return { questionId: q.id, number: q.number, question: q.text, answer: defaultText, value: defaultText, why: "Default text" };
    return bestAnswer(q);
  });
  const missing = picks.filter((p, i) => p.value == null && section.questions[i]!.required);
  return { picks, missing };
}

async function getSurvey(id: string, account?: string): Promise<{ html: string; section: Section | null }> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`Survey id must be the id from cis_survey_list, got "${id}".`);
  const res = await cisRequest(`${SURVEY_PATH}/${id}`, { method: "GET", account });
  return { html: res.body, section: parseSection(res.body) };
}

/** The portal's alert text (success or error), if the page shows one. */
function alertText(html: string): string | null {
  const m = /<div class=["'][^"']*alert[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html.slice(html.indexOf("<main")));
  return m ? cellText(m[1] ?? "").slice(0, 300) || null : null;
}

export function registerSurveyTools(server: McpServer): void {
  server.registerTool(
    "cis_survey_list",
    {
      title: "List surveys",
      description: "Lists your CEdX surveys: active ones still to fill (id, title, period, status) and completed or expired ones.",
      inputSchema: {
        completedLimit: z.number().int().min(0).max(500).default(20).describe("How many completed/expired surveys to include (they are many)"),
        account: ACCOUNT_ARG,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ completedLimit, account }) => {
      const { active, completed } = await listSurveys(account);
      return jsonResult({ active, completedTotal: completed.length, completed: completed.slice(0, completedLimit) });
    }),
  );

  server.registerTool(
    "cis_survey_get",
    {
      title: "Read a survey",
      description:
        "Reads the current section of a survey: every question with its kind (scale, radio, checkbox, select, text), choices and, for scales, " +
        "the left and right end labels. Also proposes the most favourable answer per question and says which end of the scale that is. " +
        "Later sections only appear once the current one is submitted.",
      inputSchema: { surveyId: z.string().describe("Survey id from cis_survey_list"), account: ACCOUNT_ARG },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async ({ surveyId, account }) => {
      const { html, section } = await getSurvey(surveyId, account);
      if (!section) return jsonResult({ open: false, message: alertText(html) ?? "No survey form on this page (already completed or expired?)" });
      const { picks } = plan(section, {});
      return jsonResult({
        open: true,
        title: section.title,
        section: `${section.section} of ${section.sections}`,
        description: section.description,
        questions: section.questions.map((q, i) => ({
          id: q.id,
          number: q.number,
          text: q.text,
          kind: q.kind,
          required: q.required,
          ...(q.kind === "scale" ? { left: q.left, right: q.right } : {}),
          choices: q.choices.map((c) => c.label),
          proposed: picks[i]!.answer,
          why: picks[i]!.why,
        })),
      });
    }),
  );

  server.registerTool(
    "cis_survey_fill",
    {
      title: "Fill in a survey",
      description:
        "Fills in and submits a survey, section by section, until it is complete. Each question gets its most favourable answer: for a scale the " +
        "end whose label is favourable (e.g. 'Strongly Agree', 'Very important'), wherever it sits; for options the most favourable label. " +
        "Questions with no clear best answer (factual choices, checkboxes, required free text) need `answers` (keyed by question id or number; " +
        "a choice label, value, or text; separate several checkbox choices with ';') or `defaultText` for required text; otherwise the run stops " +
        "before that section and lists them. Optional free text is left blank unless given. Unless CIS_AUTO_APPROVE_SURVEY is on in .env " +
        "(or CIS_AUTO_APPROVE_SURVEY=1), a native macOS confirmation dialog must be approved first. dryRun shows the plan for the current section only.",
      inputSchema: {
        surveyId: z.string().describe("Survey id from cis_survey_list"),
        answers: z.record(z.string(), z.string()).default({}).describe("Answers that override the automatic pick, keyed by question id or number"),
        defaultText: z.string().optional().describe("Text for any required free-text question without an answer"),
        dryRun: z.boolean().default(false).describe("Show the planned answers for the current section without submitting"),
        account: ACCOUNT_ARG,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    handler(async ({ surveyId, answers, defaultText, dryRun, account }) => {
      let { html, section } = await getSurvey(surveyId, account);
      if (!section) return jsonResult({ submitted: false, reason: alertText(html) ?? "No survey form on this page (already completed or expired?)" });

      const first = plan(section, answers, defaultText);
      if (dryRun || first.missing.length) {
        return jsonResult({
          submitted: false,
          dryRun,
          title: section.title,
          section: `${section.section} of ${section.sections}`,
          plan: first.picks,
          ...(first.missing.length ? { needAnswers: first.missing } : {}),
        });
      }

      const autoApproved = autoApproveSurvey();
      const approved =
        autoApproved ||
        (await requireApproval({
          title: "CEdX: confirm survey",
          confirmLabel: "Submit",
          summary: `Fill in "${section.title}" with the most favourable answers?`,
          detail: first.picks.map((p) => `${p.number}. ${p.answer ?? "(blank)"}`).join("\n").slice(0, 900),
        }));
      if (!approved) {
        return jsonResult({
          submitted: false,
          cancelled: true,
          reason: "The confirmation dialog was not approved (or could not be shown on this machine; set CIS_AUTO_APPROVE_SURVEY=true in .env). Nothing was submitted.",
        });
      }

      const done: { section: string; picks: Pick[] }[] = [];
      for (let n = 0; section && n < MAX_SECTIONS; n++) {
        const { picks, missing } = plan(section, answers, defaultText);
        if (missing.length) {
          return jsonResult({
            submitted: false,
            partial: done.length > 0,
            submittedSections: done,
            stoppedAt: `${section.section} of ${section.sections}`,
            needAnswers: missing,
            reason: "This section has questions without a clear best answer; call again with `answers` (earlier sections are already saved).",
          });
        }
        const fields: Record<string, unknown> = { stc: section.stc };
        for (const p of picks) if (p.value != null && p.value !== "") fields[`answers[${p.questionId}][]`] = p.value;
        const res = await cisRequest(`${SURVEY_PATH}/${surveyId}`, { method: "POST", data: fields, account });
        done.push({ section: `${section.section} of ${section.sections}`, picks });

        const next = parseSection(res.body);
        if (next && next.section <= section.section && next.questions[0]?.id === section.questions[0]?.id) {
          return jsonResult({
            submitted: false,
            partial: done.length > 1,
            submittedSections: done.slice(0, -1),
            reason: `CEdX did not accept section ${section.section}: ${alertText(res.body) ?? "the same section came back"}`,
          });
        }
        html = res.body;
        section = next;
      }
      if (section) throw new Error(`Gave up after ${MAX_SECTIONS} sections.`);

      // Confirm via the list: the survey should no longer be active.
      const list = await listSurveys(account);
      const stillActive = list.active.find((s) => s.id === surveyId);
      return jsonResult({
        submitted: true,
        autoApproved,
        confirmed: !stillActive,
        status: stillActive?.status ?? list.completed.find((s) => s.id === surveyId)?.status ?? null,
        message: alertText(html),
        sections: done,
      });
    }),
  );
}
