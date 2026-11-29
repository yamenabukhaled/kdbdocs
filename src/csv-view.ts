// Open a CSV/TSV original as a readable table instead of raw text. Pure
// functions: no DOM, so they can be unit-tested.

const MAX_ROWS = 2000;

/** Split delimited text into rows, honouring quoted fields ("a, b", ""). */
export function parseDelimited(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

/** Tab for .tsv; otherwise semicolon when the first line clearly uses it. */
export function delimiterFor(name: string, text: string): string {
  if (/\.tsv$/i.test(name)) return "\t";
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const count = (ch: string) => first.split(ch).length - 1;
  return count(";") > count(",") ? ";" : ",";
}

export const isTable = (name: string) => /\.(csv|tsv)$/i.test(name);

const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

/**
 * A self-contained HTML page showing the table. Every cell is escaped and the
 * page's Content-Security-Policy allows no scripts, so file content can't run.
 */
export function tablePage(name: string, text: string): string {
  const rows = parseDelimited(text, delimiterFor(name, text));
  const [head = [], ...body] = rows;
  const width = Math.max(1, ...rows.map((r) => r.length));
  const cells = (r: string[], tag: "th" | "td") =>
    Array.from(
      { length: width },
      (_, i) => `<${tag}>${escape(r[i] ?? "")}</${tag}>`,
    ).join("");
  const shown = body.slice(0, MAX_ROWS);
  const note =
    body.length > shown.length
      ? `Showing the first ${MAX_ROWS} of ${body.length} rows. Download the file to see everything.`
      : `${body.length} ${body.length === 1 ? "row" : "rows"} · ${width} ${width === 1 ? "column" : "columns"}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(name)}</title>
<style>
:root{color-scheme:light dark;--bg:#faf9f7;--ink:#25372f;--muted:#52634f;--line:#dce3d7;--head:#e7ede1;--alt:#f3f5f0}
@media (prefers-color-scheme:dark){:root{--bg:#0f1311;--ink:#dfe6e2;--muted:#a9b4ad;--line:#2c332e;--head:#1f2a22;--alt:#161b18}}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
header{padding:16px 20px 8px}h1{margin:0;font-size:18px}p{margin:4px 0 0;color:var(--muted);font-size:13px}
.wrap{overflow:auto;max-height:calc(100vh - 80px);margin:8px 20px 20px;border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;min-width:100%;font-variant-numeric:tabular-nums}
th,td{padding:6px 12px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap;max-width:420px;overflow:hidden;text-overflow:ellipsis}
th{position:sticky;top:0;background:var(--head);font-weight:600}
tbody tr:nth-child(even){background:var(--alt)}
</style></head><body>
<header><h1>${escape(name)}</h1><p>${note}</p></header>
<div class="wrap"><table><thead><tr>${cells(head, "th")}</tr></thead>
<tbody>${shown.map((r) => `<tr>${cells(r, "td")}</tr>`).join("")}</tbody></table></div>
</body></html>`;
}
