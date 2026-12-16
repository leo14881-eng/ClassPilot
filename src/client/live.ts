// Controller for one live class in the browser: listens (Web Speech), records audio chunks,
// sends each utterance to the server for translation / question detection / answers.
// Audio chunks that fail to upload are kept in memory (per class, shared across page visits) and
// retried; at the end of class they are retried a few times and the user is told if any still fail.

import { uid } from '../shared/text';
import type { ClassSession, Line } from '../shared/types';
import { api, ApiFail } from './api';
import { keepScreenOn } from './device';
import { Recognizer } from './recognizer';
import { ChunkRecorder, recordingSupported } from './recorder';

interface PendingChunk {
  index: number;
  startedAt: number;
  blob: Blob;
}

/** Chunks that failed to upload, per class id. Module-level so leaving and reopening the class page keeps them. */
const pendingBySession = new Map<string, PendingChunk[]>();

const END_RETRIES = 3;

/** Thrown by end() when some recording chunks still could not be uploaded. */
export class AudioUploadIncomplete extends Error {
  constructor(public failed: number) {
    super(`有 ${failed} 段录音没有传上服务器`);
  }
}

export class LiveClass {
  lines: Line[] = [];
  interim = '';
  paused = false;
  error = '';
  recordingNote = '';
  private recognizer: Recognizer | null = null;
  private recorder: ChunkRecorder | null = null;
  private listeners = new Set<() => void>();
  private pausedMs = 0;
  private pausedAt = 0;
  private uploads: Promise<void>[] = [];
  private readonly pendingAudio: PendingChunk[];

  /** `nextAudioIndex`: first free chunk index on the server, so a reopened class never reuses an index. */
  constructor(
    public session: ClassSession,
    private record: boolean,
    private nextAudioIndex = 0,
  ) {
    let pending = pendingBySession.get(session.id);
    if (!pending) pendingBySession.set(session.id, (pending = []));
    this.pendingAudio = pending;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.listeners.forEach((fn) => fn());
  }

  elapsed(now = Date.now()): number {
    const pausedNow = this.paused ? now - this.pausedAt : 0;
    return now - this.session.startedAt - this.pausedMs - pausedNow;
  }

  async start(existing: Line[] = []): Promise<void> {
    this.lines = existing;
    this.startRecognizer();
    void keepScreenOn(true);
    // Chunks a previous visit to this page could not upload: try them again now.
    if (this.pendingAudio.length) void this.retryPending(1);
    if (this.record && recordingSupported()) {
      this.recorder = new ChunkRecorder((blob, index, startedAt) => this.upload(index, startedAt, blob), this.nextAudioIndex);
      try {
        await this.recorder.start();
        this.recordingNote = '录音中';
      } catch {
        this.recorder = null;
        this.recordingNote = '录音没有启动，课后整理会改用实时字幕';
      }
    } else {
      this.recordingNote = '未开启录音';
    }
    this.changed();
  }

  private upload(index: number, startedAt: number, blob: Blob): void {
    const p: Promise<void> = api
      .uploadAudio(this.session.id, index, startedAt, blob)
      .then(() => undefined)
      .catch(() => {
        this.pendingAudio.push({ index, startedAt, blob });
        this.recordingNote = '有录音片段上传失败，下课时会重试';
        this.changed();
      });
    this.uploads.push(p);
  }

  private startRecognizer(): void {
    this.recognizer = new Recognizer('en-US', {
      onInterim: (t) => {
        this.interim = t;
        this.changed();
      },
      onFinal: (t) => this.addUtterance(t),
      onError: (m) => {
        this.error = m;
        this.changed();
      },
    });
    this.recognizer.start();
  }

  /** Try failed chunks again; whatever still fails stays queued. Returns how many are left. */
  private async retryPending(attempts: number): Promise<number> {
    for (let attempt = 0; attempt < attempts && this.pendingAudio.length; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      for (const a of this.pendingAudio.splice(0)) {
        try {
          await api.uploadAudio(this.session.id, a.index, a.startedAt, a.blob);
        } catch {
          this.pendingAudio.push(a);
        }
      }
    }
    return this.pendingAudio.length;
  }

  /**
   * Leaving the class page without ending the class: stop listening, close the microphone,
   * hand over the last chunk and try to upload what is pending. The class stays "live";
   * anything that still fails stays queued for the next visit or for end().
   */
  async suspend(): Promise<void> {
    this.pause();
    this.recognizer = null;
    void keepScreenOn(false);
    await this.recorder?.stop();
    await Promise.allSettled(this.uploads);
    await this.retryPending(1);
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.pausedAt = Date.now();
    this.recognizer?.stop();
    this.recorder?.pause();
    this.changed();
  }

  resume(): void {
    if (!this.paused) return;
    this.pausedMs += Date.now() - this.pausedAt;
    this.paused = false;
    this.error = '';
    this.startRecognizer();
    if (this.recorder && !this.recorder.open) {
      // The microphone was closed (e.g. a failed end()): reopen it, chunk numbering continues.
      this.recorder.start().catch(() => {
        this.recordingNote = '录音没有重新启动，课后整理会改用实时字幕';
        this.changed();
      });
    } else {
      this.recorder?.resume();
    }
    this.changed();
  }

  /** Stop English listening while the user asks a question in Chinese. */
  hold(): void {
    this.recognizer?.stop();
  }

  release(): void {
    if (!this.paused) this.startRecognizer();
  }

  /**
   * End the class. Failed chunks are retried a few times; if some still fail, throws
   * AudioUploadIncomplete (class not ended, chunks kept) unless `giveUpAudio` is set.
   */
  async end(giveUpAudio = false): Promise<ClassSession> {
    this.pause();
    await this.recorder?.stop();
    void keepScreenOn(false);
    await Promise.allSettled(this.uploads);
    const left = await this.retryPending(END_RETRIES);
    if (left && !giveUpAudio) {
      this.recordingNote = `有 ${left} 段录音上传失败`;
      this.changed();
      throw new AudioUploadIncomplete(left);
    }
    this.session = await api.endSession(this.session.id);
    this.pendingAudio.length = 0;
    pendingBySession.delete(this.session.id);
    this.changed();
    return this.session;
  }

  private addUtterance(text: string): void {
    const line: Line = { id: uid('l'), sessionId: this.session.id, t: this.elapsed(), en: text, kind: 'pending', priority: null };
    this.lines.push(line);
    this.changed();
    api
      .analyze(this.session.id, { id: line.id, t: line.t, en: line.en })
      .then((updated) => {
        this.error = '';
        this.replace(updated);
      })
      .catch((e: unknown) => {
        this.error = e instanceof Error ? e.message : String(e);
        if (e instanceof ApiFail && e.extra && typeof e.extra === 'object') this.replace(e.extra as Line);
        this.changed();
      });
  }

  private replace(updated: Line): void {
    const i = this.lines.findIndex((l) => l.id === updated.id);
    if (i >= 0) this.lines[i] = updated;
    this.changed();
  }
}
