// Review: list of classes, one class's review material, and a simple practice queue
// (Chinese prompt -> type or say the English -> checked automatically -> answer shown; wrong = retest; 3 right in a row = mastered).

import { matchVoices } from '../../voicematch';
import type { ClassSession, Line, ReviewItem, SessionReview } from '../../../shared/types';
import { api } from '../../api';
import { speak } from '../../device';
import { classMarkdown, classMarkdownName } from '../../../shared/markdown';
import { copyText, h, icon, replace, toast } from '../../dom';
import { VoiceCapture } from '../../voice';
import { chunksFor, localClasses } from '../../localaudio';
import { go } from '../router';
import { bottomNav } from '../nav';
import { answerBlock, speakBtn } from '../sheets';
import { statusBadge } from './home';
import { importRecordingButton, VOICE_MEMO_STEPS } from '../importrec';

function header(title: string, back: string): HTMLElement {
  return h('div', { class: 'row' }, h('button', { class: 'btn icon', 'aria-label': '返回', onClick: () => go(back) }, icon('back')), h('h2', { class: 'en' }, title));
}

export function reviewListScreen(): HTMLElement {
  const list = h('div', { class: 'col' }, h('div', { class: 'muted small' }, '加载中…'));
  const due = h('div', { class: 'card' }, h('div', { class: 'muted small' }, '加载中…'));
  void api.dueItems().then((items) => {
    replace(
      due,
      h('div', { class: 'between' }, h('b', null, '到期复习'), h('span', { class: 'en', style: 'font-variant-numeric:tabular-nums' }, `${items.length}`)),
      h('div', { class: 'small muted' }, '看中文，打字或说出英文，自动判对错；错了等一下再考，同一个连对 3 次算掌握'),
      h('button', { class: 'btn primary', disabled: items.length === 0, onClick: () => practice(items, '复习', () => go('review')) }, items.length ? '开始复习' : '今天没有到期的内容'),
    );
  });
  const orphans = h('div', { class: 'col' });
  const load = () =>
    api.sessions().then((sessions) => {
      replace(list, ...(sessions.length ? sessions.map((s) => classRow(s, load)) : [h('div', { class: 'muted small' }, '还没有课程记录')]));
      void orphanRecordings(orphans, sessions);
    });
  void load();
  return h(
    'div',
    { class: 'withnav' },
    h(
      'div',
      { class: 'page' },
      h('h2', null, '复习'),
      due,
      h('div', { class: 'between' }, h('h3', null, '课程记录'), h('button', { class: 'btn', style: 'height:36px', onClick: () => go('bin') }, '回收站')),
      orphans,
      list,
    ),
    bottomNav('review'),
  );
}

/**
 * Recordings on this phone whose class no longer exists (e.g. ended automatically with no captions because the
 * phone's audio engine was interrupted): offer to upload them and rebuild the class.
 */
export async function orphanRecordings(slot: HTMLElement, sessions: ClassSession[]): Promise<void> {
  const known = new Set(sessions.map((s) => s.id));
  try {
    for (const s of await api.bin()) known.add(s.id);
  } catch {
    /* offline */
  }
  const found = (await localClasses()).filter((c) => !known.has(c.sessionId) && c.bytes > 50_000);
  replace(
    slot,
    ...found.map((c) => {
      const d = new Date(c.startedAt);
      const mins = Math.max(1, Math.round((c.endedAt - c.startedAt) / 60000));
      const btn = h('button', { class: 'btn primary' }, '上传并整理') as HTMLButtonElement;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const s = await api.recoverSession({ id: c.sessionId, startedAt: c.startedAt, endedAt: c.endedAt });
          const chunks = await chunksFor(c.sessionId);
          for (const [i, ch] of chunks.entries()) {
            btn.textContent = `上传中 ${i + 1}/${chunks.length}…`;
            await api.uploadAudio(s.id, ch.index, ch.startedAt, ch.blob);
          }
          await api.reprocess(s.id);
          toast('已上传，正在整理这节课');
          go(`review/${s.id}`);
        } catch (e) {
          btn.disabled = false;
          btn.textContent = '上传失败，点我重试';
          toast(e instanceof Error ? e.message : String(e));
        }
      });
      return h(
        'div',
        { class: 'card', style: 'border:1px solid var(--you)' },
        h('b', null, `手机上找到一节没整理的录音`),
        h('div', { class: 'small muted' }, `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 开始，约 ${mins} 分钟，${(c.bytes / 1048576).toFixed(1)} MB（建议连 Wi-Fi）`),
        btn,
      );
    }),
  );
}

