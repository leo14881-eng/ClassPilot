// Is this sentence the learner speaking? A small speaker check in plain TypeScript (no packages, no model file):
// mel-cepstral features of a sentence are scored against a Gaussian mixture of the learner's own voice (made from a
// ~30 s enrolment) and against a "somebody else" mixture (other people heard in the same class).
// It judges the sound of the voice, not the words or the accent. Short or unclear sentences return "unsure".

export const VP_RATE = 12_000;
const WIN = 300; // 25 ms
const HOP = 150; // 12.5 ms (enough for scoring, half the work of 10 ms)
const NFFT = 512;
const NMEL = 26;
export const NCEP = 16;

/** Diagonal Gaussian mixture: weights, means and variances, row per component. */
export interface Gmm {
  w: number[];
  m: number[][];
  v: number[][];
}

const mel = (f: number) => 2595 * Math.log10(1 + f / 700);
const inv = (m: number) => 700 * (10 ** (m / 2595) - 1);

const HAMMING = Float64Array.from({ length: WIN }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (WIN - 1)));
const FILTERS: { from: number; w: number[] }[] = (() => {
  const lo = mel(120);
  const hi = mel(5600);
  const pts = Array.from({ length: NMEL + 2 }, (_, i) => (inv(lo + ((hi - lo) * i) / (NMEL + 1)) * NFFT) / VP_RATE);
  return Array.from({ length: NMEL }, (_, k) => {
    const [a, b, c] = [pts[k], pts[k + 1], pts[k + 2]];
    const from = Math.ceil(a);
    const w: number[] = [];
    for (let i = from; i <= Math.floor(c); i++) w.push(i <= b ? (i - a) / (b - a) : (c - i) / (c - b));
    return { from, w };
  });
})();
const DCT = Array.from({ length: NCEP }, (_, n) => Array.from({ length: NMEL }, (_, k) => Math.cos((Math.PI * (n + 1) * (k + 0.5)) / NMEL) * Math.sqrt(2 / NMEL)));

/** In-place radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let k = 0; k < len / 2; k++) {
      const c = Math.cos(ang * k);
      const s = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + len / 2;
        const xr = re[j] * c - im[j] * s;
        const xi = re[j] * s + im[j] * c;
        re[j] = re[i] - xr;
        im[j] = im[i] - xi;
        re[i] += xr;
        im[i] += xi;
      }
    }
  }
}

/** Cepstral features of the voiced frames (quiet frames are dropped: they describe the room, not the voice). */
export function features(pcm: Float32Array): number[][] {
  const n = Math.floor((pcm.length - WIN) / HOP) + 1;
  if (n < 10) return [];
  const energy = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let e = 0;
    for (let i = f * HOP; i < f * HOP + WIN; i++) e += pcm[i] * pcm[i];
    energy[f] = 10 * Math.log10(e / WIN + 1e-10);
  }
  const top = [...energy].sort((a, b) => b - a)[Math.floor(n * 0.05)];
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const out: number[][] = [];
  const logs = new Float64Array(NMEL);
  for (let f = 0; f < n; f++) {
    if (energy[f] < top - 25 || energy[f] < -65) continue;
    re.fill(0);
    im.fill(0);
    const o = f * HOP;
    for (let i = 0; i < WIN; i++) re[i] = (pcm[o + i] - 0.97 * (pcm[o + i - 1] ?? 0)) * HAMMING[i];
    fft(re, im);
    for (let k = 0; k < NMEL; k++) {
      const { from, w } = FILTERS[k];
      let s = 0;
      for (let i = 0; i < w.length; i++) s += w[i] * (re[from + i] ** 2 + im[from + i] ** 2);
      logs[k] = Math.log(s + 1e-9);
    }
    out.push(DCT.map((row) => row.reduce((a, c, k) => a + c * logs[k], 0)));
  }
  return out;
}

/** Seconds of actual voice in a feature list. */
export const voicedSeconds = (x: number[][]) => (x.length * HOP) / VP_RATE;

