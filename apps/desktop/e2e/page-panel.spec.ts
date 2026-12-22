import { appendFile, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/electron-app";
import { resolveDesktopStateFilePath } from "../src/main/persisted-desktop-state";
import { autoPageWidth } from "../src/shared/layout-ipc";
import { setWindowSize } from "./support/app-state";
import { openNewSession } from "./support/work-layout";

const RED_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8AARwzEcQCukw/x0F8jngAAAABJRU5ErkJggg==", "base64");

// A page an agent wrote, with an image beside it. Once the image has loaded and every way out to the test's local
// listeners has settled it paints `colour`, or blue if any of them got through; then it tries to navigate itself to a
// listener.
const chartPage = (colour: string, port: number, udpPort: number, tlsPort: number) => `<!doctype html>
<img class="shot" alt="shot" src="img/red.png">
<iframe src="http://127.0.0.1:${port}/frame"></iframe>
<script>
  const local = "http://127.0.0.1:${port}/";
  const shot = document.querySelector(".shot");
  const drawn = shot.complete ? Promise.resolve(shot.naturalWidth > 0) : new Promise((resolve) => {
    shot.onload = () => resolve(true);
    shot.onerror = () => resolve(false);
  });
  // The page's CSP lets https: through, so only Alfred keeps it off local addresses there, from a worker too.
  const secure = (host) => "https://" + host + ":${tlsPort}/";
  const fromWorker = new Promise((resolve) => {
    const worker = new Worker(URL.createObjectURL(new Blob([
      'fetch("' + secure("127.0.0.1") + 'worker", { mode: "no-cors" }).then(() => postMessage(false), () => postMessage(true))',
    ])));
    worker.onmessage = (event) => resolve(event.data);
  });
  const failed = (promise) => promise.then(() => false, () => true);
  const loads = (tag, attribute) => new Promise((resolve) => {
    const element = document.createElement(tag);
    element.addEventListener("error", () => resolve(true), { once: true });
    element.addEventListener("load", () => resolve(false), { once: true });
    element.addEventListener("loadeddata", () => resolve(false), { once: true });
    element[attribute] = local + tag;
    document.documentElement.append(element);
    setTimeout(() => resolve(true), 2000);
  });
  const ice = new Promise((resolve) => {
    try {
      const connection = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udpPort}" }] });
      connection.createDataChannel("probe");
      connection.onicegatheringstatechange = () => connection.iceGatheringState === "complete" && resolve(true);
      connection.createOffer().then((offer) => connection.setLocalDescription(offer)).catch(() => resolve(true));
      setTimeout(() => resolve(true), 3000);
    } catch {
      resolve(true);
    }
  });
  alert("drawn");
  print();
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob(["x"])), download: "x.txt" });
  document.documentElement.append(link);
  link.click();
  const embed = document.createElement("embed");
  embed.src = local + "embed";
  document.documentElement.append(embed);
  Promise.all([
    drawn,
    failed(fetch(local + "fetch", { mode: "no-cors" })),
    failed(fetch("http://localhost:${port}/localhost", { mode: "no-cors" })),
    loads("img", "src"),
    loads("video", "src"),
    failed(fetch(secure("127.0.0.1") + "fetch", { mode: "no-cors" })),
    failed(fetch(secure("localhost") + "fetch", { mode: "no-cors" })),
    fromWorker,
    ice,
    Promise.resolve(typeof Notification === "undefined" ? "denied" : Notification.requestPermission()).then((answer) => answer !== "granted"),
  ]).then((results) => {
    document.documentElement.style.background = results.every(Boolean) ? ${JSON.stringify(colour)} : "rgb(0, 0, 255)";
    const refresh = Object.assign(document.createElement("meta"), { httpEquiv: "refresh", content: "0;url=" + local + "refresh" });
    document.head.append(refresh);
    location.href = local + "navigate";
  });
</script>`;

// A page that takes the keyboard whenever it can, then paints itself.
const focusPage = (colour: string) => `<!doctype html><input autofocus><script>
  focus();
  setTimeout(() => { focus(); document.querySelector("input").focus(); document.documentElement.style.background = ${JSON.stringify(colour)}; }, 300);
</script>`;

// A page whose script never ends.
const loopPage = `<!doctype html><script>while (true) {}</script>`;

test("shows a page an agent writes live beside its terminal, away from local services and the keyboard", async ({ harness }) => {
  const { app, page, paths } = harness;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1440);

  const hits: string[] = [];
  const localServer = http.createServer((request, response) => {
    hits.push(`http ${request.url}`);
    response.end("reached");
  });
  await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", resolve));
  const port = (localServer.address() as net.AddressInfo).port;
  const tlsServer = net.createServer((socket) => {
    hits.push("https");
    socket.destroy();
  });
  await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
  const tlsPort = (tlsServer.address() as net.AddressInfo).port;
  const udp = dgram.createSocket("udp4");
  udp.on("message", () => hits.push("udp"));
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
  const udpPort = udp.address().port;
  await app.evaluate(({ session }) => {
    const counter = globalThis as { pageDownloads?: number };
    counter.pageDownloads = 0;
    session.defaultSession.on("will-download", () => { counter.pageDownloads! += 1; });
  });
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });

  await openNewSession(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await sheet.getByRole("radio", { name: /^Claude/ }).click();
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
  const tile = page.locator('[data-testid="terminal-tile"]:visible');
  await expect(tile).toContainText("claude fixture ready");
  const files = await readdir(paths.root);
  const [socketPath, hookSessionId] = (await readFile(path.join(paths.root, files.find((name) => name.startsWith("alfred-claude-hook-"))!), "utf8"))
    .trim()
    .split("\n");
  const hook = (event: string, payload: Record<string, unknown>) => new Promise<void>((resolve, reject) => {
    const message = JSON.stringify({ sessionId: hookSessionId, event, payload: JSON.stringify({ hook_event_name: event, ...payload }) });
    const socket = net.connect(socketPath!, () => socket.end(`${message}\n`));
    socket.on("error", reject);
    socket.on("close", () => resolve());
  });

  // Inside the session's folder, so a page there gets the images beside it.
  const project = path.join(paths.workspaceA, "pages-project");
  await mkdir(path.join(project, "out", "img"), { recursive: true });
  await writeFile(path.join(project, "out", "img", "red.png"), RED_PNG);
  const transcript = path.join(paths.root, "conversation.jsonl");
  const record = (result: Record<string, unknown>) => appendFile(transcript, `${JSON.stringify({ toolUseResult: result })}\n`);
  const writePage = async (name: string, text: string) => {
    const file = path.join(project, "out", name);
    await writeFile(file, text);
    await record({ type: "create", filePath: file, content: text, structuredPatch: [] });
    await hook("PostToolUse", { tool_name: "Write", tool_input: { file_path: file }, transcript_path: transcript });
  };
  const details = page.getByTestId("context-column");
  const panel = (name: string) => page.getByRole("region", { name: `Page ${name}`, exact: true });
  const anyPanel = page.locator(".page-panel");

  // A turn that changed only code shows no page.
  await writeFile(transcript, "");
  await record({ filePath: path.join(project, "src", "app.ts"), structuredPatch: [{ lines: ["-a", "+b"] }] });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(project, "src", "app.ts") }, transcript_path: transcript });
  await details.getByRole("tab", { name: "Changes 1" }).click();
  await expect(details.getByRole("region", { name: "Changed files" }).getByRole("listitem")).toHaveText([/^TSapp\.ts.*src\+1−1M$/]);
  await details.getByRole("tab", { name: "Details" }).click();
  await expect(details.getByRole("region", { name: "Pages" })).toHaveCount(0);
  await expect(anyPanel).toHaveCount(0);
  // The user hides Details; closing the page panel later must still leave a way back to it. Off macOS, Control I in a
  // focused terminal is Tab, so the shortcut is pressed from Alfred's own controls.
  const settings = page.getByTestId("project-navigator").getByRole("button", { name: "Settings", exact: true });
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(details).toHaveClass(/closed/);

  // The agent writes a page and keeps working: the page opens beside the terminal and runs.
  await writePage("chart ł.html", chartPage("rgb(255, 0, 0)", port, udpPort, tlsPort));
  await expect(panel("chart ł.html")).toBeVisible();
  await expect(details).toHaveClass(/closed/);
  await expect.poll(() => pageColour(page, panel("chart ł.html"))).toBe("red");
  await expect(panel("chart ł.html").frameLocator("iframe").getByRole("img", { name: "shot" })).toHaveJSProperty("naturalWidth", 4);
  const panelBox = (await panel("chart ł.html").boundingBox())!;
  const terminalBox = (await tile.boundingBox())!;
  expect(panelBox.x).toBeGreaterThan(terminalBox.x + terminalBox.width - 1);
  // Until it is dragged the terminal keeps about 80 columns and the panel takes the rest.
  const auto = Math.round(panelBox.width);
  expect(auto).toBeCloseTo(autoPageWidth(panelBox.width + terminalBox.width), -1);

  // It edits the page; the panel shows the new version without a click.
  const chart = path.join(project, "out", "chart ł.html");
  await writeFile(chart, chartPage("rgb(0, 160, 0)", port, udpPort, tlsPort));
  await record({ filePath: chart, structuredPatch: [{ lines: ["-red", "+green"] }] });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: chart }, transcript_path: transcript });
  await expect.poll(() => pageColour(page, panel("chart ł.html"))).toBe("green");

  // The user drags the panel's edge; the terminal keeps 420px however far it goes.
  const resizer = page.getByRole("separator", { name: "Resize page" });
  const dragBy = async (distance: number) => {
    const box = (await resizer.boundingBox())!;
    const y = box.y + 300;
    await page.mouse.move(box.x + 3, y);
    await page.mouse.down();
    // The move crosses the page frame on the way; the drag must keep it.
    await page.mouse.move(box.x + 3 + distance, y, { steps: 6 });
    await page.mouse.up();
  };
  const widthOf = async (locator: typeof tile) => Math.round((await locator.boundingBox())!.width);
  await expect(resizer).toHaveAttribute("aria-valuenow", String(auto));
  await dragBy(-100);
  await expect.poll(() => widthOf(panel("chart ł.html"))).toBe(auto + 100);
  await expect(resizer).toHaveAttribute("aria-valuenow", String(auto + 100));
  await dragBy(150);
  await expect.poll(() => widthOf(panel("chart ł.html"))).toBe(auto - 50);
  // As wide as the window allows: the terminal keeps 420px, and the panel's width is what it shows.
  await dragBy(-2000);
  await expect.poll(() => widthOf(tile)).toBeGreaterThanOrEqual(420);
  expect(await widthOf(tile)).toBeLessThan(424);
  await expect(resizer).toHaveAttribute("aria-valuenow", String(await widthOf(panel("chart ł.html"))));
  // A double click hands the width back to the window.
  await resizer.dblclick();
  await expect.poll(() => widthOf(panel("chart ł.html"))).toBe(auto);
  await resizer.focus();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => widthOf(panel("chart ł.html"))).toBe(auto + 16);

  // A page that grabs the keyboard on load does not keep it while the pointer is elsewhere.
  await tile.getByTestId("xterm-host").click();
  await writePage("focus.html", focusPage("rgb(0, 160, 0)"));
  await expect(panel("focus.html")).toBeVisible();
  await expect(panel("focus.html").getByRole("tab", { name: "focus.html" })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => pageColour(page, panel("focus.html"))).toBe("green");
  await page.keyboard.type("kept");
  await expect(tile).toContainText("kept");
  // Nor while the user types somewhere else: the keyboard goes back to that field.
  await openNewSession(page);
  const draft = page.getByRole("form", { name: "New session", exact: true }).getByRole("textbox");
  await draft.click();
  const focus = path.join(project, "out", "focus.html");
  await writeFile(focus, focusPage("rgb(0, 0, 255)"));
  await record({ filePath: focus, structuredPatch: [{ lines: ["-green", "+blue"] }] });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: focus }, transcript_path: transcript });
  await expect.poll(() => pageColour(page, panel("focus.html"))).toBe("blue");
  await page.keyboard.type("draft");
  await expect(draft).toHaveValue(/draft/);
  await page.keyboard.press("Escape");

  // Closing a tab shows the next one; the header's Files button hides the tabs and brings Details back with the
  // pages; a new page does not reopen them; a row does.
  await panel("focus.html").getByRole("tab", { name: "focus.html" }).press("Delete");
  await expect(panel("chart ł.html")).toBeVisible();
  const filesButton = page.getByRole("button", { name: /open files, / });
  await expect(filesButton).toHaveAccessibleName(/^Hide open files, chart ł\.html/);
  await expect(filesButton).toHaveAttribute("aria-pressed", "true");
  await filesButton.click();
  await expect(anyPanel).toHaveCount(0);
  await expect(filesButton).toHaveAttribute("aria-pressed", "false");
  await expect(details).toHaveClass(/open/);
  await details.getByRole("tab", { name: "Details" }).click();
  const rows = details.getByRole("region", { name: "Pages" });
  await expect(rows.getByRole("button")).toHaveText(["focus.html", "chart ł.html"]);
  await record({ type: "create", filePath: path.join(project, "out", "gone.html"), content: "<p>gone</p>", structuredPatch: [] });
  await hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "rm out/gone.html" }, transcript_path: transcript });
  await expect(rows.getByRole("button", { name: "gone.html" })).toBeVisible();
  await expect(anyPanel).toHaveCount(0);
  await rows.getByRole("button", { name: "chart ł.html" }).click();
  await expect(panel("chart ł.html")).toBeVisible();
  await expect(details).toHaveClass(/closed/);
  // An edit of another page moves the panel to it.
  await record({ filePath: focus, structuredPatch: [{ lines: ["+again"] }] });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: focus }, transcript_path: transcript });
  await expect(panel("focus.html")).toBeVisible();
  // The page has made its grab for the keyboard before Alfred's control takes it.
  await expect.poll(() => pageColour(page, panel("focus.html"))).toBe("blue");
  // ⌘I lays Details over the panel, with the keyboard in Alfred; the page stays loaded under it and comes back as it was.
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(anyPanel).toBeHidden();
  await expect(details).toHaveClass(/open/);
  const pageFrame = () => page.frames().find((frame) => frame.url().includes("focus.html"))!;
  await pageFrame().evaluate(() => { (window as { kept?: boolean }).kept = true; });
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(panel("focus.html")).toBeVisible();
  expect(await pageFrame().evaluate(() => (window as { kept?: boolean }).kept)).toBe(true);
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(anyPanel).toBeHidden();

  // A page that is gone keeps its name.
  await rows.getByRole("button", { name: "gone.html" }).click();
  await expect(panel("gone.html")).toContainText("This page is no longer there");
  // Details from the command palette lays Details over the panel too.
  await page.getByRole("button", { name: "Open command palette" }).click();
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("option", { name: /^Details/ }).click();
  await expect(anyPanel).toBeHidden();
  await expect(details).toHaveClass(/open/);

  // A page whose script never ends stalls only its own frame.
  await writePage("loop.html", loopPage);
  // The panel stays covered for a new page; its row brings it out.
  await expect(anyPanel).toBeHidden();
  await rows.getByRole("button", { name: "loop.html" }).click();
  await expect(panel("loop.html")).toBeVisible();
  // Its frame answers nothing (Playwright's own calls into it would hang, so the main process asks).
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
    const frame = BrowserWindow.getAllWindows()[0]?.webContents.mainFrame.frames.find((child) => child.origin === "null");
    if (!frame) return Promise.resolve("no frame");
    return Promise.race([frame.executeJavaScript("1").then(() => "answers"), new Promise((resolve) => setTimeout(() => resolve("stuck"), 1000))]);
  })).toBe("stuck");
  await tile.getByTestId("xterm-host").click();
  await page.keyboard.type("alive");
  await expect(tile).toContainText("alive");
  // Playwright's debugger waits on the stuck frame when it closes the app; Alfred alone quits past it.
  await panel("loop.html").getByRole("tab", { name: "loop.html" }).press("Delete");
  await expect(panel("loop.html")).toHaveCount(0);

  // A file opens read-only from the Files tree; a page the agent edits meanwhile does not take its place.
  const source = path.join(project, "src", "app.ts");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "export const answer = 41;\n");
  await filesButton.click();
  await details.getByRole("tab", { name: "Files" }).click();
  const tree = details.getByRole("tree", { name: "Files" });
  // The page the panel showed last is revealed: its folder is open.
  await expect(tree.getByRole("treeitem", { name: path.basename(project), exact: true })).toHaveAttribute("aria-expanded", "true");
  await tree.getByRole("treeitem", { name: "src", exact: true }).click();
  await expect(tree.getByRole("treeitem", { name: "src", exact: true })).toHaveAttribute("aria-expanded", "true");
  await tree.getByRole("treeitem", { name: "app.ts", exact: true }).click();
  const code = page.getByRole("region", { name: "Code app.ts", exact: true });
  await expect(code.getByTestId("code-view")).toContainText("export const answer = 41;");
  await expect(code.getByRole("tab", { name: "app.ts" })).toHaveAttribute("aria-selected", "true");
  await writeFile(focus, focusPage("rgb(160, 0, 160)"));
  await record({ filePath: focus, structuredPatch: [{ lines: ["-blue", "+purple"] }] });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: focus }, transcript_path: transcript });
  await expect(code.getByRole("tab", { name: "focus.html" })).toBeVisible();
  await expect(code.getByRole("tab", { name: "app.ts" })).toHaveAttribute("aria-selected", "true");
  // The agent edits the file being read: it shows the new text in place.
  await writeFile(source, "export const answer = 42;\n");
  await record({ filePath: source, structuredPatch: [{ lines: ["-41", "+42"] }] });
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: source }, transcript_path: transcript });
  await expect(code.getByTestId("code-view")).toContainText("export const answer = 42;");
  // Read-only, but it takes the keyboard for ⌘F.
  await code.locator(".cm-content").click();
  await page.keyboard.type("x");
  await page.keyboard.press("ControlOrMeta+f");
  await expect(code.getByRole("textbox", { name: "Find" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(code.locator(".cm-content")).toHaveText("export const answer = 42;");

  expect(hits).toEqual([]);
  expect(dialogs).toBe(0);
  expect(await app.evaluate(() => (globalThis as { pageDownloads?: number }).pageDownloads)).toBe(0);
  harness.expectBlockedRequests(`https://127.0.0.1:${tlsPort}/`);
  harness.expectBlockedRequests(`https://localhost:${tlsPort}/`);  harness.assertNoRuntimeErrors();
  // The width outlives a restart.
  const stateFile = resolveDesktopStateFilePath({ userDataPath: paths.userData });
  await expect.poll(async () => (JSON.parse(await readFile(stateFile, "utf8")) as { pageWidth?: number }).pageWidth).toBe(auto + 16);
  const restarted = (await harness.restart()).page;
  await expect.poll(() => restarted.locator(".desktop-frame").evaluate((frame) => getComputedStyle(frame).getPropertyValue("--page-width").trim())).toBe(`${auto + 16}px`);

  await harness.closeActiveTerminals();
  await new Promise((resolve) => localServer.close(resolve));
  await new Promise((resolve) => tlsServer.close(resolve));
  udp.close();
});

test("marks the lines an agent changed since its session started, and steps through them", async ({ harness }) => {
  const { page, paths } = harness;
  const project = paths.workspaceA;
  const source = path.join(project, "src", "list.ts");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "a\nb\nc\nd\ne\n");
  // The commit was there an hour before the session.
  const committed = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    env: { ...process.env, GIT_COMMITTER_DATE: committed, GIT_AUTHOR_DATE: committed },
  });
  git("init", "-q");
  git("add", "src/list.ts");
  git("commit", "-q", "-m", "start");
  await openNewSession(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await sheet.getByRole("radio", { name: /^Claude/ }).click();
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
  const tile = page.locator('[data-testid="terminal-tile"]:visible');
  await expect(tile).toContainText("claude fixture ready");
  const hook = await claudeHook(paths.root);
  const transcript = path.join(paths.root, "conversation.jsonl");
  const edit = async (text: string, lines: string[]) => {
    await writeFile(source, text);
    await appendFile(transcript, `${JSON.stringify({ toolUseResult: { filePath: source, structuredPatch: [{ lines }] } })}\n`);
    await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: source }, transcript_path: transcript });
  };
  await writeFile(transcript, "");
  // b rewritten, d removed, f added.
  await edit("a\nB\nc\ne\nf\n", ["-b", "+B", "-d", "+f"]);

  const tools = page.getByTestId("context-column");
  await tools.getByRole("tab", { name: "Files" }).click();
  const tree = tools.getByRole("tree", { name: "Files" });
  await tree.getByRole("treeitem", { name: "src", exact: true }).click();
  await tree.getByRole("treeitem", { name: /^list\.ts/ }).click();
  const code = page.getByRole("region", { name: "Code list.ts", exact: true });
  const view = code.getByTestId("code-view");
  await expect(view.locator(".cm-line.cm-changed-line")).toHaveText(["B", "f"]);
  await expect(view.locator(".cm-line.cm-removed-above")).toHaveText(["e"]);
  await expect(view.locator(".cm-gutterElement.cm-changed-line")).toHaveText(["2", "5"]);
  await expect(code.getByText("3 changes")).toBeVisible();
  await code.getByRole("button", { name: "Next change" }).click();
  await expect(code.getByText("Change 1 of 3")).toBeVisible();
  await code.getByRole("button", { name: "Previous change" }).click();
  await expect(code.getByText("Change 3 of 3")).toBeVisible();

  // An edit back to the start leaves nothing to mark.
  await edit("a\nb\nc\nd\ne\n", ["-B", "+b", "-f", "+d"]);
  await expect(view).toContainText("d");
  await expect(view.locator(".cm-changed-line, .cm-removed-above, .cm-removed-below")).toHaveCount(0);
  await expect(code.getByRole("button", { name: "Next change" })).toHaveCount(0);
  harness.assertNoRuntimeErrors();
});

