// Shared data model. Everything is stored locally in IndexedDB (see storage/db.ts).

export type School = 'ILA' | 'WSE' | 'ENG';
export const SCHOOLS: { id: School; name: string }[] = [
  { id: 'WSE', name: 'WSE' },
  { id: 'ENG', name: 'ENG' },
  { id: 'ILA', name: 'ILA' },
];
export const schoolOf = (x: unknown): School => SCHOOLS.find((s) => s.id === x)?.id ?? 'ILA';
export type Mode = 'class' | 'chat';

export interface ClassSession {
  id: string;
  school: School;
  topic: string;
  mode: Mode;
  startedAt: number;
  endedAt?: number;
  status: 'live' | 'processing' | 'done' | 'failed';
  /** Human-readable progress or error for post-class processing. */
  statusNote?: string;
  /** Set when moved to the bin; restorable for 30 days. */
  deletedAt?: number;
  /** Last time a line or audio chunk arrived (ms). Used to tell a class in progress from one left open. */
  lastActivityAt?: number;
  /** Whether post-class transcription + review generation should run for this class. */
  deepReview: boolean;
  /** The review was made from a whole-class recording imported afterwards (e.g. iPhone Voice Memos). */
  importedAudio?: boolean;
}

export interface Answer {
  en: string;
  zh: string;
}

export interface Line {
  id: string;
  sessionId: string;
  /** Milliseconds since the class started. */
  t: number;
  en: string;
  zh?: string;
  /** 'self' = judged to be the user speaking. */
  kind: 'lecture' | 'question' | 'self' | 'pending';
  /** Who spoke, by the sound of the voice (see shared/voiceprint.ts); `voiceManual` = corrected by the learner. */
  voice?: 'me' | 'other';
  voiceManual?: boolean;
  /** Mode at the time this line was heard (the user can switch between class and conversation mid-class). */
  mode?: Mode;
  /** you = asked to the learner; all = to the group; other = to another classmate (answers still shown, greyed). */
  priority: 'you' | 'all' | 'other' | null;
  questionZh?: string;
  answers?: Answer[];
}

export interface WordInfo {
  word: string;
  ipa: string;
  pos: string;
  zh: string;
  explain: string;
  example: Answer;
  inContext: string;
}

export type ItemType = 'word' | 'phrase' | 'pattern' | 'question' | 'correction' | 'dialogue';

export interface ReviewItem {
  id: string;
  type: ItemType;
  /** The English the user must be able to produce. */
  en: string;
  /** The Chinese prompt shown when practising. */
  zh: string;
  ipa?: string;
  note?: string;
  source: { sessionId?: string; school?: School; date: string; origin: 'class' | 'lookup' | 'ask' | 'import' | 'plan' | 'talk' };
  correctStreak: number;
  lapses: number;
  due: number;
  mastered: boolean;
  createdAt: number;
}

export interface SessionReview {
  sessionId: string;
  createdAt: number;
  summaryZh: string;
  points: { title: string; detailZh: string; examples: string[] }[];
  vocab: { en: string; ipa: string; zh: string; example: string }[];
  questions: { asker: 'teacher' | 'classmate'; en: string; zh: string; answers: Answer[] }[];
  myCorrections: { said: string; better: string; whyZh: string }[];
  dialogues: { titleZh: string; turns: { speaker: string; en: string; zh: string }[] }[];
  transcript: { speaker: string; en: string }[];
}

export interface AudioChunk {
  id: string;
  sessionId: string;
  index: number;
  startedAt: number;
  mime: string;
  blob: Blob;
  transcript?: string;
}

export type WordCategory = 'life' | 'travel' | 'hospital' | 'work';

export interface PlanWord {
  en: string;
  ipa: string;
  zh: string;
  category: WordCategory;
  example: string;
  exampleZh: string;
}

/** One day of the plan, generated once and kept. */
export interface PlanDay {
  /** Set once the missing words of a short day were asked for (so it is not retried on every visit). */
  toppedUp?: boolean;
  date: string;
  words: PlanWord[];
  createdAt: number;
}

/** A scored conversation: daily scenario practice or the Sunday test. */
export interface Score {
  id: string;
  kind: 'scenario' | 'test';
  scenarioId: string;
  date: string;
  createdAt: number;
  total: number;
  grammar: number;
  vocabulary: number;
  fluency: number;
  understanding: number;
  pass: boolean;
  learnerTurns: number;
  commentZh: string;
  strengthsZh: string[];
  improveZh: string[];
}
