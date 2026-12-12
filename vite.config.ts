import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
// @ts-expect-error: plain ESM shared with the Electron app, no type declarations.
import { attachLiveHub } from './electron/liveHub.mjs';

const MEDIAPIPE_FILES = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

/**
 * Face tracking runs MediaPipe's WebAssembly, which must be served as plain files:
 * copy it from node_modules into public/mediapipe (git-ignored) before serving or building.
 */
function mediapipeWasm(): Plugin {
  return {
    name: 'animify-mediapipe-wasm',
    buildStart() {
      const from = resolve(__dirname, 'node_modules/@mediapipe/tasks-vision/wasm');
      const to = resolve(__dirname, 'public/mediapipe');
      mkdirSync(to, { recursive: true });
      for (const file of MEDIAPIPE_FILES) {
        const src = resolve(from, file);
        const dst = resolve(to, file);
        if (!existsSync(dst) || statSync(dst).mtimeMs < statSync(src).mtimeMs) copyFileSync(src, dst);
      }
    },
  };
}

/** The live relay on the dev server too, so OBS can use the dev studio without the desktop app. */
function liveRelay(): Plugin {
  return {
    name: 'animify-live-relay',
    configureServer(server) {
      if (server.httpServer) attachLiveHub(server.httpServer);
    },
    configurePreviewServer(server) {
      if (server.httpServer) attachLiveHub(server.httpServer);
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [mediapipeWasm(), liveRelay()],
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        vtuber: resolve(__dirname, 'vtuber.html'),
      },
    },
  },
});
