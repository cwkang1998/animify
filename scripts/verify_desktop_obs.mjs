#!/usr/bin/env node
/**
 * End-to-end check of the desktop app with OBS on this Mac: builds the app,
 * launches it (Electron, attached over the DevTools protocol), checks the studio,
 * the local server and the /live relay, then drives a real OBS: a Browser Source
 * on the app's output address, captured through obs-websocket while this script
 * plays the studio's face over the relay.
 *
 *     node scripts/verify_desktop_obs.mjs [--no-build] [--show] [--keep]
 *
 *   --no-build  test the current dist/ as is
 *   --show      show the app's windows even when macOS has not decided on camera
 *               access yet (macOS then asks for the camera while the run goes on)
 *   --keep      leave qa_output/obs/electron-profile behind for inspection
 *
 * Needs OBS in /Applications (brew install --cask obs), not running, and ports
 * 7420 (app), 4455 (obs-websocket) and 9333 (DevTools) free. OBS's configuration
 * folder is moved aside for the run and put back afterwards; the run uses a fresh
 * one with obs-websocket enabled on port 4455, the first-run wizard off, and a scene
 * collection with an idle browser source so OBS starts its browser engine at launch.
 * Screenshots, logs and report.json go to qa_output/obs/. Prints one line per
 * check and exits 1 if any fails.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import electronPath from 'electron';
import WebSocket from 'ws';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = path.join(ROOT, 'qa_output', 'obs');
const APP_PORT = 7420;
const CDP_PORT = 9333;
const OBS_WS_PORT = 4455;
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const RELAY = `ws://127.0.0.1:${APP_PORT}/live`;
const outputUrl = (bg) => `${ORIGIN}/vtuber.html?view=output&bg=${bg}`;

const OBS_APP = '/Applications/OBS.app';
const OBS_BIN = path.join(OBS_APP, 'Contents/MacOS/OBS');
const OBS_CONFIG = path.join(os.homedir(), 'Library/Application Support/obs-studio');
const OBS_BACKUP = `${OBS_CONFIG}.animify-backup`;
/** Marks a configuration folder this script wrote, so only that one is ever deleted. */
const MARKER = '.animify-harness';
/** Files OBS may create outside its folder; removed afterwards if this run created them. */
const OBS_PREFS_DOMAIN = 'com.obsproject.obs-studio';
const OBS_SIDE_FILES = [
  path.join(os.homedir(), 'Library/Preferences/com.obsproject.obs-studio.plist'),
  path.join(os.homedir(), 'Library/Saved Application State/com.obsproject.obs-studio.savedState'),
];
const SCENE = 'Animify OBS Check';
const INPUT = 'Animify Output';
const CEF_WARMUP = 'Animify harness: browser engine warm-up';
/** obs-websocket listens on every interface (it has no bind setting), so each run gets its own password. */
const OBS_WS_PASSWORD = randomBytes(18).toString('base64url');
const SIZE = 1080;

const CHROMA_GREEN = [0x00, 0xb1, 0x40];
const NEUTRAL_FACE = { weight: 1, yaw: 0, pitch: 0, roll: 0, eyeOpen: 1, mouthOpen: 0, smile: 0, browRaise: 0, gazeX: 0, gazeY: 0 };
const TURNED_FACE = { weight: 1, yaw: 0.9, pitch: 0, roll: 0.2, eyeOpen: 1, mouthOpen: 1, smile: 0, browRaise: 0, gazeX: 0.5, gazeY: 0 };

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const results = [];

class Abort extends Error {}

