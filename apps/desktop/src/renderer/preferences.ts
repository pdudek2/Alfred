import { createContext, useCallback, useContext, useState, useEffect, useMemo } from "react";
import { initialDetailsColumnState, NARROW_WINDOW_QUERY } from "./details-column";
import { autoArchiveChoices, type AutoArchive } from "./session-archive";
import type { ToolsTab } from "./components/ContextColumn";
import { ghosttyVesperTerminalProfile as profile } from "./terminal-visual-profile";

export const shortcuts = {
  search: "Search & actions", new: "New session", visit: "Visit waiting session", files: "Open files",
  tools: "Toggle tools", drawer: "Toggle shells", sidebar: "Toggle sidebar", settings: "Settings",
  sessions: "History", analytics: "Analytics",
};
export type Shortcut = keyof typeof shortcuts;
export const actions = Object.keys(shortcuts) as Shortcut[];
export const defaultKeys: Record<Shortcut, string> = {
  search: "k", new: "n", visit: "j", files: "p", tools: "i", drawer: "b", sidebar: "", settings: ",", sessions: "", analytics: "",
};
export const programs = { last: "Last used", codex: "Codex", claude: "Claude", terminal: "Terminal", gemini: "Gemini", deepseek: "DeepSeek" };
export type Program = Exclude<keyof typeof programs, "last">;
export const faces = { "Geist Mono": profile.fontFamily, Menlo: "Menlo, monospace", Monaco: "Monaco, monospace", System: "ui-monospace, monospace" };

export const finishedNotices = ["Always", "After a minute", "Never"] as const;

export type Preferences = {
  solid: boolean;
  compact: boolean;
  preview: boolean;
  restore: boolean;
  noticeNeedsYou: boolean;
  noticeFinished: (typeof finishedNotices)[number];
  noticeFailed: boolean;
  noticeSound: boolean;
  dockBadge: boolean;
  autoArchive: AutoArchive;
  pin: "sessions" | "analytics" | null;
  projects: string[];
  keys: typeof defaultKeys;
  toolsTabs: Record<string, ToolsTab>;
  wide: Record<string, boolean>;
  last: Exclude<Program, "terminal">;
  program: keyof typeof programs;
  size: number;
  face: keyof typeof faces;
  line: "Tight" | "Default" | "Wide";
  cursor: "bar" | "block" | "underline";
};

export const defaults: Preferences = {
  solid: false, compact: false, preview: true, restore: true, autoArchive: "After 14 days", pin: "sessions", projects: [],
  toolsTabs: {}, wide: {},
  noticeNeedsYou: true, noticeFinished: "After a minute", noticeFailed: true, noticeSound: false, dockBadge: true,
  keys: defaultKeys, program: "last", last: "codex", size: profile.fontSize, face: "Geist Mono",
  line: "Default", cursor: "bar",
};

export function textOptions({ size, face, line, cursor }: Preferences) {
  return { fontFamily: faces[face], fontSize: size, lineHeight: line === "Default" ? profile.lineHeight : line === "Wide" ? 1.35 : 1, cursorStyle: cursor };
}

export function shortcutLabel(key: string) {
  return key ? (navigator.platform.includes("Mac") ? "⌘" : "Ctrl ") + key.toUpperCase() : "";
}

export function bindKey(keys: Preferences["keys"], action: Shortcut, key: string) {
  if (!key && defaultKeys[action]) return "Choose a key for this action.";
  if (key && (!/^[a-z,./;']$/.test(key) || "acfhmqrtvwxz".includes(key))) return "That key is reserved. Try another letter.";
  const conflict = actions.find(other => other !== action && key && keys[other] === key);
  return conflict ? "Already used by " + shortcuts[conflict] + "." : { ...keys, [action]: key };
}

export function parsePreferences(value: unknown): Preferences {
  if (!value || typeof value !== "object") return defaults;
  const raw = value as Partial<Preferences>;
  const prefs = { ...defaults };
  for (const key of ["solid", "compact", "preview", "restore", "noticeNeedsYou", "noticeFailed", "noticeSound", "dockBadge"] as const) {
    if (typeof raw[key] === "boolean") prefs[key] = raw[key];
  }
  if (raw.toolsTabs && typeof raw.toolsTabs === "object") {
    prefs.toolsTabs = Object.fromEntries(Object.entries(raw.toolsTabs).filter(([, value]) => ["files","details","changes"].includes(value)));
  }
  if (raw.wide && typeof raw.wide === "object") {
    prefs.wide = Object.fromEntries(Object.entries(raw.wide).filter(([, value]) => typeof value === "boolean"));
  }
  if (raw.noticeFinished && finishedNotices.includes(raw.noticeFinished)) prefs.noticeFinished = raw.noticeFinished;
  if (raw.autoArchive && autoArchiveChoices.includes(raw.autoArchive)) prefs.autoArchive = raw.autoArchive;
  if (raw.pin === "analytics" || raw.pin === null) prefs.pin = raw.pin;
  if (Array.isArray(raw.projects)) prefs.projects = raw.projects.filter(id => typeof id === "string");
  if (typeof raw.size === "number" && Number.isInteger(raw.size) && raw.size >= 11 && raw.size <= 20) prefs.size = raw.size;
  if (raw.face && Object.hasOwn(faces, raw.face)) prefs.face = raw.face;
  if (raw.program && Object.hasOwn(programs, raw.program)) prefs.program = raw.program;
  if (raw.last && !["last", "terminal"].includes(raw.last) && Object.hasOwn(programs, raw.last)) prefs.last = raw.last;
  if (raw.line === "Wide" || raw.line === "Tight") prefs.line = raw.line;
  if (raw.cursor === "block" || raw.cursor === "underline") prefs.cursor = raw.cursor;
  const keys = raw.keys;
  if (keys && actions.every(action => typeof keys[action] === "string" && typeof bindKey(keys, action, keys[action]) !== "string")) {
    prefs.keys = Object.fromEntries(actions.map(action => [action, keys[action]])) as Preferences["keys"];
  }
  return prefs;
}

const storageKey = "alfred.ink.preferences.v1";
type Store = { prefs: Preferences; update: (patch: Partial<Preferences>) => void; error: boolean };
export const PreferencesContext = createContext<Store>({ prefs: defaults, update: () => undefined, error: false });
export const usePreferences = () => useContext(PreferencesContext);

export function usePreferenceStore() {
  const [prefs, setPrefs] = useState(() => {
    try { return parsePreferences(JSON.parse(localStorage.getItem(storageKey) ?? "null")); }
    catch { return defaults; }
  });
  const [toolsTabs, setToolsTabs] = useState(() => prefs.restore ? prefs.toolsTabs : defaults.toolsTabs);
  const [detailsColumn, setDetailsColumn] = useState(() => ({
    ...initialDetailsColumnState(window.matchMedia(NARROW_WINDOW_QUERY).matches),
    wide: prefs.restore ? prefs.wide : defaults.wide,
  }));
  const [error, setError] = useState(false);
  const update = useCallback((patch: Partial<Preferences>) => {
    setPrefs(current => ({ ...current, ...patch }));
  }, []);
  const wide = detailsColumn.wide;
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ ...prefs, toolsTabs, wide }));
      setError(false);
    } catch {
      setError(true);
    }
  }, [prefs, toolsTabs, wide]);
  const store = useMemo(() => ({ prefs, update, error }), [prefs, update, error]);
  return { store, toolsTabs, setToolsTabs, detailsColumn, setDetailsColumn };
}
