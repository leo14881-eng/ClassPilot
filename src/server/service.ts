// Application logic on the server: live analysis, ask, word lookup, review items, post-class processing.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { questionPriority } from '../shared/priority';
import { askSystem, askUser, liveSystem, liveUser, reviewSystem, reviewUser, wordSystem, wordUser } from '../shared/prompts';
import { grade } from '../shared/schedule';
import { mergeUserSettings, nameList, type UserSettings } from '../shared/settings';
import { DEFAULT_TIME_ZONE, localDate, looksLikeQuestion, normalizeWord, uid } from '../shared/text';
import type { Answer, ClassSession, Line, ReviewItem, SessionReview, WordInfo } from '../shared/types';
import { extOf, type Ai } from './ai';
import type { Store } from './db';

export interface AskResult {
  answerZh: string;
  say: Answer[];
  words: Answer[];
}

interface LiveResult {
  zh?: string;
  isQuestion?: boolean;
  target?: 'you' | 'all' | 'other' | null;
  isSelf?: boolean;
  questionZh?: string;
  answers?: Answer[];
}

type Generated = Omit<SessionReview, 'sessionId' | 'createdAt' | 'transcript'>;

export class Service {
  private processing = new Set<string>();
  /** Class times (line.t) of the learner's own lines per session, for question priority. */
  private selfTimes = new Map<string, number[]>();

  constructor(
    private store: Store,
    private ai: Ai,
    private dataDir: string,
    /** The learner's time zone, used for calendar dates (not the server's zone). */
    private timeZone = DEFAULT_TIME_ZONE,
  ) {
    mkdirSync(join(dataDir, 'audio'), { recursive: true });
  }

  // ---------- settings ----------
  settings(): UserSettings {
    return mergeUserSettings(this.store.kvGet<Partial<UserSettings>>('userSettings'));
  }
  saveSettings(patch: Partial<UserSettings>): UserSettings {
    const next = mergeUserSettings({ ...this.settings(), ...patch, profile: { ...this.settings().profile, ...(patch.profile ?? {}) } });
    this.store.kvSet('userSettings', next);
    return next;
  }

  // ---------- sessions ----------
  createSession(input: Pick<ClassSession, 'school' | 'topic' | 'mode' | 'deepReview'>): ClassSession {
    const s: ClassSession = { id: uid('c'), startedAt: Date.now(), status: 'live', ...input };
    this.store.putSession(s);
    this.saveSettings({ lastSchool: input.school });
    return s;
  }

  endSession(id: string): ClassSession {
    const s = this.mustSession(id);
    s.endedAt = Date.now();
    s.status = s.deepReview ? 'processing' : 'done';
    s.statusNote = s.deepReview ? '等待整理' : undefined;
    this.store.putSession(s);
    if (s.deepReview) void this.processClass(id);
    return s;
  }

  mustSession(id: string): ClassSession {
    const s = this.store.getSession(id);
    if (!s) throw new HttpError(404, '找不到这节课');
    return s;
  }

