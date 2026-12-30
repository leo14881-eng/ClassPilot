// Settings card: record the learner's voice once, so class captions can mark what he said.

import { api } from '../api';
import { h, icon, replace, toast } from '../dom';
import { VoiceCapture } from '../voice';

const READ = [
  "Hi, my name is Kevin. I'm from Wuhan, China. I live in Ho Chi Minh City, Vietnam.",
  'I am a Java developer. I write code every day, and I study English for four hours every day.',
  'My biggest challenge is asking questions and listening. So I will study more.',
  'When I feel tired, I sleep or take a nap. Then I study again.',
  'How many hours do you study English every day? What is hard for you in English?',
];
const SECONDS = 45;

export function voiceCard(): { el: HTMLElement; dispose: () => void } {
  const el = h('div', { class: 'card' }, h('div', { class: 'muted small' }, '加载中…'));
  const mic = new VoiceCapture();
  let timer: number | undefined;
  let gone = false;

  const paint = (savedAt: number | null) => {
    if (gone) return;
    const d = savedAt ? new Date(savedAt) : null;
    replace(
      el,
      h('b', null, '我的声音'),
      h('div', { class: 'small muted' }, d ? `已录好（${d.getMonth() + 1}月${d.getDate()}日）。上课时会认出哪句是你说的。认得不准，可以在教室里重录一次。` : '录一次你的声音，上课时就能认出哪句是你说的。只保存声音特征，不保存录音。'),
      h('button', { class: savedAt ? 'btn' : 'btn primary', onClick: () => void record(savedAt) }, icon('mic', 18), savedAt ? '重新录' : '开始录音'),
      savedAt
        ? h('button', { class: 'btn', onClick: () => api.forgetVoice().then(() => (toast('已删除你的声音特征'), paint(null)), (e: Error) => toast(e.message)) }, '删除我的声音')
        : null,
    );
  };

  const record = async (savedAt: number | null) => {
    let left = SECONDS;
    const count = h('div', { class: 'small muted' }, '');
    const tick = () => (count.textContent = `正在录音，还有 ${left} 秒。读完了可以从头再读一遍。`);
    const done = h('button', { class: 'btn primary', onClick: () => mic.finish() }, '读完了');
    replace(el, h('b', null, '用平时上课的声音，把下面的话读出来'), ...READ.map((t) => h('div', { class: 'en', style: 'font-size:18px;line-height:1.5' }, t)), count, done);
    tick();
    timer = window.setInterval(() => ((left = Math.max(0, left - 1)), tick()), 1000);
    try {
      const wav = await mic.record({ silenceMs: SECONDS * 1000, maxMs: SECONDS * 1000, keepQuiet: true });
      window.clearInterval(timer);
      if (gone) return;
      if (!wav) throw new Error('没有录到声音，请再试一次');
      count.textContent = '正在分析你的声音…';
      done.remove();
      const r = await api.enrolVoice(wav);
      toast('你的声音录好了');
      paint(r.createdAt);
    } catch (e) {
      window.clearInterval(timer);
      toast(e instanceof Error ? e.message : String(e));
      paint(savedAt);
    }
  };

  api.voicePrint().then(
    (v) => paint(v?.createdAt ?? null),
    (e: Error) => replace(el, h('div', { class: 'err' }, e.message)),
  );
  return {
    el,
    dispose: () => {
      gone = true;
      window.clearInterval(timer);
      mic.release();
    },
  };
}
