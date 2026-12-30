// Synthetic voices and WAV files for the voice tests.

import { mulaw } from '../src/client/voice';
import { VP_RATE } from '../src/shared/voiceprint';

/** pitch in Hz and a vocal-tract length factor: what makes two voices differ. */
export function speak(pitch: number, tract: number, secs: number, seed: number, noise = 0.003): Float32Array {
  let r = seed;
  const rnd = () => (r = (Math.imul(r, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
  const vowels = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [570, 840, 2410]];
  const out = new Float32Array(Math.floor(secs * VP_RATE));
  let st = [0, 0, 0, 0, 0, 0];
  let v = vowels[0];
  let ph = 0;
  for (let i = 0; i < out.length; i++) {
    if (i % 1800 === 0) v = vowels[Math.floor(rnd() * vowels.length) % vowels.length].map((f) => f * tract * (0.96 + rnd() * 0.08));
    ph += pitch / VP_RATE;
    let x = 0;
    if (ph >= 1) ((ph -= 1), (x = 1));
    x += (rnd() - 0.5) * 0.05;
    let y = 0;
    const nx = [...st];
    for (let k = 0; k < 3; k++) {
      const R = Math.exp((-Math.PI * (80 + 40 * k)) / VP_RATE);
      const a = 2 * R * Math.cos((2 * Math.PI * v[k]) / VP_RATE);
      const q = x + a * st[k * 2] - R * R * st[k * 2 + 1];
      nx[k * 2 + 1] = st[k * 2];
      nx[k * 2] = q;
      y += q / (k + 1);
    }
    st = nx;
    out[i] = y * 0.05 + (rnd() - 0.5) * noise;
  }
  return out;
}

export function wav(kind: 1 | 7, rate: number, x: Float32Array): Uint8Array {
  const w = kind === 1 ? 2 : 1;
  const b = Buffer.alloc(44 + x.length * w);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + x.length * w, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(kind, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * w, 28);
  b.writeUInt16LE(w, 32);
  b.writeUInt16LE(w * 8, 34);
  b.write('data', 36);
  b.writeUInt32LE(x.length * w, 40);
  x.forEach((v, i) => (kind === 1 ? b.writeInt16LE(Math.round(v * 32767), 44 + i * 2) : b.writeUInt8(mulaw(v), 44 + i)));
  return b;
}
