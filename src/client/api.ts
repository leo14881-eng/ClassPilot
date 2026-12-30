// Browser-side API client. All data and AI calls go to the ClassPilot server (same origin);
// the login cookie is HttpOnly, so the page never sees a key or token.

import { audioInfo } from './voice';
import { normalizeReview } from '../shared/review';
import type { ProviderStatus, UserSettings } from '../shared/settings';
import type { VoicePrint } from '../shared/voiceprint';
import type { ClassSession, Line, ReviewItem, SessionReview, WordInfo, Answer, PlanWord, Score } from '../shared/types';

export class ApiFail extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: unknown,
  ) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/** `timeoutMs`: give up on a request that hangs (weak mobile signal), so it can be tried again. */
async function call<T>(method: string, path: string, body?: unknown, init: RequestInit = {}, timeoutMs = 0): Promise<T> {
  let res: Response;
  const stop = timeoutMs ? new AbortController() : null;
  const timer = stop ? window.setTimeout(() => stop.abort(), timeoutMs) : undefined;
  try {
    res = await fetch(`api/${path}`, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : undefined,
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      ...(stop ? { signal: stop.signal } : {}),
      ...init,
    });
  } catch {
    window.clearTimeout(timer);
    throw new ApiFail(0, '网络连不上服务器，请检查网络');
  }
  const data = await res.json().catch(() => (res.ok ? null : {}));
  window.clearTimeout(timer);
  // The connection dropped in the middle of the answer: an error to try again, not an empty answer.
  if (data === null && stop?.signal.aborted) throw new ApiFail(0, '网络连不上服务器，请检查网络');
  if (!res.ok) {
    if (res.status === 401 && path !== 'login') onUnauthorized();
    throw new ApiFail(res.status, (data as { error?: string }).error ?? `出错了（${res.status}）`, (data as { extra?: unknown }).extra);
  }
  return data as T;
}

export interface Status extends ProviderStatus {
  items: { total: number; mastered: number };
}

export interface TalkResult {
  reply: Answer;
  correction: { said: string; better: string; whyZh: string } | null;
  suggestions: Answer[];
}

export interface PlanStatus {
  date: string;
  dayNumber: number;
  daysLeft: number;
  phase: { n: number; titleZh: string; start: string; end: string };
  words: (PlanWord & { itemId?: string; correctStreak: number; mastered: boolean })[];
  dueCount: number;
  scenario: { id: string; titleZh: string; best: number | null; practicedToday: boolean };
  test: { today: boolean; scenarioId: string; titleZh: string; doneThisWeek: Score | null };
  progress: { masteredWords: number; wordTarget: number; scenariosPassed: number; scenarioTotal: number; level: { label: string; noteZh: string } };
}

export interface CheckResult {
  correct: boolean;
  feedbackZh: string;
  better: string;
}

export interface AskResult {
  answerZh: string;
  say: Answer[];
  words: Answer[];
}