/** Fit a mixture with k-means then EM. Deterministic (no random numbers), so results can be tested. */
export function fitGmm(x: number[][], k: number, iters = 12): Gmm {
  const d = x[0].length;
  const mean = Array.from({ length: d }, (_, j) => x.reduce((a, r) => a + r[j], 0) / x.length);
  const vari = Array.from({ length: d }, (_, j) => x.reduce((a, r) => a + (r[j] - mean[j]) ** 2, 0) / x.length + 1e-3);
  let m = Array.from({ length: k }, (_, c) => [...x[Math.floor(((c + 0.5) * x.length) / k)]]);
  for (let it = 0; it < 6; it++) {
    const sum = m.map(() => new Array<number>(d).fill(0));
    const cnt = new Array<number>(k).fill(0);
    for (const r of x) {
      let best = 0;
      let bd = Infinity;
      m.forEach((c, i) => {
        let q = 0;
        for (let j = 0; j < d; j++) q += (r[j] - c[j]) ** 2 / vari[j];
        if (q < bd) [bd, best] = [q, i];
      });
      cnt[best]++;
      for (let j = 0; j < d; j++) sum[best][j] += r[j];
    }
    m = m.map((c, i) => (cnt[i] ? sum[i].map((s) => s / cnt[i]) : c));
  }
  let g: Gmm = { w: new Array<number>(k).fill(1 / k), m, v: m.map(() => [...vari]) };
  for (let it = 0; it < iters; it++) {
    const w = new Array<number>(k).fill(1e-6);
    const s1 = m.map(() => new Array<number>(d).fill(0));
    const s2 = m.map(() => new Array<number>(d).fill(0));
    for (const r of x) {
      const lp = compLogs(g, r);
      const t = logSum(lp);
      for (let c = 0; c < k; c++) {
        const p = Math.exp(lp[c] - t);
        if (p < 1e-6) continue;
        w[c] += p;
        for (let j = 0; j < d; j++) {
          s1[c][j] += p * r[j];
          s2[c][j] += p * r[j] * r[j];
        }
      }
    }
    // Means and variances lean towards the overall ones when a component has few frames (short enrolment).
    const R = 8;
    g = {
      w: w.map((q) => q / x.length),
      m: w.map((q, c) => s1[c].map((s, j) => (s + R * g.m[c][j]) / (q + R))),
      v: w.map((q, c) =>
        s2[c].map((s, j) => {
          const mu = s1[c][j] / q;
          return Math.max(0.1 * vari[j], (Math.max(0, s - q * mu * mu) + R * vari[j]) / (q + R));
        }),
      ),
    };
  }
  return g;
}

function compLogs(g: Gmm, r: number[]): number[] {
  return g.w.map((w, c) => {
    let q = Math.log(w + 1e-12);
    const m = g.m[c];
    const v = g.v[c];
    for (let j = 0; j < r.length; j++) q -= 0.5 * ((r[j] - m[j]) ** 2 / v[j] + Math.log(2 * Math.PI * v[j]));
    return q;
  });
}

function logSum(a: number[]): number {
  const m = Math.max(...a);
  return m + Math.log(a.reduce((s, x) => s + Math.exp(x - m), 0));
}

/** Average log-likelihood per frame. */
export function logLik(g: Gmm, x: number[][]): number {
  return x.reduce((a, r) => a + logSum(compLogs(g, r)), 0) / Math.max(1, x.length);
}

// ---------- enrolment and per-class decisions ----------

export interface VoicePrint {
  /** Model format, so a later change can ask for a new recording instead of misreading the old one. */
  version: 1;
  model: Gmm;
  /** Features kept (thinned) from the enrolment, used to calibrate the score in each class. */
  sample: number[][];
  seconds: number;
  createdAt: number;
}

export const MIN_ENROL_S = 12;

const NOISE: [db: number, pole: number][] = [[24, 0.9], [16, 0.9], [16, 0], [9, 0.9]];