  // ---------- live ----------
  async analyzeUtterance(sessionId: string, input: { id: string; t: number; en: string }): Promise<Line> {
    const session = this.mustSession(sessionId);
    const s = this.settings();
    const pending: Line = { id: input.id, sessionId, t: input.t, en: input.en, kind: 'pending', priority: null };
    this.store.putLine(pending);
    const recent = this.store
      .linesFor(sessionId)
      .filter((l) => l.t < input.t)
      .slice(-6)
      .map((l) => (l.kind === 'self' ? `[learner] ${l.en}` : l.en));
    let r: LiveResult = {};
    let error: string | undefined;
    try {
      r = await this.ai.chatJson<LiveResult>(
        [
          { role: 'system', content: liveSystem(s, session.mode, session.topic) },
          { role: 'user', content: liveUser(recent, input.en) },
        ],
        { purpose: 'live' },
      );
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const isSelf = !!r.isSelf;
    const isQuestion = !isSelf && (r.isQuestion ?? looksLikeQuestion(input.en));
    // Requests run in parallel and may finish in any order, so compare by when each line was
    // spoken (input.t), not by when its analysis came back: only own lines spoken before this one count.
    let selfTimes = this.selfTimes.get(sessionId);
    if (!selfTimes) {
      selfTimes = this.store
        .linesFor(sessionId)
        .filter((l) => l.kind === 'self')
        .map((l) => l.t);
      this.selfTimes.set(sessionId, selfTimes);
    }
    const priority = questionPriority({
      text: input.en,
      isQuestion,
      aiTarget: r.target ?? null,
      names: nameList(s),
      mode: session.mode,
      msSinceSelf: msSinceLastSelf(selfTimes, input.t),
    });
    if (isSelf && !selfTimes.includes(input.t)) selfTimes.push(input.t);
    const line: Line = {
      ...pending,
      zh: r.zh,
      kind: isSelf ? 'self' : isQuestion ? 'question' : 'lecture',
      priority: r.target === 'other' && priority === 'all' ? null : priority,
      questionZh: isQuestion ? r.questionZh : undefined,
      answers: isQuestion ? (r.answers ?? []).slice(0, 2) : undefined,
    };
    this.store.putLine(line);
    if (error) throw new HttpError(502, error, line);
    return line;
  }

  async ask(question: string, sessionId?: string): Promise<AskResult> {
    const session = sessionId ? this.store.getSession(sessionId) : undefined;
    const recent = sessionId ? this.store.linesFor(sessionId).slice(-10).map((l) => l.en) : [];
    const r = await this.ai.chatJson<Partial<AskResult>>(
      [
        { role: 'system', content: askSystem(this.settings()) },
        { role: 'user', content: askUser(recent, question) },
      ],
      { purpose: 'live' },
    );
    const result: AskResult = { answerZh: r.answerZh ?? '', say: r.say ?? [], words: r.words ?? [] };
    this.store.addItems([
      ...result.say.map((a) => newItem('pattern', a.en, a.zh, 'ask', session, undefined, undefined, this.timeZone)),
      ...result.words.map((a) => newItem('word', a.en, a.zh, 'ask', session, undefined, undefined, this.timeZone)),
    ]);
    return result;
  }

  async lookupWord(word: string, sentence: string, sessionId?: string): Promise<WordInfo> {
    const session = sessionId ? this.store.getSession(sessionId) : undefined;
    const info = await this.ai.chatJson<WordInfo>(
      [
        { role: 'system', content: wordSystem() },
        { role: 'user', content: wordUser(word, sentence) },
      ],
      { purpose: 'live' },
    );
    this.store.addItems([newItem('word', normalizeWord(info.word || word), info.zh, 'lookup', session, info.ipa, info.example?.en, this.timeZone)]);
    return info;
  }

  // ---------- review items ----------
  gradeItem(id: string, correct: boolean): ReviewItem {
    const item = this.store.getItem(id);
    if (!item) throw new HttpError(404, '找不到这个复习项');
    const next = grade(item, correct);
    this.store.updateItem(next);
    return next;
  }

  // ---------- audio ----------
  /**
   * Store one recorded chunk and return the index it was stored under. Never overwrites a
   * different chunk: a re-upload of the same chunk (same start time) is ignored, and a new chunk
   * whose index is already taken (e.g. the class page was reopened and counted from 0 again)
   * gets the next free index.
   */
  saveAudio(sessionId: string, index: number, startedAt: number, mime: string, body: Buffer): number {
    this.mustSession(sessionId);
    const existing = this.store.audioFor(sessionId);
    const same = existing.find((a) => a.startedAt === startedAt);
    if (same) return same.index;
    const dir = join(this.dataDir, 'audio', sessionId);
    mkdirSync(dir, { recursive: true });
    let idx = existing.some((a) => a.index === index) ? this.store.nextAudioIndex(sessionId) : index;
    for (;;) {
      const path = join(dir, `${String(idx).padStart(3, '0')}-${startedAt}.${extOf(mime)}`);
      writeFileSync(path, body);
      if (this.store.insertAudio({ id: `${sessionId}-${idx}`, sessionId, index: idx, startedAt, mime, path, transcript: null })) return idx;
      rmSync(path, { force: true });
      idx = this.store.nextAudioIndex(sessionId);
    }
  }

  /** Next chunk index a (re)opened class page should record under. */
  nextAudioIndex(sessionId: string): number {
    return this.store.nextAudioIndex(sessionId);
  }

  /**
   * Delete recordings older than the retention window. Runs at start-up and every few hours.
   * Classes still in progress, being processed, or whose processing failed (kept so "重新整理" can
   * use them) are left alone.
   */
  cleanupAudio(now = Date.now()): number {
    const days = this.settings().keepAudioDays;
    const keep = new Set<ClassSession['status']>(['live', 'processing', 'failed']);
    const old = this.store.audioOlderThan(now - days * 86_400_000).filter((a) => {
      const status = this.store.getSession(a.sessionId)?.status;
      return !status || !keep.has(status);
    });
    for (const a of old) {
      rmSync(a.path, { force: true });
      this.store.deleteAudioRow(a.id);
    }
    return old.length;
  }

  // ---------- post-class ----------
  /** Resume any class left mid-processing (e.g. after a restart). */
  resumeProcessing(): void {
    for (const s of this.store.sessionsWithStatus('processing')) void this.processClass(s.id);
  }

  async processClass(sessionId: string): Promise<void> {
    if (this.processing.has(sessionId)) return;
    this.processing.add(sessionId);
    const session = this.store.getSession(sessionId);
    if (!session) return;
    const set = (status: ClassSession['status'], note?: string) => {
      session.status = status;
      session.statusNote = note;
      this.store.putSession(session);
    };
    try {
      const chunks = this.store.audioFor(sessionId);
      let parts: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i];
        if (c.transcript === null) {
          set('processing', `转写录音 ${i + 1}/${chunks.length}`);
          c.transcript = await this.ai.transcribe(readFileSync(c.path), c.mime);
          this.store.setAudioTranscript(c.id, c.transcript);
        }
        parts.push(c.transcript);
      }
      const lines = this.store.linesFor(sessionId);
      if (!parts.join('').trim()) parts = lines.map((l) => l.en);
      const transcript = parts.join('\n');
      if (!transcript.trim()) {
        set('done', '这节课没有可整理的内容');
        return;
      }
      set('processing', '整理复习内容');
      const s = this.settings();
      const g = await this.ai.chatJson<Partial<Generated>>(
        [
          { role: 'system', content: reviewSystem(s) },
          { role: 'user', content: reviewUser(transcript, lines.filter((l) => l.kind === 'self').map((l) => l.en), session.topic, session.school) },
        ],
        { purpose: 'deep' },
      );
      const review: SessionReview = {
        sessionId,
        createdAt: Date.now(),
        summaryZh: g.summaryZh ?? '',
        points: g.points ?? [],
        vocab: g.vocab ?? [],
        questions: g.questions ?? [],
        myCorrections: g.myCorrections ?? [],
        dialogues: g.dialogues ?? [],
        transcript: parts
          .flatMap((p) => p.split(/(?<=[.?!])\s+/))
          .filter((x) => x.trim())
          .map((en) => ({ speaker: '', en })),
      };
      this.store.putReview(review);
      this.store.addItems(itemsFrom(review, session, this.timeZone));
      if (s.keepAudioDays === 0) {
        for (const c of chunks) {
          rmSync(c.path, { force: true });
          this.store.deleteAudioRow(c.id);
        }
      }
      set('done');
    } catch (e) {
      set('failed', e instanceof Error ? e.message : String(e));
    } finally {
      this.processing.delete(sessionId);
    }
  }
}

