import '../style.css';
import './studio.css';
import { LiveLink, type LinkStatus, type LiveState } from '../live/link';
import type { FaceDrive } from '../rig/faceDrive';
import { Live2DStage } from '../stage';
import { FaceTracker, type RawFace } from '../tracking/faceTracker';
import {
  DEFAULT_TRACKING,
  FaceSolver,
  poseFromLandmarks,
  poseFromMatrix,
  type SolverReadout,
  type TrackingSettings,
} from '../tracking/faceSolver';
import {
  loadSettings,
  parseBackdrop,
  saveSettings,
  toBackdrop,
  type BackdropSetting,
  type StudioSettings,
} from './settings';

/** Set by the Electron preload; absent in a plain browser. */
interface AnimifyBridge {
  isElectron: true;
  /** ws:// address of the app's relay. */
  relayUrl: string;
  /** http:// address OBS should load. */
  outputUrl: string;
  openOutputWindow(opts: { backdrop: BackdropSetting; alwaysOnTop: boolean }): void;
}

declare global {
  interface Window {
    animify?: AnimifyBridge;
  }
}

/**
 * Faces go to output views as each camera frame is tracked; this only stops a
 * camera faster than 120 fps from flooding the relay. A 60 Hz gate here would
 * drop frames of a 60 fps camera whenever their spacing jitters under 16.7 ms.
 */
const FACE_SEND_INTERVAL_MS = 1000 / 120;

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`vtuber.html is missing #${id}`);
  return el as T;
}

const params = new URLSearchParams(window.location.search);
const bridge = window.animify;
const isOutput = params.get('view') === 'output';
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

async function startStage(character: string, onProgress?: (loaded: number, total: number) => void) {
  const stage = new Live2DStage(byId<HTMLCanvasElement>('stage-canvas'));
  await stage.init(character, params.get('scene') ?? 'sakura_street', onProgress);
  stage.setPointerEnabled(false);
  stage.setPreset('bust', true);
  document.title = isOutput ? `${stage.characterName} · Animify Output` : `${stage.characterName} · Animify Studio`;
  return stage;
}

// ---------------------------------------------------------------------------
// Output view: mirrors whatever the studio sends.
// ---------------------------------------------------------------------------

async function runOutput(): Promise<void> {
  const character = params.get('character') ?? 'koharu';
  const forcedBg = parseBackdrop(params.get('bg'));
  const stage = await startStage(character);
  stage.setBackdrop(toBackdrop(forcedBg ?? 'transparent'));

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
}

// ---------------------------------------------------------------------------
// Studio
// ---------------------------------------------------------------------------

