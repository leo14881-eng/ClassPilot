// Records the class in independent chunks of CHUNK_MS each, so every chunk is a playable file
// small enough for one transcription request (upload limit 25 MB, ~60 s processing).
// Chunks are handed to `onChunk` (saved to IndexedDB by the caller).

const CHUNK_MS = 3 * 60 * 1000;

function pickMime(): string {
  const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
  for (const m of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(m)) return m;
  }
  return '';
}

export function recordingSupported(): boolean {
  return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}

export class ChunkRecorder {
  private stream: MediaStream | null = null;
  /** The recorder currently running or still finishing (until its onstop fires). Only one at a time. */
  private rec: MediaRecorder | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private index: number;
  private active = false;
  private idleWaiters: (() => void)[] = [];
  readonly mime = pickMime();

  /** `startIndex`: first chunk index, so a reopened class continues after the chunks already uploaded. */
  constructor(
    private onChunk: (blob: Blob, index: number, startedAt: number, mime: string) => void,
    startIndex = 0,
  ) {
    this.index = startIndex;
  }

  /** Opens the microphone (if not open) and starts recording. Safe to call again after stop(). */
  async start(): Promise<void> {
    if (!this.stream) {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
    }
    this.active = true;
    if (!this.rec) this.next();
  }

  /** True while the microphone stream is open. */
  get open(): boolean {
    return this.stream !== null;
  }

  /** Pause between chunks (class break); resume starts a fresh chunk. */
  pause(): void {
    this.active = false;
    clearTimeout(this.timer);
    // A chunk already stopping finishes through its onstop; don't release it early or its
    // audio could be handed over after the caller stopped waiting for uploads.
    if (this.rec?.state === 'recording') this.rec.stop();
  }

  resume(): void {
    if (!this.stream || this.active) return;
    this.active = true;
    // If the previous chunk is still finishing, its onstop starts the next one: never two at once.
    if (!this.rec) this.next();
  }

  /** Stops recording, waits for the last chunk to be handed over, and closes the microphone. */
  async stop(): Promise<void> {
    this.pause();
    if (this.rec) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3000);
        this.idleWaiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private finished(rec: MediaRecorder): void {
    if (this.rec !== rec) return;
    this.rec = null;
    if (this.active) this.next();
    else this.idleWaiters.splice(0).forEach((fn) => fn());
  }

  private next(): void {
    if (!this.stream || !this.active || this.rec) return;
    const rec = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime, audioBitsPerSecond: 32000 } : undefined);
    const parts: Blob[] = [];
    const index = this.index++;
    const startedAt = Date.now();
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    rec.onstop = () => {
      if (parts.length) {
        const mime = rec.mimeType || this.mime || 'audio/mp4';
        this.onChunk(new Blob(parts, { type: mime }), index, startedAt, mime);
      }
      this.finished(rec);
    };
    rec.onerror = () => this.finished(rec);
    this.rec = rec;
    try {
      rec.start();
    } catch {
      this.rec = null;
      this.active = false;
      return;
    }
    this.timer = setTimeout(() => rec.state === 'recording' && rec.stop(), CHUNK_MS);
  }
}
