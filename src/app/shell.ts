import type { BackdropSetting } from './settings';

/** The app's modes, in tab order. A new mode is one entry here and one in the registry in main.ts. */
export const MODES = ['studio', 'stage', 'rig'] as const;
export type Mode = (typeof MODES)[number];

export function parseMode(value: unknown): Mode | null {
  return MODES.find((m) => m === value) ?? null;
}

/** One mode of the app: its tab label, its side-panel section, and what switching to and from it does. */
export interface ModeEntry {
  label: string;
  panel: HTMLElement;
  /** `instant` skips the camera move, for the first mode at startup. */
  enter(instant: boolean): void;
  exit(): void;
}

/** Set by the Electron preload; absent in a plain browser. */
export interface AnimifyBridge {
  isElectron: true;
  /** ws:// address of the app's relay. */
  relayUrl: string;
  /** http:// address OBS should load. */
  outputUrl: string;
  openOutputWindow(opts: { backdrop: BackdropSetting; alwaysOnTop: boolean }): void;
  /** The saved settings JSON from the app's profile, or null. */
  loadSettings(): string | null;
  saveSettings(json: string): void;
  /** Writes `json` as characters/<id>/character.json (public/ when run from source). */
  saveCharacter(id: string, json: string): Promise<SaveResult>;
}

export type SaveResult = { ok: true; path: string } | { ok: false; error: string };

declare global {
  interface Window {
    animify?: AnimifyBridge;
  }
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el as T;
}
