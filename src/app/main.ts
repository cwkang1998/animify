import './app.css';
import { LiveLink, type LiveState } from '../live/link';
import { Live2DStage } from '../stage';
import { poseFromLandmarks, poseFromMatrix } from '../tracking/faceSolver';
import { loadSettings, parseBackdrop, saveSettings, toBackdrop } from './settings';
import { setupRigPanel } from './rigPanel';
import { byId, MODES, parseMode, type Mode, type ModeEntry } from './shell';
import { parseStageView, setupStagePanel } from './stagePanel';
import { setupStudio } from './studio';

const params = new URLSearchParams(window.location.search);
const bridge = window.animify;
const isOutput = params.get('view') === 'output';
const character = params.get('character') ?? 'koharu';
if (bridge) document.body.classList.add('is-electron');
if (isOutput) {
  document.body.classList.add('output');
  document.documentElement.classList.add('output-root');
}

/** The relay: the Electron app's, else the dev server's /live, unless ?relay= says otherwise. */
function relayUrl(): string | null {
  if (params.get('relay') === 'off') return null;
  if (params.get('relay')) return params.get('relay');
  if (bridge) return bridge.relayUrl;
  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return null;
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/live`;
}

function outputUrl(): string {
  if (bridge) return bridge.outputUrl;
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('view', 'output');
  url.searchParams.set('bg', 'transparent');
  return url.href;
}

async function startStage(onProgress?: (loaded: number, total: number) => void) {
  const stage = new Live2DStage(byId<HTMLCanvasElement>('stage-canvas'));
  await stage.init(character, params.get('scene') ?? 'sakura_street', onProgress);
  return stage;
}

// ---------------------------------------------------------------------------
// Output view (?view=output): the bare bust shot, mirroring whatever the app sends.
// ---------------------------------------------------------------------------

async function runOutput(): Promise<void> {
  const forcedBg = parseBackdrop(params.get('bg'));
  const stage = await startStage();
  stage.setPointerEnabled(false);
  stage.setPreset('bust', true);
  stage.setBackdrop(toBackdrop(forcedBg ?? 'transparent'));
  document.title = `${stage.characterName} · Animify Output`;

  const link = new LiveLink(relayUrl());
  const applyState = (state: LiveState) => {
    if (state.character !== character) {
      // A different character needs a fresh stage.
      const url = new URL(window.location.href);
      url.searchParams.set('character', state.character);
      window.location.replace(url.href);
      return;
    }
    stage.setExpression(state.expression);
    stage.setTalking(state.talking);
    if (!forcedBg) stage.setBackdrop(toBackdrop(state.backdrop));
    stage.setBustFraming({ zoom: state.zoom, offsetY: state.offsetY });
  };
  link.onMessage = (msg) => {
    if (msg.type === 'face') stage.setFaceDrive(msg.face);
    else if (msg.type === 'state') applyState(msg.state);
  };
  link.onConnected = () => link.send({ type: 'hello' });
  link.send({ type: 'hello' });

  if (bridge) window.addEventListener('keydown', (e) => e.key === 'Escape' && window.close());
  if (params.get('debug') === '1') Object.assign(window, { animifyDebug: { stage } });
}

// ---------------------------------------------------------------------------
// The app: the canvas, and a side panel with one tab per mode.
// ---------------------------------------------------------------------------

interface KeyBinding {
  /** Only in this mode; every mode when absent. */
  mode?: Mode;
  down(): void;
  up?(): void;
}

async function runApp(): Promise<void> {
  if (params.get('hideui') === '1') document.body.classList.add('panel-hidden');
  const settings = loadSettings();
  const bgParam = parseBackdrop(params.get('bg'));
  if (bgParam) settings.backdrop = bgParam;
  const persist = () => saveSettings(settings);

  const overlay = byId('loading-overlay');
  const stage = await startStage((loaded, total) => {
    byId('loading-text').textContent = `Loading layer ${loaded} of ${total}`;
    byId('loading-bar').style.width = `${(loaded / total) * 100}%`;
  });
  overlay.classList.add('done');
  overlay.removeAttribute('aria-busy');
  byId('character-name').textContent = stage.characterName;
  document.title = `${stage.characterName} · Animify`;

  let expression = stage.expressions[0]?.name ?? 'neutral';
  // Talking is part of the performance, like the expression, so it is not saved.
  let talking = false;

  // --- Live link: output views follow the app in every mode -------------------
  const link = new LiveLink(relayUrl());
  const state = (): LiveState => ({
    character,
    expression,
    backdrop: settings.backdrop,
    zoom: settings.zoom,
    offsetY: settings.offsetY,
    talking,
  });
  const sendState = () => link.send({ type: 'state', state: state() });
  link.onMessage = (msg) => {
    if (msg.type === 'hello') sendState();
  };
  link.onConnected = sendState;

  // --- Performance: expressions and talking, shared by every mode ---------------
  const exprRow = byId('expr-row');
  const exprBtns = stage.expressions.map(({ name, label }, i) => {
    const btn = document.createElement('button');
    btn.className = 'chip';
    btn.dataset.expr = name;
    btn.textContent = label;
    btn.title = i < 9 ? `Key ${i + 1}` : '';
    btn.addEventListener('click', () => setExpression(name));
    exprRow.appendChild(btn);
    return btn;
  });
  const setExpression = (name: string, instant = false) => {
    expression = name;
    stage.setExpression(name, instant);
    exprBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.expr === name)));
    sendState();
  };
  const exprParam = params.get('expr');
  setExpression(stage.expressions.some((e) => e.name === exprParam) ? exprParam! : expression, true);

  // For streaming without a camera or with the mouth out of view; a tracked mouth wins by its weight.
  const talkBtn = byId<HTMLButtonElement>('btn-talk');
  byId('talk-block').hidden = !stage.canTalk;
  const setTalking = (on: boolean) => {
    if (!stage.canTalk) return;
    talking = on;
    stage.setTalking(on);
    talkBtn.setAttribute('aria-pressed', String(on));
    sendState();
  };
  talkBtn.addEventListener('click', () => setTalking(!talking));
  if (params.get('talk') === '1') setTalking(true);

  // --- Modes -------------------------------------------------------------------
  const studio = setupStudio({ stage, settings, persist, link, sendState, params, outputUrl: outputUrl() });
  const stagePanel = setupStagePanel(stage, params);
  const rigPanel = setupRigPanel(stage, character);
  const modes: Record<Mode, ModeEntry> = {
    studio: studio.entry,
    stage: stagePanel.entry,
    rig: rigPanel.entry,
  };

  let mode: Mode | null = null;
  const tabs = MODES.map((m) => {
    const tab = document.createElement('button');
    tab.className = 'tab';
    tab.id = `tab-${m}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', modes[m].panel.id);
    tab.textContent = modes[m].label;
    tab.addEventListener('click', () => setMode(m));
    modes[m].panel.setAttribute('role', 'tabpanel');
    modes[m].panel.setAttribute('aria-labelledby', tab.id);
    return tab;
  });
  byId('mode-tabs').append(...tabs);
  const setMode = (next: Mode, instant = false) => {
    if (next === mode) return;
    if (mode) modes[mode].exit();
    mode = next;
    MODES.forEach((m, i) => {
      modes[m].panel.hidden = m !== next;
      tabs[i].setAttribute('aria-selected', String(m === next));
    });
    document.body.dataset.mode = next;
    modes[next].enter(instant);
    settings.mode = next;
    persist();
  };
  // A stage view in the address (screenshots) means Stage unless ?mode= says otherwise.
  const forced = parseMode(params.get('mode')) ?? (parseStageView(params.get('preset')) ? 'stage' : null);
  setMode(forced ?? settings.mode, true);

  // --- Keys: one table for every mode ---------------------------------------------
  const walkKey = (key: string, direction: number): KeyBinding => ({
    mode: 'stage',
    down: () => stagePanel.holdWalk(`key:${key}`, direction),
    up: () => stagePanel.releaseWalk(`key:${key}`),
  });
  const keys: Record<string, KeyBinding> = {
    v: { mode: 'stage', down: stagePanel.cycleView },
    a: walkKey('a', -1),
    arrowleft: walkKey('arrowleft', -1),
    d: walkKey('d', 1),
    arrowright: walkKey('arrowright', 1),
    w: { down: stagePanel.toggleWire },
    g: { down: stagePanel.gust },
    t: { down: () => setTalking(!talking) },
    c: { down: studio.calibrate },
    b: { mode: 'rig', down: rigPanel.toggleBones },
    escape: { mode: 'rig', down: rigPanel.escape },
  };
  exprBtns.slice(0, 9).forEach((btn, i) => (keys[String(i + 1)] = { down: () => setExpression(btn.dataset.expr!) }));

  window.addEventListener('keydown', (e) => {
    // Undo works with a slider focused too; only text fields keep Ctrl/Cmd+Z for themselves.
    if (mode === 'rig' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
      if (e.target instanceof Element && e.target.closest('input:not([type=range]):not([type=checkbox]), select, textarea')) return;
      e.preventDefault();
      rigPanel.undo();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (e.target instanceof Element && e.target.closest('input, select, textarea')) return;
    const binding = keys[e.key.toLowerCase()];
    if (binding && (!binding.mode || binding.mode === mode)) binding.down();
  });
  // Releases go through whatever the focus or mode, so a held walk never sticks.
  window.addEventListener('keyup', (e) => keys[e.key.toLowerCase()]?.up?.());

  // ?debug=1 exposes the tracking pipeline and the app to the console and to automated checks.
  if (params.get('debug') === '1') {
    Object.assign(window, {
      animifyDebug: {
        tracker: studio.tracker,
        solver: studio.solver,
        stage,
        poseFromMatrix,
        poseFromLandmarks,
        app: { setMode, get mode() { return mode; } },
        rig: rigPanel.debug,
      },
    });
  }
}

(isOutput ? runOutput : runApp)().catch((err) => {
  console.error('Animify could not start:', err);
  const overlay = document.getElementById('loading-overlay');
  const text = document.getElementById('loading-text');
  if (overlay && text) {
    overlay.style.display = 'flex';
    overlay.classList.remove('done');
    overlay.classList.add('failed');
    overlay.setAttribute('role', 'alert');
    overlay.removeAttribute('aria-busy');
    text.textContent = `Animify could not start. ${err instanceof Error ? err.message : String(err)}`;
  }
});
