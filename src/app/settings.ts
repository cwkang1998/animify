import type { Backdrop } from '../stage';
import { DEFAULT_TRACKING, NO_CALIBRATION, type Calibration, type TrackingSettings } from '../tracking/faceSolver';
import { parseMode, type Mode } from './shell';

/** Backdrop as the studio stores it: a named choice plus the custom colour. */
export type BackdropSetting = 'transparent' | 'green' | 'blue' | 'magenta' | 'scene' | `#${string}`;

export const CHROMA_COLORS: Record<'green' | 'blue' | 'magenta', string> = {
  green: '#00b140',
  blue: '#0047bb',
  magenta: '#ff00ff',
};

export function toBackdrop(setting: BackdropSetting): Backdrop {
  if (setting === 'scene') return { kind: 'scene' };
  if (setting === 'transparent') return { kind: 'transparent' };
  if (setting.startsWith('#')) return { kind: 'color', color: setting };
  return { kind: 'color', color: CHROMA_COLORS[setting as keyof typeof CHROMA_COLORS] };
}

export function parseBackdrop(value: string | null): BackdropSetting | null {
  if (!value) return null;
  if (['transparent', 'green', 'blue', 'magenta', 'scene'].includes(value)) return value as BackdropSetting;
  if (/^#?[0-9a-f]{6}$/i.test(value)) return `#${value.replace('#', '')}` as BackdropSetting;
  return null;
}

export interface StudioSettings {
  cameraId: string;
  tracking: TrackingSettings;
  calibration: Calibration;
  /** Whether `calibration` was ever set from a real face (learned or manual). */
  calibrated: boolean;
  backdrop: BackdropSetting;
  zoom: number;
  offsetY: number;
  mode: Mode;
}

const STORAGE_KEY = 'animify.studio.v1';

export const DEFAULT_SETTINGS: StudioSettings = {
  cameraId: '',
  tracking: { ...DEFAULT_TRACKING },
  calibration: { ...NO_CALIBRATION },
  calibrated: false,
  backdrop: 'green',
  zoom: 1,
  offsetY: 0,
  mode: 'studio',
};

export function loadSettings(): StudioSettings {
  try {
    const raw = window.animify ? window.animify.loadSettings() : localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    const saved = JSON.parse(raw) as Partial<StudioSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      tracking: { ...DEFAULT_TRACKING, ...saved.tracking },
      calibration: { ...NO_CALIBRATION, ...saved.calibration },
      backdrop: parseBackdrop(saved.backdrop ?? null) ?? DEFAULT_SETTINGS.backdrop,
      mode: parseMode(saved.mode) ?? DEFAULT_SETTINGS.mode,
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(settings: StudioSettings): void {
  try {
    const json = JSON.stringify(settings);
    if (window.animify) window.animify.saveSettings(json);
    else localStorage.setItem(STORAGE_KEY, json);
  } catch {
    // Storage full or disabled: settings just do not persist.
  }
}
