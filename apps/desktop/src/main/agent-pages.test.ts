import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PAGE_CSP } from "../shared/workspace-ipc.js";
import { createAgentPages } from "./agent-pages.js";

let root = "";

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "alfred-agent-pages-")));
});

afterEach(async () => {
  await fs.rm(root, { force: true, recursive: true });
});

async function put(file: string, text = "x"): Promise<string> {
  const full = path.join(root, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, text);
  return full;
}

describe("agent pages", () => {
  it("serves a page inside the session's folder and the images and stylesheets beside it, nothing else", async () => {
    const home = path.join(root, "Home");
    const cwd = path.join(home, "project");
    const page = await put("Home/project/out/review page.html", "<img src=img/a.png>");
    await put("Home/project/out/img/a.png", "png");
    await put("Home/project/out/style.css", "body{}");
    await put("Home/project/x.png");
    await put("Home/project/out/.env");
    await put("Home/project/out/.git/config");
    await put("Home/project/out/a/.hidden/b.png");
    await put("Home/project/out/.hidden.png");
    await put("Home/project/out/x.js");
    await put("Home/project/out/data.json");
    await put("outside.png");
    await fs.symlink(path.join(root, "outside.png"), path.join(cwd, "out", "link-out.png"));
    await fs.symlink(path.join(cwd, "out", ".hidden.png"), path.join(cwd, "out", "link-hidden.png"));
    await fs.symlink(path.join(cwd, "out", "x.js"), path.join(cwd, "out", "link-js.png"));
    const pages = createAgentPages({ home });

    const opened = await pages.open({ path: "out/review page.html", cwd });
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.url).toMatch(/^alfred-page:\/\/[0-9a-f-]{36}\/review%20page\.html$/);
    expect(opened.modifiedAt).toBe((await fs.stat(page)).mtimeMs);
    const base = opened.url.slice(0, opened.url.lastIndexOf("/") + 1);

    const shown = await pages.serve(opened.url);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(shown.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(PAGE_CSP).toMatch(/img-src 'self' /);
    expect(PAGE_CSP).toMatch(/style-src 'self' /);
    expect(shown.headers.get("Allow-CSP-From")).toBe("*");
    expect(shown.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(shown.headers.get("Cache-Control")).toBe("no-store");
    expect(await shown.text()).toBe("<img src=img/a.png>");

    const image = await pages.serve(`${base}img/a.png`);
    expect(image.status).toBe(200);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(await image.text()).toBe("png");
    expect((await pages.serve(`${base}style.css`)).headers.get("Content-Type")).toBe("text/css; charset=utf-8");

    const refused = [
      "../x.png", "..%2Fx.png", "%2E%2E/x.png", "img/%2E%2E/%2E%2E/x.png", "img//a.png", "%E0%A4%A.png",
      ".env", ".git/config", "a/.hidden/b.png", ".hidden.png", "x.js", "data.json", "missing.png",
      "link-out.png", "link-hidden.png", "link-js.png",
    ];
    for (const rel of refused) {
      const response = await pages.serve(`${base}${rel}`);
      expect.soft(response.status, rel).toBe(404);
    }
    expect((await pages.serve(`alfred-page://00000000-0000-4000-8000-000000000000/img/a.png`)).status).toBe(404);
    expect((await pages.serve(`alfred-page://00000000-0000-4000-8000-000000000000/review%20page.html`)).status).toBe(404);
    // An SVG page is shown centred in an HTML page.
    await put("Home/project/out/diagram.svg", "<svg></svg>");
    const svg = await pages.open({ path: "out/diagram.svg", cwd });
    if (!svg.ok) throw new Error(svg.error);
    const drawn = await pages.serve(svg.url);
    expect(drawn.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await drawn.text()).toMatch(/^<!doctype html><style>.*<\/style><svg><\/svg>$/);
    // Each open is its own frame's URL.
    const again = await pages.open({ path: page, cwd });
    expect(again.ok && again.url).not.toBe(opened.url);
  });

  it("gives a page in home, above the session's folder or outside it only itself", async () => {
    const home = path.join(root, "Home");
    const cwd = path.join(home, "project");
    await put("Home/project/page.html");
    await put("Home/page.html");
    await put("Home/a.png");
    await put("Home/elsewhere/page.html");
    await put("Home/elsewhere/a.png");
    await put("Home/project/a.png");
    const pages = createAgentPages({ home });
    const neighbour = async (request: { path: string; cwd: string }) => {
      const opened = await pages.open(request);
      if (!opened.ok) throw new Error(opened.error);
      expect((await pages.serve(opened.url)).status).toBe(200);
      return (await pages.serve(opened.url.replace(/[^/]+$/, "a.png"))).status;
    };

    // A page in the session's own folder sees its neighbours.
    expect(await neighbour({ path: "page.html", cwd })).toBe(200);
    expect(await neighbour({ path: path.join(home, "page.html"), cwd: home })).toBe(404);
    expect(await neighbour({ path: path.join(home, "page.html"), cwd })).toBe(404);
    expect(await neighbour({ path: path.join(home, "elsewhere", "page.html"), cwd })).toBe(404);
    // macOS folders ignore case; the path to home is still home. A disk that tells case apart has no such folder.
    const lowerHome = path.join(root, "home");
    if (await fs.access(lowerHome).then(() => true, () => false)) {
      expect(await neighbour({ path: path.join(lowerHome, "page.html"), cwd: lowerHome })).toBe(404);
    }
  });
});