/** The recording with steady noise added, `db` below the voice (pole 0 = hiss, 0.9 = low rumble like a fan). */
function noisy(pcm: Float32Array, [db, pole]: [number, number]): Float32Array {
  let sq = 0;
  for (const v of pcm) sq += v * v;
  const amp = Math.sqrt(sq / pcm.length) * 10 ** (-db / 20) * Math.sqrt(1 - pole * pole) * Math.sqrt(3);
  let seed = 1;
  let p = 0;
  return pcm.map((v) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; // fixed sequence: same recording, same result
    p = pole * p + (seed / 0x40000000 - 1);
    return v + amp * p;
  });
}

export function enrol(pcm: Float32Array, now = Date.now()): VoicePrint {
  const x = features(pcm);
  const seconds = Math.round(voicedSeconds(x));
  if (voicedSeconds(x) < MIN_ENROL_S) throw new Error(`只听到约 ${seconds} 秒说话声，太短了，请靠近手机再读一次`);
  const round = (r: number[]) => r.map((q) => Math.round(q * 1e4) / 1e4);
  // The recording is made in a quiet room, the class is not: learn the voice at several noise levels.
  const all = [x, ...NOISE.map((n) => features(noisy(pcm, n)))];
  const g = fitGmm(all.flat(), 16);
  return { version: 1, model: { w: g.w, m: g.m.map(round), v: g.v.map(round) }, sample: x.slice(0, 2400).map(round), seconds, createdAt: now };
}

export type Verdict = 'me' | 'other' | 'unsure';

const PIECE = 200; // 2.5 s of frames
const MIN_FRAMES = 48; // 0.6 s of voice
const BG_FRAMES = 2400; // about 30 s of other people is enough for a background model
const BG_FIRST = 640; // ...and 8 s is the least to start deciding
// Room noise and distance pull every score of a class down, but the learner still scores highest. So sentences are
// compared with the best matches of this class, not with a fixed number.
const TOP_MIN = 0.25; // nobody in this class sounds enough like the enrolment: decide nothing
const ME = 0.85;
const OTHER = 0.6;

/** Collects the sentences of one class and decides which are the learner's. Decisions improve as others speak. */
export class VoiceSession {
  private seg = new Map<string, { x: Float32Array; n: number; own: number; other?: number }>();
  private bg: Gmm | null = null;
  private lo = 0;
  private hi = 1;
  private total = 0;
  private nextFit = BG_FIRST;

  constructor(private vp: VoicePrint) {}

  /** Add one sentence. Returns true when the background model was rebuilt (earlier verdicts may have changed). */
  add(id: string, pcm: Float32Array): boolean {
    const f = features(pcm);
    if (f.length < MIN_FRAMES || this.seg.has(id)) return false;
    const x = new Float32Array(f.length * NCEP);
    f.forEach((r, i) => x.set(r, i * NCEP));
    this.seg.set(id, { x, n: f.length, own: logLik(this.vp.model, rows({ x, n: f.length })) });
    this.total += f.length;
    this.topCache = null;
    if (this.total < this.nextFit) return false;
    this.nextFit = this.total * 1.6;
    this.refit();
    return true;
  }

  has(id: string): boolean {
    return this.seg.has(id);
  }

  ids(): string[] {
    return [...this.seg.keys()];
  }

  /** 0 = sounds like the others in this class, 1 = sounds like the enrolment recording; null = cannot say yet. */
  score(id: string): number | null {
    const s = this.seg.get(id);
    if (!s || !this.bg) return null;
    return (s.own - (s.other ??= logLik(this.bg, rows(s))) - this.lo) / (this.hi - this.lo);
  }

  verdict(id: string): Verdict {
    const p = this.score(id);
    if (p === null) return 'unsure';
    const top = this.top();
    if (p <= Math.max(0.1, OTHER * top)) return 'other';
    return top >= TOP_MIN && p >= ME * top ? 'me' : 'unsure';
  }

  /** Middle one of the 5 best-matching sentences of this class so far. */
  private top(): number {
    this.topCache ??= this.ids()
      .map((id) => this.score(id) ?? 0)
      .sort((a, b) => b - a)
      .slice(0, 5)
      .at(Math.min(2, this.seg.size - 1)) ?? 0;
    return this.topCache;
  }
  private topCache: number | null = null;