async function runStudio(): Promise<void> {
  const settings: StudioSettings = loadSettings();
  const bgParam = parseBackdrop(params.get('bg'));
  if (bgParam) settings.backdrop = bgParam;
  const character = params.get('character') ?? 'koharu';

  const overlay = byId('loading-overlay');
  const stage = await startStage(character, (loaded, total) => {
    byId('loading-text').textContent = `Loading layer ${loaded} of ${total}`;
    byId('loading-bar').style.width = `${(loaded / total) * 100}%`;
  });
  overlay.classList.add('done');
  overlay.removeAttribute('aria-busy');
  byId('character-name').textContent = stage.characterName;

  const persist = () => saveSettings(settings);
  let expression = stage.expressions[0]?.name ?? 'neutral';
  // Talking is part of the performance, like the expression, so it is not saved.
  let talking = false;

  // --- Live link ---------------------------------------------------------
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
  const linkStatus = byId('link-status');
  const describeLink: Record<LinkStatus, string> = {
    connected: 'Live link ready. Browser Sources update as you move.',
    connecting: 'Connecting the live link…',
    'local-only': 'No live link here: run the desktop app (npm run app) or the dev server (npm run dev) for OBS.',
  };
  link.onStatus = (s) => (linkStatus.textContent = describeLink[s]);

  // --- Expressions -------------------------------------------------------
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
  const setExpression = (name: string) => {
    expression = name;
    stage.setExpression(name);
    exprBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.expr === name)));
    sendState();
  };
  setExpression(expression);

  // --- Talking -----------------------------------------------------------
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

  // --- Background and framing -------------------------------------------
  const bgBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-bg]'));
  const bgColor = byId<HTMLInputElement>('bg-color');
  const customChip = bgColor.parentElement as HTMLElement;
  const setBackdrop = (bg: BackdropSetting) => {
    settings.backdrop = bg;
    stage.setBackdrop(toBackdrop(bg));
    bgBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bg === bg)));
    const custom = bg.startsWith('#');
    customChip.setAttribute('aria-pressed', String(custom));
    if (custom) {
      bgColor.value = bg;
      customChip.style.setProperty('--sw', bg);
    }
    persist();
    sendState();
  };
  bgBtns.forEach((b) => b.addEventListener('click', () => setBackdrop(b.dataset.bg as BackdropSetting)));
  bgColor.addEventListener('input', () => setBackdrop(bgColor.value as BackdropSetting));
  setBackdrop(settings.backdrop);

  const zoom = byId<HTMLInputElement>('rng-zoom');
  const offset = byId<HTMLInputElement>('rng-offset');
  const applyFraming = () => {
    settings.zoom = Number(zoom.value);
    settings.offsetY = Number(offset.value);
    stage.setBustFraming({ zoom: settings.zoom, offsetY: settings.offsetY });
    persist();
    sendState();
  };
  zoom.value = String(settings.zoom);
  offset.value = String(settings.offsetY);
  zoom.addEventListener('input', applyFraming);
  offset.addEventListener('input', applyFraming);
  applyFraming();

  // --- Tracking ------------------------------------------------------------
  const solver = new FaceSolver();
  solver.settings = settings.tracking;
  solver.setCalibration(settings.calibration, settings.calibrated);

  const camBox = byId('cam-video').parentElement as HTMLElement;
  const tracker = new FaceTracker(byId<HTMLVideoElement>('cam-video'));
  // ?debug=1 exposes the tracking pipeline to the console and to automated checks.
  if (params.get('debug') === '1') {
    Object.assign(window, { animifyDebug: { tracker, solver, stage, poseFromMatrix, poseFromLandmarks } });
  }
  const camSelect = byId<HTMLSelectElement>('cam-select');
  const camBtn = byId<HTMLButtonElement>('btn-camera');
  const camStatus = byId('cam-status');
  const calibrateBtn = byId<HTMLButtonElement>('btn-calibrate');
  const badge = byId('face-badge');
  const overlayCanvas = byId<HTMLCanvasElement>('cam-overlay');
  const mirror = byId<HTMLInputElement>('chk-mirror');

  const setStatus = (text: string, isError = false) => {
    camStatus.textContent = text;
    camStatus.classList.toggle('error', isError);
  };
  const setBadge = (stateName: 'off' | 'searching' | 'live', text: string) => {
    badge.dataset.state = stateName;
    badge.textContent = text;
  };

  const refreshCameras = async () => {
    const cams = await FaceTracker.listCameras();
    camSelect.replaceChildren(
      ...cams.map((c) => {
        const o = document.createElement('option');
        o.value = c.deviceId;
        o.textContent = c.label;
        return o;
      })
    );
    if (cams.some((c) => c.deviceId === settings.cameraId)) camSelect.value = settings.cameraId;
    camSelect.disabled = cams.length === 0;
  };
  await refreshCameras().catch(() => {});

  let lastFaceSend = 0;
  let sentNull = false;
  let lastReadout: SolverReadout | null = null;
  let lastRaw: RawFace | null = null;
  tracker.onFrame = (raw, t) => {
    lastRaw = raw;
    lastReadout = solver.update(raw, t);
    const drive: FaceDrive | null = lastReadout.drive.weight > 0 ? lastReadout.drive : null;
    stage.setFaceDrive(drive);
    // While nobody is in view, say so once rather than every frame.
    if (!drive && sentNull) return;
    if (t - lastFaceSend >= FACE_SEND_INTERVAL_MS || !drive) {
      lastFaceSend = t;
      sentNull = !drive;
      link.send({ type: 'face', face: drive });
    }
  };

  const startCamera = async () => {
    camBtn.disabled = true;
    setStatus('Starting the camera and loading the face model…');
    setBadge('searching', 'Starting…');
    try {
      await tracker.start(camSelect.value || undefined);
      // Labels appear only after permission, so list again.
      await refreshCameras();
      const id = tracker.video.srcObject instanceof MediaStream
        ? tracker.video.srcObject.getVideoTracks()[0]?.getSettings().deviceId
        : undefined;
      if (id) {
        settings.cameraId = id;
        camSelect.value = id;
        persist();
      }
      camBox.classList.add('live');
      camBtn.textContent = 'Stop camera';
      calibrateBtn.disabled = false;
      setStatus('');
    } catch (err) {
      console.error(err);
      setStatus(err instanceof Error ? err.message : String(err), true);
      setBadge('off', 'Camera off');
    } finally {
      camBtn.disabled = false;
    }
  };
  const stopCamera = () => {
    tracker.stop();
    camBox.classList.remove('live');
    camBtn.textContent = 'Start camera';
    calibrateBtn.disabled = true;
    stage.setFaceDrive(null);
    link.send({ type: 'face', face: null });
    lastReadout = null;
    lastRaw = null;
    sentNull = true;
    setBadge('off', 'Camera off');
    setStatus('');
  };
  camBtn.addEventListener('click', () => (tracker.isRunning ? stopCamera() : startCamera()));
  camSelect.addEventListener('change', () => {
    settings.cameraId = camSelect.value;
    persist();
    if (tracker.isRunning) void startCamera();
  });

  const calibrate = () => {
    if (!tracker.isRunning) return;
    if (solver.calibrate()) {
      saveCalibration();
      setStatus('Calibrated. This is now her resting face.');
    } else {
      setStatus('No face in view to calibrate from.', true);
    }
  };
  calibrateBtn.addEventListener('click', calibrate);

  // The learned resting face is saved every few seconds, so the next session starts from it.
  const saveCalibration = () => {
    if (!solver.hasCalibration) return;
    settings.calibration = { ...solver.calibration };
    settings.calibrated = true;
    persist();
  };
  window.setInterval(() => tracker.isRunning && saveCalibration(), 5000);
  window.addEventListener('beforeunload', saveCalibration);

  const auto = byId<HTMLInputElement>('chk-auto');
  auto.checked = settings.tracking.autoCalibrate;
  auto.addEventListener('change', () => {
    settings.tracking.autoCalibrate = auto.checked;
    persist();
  });

  const applyMirror = () => {
    settings.tracking.mirror = mirror.checked;
    camBox.classList.toggle('mirrored', mirror.checked);
    persist();
  };
  mirror.checked = settings.tracking.mirror;
  mirror.addEventListener('change', applyMirror);
  applyMirror();

  // --- Tuning ---------------------------------------------------------------
  const tuning: Array<[string, keyof TrackingSettings]> = [
    ['rng-smoothing', 'smoothing'],
    ['rng-yaw', 'yawRange'],
    ['rng-pitch', 'pitchRange'],
    ['rng-roll', 'rollGain'],
    ['rng-eye', 'eyeCloseAt'],
    ['rng-mouth', 'mouthGain'],
    ['rng-gaze', 'gazeGain'],
  ];
  const syncTuning = () => {
    for (const [id, key] of tuning) byId<HTMLInputElement>(id).value = String(settings.tracking[key]);
  };
  for (const [id, key] of tuning) {
    byId<HTMLInputElement>(id).addEventListener('input', (e) => {
      (settings.tracking[key] as number) = Number((e.target as HTMLInputElement).value);
      persist();
    });
  }
  byId('btn-reset-tuning').addEventListener('click', () => {
    Object.assign(settings.tracking, {
      ...DEFAULT_TRACKING,
      mirror: settings.tracking.mirror,
      autoCalibrate: settings.tracking.autoCalibrate,
    });
    syncTuning();
    persist();
  });
  syncTuning();

  // --- OBS --------------------------------------------------------------------
  const obsUrl = byId<HTMLInputElement>('obs-url');
  obsUrl.value = outputUrl();
  byId('btn-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(obsUrl.value);
      linkStatus.textContent = 'Address copied.';
    } catch {
      obsUrl.select();
    }
  });
  const onTop = byId<HTMLInputElement>('chk-ontop');
  byId('btn-output').addEventListener('click', () =>
    bridge?.openOutputWindow({ backdrop: settings.backdrop, alwaysOnTop: onTop.checked })
  );

  // --- Keys --------------------------------------------------------------------
  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    const target = e.target as HTMLElement;
    if (target.closest('input, select, textarea')) return;
    const n = Number(e.key);
    if (Number.isInteger(n) && n >= 1 && n <= exprBtns.length && n <= 9) setExpression(exprBtns[n - 1].dataset.expr!);
    else if (e.key.toLowerCase() === 'c') calibrate();
    else if (e.key.toLowerCase() === 't') setTalking(!talking);
  });

  // --- Meters and camera overlay, once per display frame ----------------------
  const meters = buildMeters(byId('meters'));
  const ctx = overlayCanvas.getContext('2d');
  const drawUi = () => {
    requestAnimationFrame(drawUi);
    if (!tracker.isRunning) {
      meters.update(null);
      return;
    }
    const r = lastReadout;
    if (r?.found && r.learning) setBadge('searching', 'Learning your resting face…');
    else if (r?.found) setBadge('live', `Tracking · ${Math.round(tracker.stats.fps)} fps`);
    else setBadge('searching', 'Looking for your face…');
    meters.update(r);
    if (ctx) drawLandmarks(ctx, overlayCanvas, tracker.video, lastRaw);
  };
  requestAnimationFrame(drawUi);

  if (settings.cameraId || params.get('autostart') === '1') {
    // Start straight away when the camera was used before; the browser remembers the permission.
    void startCamera();
  }
}