function check(name, ok, evidence) {
  results.push({ name, ok: Boolean(ok), evidence });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${evidence}`);
  return Boolean(ok);
}

/** A check the rest of the run depends on: stops the run (after cleanup) when it fails. */
function require_(name, ok, evidence) {
  if (!check(name, ok, evidence)) throw new Abort(name);
}

function info(text) {
  console.log(`INFO  ${text}`);
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, { timeout = 30000, interval = 500 } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`Timed out after ${timeout / 1000}s waiting for ${what}${last ? ` (${last.message})` : ''}`);
    await sleep(interval);
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms))),
  ]);
}

// ---------------------------------------------------------------------------
// Processes, ports, HTTP
// ---------------------------------------------------------------------------

function portIsFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

function portIsOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.once('connect', () => (sock.destroy(), resolve(true)));
    sock.once('error', () => resolve(false));
  });
}

function launch(cmd, args, { env = process.env, log, cwd = ROOT } = {}) {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const sink = createWriteStream(log);
  child.stdout.pipe(sink, { end: false });
  child.stderr.pipe(sink, { end: false });
  child.exited = new Promise((resolve) =>
    child.once('exit', (code, signal) => {
      sink.end();
      resolve({ code, signal });
    })
  );
  return child;
}

/** SIGTERM, then SIGKILL if the process is still there after `graceMs`. Resolves to how it ended. */
async function stop(child, graceMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return { already: true };
  child.kill('SIGTERM');
  const ended = await Promise.race([child.exited, sleep(graceMs).then(() => null)]);
  if (ended) return { ...ended, forced: false };
  child.kill('SIGKILL');
  return { ...(await child.exited), forced: true };
}

async function httpGet(url) {
  const res = await fetch(url, { cache: 'no-store' });
  return { status: res.status, type: res.headers.get('content-type') ?? '', body: Buffer.from(await res.arrayBuffer()) };
}

/** Opens a WebSocket; resolves { ws } when it opens or { status, error } when refused. */
function openSocket(url, options = {}, protocols = undefined) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, protocols, { perMessageDeflate: false, ...options });
    ws.once('open', () => resolve({ ws }));
    ws.once('error', (err) => {
      const status = /Unexpected server response: (\d+)/.exec(err.message)?.[1];
      resolve({ status: status ? Number(status) : null, error: err.message });
    });
  });
}

// ---------------------------------------------------------------------------
// PNG decoding and pixel measurements
// ---------------------------------------------------------------------------

/** 8-bit, non-interlaced PNGs (what Chromium and OBS write) to RGBA. */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (depth !== 8 || interlace !== 0 || !channels) {
    throw new Error(`unsupported PNG (bit depth ${depth}, colour type ${colorType}, interlace ${interlace})`);
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = raw[p++];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const i = x * channels;
      if (colorType === 6) rgba.set(cur.subarray(i, i + 4), o);
      else if (colorType === 2) {
        rgba.set(cur.subarray(i, i + 3), o);
        rgba[o + 3] = 255;
      } else if (colorType === 3) {
        const k = cur[i];
        rgba.set(palette.subarray(k * 3, k * 3 + 3), o);
        rgba[o + 3] = trns && k < trns.length ? trns[k] : 255;
      } else {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[i];
        rgba[o + 3] = colorType === 4 ? cur[i + 1] : 255;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: rgba };
}

const quantize = (d, o) => ((d[o] >> 3) << 10) | ((d[o + 1] >> 3) << 5) | (d[o + 2] >> 3);

/** Opaque pixels (alpha >= 200): share of the image and distinct colours among them. */
function opaqueStats(img) {
  const { data } = img;
  let count = 0;
  const colors = new Set();
  for (let o = 0; o < data.length; o += 4) {
    if (data[o + 3] < 200) continue;
    count++;
    colors.add(quantize(data, o));
  }
  return { frac: count / (img.width * img.height), colors: colors.size };
}

/** The four corner patches: alpha range and average colour of each. */
function corners(img, n = 16) {
  const { width, height, data } = img;
  return [
    [0, 0],
    [width - n, 0],
    [0, height - n],
    [width - n, height - n],
  ].map(([x0, y0]) => {
    let minA = 255;
    let maxA = 0;
    let maxDev = 0;
    const sum = [0, 0, 0, 0];
    const pixels = [];
    for (let y = y0; y < y0 + n; y++) {
      for (let x = x0; x < x0 + n; x++) {
        const o = (y * width + x) * 4;
        minA = Math.min(minA, data[o + 3]);
        maxA = Math.max(maxA, data[o + 3]);
        for (let c = 0; c < 4; c++) sum[c] += data[o + c];
        pixels.push(o);
      }
    }
    const avg = sum.map((s) => Math.round(s / (n * n)));
    for (const o of pixels) {
      for (let c = 0; c < 3; c++) maxDev = Math.max(maxDev, Math.abs(data[o + c] - CHROMA_GREEN[c]));
    }
    return { minA, maxA, avg, maxGreenDev: maxDev };
  });
}

/** Share of pixels in `rect` farther than `tol` (max channel difference) from `rgb`. */
function offColor(img, rgb, tol, rect = { x: 0, y: 0, w: img.width, h: img.height }) {
  const { width, data } = img;
  let off = 0;
  const colors = new Set();
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) {
      const o = (y * width + x) * 4;
      colors.add(quantize(data, o));
      const d = Math.max(Math.abs(data[o] - rgb[0]), Math.abs(data[o + 1] - rgb[1]), Math.abs(data[o + 2] - rgb[2]));
      if (d > tol) off++;
    }
  }
  return { frac: off / (rect.w * rect.h), colors: colors.size };
}

/** The most common colour in `rect` (5 bits per channel, returned as 8-bit). */
function dominant(img, rect) {
  const counts = new Map();
  const { width, data } = img;
  for (let y = rect.y; y < rect.y + rect.h; y += 2) {
    for (let x = rect.x; x < rect.x + rect.w; x += 2) {
      const q = quantize(data, (y * width + x) * 4);
      counts.set(q, (counts.get(q) ?? 0) + 1);
    }
  }
  const q = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  return [((q >> 10) & 31) * 8 + 4, ((q >> 5) & 31) * 8 + 4, (q & 31) * 8 + 4];
}

/** RGBA averaged over `f`x`f` blocks. */
function downsample(img, f) {
  const w = Math.floor(img.width / f);
  const h = Math.floor(img.height / f);
  const out = new Float32Array(w * h * 4);
  for (let y = 0; y < h * f; y++) {
    for (let x = 0; x < w * f; x++) {
      const i = (y * img.width + x) * 4;
      const o = (Math.floor(y / f) * w + Math.floor(x / f)) * 4;
      for (let c = 0; c < 4; c++) out[o + c] += img.data[i + c];
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= f * f;
  return { w, h, data: out };
}

/**
 * Share of the figure that changed between two captures, ignoring shifts of up to
 * 12 px: a block counts as changed only if nothing within 3 blocks (4 px each) of
 * it in the other capture matches it. The idle sway and breathing move the whole
 * figure a few pixels, which a plain pixel diff would count everywhere.
 */
function motion(imgA, imgB, f = 4, r = 3, thr = 40) {
  const a = downsample(imgA, f);
  const b = downsample(imgB, f);
  let changed = 0;
  let figure = 0;
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      const o = (y * a.w + x) * 4;
      if (a.data[o + 3] === 0 && b.data[o + 3] === 0) continue;
      figure++;
      let best = Infinity;
      for (let dy = -r; dy <= r && best > thr; dy++) {
        const yy = Math.min(a.h - 1, Math.max(0, y + dy));
        for (let dx = -r; dx <= r && best > thr; dx++) {
          const q = (yy * a.w + Math.min(a.w - 1, Math.max(0, x + dx))) * 4;
          let d = 0;
          for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(a.data[o + c] - b.data[q + c]));
          best = Math.min(best, d);
        }
      }
      if (best > thr) changed++;
    }
  }
  return figure ? changed / figure : 0;
}

const hex = (rgb) => `#${rgb.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;

function savePng(name, buf) {
  const file = path.join(OUT, name);
  writeFileSync(file, buf);
  return path.relative(ROOT, file);
}

// ---------------------------------------------------------------------------
// DevTools protocol (the Electron studio) and obs-websocket v5 clients
// ---------------------------------------------------------------------------

class Cdp {
  static async attach(wsUrl) {
    const { ws, error } = await openSocket(wsUrl, { maxPayload: 512 * 1024 * 1024 });
    if (!ws) throw new Error(`DevTools connection failed: ${error}`);
    return new Cdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }

  send(method, params = {}, timeout = 30000) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return withTimeout(new Promise((resolve, reject) => this.pending.set(id, { resolve, reject })), timeout, method);
  }

  on(method, fn) {
    this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn]);
  }

  async eval(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  close() {
    this.ws.close();
  }
}