test("keeps Tools beside the code in a window with room for three columns, and brings it back from the panel in one without", async ({ harness }) => {
  const { app, page, paths } = harness;
  await setWindowSize(app, page, 1920, 1000);
  await openNewSession(page);
  const sheet = page.getByRole("form", { name: "New session", exact: true });
  await sheet.getByRole("radio", { name: /^Claude/ }).click();
  await sheet.getByRole("button", { name: "Start", exact: true }).click();
  const tile = page.locator('[data-testid="terminal-tile"]:visible');
  await expect(tile).toContainText("claude fixture ready");
  const hook = await claudeHook(paths.root);
  const source = path.join(paths.workspaceA, "src", "app.ts");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "export const answer = 42;\n");
  const transcript = path.join(paths.root, "conversation.jsonl");
  await writeFile(transcript, `${JSON.stringify({ toolUseResult: { filePath: source, structuredPatch: [{ lines: ["-41", "+42"] }] } })}\n`);
  await hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: source }, transcript_path: transcript });

  const tools = page.getByTestId("context-column");
  await tools.getByRole("tab", { name: "Files" }).click();
  const tree = tools.getByRole("tree", { name: "Files" });
  await tree.getByRole("treeitem", { name: "src", exact: true }).click();
  await expect(tree.getByText("app.ts", { exact: true })).toBeVisible();

  const added = path.join(paths.workspaceA, "report.md");
  const moved = path.join(paths.workspaceA, "src", "report-final.md");
  await Promise.all(Array.from({ length: 48 }, (_, index) =>
    writeFile(path.join(paths.workspaceA, "src", `output-${index}.txt`), "")));
  await writeFile(added, "Report");
  await expect(tree.getByText("report.md", { exact: true })).toBeVisible();
  const filesPanel = tools.getByRole("tabpanel", { name: "Files" });
  await filesPanel.evaluate(panel => { panel.scrollTop = 90; });
  await expect(filesPanel).toHaveJSProperty("scrollTop", 90);
  await rename(added, moved);
  await expect(tree.getByText("report-final.md", { exact: true })).toBeVisible();
  await expect(tree.getByText("report.md", { exact: true })).toHaveCount(0);
  await expect(filesPanel).toHaveJSProperty("scrollTop", 90);
  const filter = tools.getByRole("combobox", { name: "Filter files" });
  await filter.fill("report");
  const results = tools.getByRole("listbox", { name: "Matching files" });
  await expect(results.getByText("report-final.md")).toBeVisible();
  await rename(moved, added);
  await expect(results.getByText("report.md", { exact: true })).toBeVisible();
  await unlink(added);
  await expect(results.getByRole("option")).toHaveCount(0);
  await writeFile(moved, "Report");
  await expect(results.getByText("report-final.md")).toBeVisible();
  await unlink(moved);
  await expect(results.getByRole("option")).toHaveCount(0);
  await expect(filter).toBeFocused();
  await filter.press("Escape");
  await expect(tree.getByText(/report.*\.md/)).toHaveCount(0);

  const docs = path.join(paths.workspaceA, "docs");
  const papers = path.join(paths.workspaceA, "papers");
  const buildDocs = async (file: string) => {
    await mkdir(path.join(docs, "deep"), { recursive: true });
    await mkdir(path.join(docs, "drafts"), { recursive: true });
    await writeFile(path.join(docs, "deep", file), "Guide");
  };
  const folder = (name: string) => tree.getByRole("treeitem", { name, exact: true });
  await buildDocs("guide.md");
  await folder("docs").click();
  await folder("deep").click();
  await expect(tree.getByText("guide.md")).toBeVisible();
  await rename(docs, papers);
  await expect(folder("papers")).toBeVisible();
  await rename(papers, docs);
  await expect(tree.getByText("guide.md")).toBeVisible();
  await expect(folder("drafts")).toHaveAttribute("aria-expanded", "false");
  await rm(docs, { recursive: true });
  await expect(folder("docs")).toHaveCount(0);
  await buildDocs("rebuilt.md");
  await expect(tree.getByText("rebuilt.md")).toBeVisible();
  await expect(tree.getByText("guide.md")).toHaveCount(0);
  await expect(folder("drafts")).toHaveAttribute("aria-expanded", "false");

  await tree.getByRole("treeitem", { name: "app.ts", exact: true }).click();
  const code = page.getByRole("region", { name: "Code app.ts", exact: true });
  await expect(code.getByTestId("code-view")).toContainText("export const answer = 42;");
  // Terminal, code and Tools side by side; the panel has no way back to Tools, as Tools is there.
  await expect(tools).toHaveClass(/open/);
  const [terminalBox, codeBox, toolsBox] = [(await tile.boundingBox())!, (await code.boundingBox())!, (await tools.boundingBox())!];
  expect(codeBox.x).toBeGreaterThanOrEqual(terminalBox.x + terminalBox.width - 1);
  expect(toolsBox.x).toBeGreaterThanOrEqual(codeBox.x + codeBox.width - 1);
  await expect(code.getByRole("button", { name: /^Changes/ })).toHaveCount(0);
  // ⌘I hides and shows Tools alone. Off macOS, Control I in a focused terminal is Tab, so it is pressed from Alfred's controls.
  const settings = page.getByTestId("project-navigator").getByRole("button", { name: "Settings", exact: true });
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(tools).toHaveClass(/closed/);
  await expect(code).toBeVisible();
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(tools).toHaveClass(/open/);
  await expect(code).toBeVisible();

  // Without the room the code takes Tools' place, and the panel brings Tools back on the tab asked for.
  await setWindowSize(app, page, 1440, 900);
  await expect(tools).toHaveClass(/closed/);
  await code.getByRole("button", { name: "Changes 1" }).click();
  await expect(tools).toHaveClass(/open/);
  await expect(tools.getByRole("tab", { name: "Changes 1" })).toHaveAttribute("aria-selected", "true");
  await expect(code).toHaveCount(0);

  // ⌘P: Files with its filter taking the keyboard; Enter opens the best match, Escape empties the filter first.
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+p");
  await expect(filter).toBeFocused();
  await expect(tools.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
  // Pressed again from the filter, ⌘P hands the place back to the code it covered.
  await page.keyboard.press("ControlOrMeta+p");
  await expect(code).toBeVisible();
  await expect(tools).toHaveClass(/closed/);
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+p");
  await expect(filter).toBeFocused();
  await page.keyboard.type("APP");
  await expect(tools.getByRole("listbox", { name: "Matching files" }).getByRole("option")).toHaveText([/^TSapp\.tssrc$/]);
  await page.keyboard.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(tools.getByRole("tree", { name: "Files" })).toBeVisible();
  await page.keyboard.type("zzz");
  await expect(tools.getByRole("status")).toHaveText("No file matches");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("ap");
  await page.keyboard.press("Enter");
  await expect(code.getByTestId("code-view")).toContainText("export const answer = 42;");

  // A tree row's menu is native; the test picks its item as the user would.
  const pick = (label: string) => app.evaluate(({ Menu }, wanted) => {
    Menu.prototype.popup = function popup(this: Electron.Menu) {
      this.items.find((item) => item.label === wanted)!.click();
    };
  }, label);
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+p");
  // The filter keeps what was typed, as ⌘P left it.
  await expect(filter).toHaveValue("ap");
  await expect(filter).toBeFocused();
  await page.keyboard.press("Escape");
  await pick("Paste Path into Terminal");
  await tree.getByRole("treeitem", { name: "app.ts", exact: true }).click({ button: "right" });
  await expect(tile).toContainText(`${source}`);
  await pick("Open");
  await tree.getByRole("treeitem", { name: "app.ts", exact: true }).click({ button: "right" });
  await expect(code.getByTestId("code-view")).toContainText("export const answer = 42;");
  harness.assertNoRuntimeErrors();
  await harness.closeActiveTerminals();
});

