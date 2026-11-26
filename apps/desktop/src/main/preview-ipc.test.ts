import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { checkPick, clampToFrame, formatPointMessage, pruneCaptures } from "./preview-ipc.js";

vi.mock("electron", () => ({ BrowserWindow: {}, ipcMain: {}, webFrameMain: {} }));

const rect = { x: 10, y: 20, width: 100, height: 40 };

describe("checkPick", () => {
  it("builds a short selector from the tag, id and first three plain classes", () => {
    expect(checkPick({ tag: "ARTICLE", id: "card-1", classes: ["workout-card", "md:flex", "w-1/2", "a", "b", "c"], text: "", rect }))
      .toEqual({ selector: "article#card-1.workout-card.a.b", text: "", rect });
  });

  it("keeps 80 characters of text on one line, without control characters", () => {
    const pick = checkPick({ tag: "p", text: `  Push\u0007 day\n\n\u001b[2J${"x".repeat(200)}\u2028`, rect });
    expect(pick?.text).toBe(`Push day [2J${"x".repeat(80 - "Push day [2J".length)}`);
    expect(pick?.text).toHaveLength(80);
  });

  it("names the source line only when the page gives a file and a line number", () => {
    expect(checkPick({ tag: "div", rect, source: { file: "src/Card.tsx\n", line: 24 } })?.source).toBe("src/Card.tsx:24");
    expect(checkPick({ tag: "div", rect, source: { file: "src/Card.tsx", line: "24" } })).not.toHaveProperty("source");
    expect(checkPick({ tag: "div", rect, source: { file: "", line: 3 } })).not.toHaveProperty("source");
  });

  it("refuses anything that is not an element with a box", () => {
    expect(checkPick(null)).toBeNull();
    expect(checkPick("div")).toBeNull();
    expect(checkPick({ tag: "<img onerror=x>", rect })).toBeNull();
    expect(checkPick({ tag: "div", rect: { ...rect, width: Number.NaN } })).toBeNull();
    expect(checkPick({ tag: "div", rect: { ...rect, height: -1 } })).toBeNull();
    expect(checkPick({ tag: "div" })).toBeNull();
  });
});

describe("clampToFrame", () => {
  const frame = { x: 300, y: 100, width: 400, height: 400 };
  const window = { width: 1440, height: 900 };

  it("moves the element's box into window coordinates", () => {
    expect(clampToFrame({ x: 40, y: 40, width: 200, height: 60 }, frame, window)).toEqual({ x: 340, y: 140, width: 200, height: 60 });
  });

  it("cuts a box that reaches past the frame to the frame, so Alfred never shows in the screenshot", () => {
    expect(clampToFrame({ x: -500, y: -500, width: 5000, height: 5000 }, frame, window)).toEqual(frame);
    expect(clampToFrame({ x: 350, y: 380.5, width: 100, height: 100 }, frame, window)).toEqual({ x: 650, y: 481, width: 50, height: 19 });
  });

  it("cuts to the window and gives nothing for a box outside the frame", () => {
    expect(clampToFrame({ x: 0, y: 0, width: 400, height: 400 }, { x: 1300, y: 800, width: 400, height: 400 }, window))
      .toEqual({ x: 1300, y: 800, width: 140, height: 100 });
    expect(clampToFrame({ x: 400, y: 0, width: 50, height: 50 }, frame, window)).toBeNull();
    expect(clampToFrame({ x: 10, y: 10, width: 0, height: 20 }, frame, window)).toBeNull();
  });
});

describe("formatPointMessage", () => {
  const point = { selector: "article.workout-card", text: "Push day", url: "http://localhost:5173/history", screenshot: "/data/point-captures/1.png" };

  it("puts the note first, then the element, the page and the screenshot", () => {
    expect(formatPointMessage({ ...point, note: " The date should sit on the right.\n", source: "src/WorkoutCard.tsx:24" })).toBe([
      "The date should sit on the right.",
      "",
      'Element: article.workout-card "Push day" · src/WorkoutCard.tsx:24',
      "Page: http://localhost:5173/history",
      "Screenshot: /data/point-captures/1.png",
    ].join("\n"));
  });

  it("leaves out an empty note, text and source", () => {
    expect(formatPointMessage({ ...point, text: "", note: "  " })).toBe([
      "Element: article.workout-card",
      "Page: http://localhost:5173/history",
      "Screenshot: /data/point-captures/1.png",
    ].join("\n"));
  });
});

describe("pruneCaptures", () => {
  it("keeps the newest captures by the time in their names and leaves other files alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "alfred-point-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const times = [9, 10, 100, 1_000, 99];
    await Promise.all([...times.map((time) => writeFile(path.join(dir, `${time}.png`), "")), writeFile(path.join(dir, "note.txt"), "")]);

    await pruneCaptures(dir, 3);

    expect((await readdir(dir)).sort()).toEqual(["100.png", "1000.png", "99.png", "note.txt"]);
  });
});
