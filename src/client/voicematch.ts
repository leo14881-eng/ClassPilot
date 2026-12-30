// "Which sentences did I say?" for a class whose recording is still on this phone: cut the recording at the
// captions' times and compare each piece with the learner's voice. Runs on the phone; only the answers are sent.

import { VoiceSession, VP_RATE, type Verdict, type VoicePrint } from '../shared/voiceprint';
import type { ClassSession, Line } from '../shared/types';
import type { LocalChunk } from './localaudio';

export async function matchVoices(session: ClassSession, lines: Line[], chunks: LocalChunk[], vp: VoicePrint, onProgress: (done: number, total: number) => void): Promise<Record<string, Verdict>> {
  const vs = new VoiceSession(vp);
  const spoken = lines.filter((l) => l.en).sort((a, b) => a.t - b.t);
  let readable = 0;
  for (const [i, c] of chunks.entries()) {
    onProgress(i, chunks.length);
    // Decoding into a 12 kHz context also resamples. One chunk at a time: a whole class would not fit in memory.
    const ctx = new OfflineAudioContext(1, 1, VP_RATE);
    let pcm: Float32Array;
    try {
      pcm = (await ctx.decodeAudioData(await c.blob.arrayBuffer())).getChannelData(0);
      readable++;
    } catch {
      continue; // a broken piece: skip it
    }
    const from = c.startedAt - session.startedAt;
    const to = from + (pcm.length / VP_RATE) * 1000;
    for (const [k, l] of spoken.entries()) {
      if (l.t < from || l.t >= to) continue;
      const end = Math.min(to, l.t + 12_000, spoken[k + 1]?.t ?? Infinity);
      vs.add(l.id, pcm.slice(Math.floor(((l.t - from) * VP_RATE) / 1000), Math.floor(((end - from) * VP_RATE) / 1000)));
    }
    await new Promise((r) => setTimeout(r, 0)); // let the page draw
  }
  if (chunks.length && !readable) throw new Error('这节课的录音读不出来');
  vs.refit();
  return Object.fromEntries(vs.ids().map((id) => [id, vs.verdict(id)]));
}
