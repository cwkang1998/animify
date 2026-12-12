// Animify, the desktop app: the app window (Studio and Stage modes), an optional
// frameless output window for Window Capture, and a local server that OBS Browser
// Sources load (with a transparent background) to show the character live.
import { app, BrowserWindow, dialog, ipcMain, session, shell, systemPreferences } from 'electron';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, '..', 'dist');
const PREFERRED_PORT = Number(process.env.ANIMIFY_PORT) || 7420;
/** Set by `npm run app:dev` to load the app from the Vite dev server (hot reload). */
const DEV_URL = process.env.ANIMIFY_DEV_URL || '';
const CHARACTER = process.env.ANIMIFY_CHARACTER || '';
/** For automated checks: never show a window or ask for the camera. */
const HIDDEN = process.env.ANIMIFY_HIDDEN === '1';
/** For automated checks: pages expose window.animifyDebug. */
const DEBUG = process.env.ANIMIFY_DEBUG === '1';
// For automated checks: keep settings (localStorage) out of the user's own profile.
if (process.env.ANIMIFY_USER_DATA) app.setPath('userData', process.env.ANIMIFY_USER_DATA);

let port = PREFERRED_PORT;
let mainWindow = null;
let output = null;

const serverOrigin = () => `http://127.0.0.1:${port}`;
const pageBase = () => (DEV_URL ? DEV_URL.replace(/\/$/, '') : serverOrigin());

function pageUrl(query) {
  const url = new URL(`${pageBase()}/index.html`);
  if (CHARACTER) url.searchParams.set('character', CHARACTER);
  if (DEBUG) url.searchParams.set('debug', '1');
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.href;
}

/** Pages from our own server or the dev server only. */
function isOwnUrl(raw) {
  try {
    const origin = new URL(raw).origin;
    return origin === serverOrigin() || (DEV_URL && origin === new URL(DEV_URL).origin);
  } catch {
    return false;
  }
}

function lockDown(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !isOwnUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isOwnUrl(url)) e.preventDefault();
  });
}

function preloadArgs() {
  return [
    `--animify-relay=ws://127.0.0.1:${port}/live`,
    `--animify-output=${serverOrigin()}/index.html?view=output&bg=transparent${CHARACTER ? `&character=${CHARACTER}` : ''}`,
  ];
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Animify',
    show: !HIDDEN,
    backgroundColor: '#1c1a22',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      // Keep tracking while the app is behind OBS or minimised.
      backgroundThrottling: false,
      additionalArguments: preloadArgs(),
    },
  });
  lockDown(mainWindow);
  mainWindow.loadURL(pageUrl({}));
  mainWindow.on('closed', () => {
    mainWindow = null;
    output?.close();
  });
}

function openOutput({ backdrop = 'green', alwaysOnTop = false } = {}) {
  const transparent = backdrop === 'transparent';
  if (output) output.close();
  output = new BrowserWindow({
    width: 720,
    height: 900,
    title: 'Animify Output',
    show: !HIDDEN,
    frame: false,
    transparent,
    hasShadow: !transparent,
    resizable: true,
    alwaysOnTop,
    backgroundColor: transparent ? '#00000000' : '#000000',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      additionalArguments: preloadArgs(),
    },
  });
  lockDown(output);
  // The output window follows the app's backdrop unless it is transparent,
  // which the window itself must be created with.
  output.loadURL(pageUrl(transparent ? { view: 'output', bg: 'transparent' } : { view: 'output' }));
  output.on('closed', () => (output = null));
}

async function main() {
  await app.whenReady();

  // Camera only, and only for our own pages.
  const allowMedia = (wc, permission, details) =>
    permission === 'media' && isOwnUrl(details?.requestingUrl ?? wc?.getURL() ?? '');
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => cb(allowMedia(wc, permission, details)));
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) =>
    permission === 'media' ? isOwnUrl(origin) : false
  );
  if (!DEV_URL && !existsSync(path.join(DIST, 'index.html'))) {
    dialog.showErrorBox('Animify', 'The app has not been built yet. Run "npm run app" (it builds first).');
    app.quit();
    return;
  }
  try {
    const started = await startServer({ root: DIST, port: PREFERRED_PORT });
    port = started.port;
    console.log(`Animify: OBS Browser Source address ${serverOrigin()}/index.html?view=output&bg=transparent`);
  } catch (err) {
    dialog.showErrorBox('Animify', `Could not start the local server: ${err.message}`);
    app.quit();
    return;
  }

  // Settings live in the profile, not in localStorage, whose origin changes with the port.
  const settingsFile = path.join(app.getPath('userData'), 'settings.json');
  ipcMain.on('animify:settings-load', (e) => {
    try {
      e.returnValue = readFileSync(settingsFile, 'utf8');
    } catch {
      e.returnValue = null;
    }
  });
  ipcMain.on('animify:settings-save', (e, json) => {
    if (e.sender !== mainWindow?.webContents || typeof json !== 'string') return;
    writeFileSync(settingsFile, json);
  });

  ipcMain.on('animify:open-output', (e, opts) => {
    if (e.sender !== mainWindow?.webContents) return;
    openOutput({
      backdrop: typeof opts?.backdrop === 'string' ? opts.backdrop : 'green',
      alwaysOnTop: Boolean(opts?.alwaysOnTop),
    });
  });

  createMainWindow();
  // Asked after the app window is up, so an unanswered prompt never hides the window or the OBS address.
  if (!HIDDEN && process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('camera') !== 'granted') {
    systemPreferences.askForMediaAccess('camera');
  }
  app.on('activate', () => {
    if (!mainWindow) createMainWindow();
  });
}

app.on('window-all-closed', () => app.quit());
main();