class ObsSocket {
  static async connect(url, password) {
    const { ws, error } = await openSocket(url, { maxPayload: 512 * 1024 * 1024 }, 'obswebsocket.json');
    if (!ws) throw new Error(error);
    const obs = new ObsSocket(ws);
    const hello = await obs.next(0);
    const identify = { rpcVersion: 1, eventSubscriptions: 0 };
    if (hello.authentication) {
      const sha = (s) => createHash('sha256').update(s).digest('base64');
      identify.authentication = sha(sha(password + hello.authentication.salt) + hello.authentication.challenge);
    }
    ws.send(JSON.stringify({ op: 1, d: identify }));
    const identified = await obs.next(2);
    obs.hello = hello;
    obs.rpcVersion = identified.negotiatedRpcVersion;
    return obs;
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.waiters = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      const i = this.waiters.findIndex((w) => w.match(msg));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(msg.d);
    });
  }

  next(op, match = () => true, timeout = 15000) {
    return withTimeout(
      new Promise((resolve) => this.waiters.push({ match: (m) => m.op === op && match(m.d), resolve })),
      timeout,
      `obs-websocket op ${op}`
    );
  }

  async call(requestType, requestData = {}, timeout = 30000) {
    const requestId = String(this.nextId++);
    const reply = this.next(7, (d) => d.requestId === requestId, timeout);
    this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    const d = await reply;
    if (!d.requestStatus.result) {
      throw new Error(`${requestType} failed: ${d.requestStatus.code} ${d.requestStatus.comment ?? ''}`.trim());
    }
    return d.responseData ?? {};
  }

  close() {
    this.ws.close();
  }
}

/** A relay client that records what it hears and can play the studio's face at ~30 Hz. */
class RelayProbe {
  constructor(ws) {
    this.ws = ws;
    this.heard = [];
    this.face = null;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        this.heard.push({ at: Date.now(), msg: JSON.parse(data.toString()) });
      } catch {
        // not JSON
      }
    });
    this.timer = setInterval(() => {
      if (this.face && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'face', face: this.face }));
    }, 33);
  }

  heardSince(t, pred) {
    return this.heard.find((h) => h.at >= t && pred(h.msg))?.msg;
  }

  close() {
    clearInterval(this.timer);
    this.ws.close();
  }
}

// ---------------------------------------------------------------------------
// OBS configuration: moved aside, seeded, put back
// ---------------------------------------------------------------------------

function obsIsRunning() {
  return spawnSync('pgrep', ['-x', 'OBS']).status === 0;
}

