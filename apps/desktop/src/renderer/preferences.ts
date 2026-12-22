import { createContext, useCallback, useContext, useState } from "react";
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

export type Preferences = {
  solid: boolean;
  compact: boolean;
  preview: boolean;
  restore: boolean;
  pin: "sessions" | "analytics";
  projects: string[];
  keys: typeof defaultKeys;
  last: Program;
  program: keyof typeof programs;
  size: number;
  face: keyof typeof faces;
  line: "Tight" | "Default" | "Wide";
  cursor: "bar" | "block" | "underline";
};

export const defaults: Preferences = {
  solid: false, compact: false, preview: true, restore: true, pin: "sessions", projects: [],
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
  for (const key of ["solid", "compact", "preview", "restore"] as const) {
    if (typeof raw[key] === "boolean") prefs[key] = raw[key];
  }
  if (raw.pin === "analytics") prefs.pin = raw.pin;
  if (Array.isArray(raw.projects)) prefs.projects = raw.projects.filter(id => typeof id === "string");
  if (typeof raw.size === "number" && Number.isInteger(raw.size) && raw.size >= 11 && raw.size <= 20) prefs.size = raw.size;
  if (raw.face && Object.hasOwn(faces, raw.face)) prefs.face = raw.face;
  if (raw.program && Object.hasOwn(programs, raw.program)) prefs.program = raw.program;
  if (raw.last && String(raw.last) !== "last" && Object.hasOwn(programs, raw.last)) prefs.last = raw.last;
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

export function usePreferenceStore(): Store {
  const [prefs, setPrefs] = useState(() => {
    try { return parsePreferences(JSON.parse(localStorage.getItem(storageKey) ?? "null")); }
    catch { return defaults; }
  });
  const [error, setError] = useState(false);
  const update = useCallback((patch: Partial<Preferences>) => {
    const next = { ...prefs, ...patch };
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setError(false);
    } catch {
      setError(true);
    }
    setPrefs(next);
  }, [prefs]);
  return { prefs, update, error };
}
