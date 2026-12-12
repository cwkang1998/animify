import { FaceLandmarker, FilesetResolver, type FaceLandmarkerResult } from '@mediapipe/tasks-vision';

/** What the tracker saw in one camera frame, before any calibration. */
export interface RawFace {
  /** Column-major 4x4 transform from MediaPipe's canonical face to the camera, or null. */
  matrix: number[] | null;
  /** The 52 ARKit-style blendshape scores by name (eyeBlinkLeft, jawOpen, ...). */
  blendshapes: Record<string, number>;
  /** 478 landmarks in normalised image coordinates (x right, y down), unmirrored. */
  landmarks: Array<{ x: number; y: number; z: number }>;
}

export interface TrackerStats {
  /** Camera frames analysed per second. */
  fps: number;
  /** Milliseconds the last detection took. */
  detectMs: number;
  delegate: 'GPU' | 'CPU';
}

export interface CameraInfo {
  deviceId: string;
  label: string;
}

const WASM_DIR = './mediapipe';
const MODEL_URL = './models/face_landmarker.task';

/**
 * Webcam plus MediaPipe Face Landmarker. Call start(), then each analysed frame
 * arrives through onFrame (null when no face is in view).
 */
export class FaceTracker {
  public readonly video: HTMLVideoElement;
  public onFrame: (face: RawFace | null, timeMs: number) => void = () => {};

  private landmarker: FaceLandmarker | null = null;
  private delegate: 'GPU' | 'CPU' = 'GPU';
  private stream: MediaStream | null = null;
  private running = false;
  private lastVideoTime = -1;
  private lastTimestamp = 0;
  /** performance.now() minus the frame's media time, in ms, once anchored. */
  private mediaOffset: number | null = null;
  private frameTimes: number[] = [];
  private lastDetectMs = 0;
  private loopHandle = 0;

  constructor(video?: HTMLVideoElement) {
    this.video = video ?? document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
  }

  public get isRunning(): boolean {
    return this.running;
  }

  public get stats(): TrackerStats {
    const n = this.frameTimes.length;
    const span = n > 1 ? (this.frameTimes[n - 1] - this.frameTimes[0]) / 1000 : 0;
    return { fps: span > 0 ? (n - 1) / span : 0, detectMs: this.lastDetectMs, delegate: this.delegate };
  }

  /** Cameras the page may use. Labels are empty until camera permission is granted once. */
  public static async listCameras(): Promise<CameraInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'videoinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));
  }

  /** Loads the model (once) and opens the camera. Throws with a readable message on failure. */
  public async start(deviceId?: string): Promise<void> {
    this.stop();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser cannot open a camera here (it needs https or localhost).');
    }
    const modelReady = this.loadModel();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 60 },
        },
      });
    } catch (err) {
      throw new Error(describeCameraError(err));
    }
    this.video.srcObject = this.stream;
    await this.video.play();
    await modelReady;
    this.running = true;
    this.lastVideoTime = -1;
    this.frameTimes = [];
    this.scheduleNext();
  }

  public stop(): void {
    this.mediaOffset = null;
    this.running = false;
    cancelAnimationFrame(this.loopHandle);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  private async loadModel(): Promise<void> {
    if (this.landmarker) return;
    const wasmBase = new URL(WASM_DIR, window.location.href).href;
    const fileset = await FilesetResolver.forVisionTasks(wasmBase);
    const modelAssetPath = new URL(MODEL_URL, window.location.href).href;
    const make = (delegate: 'GPU' | 'CPU') =>
      FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
    try {
      this.landmarker = await make('GPU');
      this.delegate = 'GPU';
    } catch (err) {
      console.warn('Face tracking on the GPU failed, using the CPU instead:', err);
      this.landmarker = await make('CPU');
      this.delegate = 'CPU';
    }
  }

  /**
   * Runs once per new camera frame. requestVideoFrameCallback keeps firing while
   * the window is in the background (Electron disables throttling), unlike rAF.
   */
  private scheduleNext(): void {
    if (!this.running) return;
    const v = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime?: number }) => void) => number;
    };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((_now, meta) => this.tick(meta.mediaTime));
    else this.loopHandle = requestAnimationFrame(() => this.tick());
  }

  /**
   * The frame's capture-paced time on the performance.now() clock: its media time
   * plus an offset anchored on the first frame. Re-anchors if the two drift apart
   * (a stall, a skipped stretch of video).
   */
  private frameClock(mediaTime: number | undefined, now: number): number {
    if (mediaTime === undefined || !Number.isFinite(mediaTime)) return now;
    const media = mediaTime * 1000;
    if (this.mediaOffset === null || Math.abs(media + this.mediaOffset - now) > 250) this.mediaOffset = now - media;
    return media + this.mediaOffset;
  }

  /** @param mediaTime The frame's presentation time in seconds, when the browser gives it. */
  private tick(mediaTime?: number): void {
    if (!this.running || !this.landmarker) return;
    const video = this.video;
    if (video.readyState >= 2 && video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      // Timestamps must strictly increase.
      const now = Math.max(performance.now(), this.lastTimestamp + 1);
      this.lastTimestamp = now;
      const t0 = performance.now();
      let result: FaceLandmarkerResult | null = null;
      try {
        result = this.landmarker.detectForVideo(video, now);
      } catch (err) {
        console.error('Face tracking failed on a frame:', err);
      }
      this.lastDetectMs = performance.now() - t0;
      this.frameTimes.push(now);
      if (this.frameTimes.length > 30) this.frameTimes.shift();
      // The solver's filters want the spacing of the frames as captured, which the
      // frame's own timestamp gives; when this callback ran jitters with the event loop.
      const frameTime = this.frameClock(mediaTime, now);
      this.onFrame(result ? toRawFace(result) : null, frameTime);
    }
    this.scheduleNext();
  }
}

function toRawFace(result: FaceLandmarkerResult): RawFace | null {
  const landmarks = result.faceLandmarks[0];
  if (!landmarks || landmarks.length === 0) return null;
  const blendshapes: Record<string, number> = {};
  for (const c of result.faceBlendshapes[0]?.categories ?? []) blendshapes[c.categoryName] = c.score;
  const m = result.facialTransformationMatrixes[0];
  return {
    matrix: m && m.data.length === 16 ? m.data : null,
    blendshapes,
    landmarks,
  };
}

function describeCameraError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
      return 'Camera access was refused. Allow the camera for this app (on macOS: System Settings › Privacy & Security › Camera) and try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'That camera was not found. Pick another one from the list.';
    case 'NotReadableError':
      return 'The camera is busy in another app (OBS often holds it). Close the other app or pick another camera.';
    default:
      return `The camera could not be opened: ${err instanceof Error ? err.message : String(err)}`;
  }
}