/** Puts back what an interrupted earlier run left, then moves the user's config aside and seeds ours. */
function seedObsConfig() {
  const ours = () => existsSync(path.join(OBS_CONFIG, MARKER));
  if (existsSync(OBS_BACKUP)) {
    if (existsSync(OBS_CONFIG)) {
      if (!ours()) throw new Error(`Both ${OBS_CONFIG} and ${OBS_BACKUP} exist; sort them out by hand first.`);
      rmSync(OBS_CONFIG, { recursive: true, force: true });
    }
    renameSync(OBS_BACKUP, OBS_CONFIG);
    info(`restored the OBS config an interrupted run had moved aside`);
  } else if (ours()) {
    rmSync(OBS_CONFIG, { recursive: true, force: true });
  }
  const hadConfig = existsSync(OBS_CONFIG);
  if (hadConfig) renameSync(OBS_CONFIG, OBS_BACKUP);
  const sideFiles = OBS_SIDE_FILES.filter((f) => !existsSync(f));

  mkdirSync(path.join(OBS_CONFIG, 'plugin_config/obs-websocket'), { recursive: true });
  writeFileSync(path.join(OBS_CONFIG, MARKER), 'Written by scripts/verify_desktop_obs.mjs for one run; deleted when it ends.\n');
  // Skip the macOS permissions dialog (version 1 in OBS 33) and the updater.
  writeFileSync(path.join(OBS_CONFIG, 'global.ini'), '[General]\nMacOSPermissionsDialogLastShown=1\nEnableAutoUpdates=false\n');
  // OBS's FirstRun=true means "the first run already happened": no auto-configuration
  // wizard, and the default scene gets no microphone source (which would ask for the mic).
  writeFileSync(
    path.join(OBS_CONFIG, 'user.ini'),
    '[General]\nFirstRun=true\n\n[Basic]\nSceneCollection=Untitled\nSceneCollectionFile=Untitled.json\n'
  );
  // A scene collection holding one idle browser source, so OBS starts its browser
  // engine (CEF) on its main thread while loading, as it does for anyone who has a
  // Browser Source saved. On macOS, when the first browser source of a session is
  // created through obs-websocket instead, CEF starts on obs-websocket's thread and
  // no page ever loads until OBS restarts (OBS 33.0.3: no renderer process is spawned).
  mkdirSync(path.join(OBS_CONFIG, 'basic/scenes'), { recursive: true });
  writeFileSync(
    path.join(OBS_CONFIG, 'basic/scenes/Untitled.json'),
    `${JSON.stringify(
      {
        name: 'Untitled',
        current_scene: 'Scene',
        current_program_scene: 'Scene',
        scene_order: [{ name: 'Scene' }],
        sources: [
          {
            id: 'scene',
            versioned_id: 'scene',
            name: 'Scene',
            uuid: '3a1f4c2e-0d5b-4c1e-9a77-5e2b8f1d6c01',
            settings: {
              id_counter: 1,
              custom_size: false,
              items: [{ name: CEF_WARMUP, source_uuid: '3a1f4c2e-0d5b-4c1e-9a77-5e2b8f1d6c02', id: 1, visible: false }],
            },
          },
          {
            id: 'browser_source',
            versioned_id: 'browser_source',
            name: CEF_WARMUP,
            uuid: '3a1f4c2e-0d5b-4c1e-9a77-5e2b8f1d6c02',
            settings: { url: 'about:blank', width: 16, height: 16 },
          },
        ],
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    path.join(OBS_CONFIG, 'plugin_config/obs-websocket/config.json'),
    `${JSON.stringify(
      { alerts_enabled: false, auth_required: true, first_load: false, server_enabled: true, server_password: OBS_WS_PASSWORD, server_port: OBS_WS_PORT },
      null,
      2
    )}\n`
  );
  return { hadConfig, newSideFiles: sideFiles };
}

function newestObsLog() {
  const dir = path.join(OBS_CONFIG, 'logs');
  if (!existsSync(dir)) return null;
  const logs = readdirSync(dir)
    .filter((f) => f.endsWith('.txt'))
    .map((f) => path.join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return logs[0] ?? null;
}

function restoreObsConfig(seeded) {
  if (existsSync(path.join(OBS_CONFIG, MARKER))) rmSync(OBS_CONFIG, { recursive: true, force: true });
  if (seeded.hadConfig && existsSync(OBS_BACKUP)) renameSync(OBS_BACKUP, OBS_CONFIG);
  const removed = [];
  for (const f of seeded.newSideFiles) {
    if (!existsSync(f)) continue;
    if (f.endsWith('.plist')) spawnSync('defaults', ['delete', OBS_PREFS_DOMAIN]);
    rmSync(f, { recursive: true, force: true });
    removed.push(path.basename(f));
  }
  return removed;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

const opts = {
  build: !process.argv.includes('--no-build'),
  show: process.argv.includes('--show'),
  keep: process.argv.includes('--keep'),
};
const ctx = { electron: null, cdp: null, probe: null, obs: null, obsWs: null, sceneMade: false, seeded: null };

async function preflight() {
  const busy = [];
  for (const port of [APP_PORT, OBS_WS_PORT, CDP_PORT]) if (!(await portIsFree(port))) busy.push(port);
  require_('preflight: ports free', busy.length === 0, busy.length ? `in use: ${busy.join(', ')} (quit the running app or OBS)` : `${APP_PORT}, ${OBS_WS_PORT}, ${CDP_PORT}`);
  require_('preflight: OBS installed and not running', existsSync(OBS_BIN) && !obsIsRunning(), existsSync(OBS_BIN) ? (obsIsRunning() ? 'OBS is running; quit it first' : OBS_APP) : 'install it: brew install --cask obs');
  const plist = spawnSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.join(OBS_APP, 'Contents/Info.plist')], { encoding: 'utf8' });
  info(`OBS.app version ${plist.stdout.trim()}; Electron ${readJson('node_modules/electron/package.json').version}`);
}

function readJson(rel) {
  return JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
}

async function build() {
  const child = launch('npm', ['run', 'build'], { log: path.join(OUT, 'build.log') });
  const { code } = await child.exited;
  require_('build: npm run build', code === 0, code === 0 ? 'typecheck and vite build passed' : `exit ${code}, see qa_output/obs/build.log`);
}

/** macOS camera permission for apps started from this terminal, asked of Electron itself. */
function cameraStatus() {
  const dir = path.join(OUT, 'camera-probe');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{"name":"animify-camera-probe","main":"main.cjs"}\n');
  writeFileSync(
    path.join(dir, 'main.cjs'),
    "const { app, systemPreferences } = require('electron');\n" +
      "app.whenReady().then(() => { console.log('camera=' + systemPreferences.getMediaAccessStatus('camera')); app.quit(); });\n"
  );
  const res = spawnSync(electronPath, [dir, `--user-data-dir=${path.join(dir, 'profile')}`], { encoding: 'utf8', timeout: 60000 });
  rmSync(dir, { recursive: true, force: true });
  return /camera=(\S+)/.exec(res.stdout ?? '')?.[1] ?? 'unknown';
}

async function studioChecks() {
  const camera = cameraStatus();
  // The app asks for the camera before it starts its server when windows are shown,
  // and that prompt waits for a person. Without a decision yet, run it windowless.
  const hidden = camera === 'not-determined' && !opts.show;
  info(`macOS camera access for Electron: ${camera}; app windows ${hidden ? 'hidden (ANIMIFY_HIDDEN=1, so no camera prompt)' : 'shown'}`);

  const profile = path.join(OUT, 'electron-profile');
  rmSync(profile, { recursive: true, force: true });
  const env = { ...process.env };
  for (const k of ['ANIMIFY_DEV_URL', 'ANIMIFY_PORT', 'ANIMIFY_CHARACTER', 'ANIMIFY_HIDDEN']) delete env[k];
  if (hidden) env.ANIMIFY_HIDDEN = '1';
  // `npx electron .` without the npx wrapper, so the app's own process gets the signals.
  ctx.electron = launch(electronPath, ['.', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`], {
    env,
    log: path.join(OUT, 'electron.log'),
  });
  const started = Date.now();
  await waitFor('the app server on 7420', async () => {
    if (ctx.electron.exitCode !== null) throw new Error(`the app exited with ${ctx.electron.exitCode}`);
    return portIsOpen(APP_PORT);
  }, { timeout: hidden ? 30000 : 180000 }).catch((err) => {
    require_('app: server up on 127.0.0.1:7420', false, `${err.message}; see qa_output/obs/electron.log`);
  });
  check('app: server up on 127.0.0.1:7420', true, `listening ${((Date.now() - started) / 1000).toFixed(1)}s after launch`);

  const target = await waitFor('the studio page in DevTools', async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    return list.find((t) => t.type === 'page' && /\/vtuber\.html/.test(t.url) && !/view=output/.test(t.url));
  });
  ctx.cdp = await Cdp.attach(target.webSocketDebuggerUrl);
  const cdp = ctx.cdp;
  const errors = [];
  const netErrors = [];
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => errors.push(`uncaught: ${e.exception?.description ?? e.text}`));
  cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type === 'error' || type === 'assert') errors.push(`console.${type}: ${args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
  });
  cdp.on('Log.entryAdded', ({ entry }) => {
    if (entry.level !== 'error') return;
    // Missing fonts from the internet do not break the studio; failures from the app's own server do.
    if (entry.source === 'network' && entry.url && !entry.url.startsWith(ORIGIN)) netErrors.push(`${entry.text} ${entry.url}`);
    else errors.push(`${entry.source}: ${entry.text}${entry.url ? ` ${entry.url}` : ''}`);
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  // Load the studio again with the listeners in place, so errors from startup count too.
  const loaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
  await cdp.send('Page.reload', { ignoreCache: true });
  await withTimeout(loaded, 30000, 'studio load');
  await waitFor('the studio to finish loading the character', () => cdp.eval(`document.getElementById('loading-overlay')?.classList.contains('done')`), { timeout: 60000 });
  const linkText = await waitFor('the live link', async () => {
    const text = await cdp.eval(`document.getElementById('link-status')?.textContent ?? ''`);
    return /ready/i.test(text) ? text : null;
  }, { timeout: 15000 }).catch(() => cdp.eval(`document.getElementById('link-status')?.textContent ?? ''`));
  await sleep(2000);
  const page = await cdp.eval(`(() => {
    const r = (document.getElementById('monitor') ?? document.getElementById('stage-canvas')).getBoundingClientRect();
    return {
      title: document.title,
      character: document.getElementById('character-name')?.textContent ?? '',
      obsUrl: document.getElementById('obs-url')?.value ?? '',
      badge: document.getElementById('face-badge')?.textContent ?? '',
      electron: Boolean(window.animify?.isElectron),
      visibility: document.visibilityState,
      dpr: window.devicePixelRatio,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    };
  })()`);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const pngBuf = Buffer.from(shot.data, 'base64');
  const file = savePng('studio.png', pngBuf);
  const img = decodePng(pngBuf);
  const s = img.width / (await cdp.eval('window.innerWidth'));
  const rect = {
    x: Math.max(0, Math.round(page.rect.x * s)),
    y: Math.max(0, Math.round(page.rect.y * s)),
    w: Math.min(img.width, Math.round(page.rect.w * s)),
    h: Math.min(img.height, Math.round(page.rect.h * s)),
  };
  const bg = dominant(img, rect);
  const fig = offColor(img, bg, 40, rect);

  check('studio: loads in the desktop app', page.electron && page.character, `"${page.title}", character "${page.character}", Electron bridge ${page.electron ? 'present' : 'missing'}, page ${page.visibility}`);
  check('studio: no uncaught errors in the console', errors.length === 0, errors.length ? errors.join(' | ') : `none${netErrors.length ? ` (internet resources failed: ${netErrors.join(' | ')})` : ''}`);
  check('studio: character renders', fig.frac > 0.05 && fig.frac < 0.95 && fig.colors > 300, `${file}: ${pct(fig.frac)} of the stage differs from the backdrop ${hex(bg)}, ${fig.colors} distinct colours`);
  check('studio: live link to the relay', /ready/i.test(linkText), `"${linkText}"`);
  check('studio: shows the OBS address', page.obsUrl === outputUrl('transparent'), page.obsUrl);
}

async function serverChecks() {
  const page = await httpGet(outputUrl('transparent'));
  const html = page.body.toString('utf8');
  const script = /<script[^>]+src="([^"]+\.js)"/.exec(html)?.[1];
  const js = script ? await httpGet(new URL(script, ORIGIN).href) : null;
  check(
    'server: output page for OBS',
    page.status === 200 && /text\/html/.test(page.type) && /stage-canvas/.test(html) && js?.status === 200 && /javascript/.test(js.type),
    `GET /vtuber.html?view=output&bg=transparent -> ${page.status} ${page.type}, ${page.body.length} bytes; ${script ?? 'no module script'} -> ${js?.status} ${js?.type} ${js?.body.length} bytes`
  );
}

async function relayChecks() {
  const plain = await openSocket(RELAY);
  check('relay: accepts a client with no Origin (as OBS connects)', plain.ws, plain.ws ? `${RELAY} opened` : `refused: ${plain.error}`);
  const evil = await openSocket(RELAY, { origin: 'https://evil.example' });
  check('relay: refuses a foreign Origin', !evil.ws && evil.status === 403, evil.ws ? 'Origin https://evil.example was accepted' : `Origin https://evil.example -> HTTP ${evil.status}`);
  evil.ws?.close();
  const local = await openSocket(RELAY, { origin: 'http://localhost:5173' });
  check('relay: accepts a page on this machine', local.ws, local.ws ? 'Origin http://localhost:5173 opened' : `refused: ${local.error}`);
  if (!plain.ws || !local.ws) throw new Abort('relay');

  // One client sends, the other must receive it; then ask the studio for its state.
  const a = new RelayProbe(plain.ws);
  const b = new RelayProbe(local.ws);
  const t0 = Date.now();
  const frame = { type: 'face', face: TURNED_FACE };
  plain.ws.send(JSON.stringify(frame));
  const got = await waitFor('the relayed face', () => b.heardSince(t0, (m) => m.type === 'face' && m.face?.yaw === TURNED_FACE.yaw), { timeout: 3000, interval: 50 }).catch(() => null);
  check('relay: forwards a face frame between clients', got, got ? `received ${JSON.stringify(got).slice(0, 80)}...` : 'nothing within 3s');
  const t1 = Date.now();
  plain.ws.send(JSON.stringify({ type: 'hello' }));
  const state = await waitFor('the studio state', () => a.heardSince(t1, (m) => m.type === 'state'), { timeout: 5000, interval: 50 }).catch(() => null);
  check('relay: the studio answers hello with its state', state, state ? JSON.stringify(state.state) : 'no state within 5s');
  // The studio-side frame above must not linger: back to neutral before OBS starts.
  plain.ws.send(JSON.stringify({ type: 'face', face: null }));
  b.close();
  ctx.probe = a;
}

