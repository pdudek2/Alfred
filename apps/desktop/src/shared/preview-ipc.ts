/** Every Preview iframe is named with this prefix and a random part, new each time the panel opens. */
export const PREVIEW_FRAME_PREFIX = "alfred-preview-";

export type PreviewBox = { x: number; y: number; width: number; height: number };

export type PreviewFrameState = { name: string; url: string; canGoBack: boolean; canGoForward: boolean };

export type PreviewEvent = { type: "state"; state: PreviewFrameState };

export type PreviewNavigateRequest = { name: string; action: "back" | "forward" };

export const previewChannels = {
  navigate: "alfred:preview:navigate",
  event: "alfred:preview:event",
} as const;

export type PreviewChannels = typeof previewChannels;

export type PreviewApi = {
  navigate(request: PreviewNavigateRequest): Promise<void>;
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