export const api = {
  login: (passcode: string) => call<{ ok: boolean }>('POST', 'login', { passcode }),
  me: () => call<{ ok: boolean }>('GET', 'me'),
  settings: () => call<UserSettings>('GET', 'settings'),
  saveSettings: (patch: Partial<UserSettings>) => call<UserSettings>('PUT', 'settings', patch),
  status: () => call<Status>('GET', 'status'),
  resetOpenrouter: () => call<Status>('POST', 'status/reset-openrouter'),
  sessions: () => call<ClassSession[]>('GET', 'sessions'),
  createSession: (b: Pick<ClassSession, 'school' | 'topic' | 'mode' | 'deepReview'>) => call<ClassSession>('POST', 'sessions', b),
  session: (id: string) =>
    call<{ session: ClassSession; lines: Line[]; review: SessionReview | null }>('GET', `sessions/${id}`).then((d) => ({ ...d, review: d.review ? normalizeReview(d.review, id) : null })),
  endSession: (id: string) => call<ClassSession>('POST', `sessions/${id}/end`),
  setMode: (id: string, mode: ClassSession['mode']) => call<ClassSession>('PATCH', `sessions/${id}`, { mode }),
  deleteSession: (id: string) => call<ClassSession>('DELETE', `sessions/${id}`),
  restoreSession: (id: string) => call<ClassSession>('POST', `sessions/${id}/restore`),
  recoverSession: (b: { id: string; startedAt: number; endedAt: number; school?: string }) => call<ClassSession>('POST', 'sessions/recover', b),
  purgeSession: (id: string) => call<{ ok: boolean }>('POST', `sessions/${id}/purge`),
  bin: () => call<ClassSession[]>('GET', 'sessions/bin'),
  reprocess: (id: string) => call<ClassSession>('POST', `sessions/${id}/process`),
  analyze: (sessionId: string, line: { id: string; t: number; en: string }) => call<Line>('POST', `sessions/${sessionId}/lines`, line, {}, 45_000),
  /** Who said which line: from comparing a recording on this phone, or corrected by hand (`manual`). */
  setVoice: (sessionId: string, verdicts: Record<string, 'me' | 'other' | 'unsure'>, manual = false) => call<{ changed: number }>('POST', `sessions/${sessionId}/voice`, { verdicts, manual }),
  voicePrint: () => call<VoicePrint | null>('GET', 'voiceprint'),
  enrolVoice: (blob: Blob) => call<{ seconds: number; createdAt: number }>('POST', 'voiceprint', blob, { headers: { 'Content-Type': 'audio/wav' } }, 60_000),
  forgetVoice: () => call<{ ok: boolean }>('DELETE', 'voiceprint'),
  uploadAudio: (sessionId: string, index: number, startedAt: number, blob: Blob) =>
    call<{ ok: boolean }>('PUT', `sessions/${sessionId}/audio/${index}`, blob, {
      headers: { 'Content-Type': blob.type || 'audio/mp4', 'X-Started-At': String(startedAt) },
    }),
  /**
   * Upload a whole-class recording (e.g. from Voice Memos) in 8 MB pieces, then have it turned into a review.
   * With `sessionId` it replaces that class's recording; otherwise a new class is made.
   */
  importRecording: async (file: File, opts: { sessionId?: string; school?: string; topic?: string }, onProgress?: (done: number, total: number) => void) => {
    const PART = 8 * 1024 * 1024;
    const id = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const total = Math.max(1, Math.ceil(file.size / PART));
    for (let i = 0; i < total; i++) {
      onProgress?.(i, total);
      const piece = file.slice(i * PART, (i + 1) * PART);
      for (let attempt = 0; ; attempt++) {
        try {
          await call<{ ok: boolean }>('PUT', `import/${id}/${i}`, piece, { headers: { 'Content-Type': 'application/octet-stream' } });
          break;
        } catch (e) {
          if (attempt >= 2 || (e instanceof ApiFail && e.status >= 400 && e.status < 500)) throw e;
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
    }
    onProgress?.(total, total);
    return call<ClassSession>('POST', `import/${id}/finish`, { parts: total, ...opts, mime: file.type, fileTime: file.lastModified });
  },
  /** Fire-and-forget record of what the phone did to keep listening (never throws). */
  diag: (event: string, sessionId: string, detail: Record<string, unknown> = {}) => {
    void call('POST', 'diag', { event, sessionId, detail: { ...detail, audio: audioInfo() } }).catch(() => {});
  },
  ask: (question: string, sessionId?: string, history?: { q: string; a: string }[]) => call<AskResult>('POST', 'ask', { question, sessionId, history }),
  plan: () => call<PlanStatus>('GET', 'plan'),
  scores: () => call<Score[]>('GET', 'scores'),
  scoreTalk: (b: { scenarioId?: string; kind: 'scenario' | 'test'; history: { who: 'ai' | 'me'; en: string }[] }) => call<Score>('POST', 'talk/score', b),
  talk: (b: { scenarioId?: string; history: { who: 'ai' | 'me'; en: string }[]; said: string }) => call<TalkResult>('POST', 'talk', b),
  word: (word: string, sentence: string, sessionId?: string) => call<WordInfo>('POST', 'word', { word, sentence, sessionId }),
  items: () => call<ReviewItem[]>('GET', 'items'),
  dueItems: () => call<ReviewItem[]>('GET', 'items/due'),
  /** Spoken answer: transcribe + judge in one round trip (the server asks a second recognizer only if needed). */
  checkAudio: (id: string, blob: Blob) =>
    call<CheckResult & { heard: string; alts: string[] }>('POST', `items/${id}/check-audio`, blob, {
      headers: { 'Content-Type': (blob.type || 'audio/wav').split(';')[0], 'X-Audio-Info': audioInfo() },
    }),
  check: (id: string, answer: string, spoken = false, alts: string[] = []) => call<CheckResult>('POST', `items/${id}/check`, { answer, spoken, alts }),
  /** Transcribe a few seconds of the learner's voice on the server (much better with an accent than the phone's recognizer). */
  /** `second`: also ask a second recognizer (practice answers); `live`: class captions (not stored for diagnosis). */
  stt: (blob: Blob, lang: 'en' | 'zh', opts: { live?: boolean; second?: boolean; sessionId?: string; lineId?: string } = {}) =>
    call<{ text: string; alts: string[] }>('POST', `stt?lang=${lang}${opts.live ? '&live=1' : ''}${opts.second ? '&second=1' : ''}${opts.sessionId && opts.lineId ? `&session=${opts.sessionId}&line=${opts.lineId}` : ''}`, blob, {
      headers: { 'Content-Type': (blob.type || 'audio/mp4').split(';')[0], 'X-Audio-Info': audioInfo() },
    }, opts.live ? 40_000 : 0),
  grade: (id: string, correct: boolean) => call<ReviewItem>('POST', `items/${id}/grade`, { correct }),
};
