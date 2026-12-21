import { describe, expect, it } from "vitest";
import { droppedPathsText } from "../dropped-paths";
import { csvRowText, parseCsv, type CsvTable } from "./csv-table";

function table(text: string, path = "a.csv"): CsvTable {
  const result = parseCsv(text, path);
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe("parseCsv", () => {
  it.each([
    ["plain rows", "a,b\n1,2\n3,4", [["1", "2"], ["3", "4"]]],
    ["a final line break", "a,b\n1,2\n", [["1", "2"]]],
    ["quoted commas and escaped quotes", 'a,b\n"1,5","say ""hi"""\n', [["1,5", 'say "hi"']]],
    ["line breaks inside quotes", 'a,b\n"one\ntwo","three\r\nfour"\nx,y', [["one\ntwo", "three\r\nfour"], ["x", "y"]]],
    ["CRLF and lone CR", "a,b\r\n1,2\r3,4\r\n", [["1", "2"], ["3", "4"]]],
    ["empty cells, also at the end", 'a,b,c\n,,\n1,"",\n', [["", "", ""], ["1", "", ""]]],
    ["an empty last cell without a line break", "a,b\n1,", [["1", ""]]],
    ["blank lines", "a,b\n\n1,2\n\n", [["1", "2"]]],
    ["a quote inside an unquoted cell", 'a,b\n5" pipe,2', [['5" pipe', "2"]]],
    ["semicolons", 'a;b\n1,5;"x;y"', [["1,5", "x;y"]]],
  ])("reads %s", (_, text, rows) => {
    const parsed = table(text);
    expect(parsed.header.slice(0, 2)).toEqual(["a", "b"]);
    expect(parsed.rows).toEqual(rows);
  });

  it("drops a BOM, also before a quoted header", () => {
    expect(table('\uFEFF"week",kg\n1,2').header).toEqual(["week", "kg"]);
  });

  it("splits TSV on tabs only", () => {
    expect(table("a\tb\n1,5\tx;y", "a.TSV").rows).toEqual([["1,5", "x;y"]]);
  });

  it("keeps uneven rows and gives the widest one its columns", () => {
    const parsed = table("a,b\n1\n1,2,3");
    expect(parsed.header).toEqual(["a", "b", ""]);
    expect(parsed.rows).toEqual([["1"], ["1", "2", "3"]]);
  });

  it("has no columns in an empty file and no rows under a lone header", () => {
    expect(table("\uFEFF\n")).toMatchObject({ header: [], rows: [] });
    expect(table("a,b\n")).toMatchObject({ header: ["a", "b"], rows: [] });
  });

  it.each([
    ['a,b\n1,"open\n3,4', "The quote opened on line 2 is never closed."],
    ['a,b\r\n1,2\r\n"x"y,4', "Text follows a closing quote on line 3."],
  ])("refuses broken quoting and says where", (text, error) => {
    expect(parseCsv(text, "a.csv")).toEqual({ ok: false, error });
  });

  it("calls a column numeric when every filled cell is a number", () => {
    const parsed = table([
      "int,grouped,percent,small,mixed,date,ip,empty",
      '12,"1,200.50",12%,.5,1,2026-12-21,10.0.0.1,',
      "-3,1 200,-0.5 %,2e-3,n/a,2026-12-22,10.0.0.2,",
      ",,,,,,,",
    ].join("\n"));
    expect(parsed.numeric).toEqual([true, true, true, true, false, false, false, false]);
  });

  it("measures each column by its longest text", () => {
    expect(table("week,k\n1,14650\n").widths).toEqual([4, 5]);
  });
});

describe("csvRowText", () => {
  it("names the file, the row and each header with its value in one word", () => {
    const text = csvRowText("data/weekly.csv", table("week,sessions,kg\n47,3,9850\n48,0,0"), 1);
    expect(text).toBe("data/weekly.csv:row2,week:48,sessions:0,kg:0");
    expect(droppedPathsText([text])).toBe(`${text} `);
  });

  it("numbers unnamed columns, leaves missing cells empty and quotes a value with a comma", () => {
    expect(csvRowText("a.csv", table('x,y\n"1,5"\n1,2,3'), 0)).toBe('a.csv:row1,x:"1,5",y:,column3:');
  });

  it("never carries a line break or a terminal control character", () => {
    const text = csvRowText("a.csv", table('"no\nte",b\n"rm -rf\r\n\u001b[201~x\u009b1m\u2028y",\u0003\t'), 0);
    expect(text).toBe("a.csv:row1,no te:rm -rf [201~x 1m y,b:");
    expect(droppedPathsText([text])).toBe("a.csv:row1,no\\ te:rm\\ -rf\\ \\[201\\~x\\ 1m\\ y,b: ");
  });
});
