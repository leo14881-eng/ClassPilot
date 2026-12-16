// SQLite storage (Node's built-in node:sqlite, no extra packages). One file in dataDir.
// Rows keep a few indexed columns plus the full record as JSON, so the schema stays small.
// Audio files are stored on disk under dataDir/audio/<sessionId>/<index>.<ext>.

import { DatabaseSync } from 'node:sqlite';
import type { ClassSession, Line, ReviewItem, SessionReview } from '../shared/types';

export interface AudioRow {
  id: string;
  sessionId: string;
  index: number;
  startedAt: number;
  mime: string;
  path: string;
  transcript: string | null;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lines (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, t INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS lines_session ON lines(session_id, t);
      CREATE TABLE IF NOT EXISTS reviews (session_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, kind_key TEXT NOT NULL, due INTEGER NOT NULL, mastered INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS items_due ON items(mastered, due);
      CREATE UNIQUE INDEX IF NOT EXISTS items_kind_key ON items(kind_key);
      CREATE TABLE IF NOT EXISTS audio (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, idx INTEGER NOT NULL, started_at INTEGER NOT NULL, mime TEXT NOT NULL, path TEXT NOT NULL, transcript TEXT);
      CREATE INDEX IF NOT EXISTS audio_session ON audio(session_id, idx);
    `);
  }

  kvGet<T>(key: string): T | undefined {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as T) : undefined;
  }
  kvSet(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  putSession(s: ClassSession): void {
    this.db
      .prepare('INSERT INTO sessions(id, started_at, status, json) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json')
      .run(s.id, s.startedAt, s.status, JSON.stringify(s));
  }
  getSession(id: string): ClassSession | undefined {
    const r = this.db.prepare('SELECT json FROM sessions WHERE id = ?').get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  listSessions(limit = 100): ClassSession[] {
    return (this.db.prepare('SELECT json FROM sessions ORDER BY started_at DESC LIMIT ?').all(limit) as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  sessionsWithStatus(status: ClassSession['status']): ClassSession[] {
    return (this.db.prepare('SELECT json FROM sessions WHERE status = ? ORDER BY started_at').all(status) as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  putLine(l: Line): void {
    this.db
      .prepare('INSERT INTO lines(id, session_id, t, json) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
      .run(l.id, l.sessionId, l.t, JSON.stringify(l));
  }
  getLine(id: string): Line | undefined {
    const r = this.db.prepare('SELECT json FROM lines WHERE id = ?').get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  linesFor(sessionId: string): Line[] {
    return (this.db.prepare('SELECT json FROM lines WHERE session_id = ? ORDER BY t').all(sessionId) as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  putReview(r: SessionReview): void {
    this.db.prepare('INSERT INTO reviews(session_id, json) VALUES(?, ?) ON CONFLICT(session_id) DO UPDATE SET json = excluded.json').run(r.sessionId, JSON.stringify(r));
  }
  getReview(sessionId: string): SessionReview | undefined {
    const r = this.db.prepare('SELECT json FROM reviews WHERE session_id = ?').get(sessionId) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }

  /** Inserts items; an item whose type+text already exists is skipped (returns how many were new). */
  addItems(items: ReviewItem[]): number {
    const stmt = this.db.prepare('INSERT OR IGNORE INTO items(id, kind_key, due, mastered, json) VALUES(?, ?, ?, ?, ?)');
    let added = 0;
    for (const i of items) {
      const res = stmt.run(i.id, `${i.type}|${i.en.toLowerCase().trim()}`, i.due, i.mastered ? 1 : 0, JSON.stringify(i));
      added += Number(res.changes);
    }
    return added;
  }
  updateItem(i: ReviewItem): void {
    this.db.prepare('UPDATE items SET due = ?, mastered = ?, json = ? WHERE id = ?').run(i.due, i.mastered ? 1 : 0, JSON.stringify(i), i.id);
  }
  getItem(id: string): ReviewItem | undefined {
    const r = this.db.prepare('SELECT json FROM items WHERE id = ?').get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  allItems(): ReviewItem[] {
    return (this.db.prepare('SELECT json FROM items ORDER BY due').all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  dueItems(now: number, limit = 50): ReviewItem[] {
    return (this.db.prepare('SELECT json FROM items WHERE mastered = 0 AND due <= ? ORDER BY due LIMIT ?').all(now, limit) as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  itemCounts(): { total: number; mastered: number } {
    const r = this.db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(mastered), 0) AS mastered FROM items').get() as { total: number; mastered: number };
    return { total: Number(r.total), mastered: Number(r.mastered) };
  }

  /** Adds a new chunk. Returns false (and changes nothing) when a chunk with this id already exists. */
  insertAudio(a: AudioRow): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO audio(id, session_id, idx, started_at, mime, path, transcript) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.sessionId, a.index, a.startedAt, a.mime, a.path, a.transcript);
    return Number(res.changes) > 0;
  }
  setAudioTranscript(id: string, transcript: string | null): void {
    this.db.prepare('UPDATE audio SET transcript = ? WHERE id = ?').run(transcript, id);
  }
  /** Chunks of a class in recording order (start time, then index). */
  audioFor(sessionId: string): AudioRow[] {
    return (this.db.prepare('SELECT * FROM audio WHERE session_id = ? ORDER BY started_at, idx').all(sessionId) as Record<string, unknown>[]).map(toAudio);
  }
  /** Next free chunk index for a class (0 when it has none). */
  nextAudioIndex(sessionId: string): number {
    const r = this.db.prepare('SELECT MAX(idx) AS m FROM audio WHERE session_id = ?').get(sessionId) as { m: number | null } | undefined;
    return r?.m === null || r?.m === undefined ? 0 : Number(r.m) + 1;
  }
  audioOlderThan(ts: number): AudioRow[] {
    return (this.db.prepare('SELECT * FROM audio WHERE started_at < ?').all(ts) as Record<string, unknown>[]).map(toAudio);
  }
  deleteAudioRow(id: string): void {
    this.db.prepare('DELETE FROM audio WHERE id = ?').run(id);
  }

  exportAll(): Record<string, unknown> {
    const all = (table: string) => (this.db.prepare(`SELECT json FROM ${table}`).all() as { json: string }[]).map((r) => JSON.parse(r.json));
    return { exportedAt: new Date().toISOString(), sessions: all('sessions'), lines: all('lines'), reviews: all('reviews'), items: all('items') };
  }
}

function toAudio(r: Record<string, unknown>): AudioRow {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    index: Number(r.idx),
    startedAt: Number(r.started_at),
    mime: String(r.mime),
    path: String(r.path),
    transcript: r.transcript === null || r.transcript === undefined ? null : String(r.transcript),
  };
}