/**
 * Milliseconds between `t` and the learner's latest own line spoken before it, or null when
 * there is none. Lines spoken after `t` (negative gaps) never count.
 */
export function msSinceLastSelf(selfTimes: number[], t: number): number | null {
  let best: number | null = null;
  for (const s of selfTimes) {
    const d = t - s;
    if (d >= 0 && (best === null || d < best)) best = d;
  }
  return best;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: unknown,
  ) {
    super(message);
  }
}

export function newItem(
  type: ReviewItem['type'],
  en: string,
  zh: string,
  origin: ReviewItem['source']['origin'],
  session?: ClassSession,
  ipa?: string,
  note?: string,
  timeZone = DEFAULT_TIME_ZONE,
): ReviewItem {
  const now = Date.now();
  return {
    id: uid('i'),
    type,
    en: en.trim(),
    zh,
    ipa,
    note,
    source: { sessionId: session?.id, school: session?.school, date: localDate(session?.startedAt ?? now, timeZone), origin },
    correctStreak: 0,
    lapses: 0,
    due: now,
    mastered: false,
    createdAt: now,
  };
}

export function itemsFrom(r: SessionReview, session: ClassSession, timeZone = DEFAULT_TIME_ZONE): ReviewItem[] {
  const out: ReviewItem[] = [];
  r.vocab.forEach((v) => out.push(newItem('word', v.en, v.zh, 'class', session, v.ipa, v.example, timeZone)));
  r.points.forEach((p) => p.examples.slice(0, 1).forEach((ex) => out.push(newItem('pattern', ex, p.detailZh, 'class', session, undefined, p.title, timeZone))));
  r.questions.forEach((q) => {
    const a = q.answers?.[0];
    if (a) out.push(newItem('question', a.en, `${q.zh}（用英文回答）`, 'class', session, undefined, q.en, timeZone));
  });
  r.myCorrections.forEach((c) => out.push(newItem('correction', c.better, `改正：${c.said}`, 'class', session, undefined, c.whyZh, timeZone)));
  return out;
}