async function screenshot(obs, name, sourceName = INPUT) {
  const { imageData } = await obs.call('GetSourceScreenshot', { sourceName, imageFormat: 'png' });
  const buf = Buffer.from(imageData.replace(/^data:image\/png;base64,/, ''), 'base64');
  const img = decodePng(buf);
  return { img, buf, save: () => savePng(name, buf) };
}

async function obsChecks() {
  ctx.seeded = seedObsConfig();
  info(`OBS config ${ctx.seeded.hadConfig ? `moved aside to ${OBS_BACKUP}` : 'did not exist'}; seeded obs-websocket on port ${OBS_WS_PORT} (per-run password), FirstRun=true`);
  ctx.obs = launch(OBS_BIN, ['--disable-updater', '--minimize-to-tray'], { log: path.join(OUT, 'obs-stdout.log'), cwd: path.dirname(OBS_BIN) });
  const t0 = Date.now();
  await waitFor('obs-websocket on 4455', async () => {
    if (ctx.obs.exitCode !== null || ctx.obs.signalCode) throw new Error(`OBS exited (${ctx.obs.exitCode ?? ctx.obs.signalCode})`);
    return portIsOpen(OBS_WS_PORT);
  }, { timeout: 90000 }).catch((err) => require_('obs: starts without clicks, obs-websocket up', false, `${err.message}; see qa_output/obs/obs-stdout.log`));
  const obs = (ctx.obsWs = await ObsSocket.connect(`ws://127.0.0.1:${OBS_WS_PORT}`, OBS_WS_PASSWORD));
  // obs-websocket answers 207 (NotReady) until OBS has loaded its scene collection.
  const v = await waitFor('OBS to be ready', () => obs.call('GetVersion').catch((err) => {
    if (/failed: 207 /.test(err.message)) return null;
    throw err;
  }), { timeout: 60000, interval: 500 });
  check('obs: starts without clicks, obs-websocket up', true, `${((Date.now() - t0) / 1000).toFixed(1)}s; OBS ${v.obsVersion}, obs-websocket ${v.obsWebSocketVersion}, rpc ${obs.rpcVersion}, ${v.platformDescription}`);

  const { inputs } = await obs.call('GetInputList');
  info(`seeded browser engine warm-up source ${inputs.some((i) => i.inputName === CEF_WARMUP) ? 'loaded' : 'MISSING'} at OBS startup`);

  const probe = ctx.probe;
  const { scenes } = await obs.call('GetSceneList');
  if (scenes.some((s) => s.sceneName === SCENE)) await obs.call('RemoveScene', { sceneName: SCENE });
  await obs.call('CreateScene', { sceneName: SCENE });
  ctx.sceneMade = true;
  const tInput = Date.now();
  const made = await obs.call('CreateInput', {
    sceneName: SCENE,
    inputName: INPUT,
    inputKind: 'browser_source',
    inputSettings: { url: outputUrl('transparent'), width: SIZE, height: SIZE },
    sceneItemEnabled: true,
  });
  await obs.call('SetCurrentProgramScene', { sceneName: SCENE });
  const { inputSettings } = await obs.call('GetInputSettings', { inputName: INPUT });
  check('obs: Browser Source created', made.sceneItemId != null, `scene "${SCENE}", input "${INPUT}" (browser_source ${inputSettings.width}x${inputSettings.height}) -> ${inputSettings.url}`);

  const hello = await waitFor('the Browser Source to join the relay', () => probe.heardSince(tInput, (m) => m.type === 'hello'), { timeout: 45000, interval: 200 }).catch(() => null);
  const answered = hello && (await waitFor('the studio reply', () => probe.heardSince(tInput, (m) => m.type === 'state'), { timeout: 5000, interval: 100 }).catch(() => null));
  check('obs: Browser Source joins the relay', hello, hello ? `hello from the page inside OBS after ${((Date.now() - tInput) / 1000).toFixed(1)}s; studio replied: ${answered ? JSON.stringify(answered.state) : 'no'}` : 'no hello within 45s');

  // Hold a neutral face so idle drift is all that moves, and wait for the figure.
  probe.face = NEUTRAL_FACE;
  let first;
  await waitFor('the character inside OBS', async () => {
    first = await screenshot(obs, 'obs_transparent_waiting.png');
    return opaqueStats(first.img).frac > 0.03;
  }, { timeout: 60000, interval: 1000 }).catch(() => first?.save());
  await sleep(2000);
  const n1 = await screenshot(obs, 'obs_transparent_neutral.png');
  n1.save();
  await sleep(700);
  const n2 = await screenshot(obs, 'obs_transparent_neutral_2.png');
  const st = opaqueStats(n2.img);
  const cs = corners(n2.img);
  const file = n2.save();
  check('obs transparent: character visible', st.frac > 0.03 && st.colors > 200, `${file}: ${n2.img.width}x${n2.img.height}, ${pct(st.frac)} opaque pixels, ${st.colors} distinct colours`);
  check('obs transparent: background truly transparent', cs.every((c) => c.maxA === 0), `corner alpha max ${cs.map((c) => c.maxA).join('/')} (16x16 patches)`);

  probe.face = TURNED_FACE;
  await sleep(2000);
  const turned = await screenshot(obs, 'obs_transparent_turned.png');
  const turnedFile = turned.save();
  probe.face = NEUTRAL_FACE;
  await sleep(2000);
  const back = await screenshot(obs, 'obs_transparent_back.png');
  const backFile = back.save();
  const idle = motion(n1.img, n2.img);
  const moved = motion(n2.img, turned.img);
  const returned = motion(n2.img, back.img);
  check(
    'obs transparent: follows the relayed face',
    moved > 0.02 && moved > 3 * idle,
    `${turnedFile}: ${pct(moved)} of the figure changed after turned-head frames vs ${pct(idle)} between two neutral captures 0.7 s apart (idle motion)`
  );
  check(
    'obs transparent: returns when the face does',
    returned < moved / 2,
    `${backFile}: ${pct(returned)} of the figure differs from the neutral capture (turned: ${pct(moved)})`
  );
  check('obs transparent: still transparent while driven', corners(turned.img).every((c) => c.maxA === 0), `corner alpha max ${corners(turned.img).map((c) => c.maxA).join('/')}`);

  const scene = await screenshot(obs, 'obs_scene_program.png', SCENE);
  const sceneSt = opaqueStats(scene.img);
  check('obs: character in the program scene', sceneSt.frac > 0.01, `${scene.save()}: scene "${SCENE}" ${scene.img.width}x${scene.img.height}, ${pct(sceneSt.frac)} opaque`);

  // Chroma green.
  await obs.call('SetInputSettings', { inputName: INPUT, inputSettings: { url: outputUrl('green') } });
  let green;
  await waitFor('the green page inside OBS', async () => {
    green = await screenshot(obs, 'obs_green.png');
    return corners(green.img).every((c) => c.maxGreenDev <= 12 && c.minA === 255);
  }, { timeout: 45000, interval: 1000 }).catch(() => null);
  await sleep(1500);
  green = await screenshot(obs, 'obs_green.png');
  const gc = corners(green.img);
  const gFig = offColor(green.img, CHROMA_GREEN, 40);
  const greenFile = green.save();
  check('obs green: corners are chroma green #00b140', gc.every((c) => c.maxGreenDev <= 12 && c.minA === 255), `${greenFile}: corners ${gc.map((c) => hex(c.avg)).join('/')}, alpha min ${Math.min(...gc.map((c) => c.minA))}, max channel deviation ${Math.max(...gc.map((c) => c.maxGreenDev))}`);
  check('obs green: character visible', gFig.frac > 0.03 && gFig.colors > 200, `${pct(gFig.frac)} of pixels are not green, ${gFig.colors} distinct colours`);

  // Transparent without OBS's default CSS (which forces the body transparent): the page itself must be.
  await obs.call('SetInputSettings', { inputName: INPUT, inputSettings: { url: outputUrl('transparent'), css: '' } });
  let bare;
  await waitFor('the page without custom CSS', async () => {
    bare = await screenshot(obs, 'obs_transparent_no_css.png');
    return corners(bare.img).every((c) => c.maxA === 0) && opaqueStats(bare.img).frac > 0.03;
  }, { timeout: 45000, interval: 1000 }).catch(() => null);
  const bc = corners(bare.img);
  const bs = opaqueStats(bare.img);
  check('obs transparent, no custom CSS: page itself transparent', bc.every((c) => c.maxA === 0) && bs.frac > 0.03, `${bare.save()}: corner alpha max ${bc.map((c) => c.maxA).join('/')}, ${pct(bs.frac)} opaque`);
  probe.face = null;
}

