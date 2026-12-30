// Whose voice is it? Synthetic "speakers" (a buzzing source through fixed resonances) stand in for people.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enrol, resample, VoiceSession, VP_RATE, wavToPcm } from '../src/shared/voiceprint';
import { speak, wav } from './voices';
import { withVoice } from '../src/server/service';
import type { Line } from '../src/shared/types';

test('a class: the learner is recognised, the teacher and a classmate are not', () => {
  const vs = new VoiceSession(enrol(speak(120, 1, 30, 1)));
  const truth: Record<string, boolean> = {};
  for (let i = 0; i < 60; i++) {
    const me = i % 7 === 3;
    truth[`l${i}`] = me;
    vs.add(`l${i}`, me ? speak(120, 1, 3, 100 + i, 0.01) : i % 5 ? speak(210, 1.17, 3, 200 + i, 0.01) : speak(150, 0.86, 3, 300 + i, 0.01));
  }
  vs.refit();
  const ids = Object.keys(truth);
  assert.equal(ids.filter((id) => !truth[id] && vs.verdict(id) === 'me').length, 0, 'nobody else is taken for the learner');
  const mine = ids.filter((id) => truth[id]);
  assert.ok(mine.filter((id) => vs.verdict(id) === 'me').length >= mine.length * 0.6);
  assert.equal(mine.filter((id) => vs.verdict(id) === 'other').length, 0);
});

test('before enough of the class was heard, and for very short sounds, nothing is claimed', () => {
  const vs = new VoiceSession(enrol(speak(120, 1, 30, 1)));
  vs.add('a', speak(120, 1, 2, 5));
  assert.equal(vs.verdict('a'), 'unsure');
  vs.add('b', speak(120, 1, 0.3, 6));
  assert.equal(vs.has('b'), false);
  assert.equal(vs.verdict('nope'), 'unsure');
});

test('a recording that is too short is refused with a clear message', () => {
  assert.throws(() => enrol(speak(120, 1, 5, 1)), /太短/);
  assert.throws(() => enrol(new Float32Array(0)), /太短/);
});

test('both kinds of WAV the phone sends are read; anything else is ignored', () => {
  const x = Float32Array.from({ length: 1600 }, (_, i) => Math.sin(i / 9) * 0.5);
  const a = wavToPcm(wav(1, 16_000, x));
  assert.equal(a.length, 1200);
  assert.ok(Math.abs(a[300] - x[400]) < 0.01);
  const c = wavToPcm(wav(7, VP_RATE, x));
  assert.equal(c.length, 1600);
  assert.ok(Math.max(...c.map((v, i) => Math.abs(v - x[i]))) < 0.03);
  assert.equal(wavToPcm(new Uint8Array(100)).length, 0);
  assert.equal(resample(x, VP_RATE), x);
});

test('marking a line as mine or not mine', () => {
  const q: Line = { id: 'l', sessionId: 's', t: 0, en: 'What is hard for you in English?', zh: '难', kind: 'question', priority: 'you', answers: [{ en: 'a', zh: 'b' }] };
  const mine = withVoice(q, 'me');
  assert.deepEqual([mine.kind, mine.priority, mine.answers], ['self', null, undefined]);
  assert.deepEqual([withVoice(mine, 'other').kind, withVoice({ ...mine, en: 'I like coffee.' }, 'other').kind], ['question', 'lecture']);
  assert.equal(withVoice(q, 'other').priority, 'you');
});
