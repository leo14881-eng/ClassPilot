// Browser-side logic with fake browser APIs: chunk recorder (no overlapping recorders, chunk
// numbering continues), recognizer (no double lines after stop / silence), live class
// (failed audio chunks are retried and never dropped silently).

import assert from 'node:assert/strict';
import { test } from 'node:test';

// ---------- fake browser globals (set before importing client modules) ----------

class FakeMediaRecorder {
  static live = 0;
  static maxLive = 0;
  static all: FakeMediaRecorder[] = [];
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/mp4';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeMediaRecorder.all.push(this);
  }
  static isTypeSupported(m: string) {
    return m === 'audio/mp4';
  }
  start() {
    this.state = 'recording';
    FakeMediaRecorder.live++;
    FakeMediaRecorder.maxLive = Math.max(FakeMediaRecorder.maxLive, FakeMediaRecorder.live);
  }
  stop() {
    if (this.state !== 'recording') return;
    this.state = 'inactive';
    // Like the real thing: data and onstop arrive asynchronously, a little later.
    setTimeout(() => {
      FakeMediaRecorder.live--;
      this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) });
      this.onstop?.();
    }, 20);
  }
}

class FakeSR {
  static all: FakeSR[] = [];
  lang = '';
  continuous = true;
  interimResults = true;
  onresult: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  constructor() {
    FakeSR.all.push(this);
  }
  start() {}
  stop() {
    setTimeout(() => this.onend?.(), 5);
  }
  abort() {
    setTimeout(() => this.onend?.(), 5);
  }
  say(text: string, isFinal: boolean) {
    const r = { isFinal, 0: { transcript: text }, length: 1 };
    this.onresult?.({ resultIndex: 0, results: { length: 1, 0: r } });
  }
}

let tracksStopped = 0;
const g = globalThis as Record<string, unknown>;
g.window = { SpeechRecognition: FakeSR, confirm: () => false };
g.document = { addEventListener() {}, visibilityState: 'visible' };
g.MediaRecorder = FakeMediaRecorder;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: () => tracksStopped++ }] }),
    },
  },
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { ChunkRecorder } = await import('../src/client/recorder');
const { Recognizer } = await import('../src/client/recognizer');
const { LiveClass, AudioUploadIncomplete } = await import('../src/client/live');

test('recorder: pause then immediate resume never runs two recorders; numbering starts at startIndex', async () => {
  FakeMediaRecorder.live = 0;
  FakeMediaRecorder.maxLive = 0;
  const chunks: number[] = [];
  const r = new ChunkRecorder((_b, index) => chunks.push(index), 5);
  await r.start();
  r.pause();
  r.resume(); // previous chunk still finishing
  r.pause();
  r.resume();
  await wait(80);
  assert.equal(FakeMediaRecorder.maxLive, 1);
  assert.equal(FakeMediaRecorder.live, 1);
  await r.stop();
  assert.equal(FakeMediaRecorder.live, 0);
  assert.deepEqual(chunks, [5, 6]);
  assert.equal(r.open, false);
  assert.ok(tracksStopped >= 1);
});

test('recorder: stop waits for the last chunk before closing the microphone', async () => {
  const chunks: number[] = [];
  const r = new ChunkRecorder((_b, index) => chunks.push(index));
  await r.start();
  await r.stop();
  assert.deepEqual(chunks, [0]);
});

test('recognizer: stop() emits the pending words once even if the engine reports them again', async () => {
  FakeSR.all = [];
  const finals: string[] = [];
  const rec = new Recognizer('en-US', { onFinal: (t) => finals.push(t) });
  rec.start();
  const sr = FakeSR.all[0];
  const handler = sr.onresult;
  sr.say('what do you do', false);
  rec.stop();
  // A late final result from the old engine (Safari does this) must be ignored.
  handler?.({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, 0: { transcript: 'what do you do' }, length: 1 } } });
  sr.say('what do you do', true);
  await wait(20);
  assert.deepEqual(finals, ['what do you do']);
});

test('recognizer: silence flush does not duplicate the sentence and restarts listening', async () => {
  FakeSR.all = [];
  const finals: string[] = [];
  const rec = new Recognizer('en-US', { onFinal: (t) => finals.push(t) });
  rec.start();
  const sr = FakeSR.all[0];
  const handler = sr.onresult;
  sr.say('see you tomorrow', false);
  await wait(1500); // SILENCE_MS
  handler?.({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, 0: { transcript: 'see you tomorrow' }, length: 1 } } });
  await wait(250);
  assert.deepEqual(finals, ['see you tomorrow']);
  assert.equal(FakeSR.all.length, 2, 'a fresh engine was started');
  FakeSR.all[1].say('next one', true);
  assert.deepEqual(finals, ['see you tomorrow', 'next one']);
  rec.stop();
});

test('live class: failed audio chunks are retried, kept across page visits, never dropped silently', async () => {
  let uploadsOk = false;
  const uploaded: string[] = [];
  let ended = 0;
  g.fetch = (async (url: string, init?: RequestInit) => {
    if (url.includes('/audio/')) {
      if (!uploadsOk) throw new Error('offline');
      uploaded.push(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith('/end') && init?.method === 'POST') {
      ended++;
      return new Response(JSON.stringify({ id: 'c1', startedAt: 0, status: 'done' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  const session = { id: 'c1', startedAt: Date.now(), status: 'live', school: 'ILA', topic: '', mode: 'class', deepReview: false } as never;
  const first = new LiveClass(session, false);
  await first.start();
  (first as unknown as { upload: (i: number, s: number, b: Blob) => void }).upload(0, 111, new Blob([new Uint8Array([1])]));
  await first.suspend(); // leave the page: upload still failing, chunk is kept

  // Back on the page: a new controller for the same class still has the chunk.
  const second = new LiveClass(session, false, 1);
  await second.start();
  await assert.rejects(second.end(), (e: unknown) => e instanceof AudioUploadIncomplete && e.failed === 1);
  assert.equal(ended, 0, 'class is not ended while audio is missing');

  uploadsOk = true;
  const s = await second.end();
  assert.equal(s.status, 'done');
  assert.equal(ended, 1);
  assert.equal(uploaded.length, 1);
  assert.match(uploaded[0], /sessions\/c1\/audio\/0$/);
});