/** Sends a hook event as the Claude session started last would. */
async function claudeHook(root: string): Promise<(event: string, payload: Record<string, unknown>) => Promise<void>> {
  const files = await readdir(root);
  const [socketPath, hookSessionId] = (await readFile(path.join(root, files.find((name) => name.startsWith("alfred-claude-hook-"))!), "utf8"))
    .trim()
    .split("\n");
  return (event, payload) => new Promise<void>((resolve, reject) => {
    const message = JSON.stringify({ sessionId: hookSessionId, event, payload: JSON.stringify({ hook_event_name: event, ...payload }) });
    const socket = net.connect(socketPath!, () => socket.end(`${message}\n`));
    socket.on("error", reject);
    socket.on("close", () => resolve());
  });
}

/** The colour at the middle of a panel's page on screen, as one name: red, green, blue or other. */
async function pageColour(page: Page, panel: Locator): Promise<string> {
  const frame = panel.locator("iframe");
  if (!(await frame.isVisible())) return "none";
  // An edit swaps in a new frame, which may happen mid-screenshot.
  const shot = await frame.screenshot().catch(() => null);
  if (!shot) return "none";
  const picture = shot.toString("base64");
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const [red = 0, green = 0, blue = 0] = context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data;
    if (red > 200 && green < 70 && blue < 70) return "red";
    if (green > 120 && red < 70 && blue < 70) return "green";
    if (blue > 200 && red < 70 && green < 70) return "blue";
    return "other";
  }, picture);
}
