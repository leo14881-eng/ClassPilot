// App entry: checks login, then routes between screens.

import { activeClass } from './live';
import { cleanupLocal } from './localaudio';
import './ui/styles.css';
import { api, setUnauthorizedHandler } from './api';
import { h, replace } from './dom';
import { homeScreen } from './ui/screens/home';
import { liveScreen } from './ui/screens/live';
import { binScreen, reviewDetailScreen, reviewListScreen } from './ui/screens/review';
import { askScreen } from './ui/screens/ask';
import { talkPickScreen, talkScreen } from './ui/screens/talk';
import { settingsScreen } from './ui/screens/settings';
import { planScreen } from './ui/screens/plan';
import { scoresScreen } from './ui/screens/scores';
import { go, parse } from './ui/router';

const app = document.getElementById('app')!;
let dispose: () => void = () => {};
let authed = false;

function loginScreen(): HTMLElement {
  const input = h('input', { id: 'pass', type: 'password', autocomplete: 'current-password', placeholder: '输入口令', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', style: 'flex:1;min-width:0' });
  const eye = h('button', { class: 'btn', type: 'button', 'aria-pressed': 'false', 'aria-label': '显示口令', style: 'flex:none' }, '显示');
  eye.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    eye.textContent = show ? '隐藏' : '显示';
    eye.setAttribute('aria-pressed', String(show));
    eye.setAttribute('aria-label', show ? '隐藏口令' : '显示口令');
    input.focus();
  });
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'btn primary big' }, '进入');
  const submit = async () => {
    btn.disabled = true;
    err.textContent = '';
    try {
      await api.login(input.value);
      authed = true;
      go('');
      route();
    } catch (e) {
      err.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      btn.disabled = false;
    }
  };
  btn.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
  return h(
    'div',
    { class: 'page', style: 'justify-content:center' },
    h('div', { class: 'brand', style: 'font-size:32px' }, 'Class', h('span', null, 'Pilot')),
    h('div', { class: 'muted' }, '英语课堂助手'),
    h('div', { class: 'col' }, h('label', { for: 'pass' }, '口令'), h('div', { class: 'row' }, input, eye)),
    btn,
    err,
    h('div', { class: 'small muted' }, '输入一次后这台手机会记住。'),
  );
}

let bannerUnsub: () => void = () => {};

function route(): void {
  dispose();
  dispose = () => {};
  if (!authed) {
    replace(app, loginScreen());
    return;
  }
  const r = parse(location.hash);
  switch (r.name) {
    case 'live': {
      const s = liveScreen(r.id!);
      dispose = s.dispose;
      replace(app, s.el);
      break;
    }
    case 'review':
      replace(app, reviewListScreen());
      break;
    case 'reviewDetail': {
      const s = reviewDetailScreen(r.id!);
      dispose = s.dispose;
      replace(app, s.el);
      break;
    }
    case 'settings': {
      const s = settingsScreen();
      dispose = s.dispose;
      replace(app, s.el);
      break;
    }
    case 'ask': {
      const s = askScreen();
      dispose = s.dispose;
      replace(app, s.el);
      break;
    }
    case 'bin':
      replace(app, binScreen());
      break;
    case 'plan':
      replace(app, planScreen());
      break;
    case 'scores':
      replace(app, scoresScreen());
      break;
    case 'talkPick':
      replace(app, talkPickScreen());
      break;
    case 'talk': {
      const s = talkScreen(r.id!, !!r.test);
      dispose = s.dispose;
      replace(app, s.el);
      break;
    }
    default:
      replace(app, homeScreen());
  }
  // A class is still running in the background: show a bar back to it on every other screen.
  const running = activeClass();
  bannerUnsub();
  bannerUnsub = () => {};
  if (running && r.name !== 'live') {
    const text = h('span');
    const banner = h('button', { class: 'livebanner', onClick: () => go(`live/${running.session.id}`) }, h('span', { class: 'dot' }), text);
    const paint = () => {
      text.textContent = running.needTap
        ? '听课停了 · 点一下马上继续'
        : running.needScreenTap
          ? '点一下屏幕，防止自动锁屏（锁屏就听不到了）'
        : running.paused
          ? '这节课已暂停 · 点这里回到课堂'
          : '上课中，字幕和录音还在继续 · 点这里回到课堂';
      banner.classList.toggle('warn', running.needTap || running.needScreenTap);
    };
    paint();
    bannerUnsub = running.subscribe(paint);
    app.prepend(banner);
  }
  window.scrollTo(0, 0);
}

setUnauthorizedHandler(() => {
  if (!authed) return;
  authed = false;
  route();
});

window.addEventListener('hashchange', route);

(async () => {
  try {
    await api.me();
    authed = true;
    // Reopened (iPhone reloaded the page, or opened from the home screen) during a class: go straight back to it.
    if (!location.hash || location.hash === '#' || location.hash === '#/') {
      try {
        const live = (await api.sessions()).find((x) => x.status === 'live' && Date.now() - (x.lastActivityAt ?? x.startedAt) < 20 * 60_000);
        if (live) history.replaceState(null, '', `#/live/${live.id}`);
      } catch {
        /* stay on home */
      }
    }
    // Phone-side class recordings older than the "keep audio" setting are removed.
    void api.settings().then((st) => cleanupLocal(Math.max(st.keepAudioDays, 1))).catch(() => {});
  } catch {
    authed = false;
  }
  route();
})();
