import type { CameraPreset, Live2DStage } from '../stage';
import { byId, type ModeEntry } from './shell';

const STAGE_VIEWS = ['stage', 'closeup', 'exploded'] as const satisfies readonly CameraPreset[];
type StageView = (typeof STAGE_VIEWS)[number];

/** Parses "x,y" into two finite numbers, or null. */
function parsePair(value: string | null): [number, number] | null {
  const parts = value?.split(',') ?? [];
  if (parts.length !== 2 || parts.some((p) => p.trim() === '')) return null;
  const [x, y] = parts.map(Number);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/** Parses a finite number, treating a missing or empty value as null. */
function parseNumber(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Parses a stage view name, or null. */
export function parseStageView(value: string | null): StageView | null {
  return STAGE_VIEWS.find((v) => v === value) ?? null;
}

/**
 * The Stage mode: she stands in the scene, follows the pointer and walks. Holds
 * the camera views, the mesh overlay, wind gusts and walking.
 */
export function setupStagePanel(stage: Live2DStage, params: URLSearchParams) {
  let active = false;

  // Views. The last one is kept for the next time Stage is entered.
  let view: StageView = parseStageView(params.get('preset')) ?? 'stage';
  const viewBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-preset]'));
  const setView = (next: StageView, instant = false) => {
    view = next;
    viewBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === next)));
    if (!active) return;
    stage.setPreset(next, instant);
    document.body.classList.toggle('orbiting', next === 'exploded');
  };
  viewBtns.forEach((btn) => btn.addEventListener('click', () => setView(btn.dataset.preset as StageView)));
  const cycleView = () => setView(STAGE_VIEWS[(STAGE_VIEWS.indexOf(view) + 1) % STAGE_VIEWS.length]);

  // Mesh overlay and wind
  const wireBtn = byId<HTMLButtonElement>('btn-wireframe');
  const setWire = (on: boolean) => {
    stage.setWireframe(on);
    wireBtn.setAttribute('aria-pressed', String(on));
  };
  const toggleWire = () => setWire(wireBtn.getAttribute('aria-pressed') !== 'true');
  wireBtn.addEventListener('click', toggleWire);
  const gust = () => stage.triggerWindGust();
  byId('btn-gust').addEventListener('click', gust);

  // Walking: A/D or arrow keys, the walk buttons, or ?autowalk=. Each source holds
  // its own direction; keys and buttons win over autowalk. Only Stage walks.
  const held = new Map<string, number>();
  let autoWalk = 0;
  const updateWalk = () => {
    const sum = [...held.values()].reduce((a, b) => a + b, 0);
    stage.setWalkInput(!active ? 0 : held.size > 0 ? sum : autoWalk);
  };
  const holdWalk = (source: string, direction: number) => {
    held.set(source, direction);
    updateWalk();
  };
  const releaseWalk = (source: string) => {
    held.delete(source);
    updateWalk();
  };

  const bindWalkButton = (id: string, direction: number) => {
    const btn = byId<HTMLButtonElement>(id);
    btn.addEventListener('pointerdown', (e) => {
      btn.setPointerCapture(e.pointerId);
      holdWalk(`pointer:${e.pointerId}`, direction);
    });
    const stop = (e: PointerEvent) => releaseWalk(`pointer:${e.pointerId}`);
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('lostpointercapture', stop);
    btn.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) holdWalk(`button:${id}`, direction);
    });
    btn.addEventListener('keyup', () => releaseWalk(`button:${id}`));
    btn.addEventListener('blur', () => releaseWalk(`button:${id}`));
  };
  bindWalkButton('walk-left', -1);
  bindWalkButton('walk-right', 1);
  // A key released while the window is in the background never sends keyup.
  window.addEventListener('blur', () => {
    held.clear();
    updateWalk();
  });

  // Query overrides, used for repeatable screenshots. Walk position goes first so
  // an instant closeup frames her where she stands.
  const walkX = parseNumber(params.get('walk'));
  if (walkX !== null) stage.setWalkPosition(walkX);
  if (params.get('wireframe') === '1') setWire(true);
  const gaze = parsePair(params.get('gaze'));
  if (gaze) stage.lockGaze(gaze[0], gaze[1]);
  autoWalk = Math.sign(parseNumber(params.get('autowalk')) ?? 0);

  const entry: ModeEntry = {
    label: 'Stage',
    panel: byId('panel-stage'),
    enter(instant) {
      active = true;
      stage.setBackdrop({ kind: 'scene' });
      stage.setPointerEnabled(true);
      setView(view, instant);
      updateWalk();
    },
    exit() {
      active = false;
      held.clear();
      updateWalk();
      document.body.classList.remove('orbiting');
    },
  };
  return { entry, cycleView, toggleWire, gust, holdWalk, releaseWalk };
}
