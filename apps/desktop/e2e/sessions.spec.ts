import type { Page } from "@playwright/test";
import { expect, test } from "./support/electron-app";
import { requiredHandle, setWindowSize } from "./support/app-state";
import { collectControlOverflowEvidence } from "./support/control-overflow-evidence";
import { surfaceButton } from "./support/work-layout";

type DesktopSessionsWindow = Window & {
  alfredDesktop?: {
    sessions?: {
      getDiagnostics(): Promise<{
        cachedSessionCount: number;
        decodedTranscriptBytes: number;
        summaryCount: number;
        summaryBytes: number;
      }>;
      listExternalSessions(request: {
        projects: Array<{ id: string; label: string; rootPath?: string }>;
        limit?: number;
      }): Promise<unknown>;
      readTranscriptPage(request: { sessionKey: string }): Promise<unknown>;
    };
    terminal?: {
      list(): Promise<{ sessions: Array<{ id: string; buffer: string }> }>;
      snapshot(request: { id: string }): Promise<{ buffer: string } | null>;
      write(request: { id: string; data: string }): void;
    };
  };
};

test.use({ fixtureOptions: { externalSessionFixture: "mixed" } });

test("Sessions gates search, privacy, resources, geometry, lifecycle, and xterm continuity", async ({
  harness,
}, testInfo) => {
  const { app, marker, page, paths } = harness;
  const workScreen = page.locator(".xterm-screen").first();
  await expect(workScreen).toBeAttached();
  const screenBefore = await requiredHandle(workScreen, "Work xterm screen");

  await selectSurface(page, "History");
  const sessions = page.getByRole("region", { name: "History" });
  // The transcripts carry a fixed, old date.
  await sessions.getByRole("combobox", { name: "Archive asleep sessions" }).selectOption("Never");
  await expect(sessions).toBeVisible();
  await expect(sessions.getByRole("complementary", { name: "History" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Projects and Free Chats" })).toBeVisible();
  await expect(sessions.getByRole("navigation", { name: "Projects" })).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Search sessions" })).toBeFocused();
  await sessions.getByRole("button", { name: "Filters" }).click();
  const projectScope = sessions.getByRole("combobox", { name: "Project scope" });
  await expect(projectScope).toHaveValue("all");
  await expect(projectScope.getByRole("option", { name: "Fixture Alpha" })).toBeAttached();
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  const results = sessions.getByRole("listbox", { name: "Session results" });

  await sessions.getByRole("tab", { name: "Codex CLI" }).click();
  await expect(results.getByRole("option")).toHaveCount(12);
  expect(await page.locator(".sessions-result").count()).toBeLessThanOrEqual(80);
  const mappedSession = results.getByRole("option", { name: /Mapped resumable session 01/i });
  await expect(mappedSession.locator(":scope > span:not([class])")).toHaveCount(0);
  await expect(mappedSession.locator("time")).toHaveAttribute("title", /20 Jul 2026/);
  await expect(mappedSession.getByRole("img", { name: "Codex CLI" })).toBeVisible();
  await expect(mappedSession.getByText("Done", { exact: true })).toBeVisible();

  await search.fill("no matching session");
  const clear = sessions.getByRole("button", { name: "Clear filters" });
  await expect(clear).toBeVisible();
  for (const [width, height] of [[1440, 900], [1120, 720]] as const) {
    await setWindowSize(app, page, width, height);
    await expect(clear).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`history-empty-${width}.png`) });
  }
  await clear.click();
  await sessions.getByRole("tab", { name: "Codex CLI" }).click();
  await search.fill("Free chat");
  await expect(results.getByRole("option")).toHaveCount(3);
  await page.keyboard.press("ControlOrMeta+f");
  await expect(search).toBeFocused();
  await search.fill("");
  await expect(results.getByRole("option")).toHaveCount(12);

  await mappedSession.click();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  await expect(page.getByText("Transcript is incomplete.", { exact: true })).toBeVisible();

  await results.getByRole("option", { name: /Free chat session 04/i }).click();
  await expect(page.getByRole("button", { name: "Add Project…" })).toBeVisible();

  await results.getByRole("option", { name: /Long transcript session 02/i }).click();
  const transcriptBlocks = page.locator(
    ".sessions-transcript [data-testid='transcript-block']",
  );
  await expect(transcriptBlocks).toHaveCount(6);
  await expect(transcriptBlocks.first()).toContainText("Long transcript block 129.");
  await expect(transcriptBlocks.last()).toContainText("Long transcript block 134.");
  await expect(page.getByRole("button", { name: "Load more transcript" })).toHaveCount(0);
  const transcriptBlockCount = await transcriptBlocks.count();
  expect(transcriptBlockCount).toBe(6);

  const privacyEvidence = await page.evaluate(async ({ workspaceA, workspaceB }) => {
    const api = (window as DesktopSessionsWindow).alfredDesktop?.sessions;
    if (!api) throw new Error("Desktop Sessions API is unavailable.");
    const list = await api.listExternalSessions({
      projects: [
        { id: "A", label: "Fixture Alpha", rootPath: workspaceA },
        { id: "B", label: "Fixture Beta", rootPath: workspaceB },
      ],
      limit: 80,
    }) as { sessions: Array<{ contentSessionKey: string }> };
    const transcript = await api.readTranscriptPage({
      sessionKey: list.sessions[0]!.contentSessionKey,
    });
    return {
      apiKeys: Object.keys(api),
      serializedResponses: JSON.stringify({ list, transcript }),
    };
  }, { workspaceA: paths.workspaceA, workspaceB: paths.workspaceB });
  expect(privacyEvidence.apiKeys).not.toContain("transcriptPath");
  expect(privacyEvidence.serializedResponses).not.toContain("transcriptPath");
  expect(privacyEvidence.serializedResponses).not.toContain(paths.root);

  const diagnostics = await page.evaluate(() => {
    const api = (window as DesktopSessionsWindow).alfredDesktop?.sessions;
    if (!api) throw new Error("Desktop Sessions API is unavailable.");
    return api.getDiagnostics();
  });
  expect(diagnostics.cachedSessionCount).toBeLessThanOrEqual(3);
  expect(diagnostics.decodedTranscriptBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  expect(diagnostics.summaryCount).toBeLessThanOrEqual(5_000);
  expect(diagnostics.summaryBytes).toBeLessThanOrEqual(10 * 1024 * 1024);

  const geometryEvidence = [];
  for (const viewport of [
    { width: 1440, height: 900, detailsMode: "side" as const },
    { width: 1120, height: 720, detailsMode: "replacement" as const },
  ]) {
    await setWindowSize(app, page, viewport.width, viewport.height);
    const reader = sessions.getByRole("article", { name: "Long transcript session 02" });
    const resume = reader.getByRole("button", { name: "Resume" });
    const beside = reader.getByRole("button", { name: "Open beside" });
    const transcript = reader.getByRole("region", { name: "Transcript" });
    await transcript.evaluate(node => { node.scrollTop = 0; });
    await expect(resume).toBeInViewport({ ratio: 1 });
    await expect(beside).toBeInViewport({ ratio: 1 });
    const start = await resume.boundingBox();
    expect(start!.y).toBeGreaterThan(viewport.height - 80);
    await transcript.evaluate(node => { node.scrollTop = node.scrollHeight; });
    expect(await transcript.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await expect(transcriptBlocks.last()).toBeInViewport();
    expect(await resume.boundingBox()).toEqual(start);
    await expect(beside).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`history-scroll-${viewport.width}.png`) });

    const trigger = page.getByRole("button", { name: "Run details" });
    await trigger.click();
    const runDetails = page.getByRole("complementary", { name: "Run details" });
    await expect(runDetails).toBeVisible();
    await expect(runDetails).toContainText("Codex CLI");
    await expect(page.getByRole("dialog", { name: "Run details" })).toHaveCount(0);
    await expect(page.locator(".sessions-run-details__backdrop")).toHaveCount(0);

    geometryEvidence.push({
      viewport,
      ...(await assertSessionsGeometry(page, `${viewport.width}x${viewport.height}`)),
      runDetails: await assertRunDetailsGeometry(
        page,
        `${viewport.width}x${viewport.height}`,
        viewport.detailsMode,
      ),
    });

    await page.screenshot({ path: testInfo.outputPath(`history-details-${viewport.width}.png`) });
    await runDetails.getByRole("button", { name: "Close Run details" }).click();
    await expect(runDetails).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }

  const backgroundMarker = `${marker}_SESSIONS_BACKGROUND`;
  const runtimeId = await page.evaluate(async () => {
    const terminal = (window as DesktopSessionsWindow).alfredDesktop?.terminal;
    if (!terminal) throw new Error("Desktop terminal API is unavailable.");
    return (await terminal.list()).sessions[0]?.id ?? null;
  });
  if (!runtimeId) throw new Error("Live Work runtime is unavailable.");
  await page.evaluate(({ id, command }) => {
    const terminal = (window as DesktopSessionsWindow).alfredDesktop?.terminal;
    if (!terminal) throw new Error("Desktop terminal API is unavailable.");
    terminal.write({ id, data: command });
  }, { id: runtimeId, command: `${encodedPrintCommand(backgroundMarker)}\r` });
  await expect.poll(() => page.evaluate(async (id) => {
    const terminal = (window as DesktopSessionsWindow).alfredDesktop?.terminal;
    if (!terminal) throw new Error("Desktop terminal API is unavailable.");
    return (await terminal.snapshot({ id }))?.buffer ?? "";
  }, runtimeId)).toContain(backgroundMarker);

  await selectSurface(page, "Work");
  await expect(page.getByTestId("desk-runtime-surface")).toBeVisible();
  const screenAfter = await requiredHandle(page.locator(".xterm-screen").first(), "restored Work xterm screen");
  const sameXtermScreen = await screenBefore.evaluate(
    (before, after) => before.isSameNode(after) && before.isConnected,
    screenAfter,
  );
  expect(sameXtermScreen).toBe(true);
  await expect(page.locator(".xterm-screen").first()).toContainText(backgroundMarker);

  const evidence = {
    backgroundOutputVisible: await page.locator(".xterm-screen").first().evaluate(
      (screen, value) => screen.textContent?.includes(value) ?? false,
      backgroundMarker,
    ),
    diagnostics,
    externalOptionCount: 12,
    geometry: geometryEvidence,
    privacy: {
      apiHasTranscriptPath: privacyEvidence.apiKeys.includes("transcriptPath"),
      responseBytes: Buffer.byteLength(privacyEvidence.serializedResponses),
      responseHasFixtureRoot: privacyEvidence.serializedResponses.includes(paths.root),
      responseHasTranscriptPath: privacyEvidence.serializedResponses.includes("transcriptPath"),
    },
    sameXtermScreen,
    searchMatchCount: 3,
    transcriptBlockCount,
  };
  await testInfo.attach("sessions-runtime-evidence.json", {
    body: Buffer.from(`${JSON.stringify(evidence, null, 2)}\n`, "utf8"),
    contentType: "application/json",
  });
  console.info(JSON.stringify({ evidence: "sessions-runtime", ...evidence }));

});

