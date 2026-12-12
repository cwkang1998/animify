import type { FaceDrive } from '../rig/faceDrive';
import type { BackdropSetting } from '../vtuber/settings';

/**
 * Carries the studio's live puppet state to output views: other windows of the
 * same app (BroadcastChannel) and, through the local relay, OBS Browser Sources
 * (WebSocket on /live).
 */

/** Everything an output view needs besides the face, sent on change and on request. */
export interface LiveState {
  character: string;
  expression: string;
  backdrop: BackdropSetting;
  zoom: number;
  offsetY: number;
  /** The studio's Talk toggle: her mouth flaps as if talking (a tracked face's mouth still wins). */
  talking: boolean;
}

export type LiveMessage =
  | { type: 'face'; face: FaceDrive | null }
  | { type: 'state'; state: LiveState }
  /** An output view that just opened asks the studio for the current state. */
  | { type: 'hello' };

const CHANNEL = 'animify-live';
const RECONNECT_MS = 1500;

export type LinkStatus = 'connected' | 'connecting' | 'local-only';

export class LiveLink {
  public onMessage: (msg: LiveMessage) => void = () => {};
  public onStatus: (status: LinkStatus) => void = () => {};
  /** Called each time the relay connection opens, so the caller can (re)announce itself. */
  public onConnected: () => void = () => {};

  private readonly channel: BroadcastChannel | null;
  private socket: WebSocket | null = null;
  private closed = false;
  private failures = 0;

  /**
   * @param relayUrl ws:// address of the relay, or null to stay inside this browser.
   */
  constructor(private readonly relayUrl: string | null) {
    this.channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;
    if (this.channel) this.channel.onmessage = (e) => this.receive(e.data);
    if (relayUrl) this.connect();
    else queueMicrotask(() => this.onStatus('local-only'));
  }

  public send(msg: LiveMessage): void {
    this.channel?.postMessage(msg);
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(msg));
  }

  public close(): void {
    this.closed = true;
    this.channel?.close();
    this.socket?.close();
  }

  private connect(): void {
    if (this.closed || !this.relayUrl) return;
    this.onStatus('connecting');
    const ws = new WebSocket(this.relayUrl);
    this.socket = ws;
    ws.onopen = () => {
      this.failures = 0;
      this.onStatus('connected');
      this.onConnected();
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      try {
        this.receive(JSON.parse(e.data));
      } catch {
        // Not ours; ignore.
      }
    };
    ws.onclose = () => {
      if (this.socket !== ws || this.closed) return;
      this.socket = null;
      this.failures++;
      this.onStatus(this.failures > 2 ? 'local-only' : 'connecting');
      window.setTimeout(() => this.connect(), RECONNECT_MS);
    };
  }

  private receive(data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const msg = data as { type?: unknown };
    if (msg.type === 'face' || msg.type === 'state' || msg.type === 'hello') this.onMessage(msg as LiveMessage);
  }
}
