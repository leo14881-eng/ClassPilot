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
  private rec: MediaRecorder | null = null;
  private timer: number | undefined;
  private index = 0;
  private active = false;
  private chunkStart = 0;
  readonly mime = pickMime();

  constructor(private onChunk: (blob: Blob, index: number, startedAt: number, mime: string) => void) {}

  private ownStream = false;

  /** Pass the class's microphone stream to share it (one microphone for listening and recording). */
  async start(shared?: MediaStream): Promise<void> {
    this.ownStream = !shared;
    this.stream =
      shared ??
      (await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      }));
    this.active = true;
    this.next();
  }

  /** The microphone was reopened (back from another app): keep recording on the new stream. */
  switchStream(stream: MediaStream): void {
    const wasActive = this.active;
    this.pause();
    this.stream = stream;
    this.ownStream = false;
    if (wasActive) this.resume();
  }

  /** Pause between chunks (class break); resume starts a fresh chunk. */
  pause(): void {
    this.active = false;
    window.clearTimeout(this.timer);
    if (this.rec?.state === 'recording') this.rec.stop();
  }

  resume(): void {
    if (!this.stream || this.active) return;
    this.active = true;
    this.next();
  }

  async stop(): Promise<void> {
    this.pause();
    // Wait for the last chunk (at most 3 s): its data arrives a moment after the recorder stops.
    await Promise.race([this.finishing, new Promise((r) => setTimeout(r, 3000))]);
    if (this.ownStream) this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private finishing: Promise<void> = Promise.resolve();

  private next(): void {
    if (!this.stream || !this.active) return;
    // The microphone was stopped (phone locked / other app): wait for switchStream with the new one.
    if (!this.stream.getAudioTracks().some((t) => t.readyState === 'live')) return;
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime, audioBitsPerSecond: 32000 } : undefined);
    } catch {
      return;
    }
    const parts: Blob[] = [];
    const index = this.index++;
    this.chunkStart = Date.now();
    const startedAt = this.chunkStart;
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    let finished: () => void = () => {};
    this.finishing = new Promise((r) => (finished = r));
    rec.onstop = () => {
      if (parts.length) {
        const mime = rec.mimeType || this.mime || 'audio/mp4';
        this.onChunk(new Blob(parts, { type: mime }), index, startedAt, mime);
      }
      finished();
      // Only the current recorder starts the next chunk (a stopped old one must not start a second chain).
      if (this.active && this.rec === rec) this.next();
    };
    try {
      rec.start();
    } catch {
      finished();
      return; // the stream died between the check and start: switchStream will start again
    }
    this.rec = rec;
    this.timer = window.setTimeout(() => rec.state === 'recording' && rec.stop(), CHUNK_MS);
  }
}