async function selectSurface(page: Page, surface: "Work" | "History"): Promise<void> {
  await surfaceButton(page, surface).click();
}

function encodedPrintCommand(value: string): string {
  const hex = Buffer.from(value, "utf8").toString("hex");
  return `printf '${hex}' | /usr/bin/xxd -r -p; printf '\\n'`;
}

async function assertSessionsGeometry(page: Page, label: string) {
  const [layoutEvidence, controlOverflowEvidence] = await Promise.all([
    page.evaluate(() => {
      const navigatorOwners = Array.from(document.querySelectorAll<HTMLElement>(".sessions-results"));
      const readerOwners = Array.from(document.querySelectorAll<HTMLElement>(".sessions-reader__scroll"));
      const sessionsLayout = document.querySelector<HTMLElement>(".workspace-layout.surface-sessions");
      const sessionsSurface = document.querySelector<HTMLElement>(
        ".workspace-layout.surface-sessions > .orchestrator-surface",
      );
      const layoutRect = sessionsLayout?.getBoundingClientRect();
      const surfaceRect = sessionsSurface?.getBoundingClientRect();
      return {
        documentOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflowX: document.body.scrollWidth - document.body.clientWidth,
        navigatorOwners: navigatorOwners.map((node) => getComputedStyle(node).overflowY),
        readerOwners: readerOwners.map((node) => getComputedStyle(node).overflowY),
        surfaceOffsetLeft: layoutRect && surfaceRect
          ? Math.abs(surfaceRect.left - layoutRect.left)
          : Number.POSITIVE_INFINITY,
        surfaceWidthDelta: layoutRect && surfaceRect
          ? Math.abs(layoutRect.width - surfaceRect.width)
          : Number.POSITIVE_INFINITY,
      };
    }),
    collectControlOverflowEvidence(page, {
      controlSelector:
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [role="tab"], [role="menuitem"], [role="option"]',
      verticalScrollOwners: [
        { id: "sessions-results", label: "Sessions results", selector: ".sessions-results" },
        { id: "sessions-reader", label: "Sessions reader", selector: ".sessions-reader__scroll" },
      ],
    }),
  ]);
  const evidence = { ...layoutEvidence, controlOverflowEvidence };
  expect(evidence.documentOverflowX, `${label}: document overflow`).toBeLessThanOrEqual(0);
  expect(evidence.bodyOverflowX, `${label}: body overflow`).toBeLessThanOrEqual(0);
  expect(evidence.controlOverflowEvidence, `${label}: control overflow by side`).toEqual([]);
  expect(evidence.navigatorOwners, `${label}: navigator scroll owners`).toEqual(["auto"]);
  expect(evidence.readerOwners, `${label}: reader scroll owners`).toEqual(["auto"]);
  expect(evidence.surfaceOffsetLeft, `${label}: Sessions surface left edge`).toBeLessThanOrEqual(1);
  expect(evidence.surfaceWidthDelta, `${label}: Sessions surface width`).toBeLessThanOrEqual(1);
  return evidence;
}