interface MeterRow {
  label: string;
  signed: boolean;
  read: (r: SolverReadout) => number;
}

const METER_ROWS: MeterRow[] = [
  { label: 'Turn', signed: true, read: (r) => r.drive.yaw },
  { label: 'Nod', signed: true, read: (r) => r.drive.pitch },
  { label: 'Tilt', signed: true, read: (r) => r.drive.roll / 0.32 },
  { label: 'Eyes', signed: false, read: (r) => r.drive.eyeOpen / 1.15 },
  { label: 'Mouth', signed: false, read: (r) => r.drive.mouthOpen },
  { label: 'Smile', signed: false, read: (r) => r.drive.smile },
  { label: 'Brows', signed: true, read: (r) => r.drive.browRaise },
  { label: 'Look', signed: true, read: (r) => r.drive.gazeX },
];

function buildMeters(host: HTMLElement) {
  const bars = METER_ROWS.map((row) => {
    const dt = document.createElement('dt');
    dt.textContent = row.label;
    const dd = document.createElement('dd');
    dd.classList.toggle('signed', row.signed);
    const bar = document.createElement('span');
    dd.appendChild(bar);
    host.append(dt, dd);
    return bar;
  });
  return {
    update(r: SolverReadout | null) {
      METER_ROWS.forEach((row, i) => {
        const v = r ? Math.max(-1, Math.min(1, row.read(r))) : 0;
        const bar = bars[i];
        if (row.signed) {
          bar.style.left = `${50 + Math.min(0, v) * 50}%`;
          bar.style.width = `${Math.abs(v) * 50}%`;
        } else {
          bar.style.left = '0';
          bar.style.width = `${Math.max(0, v) * 100}%`;
        }
      });
    },
  };
}

/** Dots on the camera preview where the face mesh landed. */
function drawLandmarks(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  raw: RawFace | null
): void {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  if (!raw) return;
  ctx.fillStyle = 'rgba(255, 214, 120, 0.85)';
  const size = Math.max(1.5, w / 400);
  for (let i = 0; i < raw.landmarks.length; i += 2) {
    const p = raw.landmarks[i];
    ctx.fillRect(p.x * w - size / 2, p.y * h - size / 2, size, size);
  }
}

const run = isOutput ? runOutput : runStudio;
run().catch((err) => {
  console.error('The studio could not start:', err);
  const overlay = document.getElementById('loading-overlay');
  const text = document.getElementById('loading-text');
  if (overlay && text) {
    overlay.style.display = 'flex';
    overlay.classList.remove('done');
    overlay.classList.add('failed');
    overlay.setAttribute('role', 'alert');
    text.textContent = `The studio could not start. ${err instanceof Error ? err.message : String(err)}`;
  }
});
