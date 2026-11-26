import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewUrlCandidate } from "../preview-state";
import { WorkspacePreviewPanel, type WorkspacePreviewPanelProps } from "./WorkspacePreviewPanel";

function candidate(url: string, sessionTitle = "Dev server"): PreviewUrlCandidate {
  return {
    id: `A:${url}`,
    workspaceId: "A",
    url,
    sessionId: "dev",
    sessionTitle,
    sources: [{ sessionId: "dev", sessionTitle, lastSeenAt: 1 }],
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
}

function panelProps(overrides: Partial<WorkspacePreviewPanelProps> = {}): WorkspacePreviewPanelProps {
  return {
    candidates: [candidate("http://127.0.0.1:5173/")],
    refreshKey: 0,
    selectedUrl: "http://127.0.0.1:5173/",
    onClose: vi.fn(),
    onOpenExternal: vi.fn(),
    onRefresh: vi.fn(),
    onSelectUrl: vi.fn(),
    pointTarget: null,
    onPointSent: vi.fn(),
    ...overrides,
  };
}

describe("WorkspacePreviewPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete window.alfredDesktop;
  });

  it("shows an offline state when a detected preview URL no longer responds", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("connection refused");
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<WorkspacePreviewPanel {...panelProps()} />);

    expect(await screen.findByText("Preview is offline")).toBeInTheDocument();
    // One sentence naming the address, and a plain Retry: no icon, no table of checks.
    const offline = screen.getByRole("status");
    expect(offline).toHaveTextContent("Preview is offlinehttp://127.0.0.1:5173/ stopped responding.Retry");
    expect(offline.querySelector("svg")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:5173/",
      expect.objectContaining({ mode: "no-cors", cache: "no-store" }),
    );
  });

  it("checks a preview address once, not again each time its candidates are recomputed", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<WorkspacePreviewPanel {...panelProps()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    // Terminal output recomputes the candidates: a new object for the same address.
    rerender(<WorkspacePreviewPanel {...panelProps({ candidates: [candidate("http://127.0.0.1:5173/")] })} />);
    rerender(<WorkspacePreviewPanel {...panelProps({ candidates: [candidate("http://127.0.0.1:5173/")] })} />);

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("removes the iframe from focus when a retry goes offline", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);
    const props = panelProps();
    const { rerender } = render(<WorkspacePreviewPanel {...props} />);

    const panel = screen.getByRole("region", { name: "Project preview" });
    await waitFor(() => expect(panel).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByTitle("Preview of http://127.0.0.1:5173/")).toBeInTheDocument();
    rerender(<WorkspacePreviewPanel {...props} refreshKey={1} />);

    expect(await screen.findByText("Preview is offline")).toBeInTheDocument();
    expect(screen.queryByTitle("Preview of http://127.0.0.1:5173/")).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRefresh).toHaveBeenCalledOnce();
  });

  it("draws the board's toolbar: Back, Forward, Reload, the address with its source, Desktop or Phone, Open in browser", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const onOpenExternal = vi.fn();
    const onRefresh = vi.fn();
    const user = userEvent.setup();

    render(
      <WorkspacePreviewPanel
        {...panelProps({
          candidates: [candidate("http://127.0.0.1:5173/forecast", "Responsive forecast")],
          selectedUrl: "http://127.0.0.1:5173/forecast",
          onOpenExternal,
          onRefresh,
        })}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Address" })).toHaveValue("127.0.0.1:5173/forecast");
    expect(screen.getByText("from Responsive forecast")).toBeInTheDocument();
    // Main has not reported the frame's history yet.
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Desktop" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTitle("Preview of http://127.0.0.1:5173/forecast"))
      .toHaveAttribute("sandbox", "allow-forms allow-same-origin allow-scripts");

    await user.click(screen.getByRole("button", { name: "Open in browser" }));
    expect(onOpenExternal).toHaveBeenCalledWith("http://127.0.0.1:5173/forecast");
    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(onRefresh).toHaveBeenCalledOnce();

    // The top bar's Preview toggle and Escape close Preview; the panel carries no close button or status word.
    expect(screen.queryByRole("button", { name: "Close Preview" })).not.toBeInTheDocument();
    expect(screen.queryByText("Live")).not.toBeInTheDocument();
  });

  it("offers every local app in the address and loads a typed one, refusing anything but a local address", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const onSelectUrl = vi.fn();
    const user = userEvent.setup();

    const props = panelProps({
      candidates: [candidate("http://127.0.0.1:5173/"), candidate("http://localhost:4310/", "API docs")],
      onSelectUrl,
    });
    const { container, rerender } = render(<WorkspacePreviewPanel {...props} />);
    const panel = screen.getByRole("region", { name: "Project preview" });
    await waitFor(() => expect(panel).toHaveAttribute("aria-busy", "false"));

    expect([...container.querySelectorAll("datalist option")].map((option) => option.getAttribute("value")))
      .toEqual(["127.0.0.1:5173", "localhost:4310"]);
    const address = screen.getByRole("combobox", { name: "Address" });
    await user.clear(address);
    await user.type(address, "example.com/page{Enter}");
    expect(address).toHaveAttribute("aria-invalid", "true");
    expect(onSelectUrl).not.toHaveBeenCalled();

    await user.clear(address);
    await user.type(address, "localhost:4310/docs{Enter}");
    // Another app's address picks that app, and the frame opens the page typed.
    expect(onSelectUrl).toHaveBeenCalledWith("http://localhost:4310/");
    rerender(<WorkspacePreviewPanel {...props} selectedUrl="http://localhost:4310/" />);
    await waitFor(() => expect(panel).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByTitle("Preview of http://localhost:4310/")).toHaveAttribute("src", "http://localhost:4310/docs");
    expect(address).toHaveValue("localhost:4310/docs");
    expect(screen.getByText("from API docs")).toBeInTheDocument();
  });

  it("offers Point only with an agent on the deck", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const { rerender } = render(<WorkspacePreviewPanel {...panelProps()} />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Project preview" })).toHaveAttribute("aria-busy", "false"));

    expect(screen.getByRole("button", { name: "Point" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Point" })).toHaveAttribute("title", "Start an agent on the deck to point it at the page");

    rerender(<WorkspacePreviewPanel {...panelProps({ pointTarget: { sessionId: "runtime-1", label: "Claude", kind: "claude" } })} />);
    expect(screen.getByRole("button", { name: "Point" })).toBeEnabled();
  });

  it("asks main for a pick in the frame, takes a note for the focused agent and sends it, Escape stepping back first", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const pick = { id: "pick-1", selector: "div.workout-card", text: "Push day", url: "http://127.0.0.1:5173/", screenshot: "/tmp/1.png", width: 200, height: 60,
      lines: 'Element: div.workout-card "Push day"\nPage: "http://127.0.0.1:5173/"\nScreenshot: /tmp/1.png' };
    let resolvePoint: (value: typeof pick | null) => void = () => undefined;
    const preview = {
      navigate: vi.fn(),
      point: vi.fn(() => new Promise<typeof pick | null>((resolve) => { resolvePoint = resolve; })),
      cancelPoint: vi.fn(() => resolvePoint(null)),
      sendPoint: vi.fn(async () => ({ submitted: true })),
      onEvent: vi.fn(() => () => undefined),
    };
    window.alfredDesktop = { preview } as unknown as NonNullable<Window["alfredDesktop"]>;
    let resized: () => void = () => undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {
        resized();
      }
      disconnect() {}
    });
    const onPointSent = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<WorkspacePreviewPanel {...panelProps({ onClose, onPointSent, pointTarget: { sessionId: "runtime-1", label: "Claude", kind: "claude" } })} />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Project preview" })).toHaveAttribute("aria-busy", "false"));
    const point = screen.getByRole("button", { name: "Point" });

    await user.click(point);
    expect(point).toHaveAttribute("aria-pressed", "true");
    expect(preview.point).toHaveBeenCalledWith({ name: expect.stringMatching(/^alfred-preview-/), box: { x: 0, y: 0, width: 0, height: 0 } });
    fireEvent.keyDown(point, { key: "Escape" });
    expect(preview.cancelPoint).toHaveBeenCalledOnce();
    await waitFor(() => expect(point).toHaveAttribute("aria-pressed", "false"));
    expect(onClose).not.toHaveBeenCalled();

    // Main clamps the screenshot to the box measured at the start, so a frame that changes size ends Point.
    await user.click(point);
    resized();
    expect(preview.cancelPoint).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(point).toHaveAttribute("aria-pressed", "false"));

    await user.click(point);
    resolvePoint(pick);
    const note = await screen.findByRole("form", { name: "Note to Claude" });
    expect(note).toHaveTextContent("To Claude · with element and screenshot");
    // What the page contributes is on the card, as it will be typed.
    expect(screen.getByLabelText("Sent with the note").textContent).toBe(pick.lines);
    expect(point).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Note for the agent" }), { key: "Escape" });
    expect(note).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(point);
    resolvePoint(pick);
    await user.type(await screen.findByRole("textbox", { name: "Note for the agent" }), "The date should sit on the right.{Enter}");
    expect(preview.sendPoint).toHaveBeenCalledWith({ pickId: "pick-1", note: "The date should sit on the right.", sessionId: "runtime-1" });
    await waitFor(() => expect(onPointSent).toHaveBeenCalledOnce());
    expect(screen.queryByRole("form", { name: "Note to Claude" })).not.toBeInTheDocument();
  });

  it("hands Escape to the owner so the terminal can come back", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const onClose = vi.fn();
    render(<WorkspacePreviewPanel {...panelProps({ onClose })} />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Project preview" })).toHaveAttribute("aria-busy", "false"));

    fireEvent.keyDown(screen.getByRole("button", { name: "Reload" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