async function assertRunDetailsGeometry(
  page: Page,
  label: string,
  expectedMode: "side" | "replacement",
) {
  const evidence = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>(".sessions-reader__body");
    const reader = document.querySelector<HTMLElement>(".sessions-transcript");
    const details = document.querySelector<HTMLElement>(".sessions-run-details");
    const detailsRect = details?.getBoundingClientRect();
    return {
      bodyColumns: body ? getComputedStyle(body).gridTemplateColumns : "",
      detailsBorderLeft: details ? getComputedStyle(details).borderLeftWidth : "",
      detailsWidth: detailsRect?.width ?? 0,
      readerDisplay: reader ? getComputedStyle(reader).display : "",
      readerVisible: reader ? reader.getClientRects().length > 0 : false,
      detailsVisible: details ? details.getClientRects().length > 0 : false,
      hasBackdrop: Boolean(document.querySelector(".sessions-run-details__backdrop")),
    };
  });

  expect(evidence.detailsVisible, `${label}: Run details visible`).toBe(true);
  expect(evidence.hasBackdrop, `${label}: no modal backdrop`).toBe(false);
  if (expectedMode === "side") {
    expect(evidence.readerVisible, `${label}: Reader remains visible`).toBe(true);
    expect(evidence.readerDisplay, `${label}: Reader display`).not.toBe("none");
    expect(evidence.detailsWidth, `${label}: inspector width`).toBeGreaterThanOrEqual(278);
    expect(evidence.detailsWidth, `${label}: inspector width`).toBeLessThanOrEqual(282);
    expect(evidence.detailsBorderLeft, `${label}: inspector divider`).toBe("1px");
  } else {
    expect(evidence.readerVisible, `${label}: Reader is replaced`).toBe(false);
    expect(evidence.readerDisplay, `${label}: Reader display`).toBe("none");
    expect(evidence.bodyColumns.trim().split(/\s+/), `${label}: one body column`).toHaveLength(1);
    expect(evidence.detailsBorderLeft, `${label}: no redundant divider`).toBe("0px");
  }
  return evidence;
}