function when(s: ClassSession): string {
  const d = new Date(s.startedAt);
  return `${s.school} · ${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** A class row with a delete button that asks for a second tap (the page cannot show system dialogs). */
function classRow(s: ClassSession, reload: () => void): HTMLElement {
  const del = h('button', { class: 'btn icon', 'aria-label': '删除这节课', style: 'flex:none;width:auto;padding:0 12px;height:40px' }, '删除');
  let armed = false;
  let timer: number | undefined;
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!armed) {
      armed = true;
      del.textContent = '确认删除';
      del.classList.add('warn');
      timer = window.setTimeout(() => {
        armed = false;
        del.textContent = '删除';
        del.classList.remove('warn');
      }, 3000);
      return;
    }
    window.clearTimeout(timer);
    try {
      await api.deleteSession(s.id);
      toast('已移到回收站，这节课的复习内容也一起移走；30 天内可以恢复');
      reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  });
  return h(
    'div',
    { class: 'row' },
    h(
      'button',
      { class: 'listbtn', style: 'flex:1;min-width:0', onClick: () => go(`review/${s.id}`) },
      h('span', { class: 'col', style: 'gap:3px;min-width:0' }, h('span', { class: 'en', style: 'font-weight:700' }, s.topic || '（未填主题）'), h('span', { class: 'small muted' }, when(s))),
      statusBadge(s),
    ),
    del,
  );
}

/** Two taps: "彻底删除" → "确认删除" (resets after 3 s). Cannot be undone. */
function purgeButton(id: string, after: () => void): HTMLElement {
  const b = h('button', { class: 'btn' }, '彻底删除') as HTMLButtonElement;
  let armed = false;
  let timer: number | undefined;
  b.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      b.textContent = '确认删除';
      b.classList.add('warn');
      timer = window.setTimeout(() => ((armed = false), (b.textContent = '彻底删除'), b.classList.remove('warn')), 3000);
      return;
    }
    window.clearTimeout(timer);
    b.disabled = true;
    api
      .purgeSession(id)
      .then(() => (toast('已彻底删除'), after()))
      .catch((e: Error) => ((b.disabled = false), toast(e.message)));
  });
  return b;
}

export function binScreen(): HTMLElement {
  const list = h('div', { class: 'col' }, h('div', { class: 'muted small' }, '加载中…'));
  const load = () =>
    api.bin().then((items) =>
      replace(
        list,
        ...(items.length
          ? items.map((s) => {
              const left = Math.max(0, 30 - Math.floor((Date.now() - (s.deletedAt ?? Date.now())) / 86_400_000));
              return h(
                'div',
                { class: 'card', style: 'flex-direction:row;align-items:center;justify-content:space-between' },
                h('span', { class: 'col', style: 'gap:3px;min-width:0' }, h('span', { class: 'en', style: 'font-weight:700' }, s.topic || '（未填主题）'), h('span', { class: 'small muted' }, `${when(s)} · 还剩 ${left} 天`)),
                h(
                  'div',
                  { class: 'row', style: 'gap:6px;flex:none' },
                  purgeButton(s.id, load),
                  h(
                    'button',
                    {
                      class: 'btn primary',
                      onClick: () =>
                        api
                          .restoreSession(s.id)
                          .then(() => (toast('已恢复'), load()))
                          .catch((e: Error) => toast(e.message)),
                    },
                    '恢复',
                  ),
                ),
              );
            })
          : [h('div', { class: 'muted small' }, '回收站是空的')]),
      ),
    );
  void load();
  return h('div', { class: 'page' }, header('回收站', 'review'), h('div', { class: 'small muted' }, '删除的课程保留 30 天，之后自动清除；也可以点“彻底删除”马上清掉（不能恢复）。删除时这节课的生词、问题和纠错也会从复习里移走，恢复时一起回来。'), list);
}

export function reviewDetailScreen(id: string): { el: HTMLElement; dispose: () => void } {
  const body = h('div', { class: 'col', style: 'gap:14px' }, h('div', { class: 'muted' }, '加载中…'));
  const title = h('h2', { class: 'en' }, '');
  let tab = 'questions';
  let poll: number | undefined;

  const load = async () => {
    const { session, lines, review } = await api.session(id);
    title.textContent = session.topic || '（未填主题）';
    const d = new Date(session.startedAt);
    const meta = h('div', { class: 'small muted' }, `${session.school} · ${d.getMonth() + 1}月${d.getDate()}日`);
    if (session.status === 'processing') {
      replace(body, meta, h('div', { class: 'card' }, h('b', null, '正在整理'), h('div', { class: 'muted' }, session.statusNote ?? ''), h('div', { class: 'small muted' }, '可以先离开，整理完再回来看')));
      poll = window.setTimeout(load, 5000);
      return;
    }
    const tabs = h('div', { class: 'tabs' });
    const content = h('div', { class: 'col', style: 'gap:10px' });
    const paintTab = () => {
      const defs: [string, string][] = [
        ['questions', `问题 ${review?.questions.length ?? 0}`],
        ['vocab', `生词 ${review?.vocab.length ?? 0}`],
        ['fix', `纠错 ${review?.myCorrections.length ?? 0}`],
        ['points', '要点'],
        ['dialogues', '对话'],
        ['transcript', '完整记录'],
        ['who', '谁说的'],
      ];
      replace(tabs, ...defs.map(([k, label]) => h('button', { 'aria-pressed': String(tab === k), onClick: () => ((tab = k), paintTab()) }, label)));
      replace(content, ...(tab === 'who' ? whoTab(id, lines, () => void load()) : tabContent(tab, review, lines.map((l) => l.en))));
    };
    paintTab();
    const failed = session.status === 'failed';
    const md = classMarkdown(session, lines, review);
    const mdBar = h(
      'div',
      { class: 'grid2' },
      h('button', { class: 'btn primary', onClick: () => void copyMarkdown(md) }, icon('copy', 18), '一键复制 MD'),
      h('button', { class: 'btn', onClick: () => downloadMarkdown(classMarkdownName(session), md) }, '下载 .md 文件'),
    );
    // The class recording stays on the phone; offer to upload it (on Wi-Fi) for a recording-based review.
    const recSlot = h('div');
    void chunksFor(id).then((chunks) => {
      if (!chunks.length || session.status === 'live' || session.status === 'processing') return;
      const mb = chunks.reduce((a, c) => a + c.blob.size, 0) / 1048576;
      let done = false;
      try {
        done = localStorage.getItem(`uploaded:${id}`) === '1';
      } catch {
        /* no storage */
      }
      const btn = h('button', { class: 'btn' }, done ? `录音已上传过（手机上还留着，约 ${mb.toFixed(0)} MB）` : `上传录音并重新整理（约 ${mb < 10 ? mb.toFixed(1) : mb.toFixed(0)} MB，建议连 Wi-Fi）`) as HTMLButtonElement;
      btn.disabled = done;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          for (const [i, c] of chunks.entries()) {
            btn.textContent = `上传中 ${i + 1}/${chunks.length}…`;
            await api.uploadAudio(id, c.index, c.startedAt, c.blob);
          }
          try {
            localStorage.setItem(`uploaded:${id}`, '1');
          } catch {
            /* no storage */
          }
          await api.reprocess(id);
          toast('录音已上传，正在用录音重新整理');
          void load();
        } catch (e) {
          btn.disabled = false;
          btn.textContent = '上传失败，点我重试';
          toast(e instanceof Error ? e.message : String(e));
        }
      });
      const who = h('button', { class: 'btn' }, '用录音认出哪句是我说的（不耗流量）') as HTMLButtonElement;
      who.addEventListener('click', async () => {
        who.disabled = true;
        try {
          const vp = await api.voicePrint();
          if (!vp) {
            toast('先录一次你的声音：设置 → 我的声音');
            who.disabled = false;
            return;
          }
          const verdicts = await matchVoices(session, lines, chunks, vp, (i, n) => (who.textContent = `正在听录音 ${i + 1}/${n}…`));
          const mine = Object.values(verdicts).filter((v) => v === 'me').length;
          await api.setVoice(id, verdicts);
          toast(mine ? `认出 ${mine} 句是你说的，可以在“谁说的”里改` : '没有认出你的声音，可以在“谁说的”里手动标');
          tab = 'who';
          void load();
        } catch (e) {
          who.disabled = false;
          who.textContent = '没有成功，点我重试';
          toast(e instanceof Error ? e.message : String(e));
        }
      });
      replace(recSlot, who, h('div', { class: 'small muted' }, '课后整理用的是实时字幕。录音存在你手机上没有上传（省流量）；想用录音整理得更完整，连 Wi-Fi 后点下面：'), btn);
    });
    const importSlot =
      session.status === 'live'
        ? null
        : h(
            'details',
            { class: 'card' },
            h('summary', null, h('b', null, session.importedAudio ? '已用完整录音整理（可以重新导入）' : '字幕有漏？导入「语音备忘录」的完整录音')),
            h('div', { class: 'small muted', style: 'line-height:1.6;margin:8px 0' }, '用整节课的录音重新整理问题、生词、纠错和完整记录（实时字幕保留）。', VOICE_MEMO_STEPS),
            importRecordingButton('选择录音文件并导入', () => ({ sessionId: id }), () => void load(), 'btn primary'),
          );
    replace(
      body,
      meta,
      session.status === 'live' ? null : mdBar,
      importSlot,
      recSlot,
      session.status === 'live' ? null : h('div', { class: 'small muted' }, '整节课（问题、纠错、生词、要点、对话、完整记录）整理成 Markdown，复制后粘贴给 Claude，它会按你的规则考你。'),
      failed ? h('div', { class: 'card' }, h('div', { class: 'err' }, `整理失败：${session.statusNote ?? ''}`), h('button', { class: 'btn', onClick: () => api.reprocess(id).then(load) }, '重新整理')) : null,
      review?.summaryZh ? h('div', { class: 'card' }, review.summaryZh) : null,
      !review && !failed ? h('div', { class: 'card muted' }, '这节课没有做课后整理，下面是实时字幕记录。') : null,
      tabs,
      content,
    );
    
  };
  void load().catch((e: Error) => replace(body, h('div', { class: 'err' }, e.message)));

  return { el: h('div', { class: 'page' }, h('div', { class: 'row' }, h('button', { class: 'btn icon', 'aria-label': '返回', onClick: () => go('review') }, icon('back')), title), body), dispose: () => window.clearTimeout(poll) };
}

/** Every caption with who said it; one tap corrects a wrong guess. */
function whoTab(id: string, lines: Line[], reload: () => void): (Node | null)[] {
  const said = lines.filter((l) => l.en);
  if (!said.length) return [h('div', { class: 'muted' }, '没有字幕')];
  return [
    h('div', { class: 'small muted' }, '标着“我”的是你说的。标错了点右边改，改完再“一键复制 MD”。'),
    ...said.map((l) => {
      const mine = l.kind === 'self';
      const b = h('button', { class: 'btn', style: 'flex:none;width:auto;height:44px;padding:0 12px' }, mine ? '不是我' : '是我') as HTMLButtonElement;
      b.addEventListener('click', () => {
        b.disabled = true;
        api.setVoice(id, { [l.id]: mine ? 'other' : 'me' }, true).then(reload, (e: Error) => ((b.disabled = false), toast(e.message)));
      });
      return h('div', { class: 'row', style: 'align-items:flex-start' }, h('div', { class: 'en', style: 'flex:1;min-width:0' }, mine ? h('span', { class: 'badge you' }, '我') : null, mine ? ' ' : null, l.en), b);
    }),
  ];
}

function tabContent(tab: string, r: SessionReview | null, liveLines: string[]): (Node | null)[] {
  if (!r) return liveLines.map((l) => h('div', { class: 'en' }, l));
  switch (tab) {
    case 'questions':
      return r.questions.map((q) =>
        h(
          'div',
          { class: 'card' },
          h('span', { class: `badge ${q.asker === 'teacher' ? 'you' : 'grey'}` }, q.asker === 'teacher' ? '老师' : '同学'),
          h('div', { class: 'row', style: 'align-items:flex-start' }, h('div', { class: 'en', style: 'flex:1;font-weight:700;font-size:16px' }, q.en), speakBtn(q.en)),
          h('div', { class: 'small muted' }, q.zh),
          ...q.answers.map((a) => answerBlock(a, false)),
        ),
      );
    case 'vocab':
      return r.vocab.map((v) =>
        h('div', { class: 'card' }, h('div', { class: 'between' }, h('div', null, h('span', { class: 'en', style: 'font-size:18px;font-weight:700' }, v.en), ' ', h('span', { class: 'en muted small' }, v.ipa)), speakBtn(v.en)), h('div', null, v.zh), h('div', { class: 'en small muted' }, v.example)),
      );
    case 'fix':
      return r.myCorrections.length
        ? r.myCorrections.map((c) =>
            h('div', { class: 'card' }, h('div', { class: 'en', style: 'color:var(--bad);text-decoration:line-through' }, c.said), h('div', { class: 'row', style: 'align-items:flex-start' }, h('div', { class: 'en', style: 'flex:1;color:var(--answer);font-weight:700;font-size:17px' }, c.better), speakBtn(c.better)), h('div', { class: 'small muted' }, c.whyZh)),
          )
        : [h('div', { class: 'muted' }, '这节课没有找到需要纠正的句子')];
    case 'points':
      return r.points.map((p) => h('div', { class: 'card' }, h('b', { class: 'en' }, p.title), h('div', null, p.detailZh), ...p.examples.map((e) => h('div', { class: 'row' }, h('div', { class: 'en muted', style: 'flex:1' }, e), speakBtn(e)))));
    case 'dialogues':
      return r.dialogues.map((d) =>
        h('div', { class: 'card' }, h('b', null, d.titleZh), ...d.turns.map((t) => h('div', { class: 'col', style: 'gap:2px' }, h('div', { class: 'row', style: 'align-items:flex-start' }, h('span', { class: 'small muted', style: 'width:64px;flex:none' }, t.speaker), h('span', { class: 'en', style: 'flex:1' }, t.en), speakBtn(t.en)), h('div', { class: 'small muted', style: 'padding-left:72px' }, t.zh)))),
      );
    default:
      return r.transcript.map((t) => h('div', { class: 'en', style: 'line-height:1.5' }, t.en));
  }
}

async function copyMarkdown(md: string): Promise<void> {
  if (await copyText(md)) return toast('已复制 MD，直接粘贴给 Claude 就能复习');
  // Some browsers refuse the clipboard: show the text so it can be selected by hand.
  const ta = h('textarea', { readonly: true, style: 'width:100%;height:50dvh;font-size:12px;background:var(--bg);color:var(--fg);border-radius:10px;padding:8px' }) as HTMLTextAreaElement;
  ta.value = md;
  const root = h('div', { class: 'sheet-bg' }, h('div', { class: 'sheet' }, h('b', null, '自动复制失败：长按下面的文字，全选后复制'), ta, h('button', { class: 'btn primary', onClick: () => root.remove() }, '关闭')));
  document.body.appendChild(root);
  ta.focus();
  ta.select();
}

function downloadMarkdown(name: string, md: string): void {
  const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
  const a = h('a', { href: url, download: name }) as HTMLAnchorElement;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const TYPE_HINT: Record<string, string> = { word: '这个词英文怎么说？', pattern: '用英文说这句话', question: '用英文回答', correction: '用正确的英文说出来', sentence: '用英文说这句话' };

/**
 * Practice sheet: Chinese prompt → the learner types or says the English (no hints first) →
 * the server judges it → show the right answer → grade. Wrong answers come back at the end (retest).
 */
export function practice(items: ReviewItem[], title = '复习', onDone?: () => void): void {
  const queue = [...items];
  let i = 0;
  let right = 0;
  let wrong = 0;
  const box = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true' });
  const root = h('div', { class: 'sheet-bg' }, box);
  document.body.appendChild(root);
  const voice = new VoiceCapture();
  let recording = false;
  const stopMic = () => voice.finish();
  const close = () => {
    voice.release();
    root.remove();
    onDone?.();
  };
  const top = () =>
    h(
      'div',
      { class: 'between small muted' },
      h('span', null, `${title} · ${Math.min(i + 1, queue.length)} / ${queue.length}`),
      h('button', { class: 'btn icon', 'aria-label': '关闭', onClick: close }, icon('close')),
    );

  const ask = () => {
    const it = queue[i];
    if (!it) {
      replace(
        box,
        h('div', { class: 'grab' }),
        h('h2', null, `${title}完成了`),
        h('div', { class: 'muted' }, `答对 ${right} 次，答错 ${wrong} 次。答错的已经重考过；同一个连对 3 次算掌握。`),
        h('button', { class: 'btn primary', onClick: close }, '好的'),
      );
      return;
    }
    const input = h('input', { placeholder: '输入英文，或点麦克风说', enterkeyhint: 'done', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', style: 'flex:1;min-width:0;height:48px' }) as HTMLInputElement;
    const heard = h('div', { class: 'small muted' });
    const mic = h('button', { class: 'hold', 'aria-label': '说英文' }, icon('mic', 18), '说') as HTMLButtonElement;
    const submit = () => {
      if (recording) return voice.finish();
      const a = input.value.trim();
      if (!a) return toast('先输入或说出你的答案');
      void check(it, a, false);
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
    const micIdle = () => {
      recording = false;
      mic.classList.remove('on');
      replace(mic, icon('mic', 18), '说');
    };
    mic.addEventListener('click', async () => {
      if (recording) return voice.finish();
      speechSynthesis?.cancel();
      recording = true;
      mic.classList.add('on');
      replace(mic, icon('stop', 18), '说完点我');
      heard.textContent = '在听…说完停一下会自动检查';
      let blob: Blob | null = null;
      try {
        blob = await voice.record({ silenceMs: 1400, maxMs: 15_000, noSpeechMs: 10_000, onSpeech: () => (heard.textContent = '在听你说…') });
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
      micIdle(); // the microphone stays open until the sheet closes, so iOS asks/banners only once
      if (!box.contains(input)) return;
      if (!blob) {
        heard.textContent = '没听到声音，再点一次“说”';
        return;
      }
      heard.textContent = '识别并检查中…';
      try {
        // One round trip: the server transcribes (asking a second recognizer only when needed) and judges.
        const r = await api.checkAudio(it.id, blob);
        if (!box.contains(input)) return;
        if (!r.heard) {
          heard.textContent = '没听清，请再说一遍';
          return;
        }
        spokenLast = true;
        result(it, r.heard, r.correct, r.feedbackZh, r.better);
      } catch (e) {
        heard.textContent = e instanceof Error ? e.message : String(e);
      }
    });
    replace(
      box,
      h('div', { class: 'grab' }),
      top(),
      h('div', { class: 'small', style: 'color:var(--accent)' }, TYPE_HINT[it.type] ?? '用英文说出来'),
      h('div', { style: 'font-size:22px;font-weight:700;line-height:1.5' }, it.zh),
      h('div', { class: 'row' }, input, mic),
      heard,
      h('div', { class: 'grid2' }, h('button', { class: 'btn', onClick: () => (stopMic(), void reveal(it)) }, '不会，看答案'), h('button', { class: 'btn primary', onClick: submit }, '检查')),
    );
  };

  let spokenLast = false;
  const check = async (it: ReviewItem, answer: string, spoken = false, alts: string[] = []) => {
    spokenLast = spoken;
    replace(box, h('div', { class: 'grab' }), top(), h('div', { style: 'font-size:20px;font-weight:700' }, it.zh), h('div', { class: 'muted' }, '正在检查…'));
    try {
      const r = await api.check(it.id, answer, spoken, alts);
      result(it, answer, r.correct, r.feedbackZh, r.better);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      result(it, answer, null, '没能自动检查，请自己对照答案判断', '');
    }
  };

  const reveal = (it: ReviewItem) => ((spokenLast = false), result(it, '', false, '没关系，记住答案，等一下会再考你一次', ''));

  /** correct === null: the check failed, let the learner decide. */
  const result = (it: ReviewItem, answer: string, correct: boolean | null, feedbackZh: string, better: string) => {
    speak(it.en);
    const verdict =
      correct === null
        ? h('div', { class: 'muted' }, feedbackZh)
        : h(
            'div',
            { class: 'row', style: 'align-items:flex-start' },
            h('span', { class: `badge ${correct ? 'ok' : 'err'}`, style: 'font-size:14px;padding:4px 10px' }, correct ? '对了' : '不对'),
            h('div', { style: 'flex:1;line-height:1.5' }, feedbackZh),
          );
    const next = (ok: boolean) => void grade(it, ok);
    replace(
      box,
      h('div', { class: 'grab' }),
      top(),
      h('div', { style: 'font-size:20px;font-weight:700;line-height:1.5' }, it.zh),
      answer ? h('div', null, h('span', { class: 'small muted' }, spokenLast ? '听到你说：' : '你的回答：'), h('span', { class: 'en' }, answer)) : null,
      verdict,
      h(
        'div',
        { class: 'col', style: 'gap:4px' },
        h('div', { class: 'small muted' }, '答案'),
        h('div', { class: 'row', style: 'align-items:flex-start' }, h('div', { class: 'say', style: 'flex:1' }, it.en), speakBtn(it.en)),
        it.ipa ? h('div', { class: 'en muted' }, it.ipa) : null,
        it.note ? h('div', { class: 'small muted' }, it.note) : null,
      ),
      better && better.toLowerCase() !== it.en.toLowerCase()
        ? h('div', { class: 'col', style: 'gap:4px' }, h('div', { class: 'small muted' }, '照你的说法改一下'), h('div', { class: 'row' }, h('div', { class: 'en', style: 'flex:1;font-size:17px' }, better), speakBtn(better)))
        : null,
      correct === true
        ? h('button', { class: 'btn primary', onClick: () => next(true) }, '下一题')
        : correct === false
          ? h('div', { class: 'grid2' }, answer ? h('button', { class: 'btn', onClick: () => next(true) }, '其实我对了') : h('span'), h('button', { class: 'btn primary', onClick: () => next(false) }, '下一题'))
          : h('div', { class: 'grid2' }, h('button', { class: 'btn warn', onClick: () => next(false) }, '我错了'), h('button', { class: 'btn primary', onClick: () => next(true) }, '我对了')),
    );
  };

  const grade = async (it: ReviewItem, ok: boolean) => {
    try {
      await api.grade(it.id, ok);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
    if (ok) right++;
    else {
      wrong++;
      queue.push({ ...it }); // wrong answers come back at the end of this round (retest)
    }
    i++;
    ask();
  };

  ask();
}
