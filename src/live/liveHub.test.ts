import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
// @ts-expect-error: plain ESM shared with the Electron app, no type declarations.
import { attachLiveHub } from '../../electron/liveHub.mjs';

let server: Server;
let hub: WebSocketServer;
let port: number;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  server = createServer();
  hub = attachLiveHub(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  hub.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Connects to the relay; resolves once open, rejects with the HTTP status if refused. */
function connect(origin?: string, path = '/live'): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, origin ? { origin } : {});
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve) => ws.once('message', (data) => resolve(String(data))));
}

describe('live relay', () => {
  it('accepts clients without an Origin (OBS and other tools)', async () => {
    await expect(connect()).resolves.toBeInstanceOf(WebSocket);
  });

  it('accepts pages served from this machine', async () => {
    await expect(connect(`http://127.0.0.1:${port}`)).resolves.toBeInstanceOf(WebSocket);
    await expect(connect(`http://localhost:${port}`)).resolves.toBeInstanceOf(WebSocket);
    await expect(connect('http://localhost:5173')).resolves.toBeInstanceOf(WebSocket);
  });

  it('refuses other websites', async () => {
    await expect(connect('https://evil.example')).rejects.toThrow('HTTP 403');
    await expect(connect('http://127.0.0.1.evil.example')).rejects.toThrow('HTTP 403');
    await expect(connect('not a url')).rejects.toThrow('HTTP 403');
  });

  it('refuses the opaque "null" Origin a sandboxed iframe on any website sends', async () => {
    await expect(connect('null')).rejects.toThrow('HTTP 403');
  });

  it('relays a message from one page to every other page, not back to the sender', async () => {
    const studio = await connect(`http://127.0.0.1:${port}`);
    const obs = await connect();
    const output = await connect(`http://localhost:${port}`);
    const toObs = nextMessage(obs);
    const toOutput = nextMessage(output);
    const toStudio = nextMessage(studio);
    studio.send('{"type":"face","yaw":0.2}');
    expect(await toObs).toBe('{"type":"face","yaw":0.2}');
    expect(await toOutput).toBe('{"type":"face","yaw":0.2}');
    // Messages arrive in order, so the studio's first one being OBS's reply proves no echo.
    obs.send('{"type":"hello"}');
    expect(await toStudio).toBe('{"type":"hello"}');
  });

  it('drops binary messages', async () => {
    const a = await connect();
    const b = await connect();
    const received = nextMessage(b);
    a.send(Buffer.from([1, 2, 3]), { binary: true });
    a.send('text');
    expect(await received).toBe('text');
  });

  it('leaves other upgrade paths (the dev server hot reload) alone', async () => {
    const hmr = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/hmr') hmr.handleUpgrade(req, socket, head, (ws) => hmr.emit('connection', ws, req));
    });
    try {
      await expect(connect('https://evil.example', '/hmr')).resolves.toBeInstanceOf(WebSocket);
      expect(hub.clients.size).toBe(0);
    } finally {
      hmr.close();
    }
  });
});
