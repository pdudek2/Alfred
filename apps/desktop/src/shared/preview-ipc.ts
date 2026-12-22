/** Every Preview iframe is named with this prefix and a random part, new each time the panel opens. */
export const PREVIEW_FRAME_PREFIX = "alfred-preview-";

export type PreviewBox = { x: number; y: number; width: number; height: number };

export type PreviewFrameState = { name: string; url: string; canGoBack: boolean; canGoForward: boolean };

/** A console message from the Preview frame, or one of its requests that failed (an error or a status of 400 or more). */
export type PreviewLog = { name: string; kind: "console" | "network"; level: "info" | "warning" | "error"; text: string; at: number };

export type PreviewEvent = { type: "state"; state: PreviewFrameState } | { type: "log"; log: PreviewLog };

export type PreviewNavigateRequest = { name: string; action: "back" | "forward" };

/** The Preview frame and where it sits in the window, so main can clamp a screenshot to it. */
export type PreviewPointRequest = { name: string; sessionId: string; box: PreviewBox };

/** The element picked in Preview, checked by main; its screenshot is saved and main keeps it under `id` for Paste and Copy. */
export type PreviewPick = {
  id: string;
  selector: string;
  text: string;
  source?: string;
  url: string;
  screenshot: string;
  /** The Element, Page and Screenshot lines that follow the note, exactly. */
  lines: string;
  width: number;
  height: number;
};

export type PreviewCopyPointRequest = { pickId: string; note: string };
export type PreviewPastePointRequest = PreviewCopyPointRequest & { sessionId: string };

/**
 * Only `pasted` put anything in the terminal. Otherwise its process ended or was replaced since the pick, it moved to
 * another folder, it may be showing a question the paste would answer, or it would take a pasted newline as Enter.
 */
export type PreviewPasteOutcome = "pasted" | "ended" | "moved" | "waiting" | "unsafe";

export const previewChannels = {
  navigate: "alfred:preview:navigate",
  point: "alfred:preview:point",
  cancelPoint: "alfred:preview:cancel-point",
  pastePoint: "alfred:preview:paste-point",
  copyPoint: "alfred:preview:copy-point",
  event: "alfred:preview:event",
} as const;

export type PreviewChannels = typeof previewChannels;

export type PreviewApi = {
  navigate(request: PreviewNavigateRequest): Promise<void>;
  /** Resolves with the pick, or null when Point was cancelled (Escape in the page, cancelPoint) or failed. */
  point(request: PreviewPointRequest): Promise<PreviewPick | null>;
  cancelPoint(): void;
  /** Puts the note at the terminal's prompt; Enter is left to the user. */
  pastePoint(request: PreviewPastePointRequest): Promise<PreviewPasteOutcome>;
  copyPoint(request: PreviewCopyPointRequest): Promise<void>;
  onEvent(callback: (event: PreviewEvent) => void): () => void;
};

const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TRAILING_TERMINAL_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", ">"]);

/** A local http address (localhost, 127.0.0.1, [::1]) as a URL, without the punctuation a terminal line ends it with. */
export function normalizeLocalPreviewUrl(rawUrl: string): string | null {
  let candidate = rawUrl.trim();

  while (candidate.length > 0) {
    const trailingCharacter = candidate.at(-1);
    if (!trailingCharacter || !TRAILING_TERMINAL_PUNCTUATION.has(trailingCharacter)) break;

    const currentUrl = parseLocalHttpUrl(candidate);
    const withoutTrailingCharacter = candidate.slice(0, -1);
    const trimmedUrl = parseLocalHttpUrl(withoutTrailingCharacter);

    if (currentUrl && !trimmedUrl) break;
    candidate = withoutTrailingCharacter;
  }

  return parseLocalHttpUrl(candidate);
}

function parseLocalHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:") return null;
    if (!LOCAL_HTTP_HOSTS.has(url.hostname.toLowerCase())) return null;

    return url.href;
  } catch {
    return null;
  }
}