async function cleanup() {
  ctx.probe?.close();
  if (ctx.obsWs) {
    try {
      if (ctx.sceneMade) {
        await ctx.obsWs.call('RemoveInput', { inputName: INPUT }).catch(() => {});
        await ctx.obsWs.call('RemoveScene', { sceneName: SCENE });
        // OBS drops removed sources a moment later, on its own thread.
        let left = { scenes: [], inputs: [] };
        const gone = await waitFor('the test scene to go', async () => {
          left = { ...(await ctx.obsWs.call('GetSceneList')), ...(await ctx.obsWs.call('GetInputList')) };
          return !left.scenes.some((s) => s.sceneName === SCENE) && !left.inputs.some((i) => i.inputName === INPUT);
        }, { timeout: 5000, interval: 250 }).catch(() => false);
        check('cleanup: test scene and Browser Source removed', gone, `scenes left: ${left.scenes.map((s) => s.sceneName).join(', ')}; inputs left: ${left.inputs.map((i) => i.inputName).join(', ')}`);
      }
    } catch (err) {
      check('cleanup: test scene and Browser Source removed', false, err.message);
    }
    ctx.obsWs.close();
  }
  if (ctx.obs) {
    const end = await stop(ctx.obs, 20000);
    const log = newestObsLog();
    if (log) copyFileSync(log, path.join(OUT, 'obs.log'));
    check('cleanup: OBS quit', end.forced === false, `${describeEnd(end)}; its log saved to qa_output/obs/obs.log`);
  }
  if (ctx.seeded) {
    if (obsIsRunning()) {
      check('cleanup: OBS config restored', false, 'OBS is still running; config left in place');
    } else {
      const removed = restoreObsConfig(ctx.seeded);
      check(
        'cleanup: OBS config restored',
        !existsSync(OBS_BACKUP) && existsSync(OBS_CONFIG) === ctx.seeded.hadConfig,
        `${ctx.seeded.hadConfig ? 'original config moved back' : 'seeded config deleted (there was none before)'}${removed.length ? `; removed ${removed.join(', ')}` : ''}`
      );
    }
  }
  ctx.cdp?.close();
  if (ctx.electron) {
    const end = await stop(ctx.electron, 10000);
    check('cleanup: desktop app quit', end.forced === false, describeEnd(end));
  }
  if (!opts.keep) rmSync(path.join(OUT, 'electron-profile'), { recursive: true, force: true });
}

