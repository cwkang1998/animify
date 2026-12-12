import './style.css';
import { CAMERA_PRESETS, Live2DStage, type CameraPreset } from './stage';

const HINT_TIMEOUT_MS = 9000;

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el as T;
}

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

async function bootstrap(params: URLSearchParams, onProgress: (loaded: number, total: number) => void) {
  if (params.get('hideui') === '1') document.body.classList.add('hud-hidden');

  const stage = new Live2DStage(byId<HTMLCanvasElement>('stage-canvas'));
  await stage.init(params.get('character') ?? 'koharu', params.get('scene') ?? 'sakura_street', onProgress);

  byId('character-name').textContent = stage.characterName;
  document.title = `${stage.characterName} · Animify`;

  // Views
  const presetBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-preset]'));
  const activatePreset = (preset: CameraPreset, instant = false) => {
    stage.setPreset(preset, instant);
    presetBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === preset)));
    document.body.classList.toggle('orbiting', preset === 'exploded');
  };
  presetBtns.forEach((btn) => btn.addEventListener('click', () => activatePreset(btn.dataset.preset as CameraPreset)));

  // Expressions come from the character's rig.
  const exprRow = byId('expr-row');
  const exprBtns = stage.expressions.map(({ name, label }, idx) => {
    const btn = document.createElement('button');
    btn.className = 'chip';
    btn.dataset.expr = name;
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(idx === 0));
    btn.addEventListener('click', () => activateExpr(name));
    exprRow.appendChild(btn);
    return btn;
  });
  const activateExpr = (expr: string, instant = false) => {
    stage.setExpression(expr, instant);
    exprBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.expr === expr)));
  };

  // Mesh overlay and wind
  const wireBtn = byId<HTMLButtonElement>('btn-wireframe');
  const setWire = (on: boolean) => {
    stage.setWireframe(on);
    wireBtn.setAttribute('aria-pressed', String(on));
  };
  const toggleWire = () => setWire(wireBtn.getAttribute('aria-pressed') !== 'true');
  wireBtn.addEventListener('click', toggleWire);
  byId('btn-gust').addEventListener('click', () => stage.triggerWindGust());

  // Talking, for characters whose rig has a mouth.
  const talkBtn = byId<HTMLButtonElement>('btn-talk');
  talkBtn.hidden = !stage.canTalk;
  const setTalk = (on: boolean) => {
    if (!stage.canTalk) return;
    stage.setTalking(on);
    talkBtn.setAttribute('aria-pressed', String(on));
  };
  const toggleTalk = () => setTalk(talkBtn.getAttribute('aria-pressed') !== 'true');
  talkBtn.addEventListener('click', toggleTalk);

  // Walking: A/D or arrow keys, the on-screen walk buttons, or ?autowalk=.
  // Each source holds its own direction; keys and buttons win over autowalk.
  const held = new Map<string, number>();
  let autoWalk = 0;
  const updateWalk = () => {
    const sum = [...held.values()].reduce((a, b) => a + b, 0);
    stage.setWalkInput(held.size > 0 ? sum : autoWalk);
  };
  const hold = (source: string, direction: number) => {
    held.set(source, direction);
    updateWalk();
  };
  const release = (source: string) => {
    held.delete(source);
    updateWalk();
  };

  const bindWalkButton = (id: string, direction: number) => {
    const btn = byId<HTMLButtonElement>(id);
    btn.addEventListener('pointerdown', (e) => {
      btn.setPointerCapture(e.pointerId);
      hold(`pointer:${e.pointerId}`, direction);
    });
    const stop = (e: PointerEvent) => release(`pointer:${e.pointerId}`);
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('lostpointercapture', stop);
    btn.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) hold(`button:${id}`, direction);
    });
    btn.addEventListener('keyup', () => release(`button:${id}`));
    btn.addEventListener('blur', () => release(`button:${id}`));
  };
  bindWalkButton('walk-left', -1);
  bindWalkButton('walk-right', 1);

  const WALK_KEYS: Record<string, number> = { a: -1, arrowleft: -1, d: 1, arrowright: 1 };
  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key in WALK_KEYS) {
      hold(`key:${key}`, WALK_KEYS[key]);
      return;
    }
    if (e.repeat) return;
    const presetIdx = ['1', '2', '3'].indexOf(key);
    if (presetIdx >= 0) activatePreset(CAMERA_PRESETS[presetIdx]);
    else if (key === 'w') toggleWire();
    else if (key === 'g') stage.triggerWindGust();
    else if (key === 't') toggleTalk();
  });
  window.addEventListener('keyup', (e) => release(`key:${e.key.toLowerCase()}`));
  // A key released while the window is in the background never sends keyup.
  window.addEventListener('blur', () => {
    held.clear();
    updateWalk();
  });

  // The hint leaves once the visitor has done something, or after a while.
  const hint = byId('hint');
  if (window.matchMedia('(pointer: coarse)').matches) {
    hint.textContent = 'Drag and she follows. Hold an arrow to walk.';
  }
  const dismissHint = () => hint.classList.add('gone');
  window.addEventListener('keydown', dismissHint, { once: true });
  window.addEventListener('pointerdown', dismissHint, { once: true });
  window.setTimeout(dismissHint, HINT_TIMEOUT_MS);

  // Query overrides, used for repeatable screenshots. Walk position goes first so
  // an instant closeup frames her where she stands.
  const walkX = parseNumber(params.get('walk'));
  if (walkX !== null) stage.setWalkPosition(walkX);
  const preset = CAMERA_PRESETS.find((p) => p === params.get('preset'));
  if (preset) activatePreset(preset, true);
  const expr = params.get('expr');
  if (expr && stage.expressions.some((e) => e.name === expr)) activateExpr(expr, true);
  if (params.get('wireframe') === '1') setWire(true);
  if (params.get('talk') === '1') setTalk(true);
  const gaze = parsePair(params.get('gaze'));
  if (gaze) stage.lockGaze(gaze[0], gaze[1]);
  autoWalk = Math.sign(parseNumber(params.get('autowalk')) ?? 0);
  updateWalk();
}

const overlay = byId('loading-overlay');
const loadingText = byId('loading-text');
const loadingBar = byId('loading-bar');
const params = new URLSearchParams(window.location.search);

bootstrap(params, (loaded, total) => {
  if (overlay.classList.contains('failed')) return;
  loadingText.textContent = `Loading layer ${loaded} of ${total}`;
  loadingBar.style.width = `${(loaded / total) * 100}%`;
})
  .then(() => {
    overlay.classList.add('done');
    overlay.removeAttribute('aria-busy');
  })
  .catch((err) => {
    console.error('Failed to start the stage:', err);
    overlay.classList.add('failed');
    overlay.removeAttribute('aria-busy');
    overlay.setAttribute('role', 'alert');
    loadingText.textContent = `The stage could not be loaded. ${err instanceof Error ? err.message : String(err)}`;
  });
