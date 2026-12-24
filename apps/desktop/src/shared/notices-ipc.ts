export type SessionNotice = { sessionId: string; title: string; body: string; sound: boolean };

export type NoticesApi = {
  /** False when macOS refused it. */
  show(notice: SessionNotice): Promise<boolean>;
  /** Takes a session's notice out of Notification Center once it no longer applies. */
  dismiss(sessionId: string): void;
  setBadge(count: number): void;
  /** The user clicked a session's notice; the window is already in front. */
  onOpen(callback: (sessionId: string) => void): () => void;
};

export const noticesChannels = {
  show: "alfred:notices:show",
  dismiss: "alfred:notices:dismiss",
  setBadge: "alfred:notices:set-badge",
  open: "alfred:notices:open",
} as const;

export type NoticesChannels = typeof noticesChannels;
