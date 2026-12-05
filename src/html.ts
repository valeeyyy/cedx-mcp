const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#039;": "'",
};

export function decodeEntities(text: string): string {
  return text.replace(/&[#\w]+;/g, (e) => ENTITIES[e] ?? e);
}

/** Strip tags to readable text, turning <br> into spaces and collapsing whitespace. */
export function cellText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "),
  )
    .replace(/ /g, " ")
    .trim();
}

/** Text of each <br>-separated part of a cell. */
export function cellParts(html: string): string[] {
  return html
    .split(/<br\s*\/?>/i)
    .map(cellText)
    .filter(Boolean);
}

/** Extract the inner HTML of the first element carrying id="<id>". Shallow but enough for CEdX's flat tables. */
function blockById(html: string, id: string): string | null {
  const start = new RegExp(`<[^>]*\\bid=["']${id}["'][^>]*>`, "i").exec(html);
  if (!start) return null;
  return html.slice(start.index + start[0].length);
}

/** Raw inner HTML of each <tr> (and of its cells) in a table/tbody scope. */
export function rawRows(html: string, opts: { tableId?: string; tbodyId?: string } = {}): string[][] {
  // Comments can hold commented-out cells (the "financial issue" <td>) or a whole old copy of the table
  // with the same id (the schedule page does this), so drop them before looking anything up.
  let scope = html.replace(/<!--[\s\S]*?-->/g, "");
  if (opts.tableId) {
    const b = blockById(scope, opts.tableId);
    if (b == null) return [];
    const end = b.search(/<\/table>/i);
    scope = end >= 0 ? b.slice(0, end) : b;
  }
  if (opts.tbodyId) {
    const b = blockById(scope, opts.tbodyId);
    if (b == null) return [];
    const end = b.search(/<\/tbody>/i);
    scope = end >= 0 ? b.slice(0, end) : b;
  }
  const rows: string[][] = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)(?=<tr\b|<\/tbody>|<\/table>|$)/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(scope))) {
    const cells: string[] = [];
    // <td> only: header rows (all <th>) come back empty and are skipped
    const cellRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(rm[1] ?? ""))) cells.push(cm[1] ?? "");
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

/**
 * Parse the rows of a <table> (or a <tbody>) into arrays of cell text.
 * Pass the id of the table or tbody.
 */
export function parseRows(html: string, opts: { tableId?: string; tbodyId?: string } = {}): string[][] {
  return rawRows(html, opts).map((r) => r.map(cellText));
}

/** First capture group of a regex against the HTML, or null. */
export function firstMatch(html: string, re: RegExp): string | null {
  const m = re.exec(html);
  return m ? (m[1] ?? null) : null;
}

/** Value of an attribute inside one tag. */
export function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}=(["'])([\\s\\S]*?)\\1`, "i").exec(tag);
  return m ? decodeEntities(m[2] ?? "") : undefined;
}

export interface OptionItem {
  value: string;
  label: string;
  selected: boolean;
  tag: string;
}

/** <option>s of an HTML fragment (e.g. an AJAX response that is only options). */
export function optionsIn(html: string): OptionItem[] {
  const out: OptionItem[] = [];
  const re = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[1] ?? "";
    out.push({ value: attr(tag, "value") ?? "", label: cellText(m[2] ?? ""), selected: /\bselected\b/i.test(tag), tag });
  }
  return out;
}

/** <option>s of the <select id="…"> in a page; empty values dropped. */
export function selectOptions(html: string, id: string): OptionItem[] {
  const select = new RegExp(`<select[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)</select>`, "i").exec(html);
  return select ? optionsIn(select[1] ?? "").filter((o) => o.value) : [];
}

/** Signed-in student's name from any portal page, or null when logged out. */
export function studentName(html: string): string | null {
  const js = firstMatch(html, /tigerpool\.user_name\s*=\s*'((?:[^'\\]|\\.)*)'/);
  if (js) return js.replace(/\\'/g, "'");
  const hi = firstMatch(html, /Hi,\s*([^<&"]+?)\s*[<&"]/i);
  return hi ? hi.trim() : null;
}