function describeEnd(end) {
  if (end.already) return 'had already exited before the end of the run';
  return end.forced ? 'did not quit on SIGTERM within the grace period; needed SIGKILL' : `exited on SIGTERM (${end.code ?? end.signal})`;
}

let cleaning = null;
const cleanupOnce = () => (cleaning ??= cleanup().catch((err) => check('cleanup', false, err.stack ?? String(err))));

function obsBrowserLog() {
  const file = path.join(OUT, 'obs.log');
  if (!existsSync(file)) return;
  const lines = readFileSync(file, 'utf8').split('\n');
  const cef = lines.find((l) => /CEF Version/.test(l));
  if (cef) info(`OBS ${cef.replace(/^.*?\[obs-browser\]: /, '').trim()}`);
  const pageErrors = lines.filter((l) => l.includes(`[obs-browser: '${INPUT}']`));
  check('obs: no page errors from the Browser Source (OBS log)', pageErrors.length === 0, pageErrors.length ? pageErrors.map((l) => l.trim()).join(' | ') : 'no console errors logged for the source');
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  for (const f of readdirSync(OUT)) if (/\.(png|log|json)$/.test(f)) rmSync(path.join(OUT, f));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => {
      console.log(`\n${sig}: cleaning up`);
      await cleanupOnce();
      process.exit(130);
    });
  }
  try {
    await preflight();
    if (opts.build) await build();
    await studioChecks();
    await serverChecks();
    await relayChecks();
    await obsChecks();
  } catch (err) {
    if (!(err instanceof Abort)) check('harness', false, err.stack ?? String(err));
  } finally {
    await cleanupOnce();
    obsBrowserLog();
  }
  const failed = results.filter((r) => !r.ok);
  writeFileSync(path.join(OUT, 'report.json'), `${JSON.stringify({ when: new Date().toISOString(), results }, null, 2)}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed. Evidence in qa_output/obs/.`);
  process.exit(failed.length ? 1 : 0);
}

main();
