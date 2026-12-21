export const CSV_PATH = /\.(csv|tsv)$/i;

export type CsvTable = {
  ok: true;
  /** One name per column of the widest row; a column the header does not name is "". */
  header: string[];
  /** Rows as the file has them: a short row has fewer cells than the header. */
  rows: string[][];
  numeric: boolean[];
  /** The longest text in each column, header included, in characters. */
  widths: number[];
};
export type CsvResult = CsvTable | { ok: false; error: string };

// 1200, 1 200,50, 1,200.50, -3.5e4, 12%; not dates, versions or IP addresses.
const NUMBER = /^[-+−]?(?:\d+|\d{1,3}(?:[, \u00a0\u202f]\d{3})+|(?=[.,]\d))(?:[.,]\d+)?(?:e[-+]?\d+)?\s?%?$/i;
// Excel writes semicolons where the comma is the decimal separator.
const SEMICOLON_HEADER = /^[^,\r\n]*;[^,\r\n]*(?:[\r\n]|$)/;

export function parseCsv(source: string, path: string): CsvResult {
  const text = source.replace(/^\uFEFF/, "");
  const delimiter = /\.tsv$/i.test(path) ? "\t" : SEMICOLON_HEADER.test(text) ? ";" : ",";
  const records: string[][] = [];
  let record: string[] = [];
  let at = 0;
  while (at < text.length || record.length > 0) {
    const start = at;
    if (text[at] === '"') {
      at = text.indexOf('"', at + 1);
      while (at !== -1 && text[at + 1] === '"') at = text.indexOf('"', at + 2);
      if (at === -1) return { ok: false, error: `The quote opened on line ${lineAt(text, start)} is never closed.` };
      record.push(text.slice(start + 1, at).replaceAll('""', '"'));
      at += 1;
      if (at < text.length && text[at] !== delimiter && text[at] !== "\n" && text[at] !== "\r") {
        return { ok: false, error: `Text follows a closing quote on line ${lineAt(text, at)}.` };
      }
    } else {
      while (at < text.length && text[at] !== delimiter && text[at] !== "\n" && text[at] !== "\r") at += 1;
      record.push(text.slice(start, at));
    }
    if (text[at] === delimiter) {
      at += 1;
      continue;
    }
    at += text[at] === "\r" && text[at + 1] === "\n" ? 2 : 1;
    if (record.length > 1 || record[0] !== "") records.push(record);
    record = [];
  }

  const [names = [], ...rows] = records;
  const columns = records.reduce((most, item) => Math.max(most, item.length), 0);
  const header = Array.from({ length: columns }, (_, column) => names[column] ?? "");
  const numeric = header.map(() => false);
  const text_ = header.map(() => false);
  const widths = header.map((name) => name.length);
  for (const row of rows) {
    row.forEach((cell, column) => {
      if (cell.length > widths[column]!) widths[column] = cell.length;
      if (cell === "" || text_[column]) return;
      if (NUMBER.test(cell.trim())) numeric[column] = true;
      else text_[column] = true;
    });
  }
  return { ok: true, header, rows, widths, numeric: numeric.map((found, column) => found && !text_[column]) };
}

/**
 * One row as text for the prompt: `data/weekly.csv:row5,week:48,kg:0`. The panel's paste escapes shell characters and
 * refuses control characters, so the joints are characters it leaves alone and a line break in a value becomes a space.
 */
export function csvRowText(path: string, table: CsvTable, index: number): string {
  const pairs = table.header.map((name, column) =>
    `${pasteable(name) || `column${column + 1}`}:${pasteable(table.rows[index]?.[column] ?? "")}`);
  return [`${path}:row${index + 1}`, ...pairs].join(",");
}

function pasteable(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return /[",]/.test(line) ? `"${line.replaceAll('"', '""')}"` : line;
}

function lineAt(text: string, end: number): number {
  return text.slice(0, end).split(/\r\n?|\n/).length;
}