  /** Rebuild the "somebody else" model from this class, leaving out what already sounds like the learner. */
  refit(): void {
    this.topCache = null;
    for (let round = 0; round < 3; round++) {
      let use = [...this.seg.entries()];
      if (this.bg) {
        const rest = use.filter(([id]) => (this.score(id) ?? 0) < 0.5);
        if (rest.reduce((a, [, s]) => a + s.n, 0) >= BG_FIRST / 2) use = rest;
      }
      const n = use.reduce((a, [, s]) => a + s.n, 0);
      if (n < BG_FIRST / 2) return;
      const step = Math.max(1, n / BG_FRAMES);
      const x: number[][] = [];
      let at = 0;
      let next = 0;
      for (const [, s] of use) {
        for (; next < at + s.n; next += step) {
          const i = Math.floor(next - at);
          x.push(Array.from(s.x.subarray(i * NCEP, (i + 1) * NCEP)));
        }
        at += s.n;
      }
      this.bg = fitGmm(x, 12, 6);
      for (const s of this.seg.values()) delete s.other;
      const mean = (list: number[]) => list.reduce((a, q) => a + q, 0) / Math.max(1, list.length);
      const diff = (y: number[][]) => logLik(this.vp.model, y) - logLik(this.bg!, y);
      this.hi = mean(pieces(this.vp.sample).map(diff));
      this.lo = mean(pieces(x).map(diff));
      if (this.hi - this.lo < 1) {
        this.bg = null; // the others cannot be told apart from the learner by sound: say nothing
        return;
      }
    }
  }
}

/** Up to 160 evenly spread frames (2 s of voice): enough to score a sentence, and keeps long classes fast. */
function rows(s: { x: Float32Array; n: number }): number[][] {
  const k = Math.min(160, s.n);
  return Array.from({ length: k }, (_, j) => {
    const i = Math.floor((j * s.n) / k);
    return Array.from(s.x.subarray(i * NCEP, (i + 1) * NCEP));
  });
}

function pieces(x: number[][]): number[][][] {
  const out: number[][][] = [];
  for (let i = 0; i + PIECE / 2 <= x.length; i += PIECE) out.push(x.slice(i, i + PIECE));
  return out;
}

/** Decode a PCM16 or 8-bit mu-law WAV (what the phone sends) to mono samples at VP_RATE. */
export function wavToPcm(b: Uint8Array): Float32Array {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return new Float32Array(0);
  let fmt = -1;
  for (let off = 12; off + 8 <= b.length; ) {
    const len = v.getUint32(off + 4, true);
    if (tag(off) === 'fmt ') fmt = off + 8;
    if (tag(off) === 'data' && fmt > 0) {
      const kind = v.getUint16(fmt, true);
      const rate = v.getUint32(fmt + 4, true);
      const bits = v.getUint16(fmt + 14, true);
      if (v.getUint16(fmt + 2, true) !== 1 || !rate) return new Float32Array(0);
      const bytes = Math.min(len, b.length - off - 8);
      const o = off + 8;
      if (kind === 1 && bits === 16) return resample(Float32Array.from({ length: bytes >> 1 }, (_, i) => v.getInt16(o + i * 2, true) / 32768), rate);
      if (kind === 7 && bits === 8) return resample(Float32Array.from({ length: bytes }, (_, i) => unmulaw(b[o + i])), rate);
      return new Float32Array(0);
    }
    off += 8 + len + (len % 2);
  }
  return new Float32Array(0);
}

function unmulaw(q: number): number {
  const u = ~q & 0xff;
  const mag = ((((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 7)) - 0x84;
  return (u & 0x80 ? -mag : mag) / 32768;
}

/** Linear resampling, the same way the phone makes its class clips, so enrolment and class sound alike. */
export function resample(x: Float32Array, rate: number): Float32Array {
  if (rate === VP_RATE) return x;
  const r = rate / VP_RATE;
  return Float32Array.from({ length: Math.floor(x.length / r) }, (_, i) => {
    const p = i * r;
    const a = Math.floor(p);
    return x[a] + ((x[a + 1] ?? x[a]) - x[a]) * (p - a);
  });
}
