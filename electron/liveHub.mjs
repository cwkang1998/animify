// The live relay: every text message one page sends on /live goes to every other
// page connected there. The studio sends faces and state; output views (an
// Electron window, an OBS Browser Source) receive them. Shared by the Electron app
// and the Vite dev server.
import { WebSocketServer } from 'ws';

export const LIVE_PATH = '/live';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Pages served from this machine may connect, and clients that send no Origin (OBS
 * and other tools); any other website may not, so it cannot watch the face stream.
 * The opaque Origin "null" is refused: any website can send it from a sandboxed iframe.
 */
function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** Adds the relay to an http.Server. Other upgrade requests (Vite's HMR) are left alone. */
export function attachLiveHub(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname !== LIVE_PATH) return;
    if (!isAllowedOrigin(req.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      for (const client of wss.clients) {
        if (client !== ws && client.readyState === client.OPEN) client.send(data, { binary: false });
      }
    });
  });
  return wss;
}
