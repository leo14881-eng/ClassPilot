// Browser test of listening through the iPhone's lock screen / app switching (simulated in Chromium):
// the page is hidden, iOS stops the microphone and suspends audio, then the page comes back.
// Fails if captions do not resume. Run against a local server with the fake AI (see smoke.cjs):
//   node scripts/e2e/background.cjs http://127.0.0.1:8787 <passcode>
const { chromium } = require('playwright');
const [base, passcode] = process.argv.slice(2);

(async () => {
  const b = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ permissions: ['microphone'], viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => {
    const w = window;
    w.__streams = [];
    w.__ctxs = [];
    w.__hang = false; // iOS: a microphone request made while hidden never answers
    w.__needTap = false; // iOS: no microphone without a tap
    const A = w.AudioContext;
    w.AudioContext = class extends A {
      constructor(...a) {
        super(...a);
        w.__ctxs.push(this);
      }
    };
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    document.addEventListener('pointerdown', () => (w.__tapAt = Date.now()), true);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (w.__hang) return new Promise(() => {}); // never answers
      if (w.__needTap && !(Date.now() - (w.__tapAt || 0) < 1000)) throw new DOMException('denied', 'NotAllowedError');
      const s = await gum(c);
      w.__streams.push(s);
      return s;
    };
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible') });
    w.__setHidden = (v) => {
      hidden = v;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  const p = await ctx.newPage();
  const errors = [];
  // iOS reports a stuck restart only through our own diagnostics; keep them visible in the test log.
  p.on('pageerror', (e) => errors.push(e.message));
  const stt = [];
  p.on('request', (r) => r.url().includes('/api/stt') && stt.push(Date.now()));
  await p.goto(base + '/');
  await p.evaluate((pc) => fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ passcode: pc }) }), passcode);
  await p.reload();
  const id = await p.evaluate(async () => (await (await fetch('/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ school: 'ILA', topic: 'bg', mode: 'class', deepReview: false }) })).json()).id);
  await p.evaluate((id) => (location.hash = '#/live/' + id), id);
  await p.waitForTimeout(9000);
  const problems = [];
  if (!stt.length) problems.push('no captions at the start');

  // Hide the page the way iOS does: microphone stopped, audio engine suspended.
  const away = async (ms) => {
    await p.evaluate(() => {
      window.__setHidden(true);
      window.__streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      window.__ctxs.forEach((c) => c.state === 'running' && c.suspend());
    });
    await p.waitForTimeout(ms);
    const back = Date.now();
    await p.evaluate(() => {
      window.__hang = false; // after returning, the microphone answers again
      window.__setHidden(false);
    });
    return back;
  };
  const resumedWithin = async (back, ms) => {
    const until = back + ms;
    while (Date.now() < until) {
      if (stt.some((t) => t > back + 300)) return (stt.find((t) => t > back + 300) - back) / 1000;
      await p.waitForTimeout(250);
    }
    return null;
  };
  const cover = () => p.evaluate(() => getComputedStyle(document.querySelector('.tapcover')).display !== 'none');

  // 1. Locked 15 s: listening comes back by itself.
  let back = await away(15000);
  let s = await resumedWithin(back, 10000);
  console.log('1. back from lock screen: captions after', s, 's');
  if (s === null) problems.push('1. captions did not come back after the lock screen');

  // 2. The 2026-12-05 bug: a microphone request made as the page hid never answered, every later restart waited
  //    on it and listening never came back. Now it must come back after returning.
  await p.evaluate(() => {
    window.__hang = true;
    window.__ctxs.forEach((c) => c.state === 'running' && c.suspend()); // audio stops first: the watchdog restarts…
  });
  await p.waitForTimeout(1600);
  back = await away(12000); // …and the page hides while that restart waits forever
  s = await resumedWithin(back, 20000);
  console.log('2. restart stuck while hidden: captions after', s, 's');
  if (s === null) problems.push('2. listening never came back after a microphone request hung while hidden');

  // 3. iOS refuses the microphone without a tap: the cover asks for one, one tap brings listening back.
  await p.evaluate(() => (window.__needTap = true));
  back = await away(5000);
  await p.waitForTimeout(5000);
  if (!(await cover())) problems.push('3. no "tap to continue" cover when iOS wants a tap');
  const tapAt = Date.now();
  await p.locator('.tapcover').click();
  s = await resumedWithin(tapAt, 10000);
  console.log('3. after one tap: captions after', s, 's');
  if (s === null) problems.push('3. one tap did not bring listening back');
  await p.evaluate(() => (window.__needTap = false));

  // 4. On another page of the app (class keeps running in the background) the same recovery works.
  await p.evaluate(() => (location.hash = '#/ask'));
  await p.waitForTimeout(1000);
  back = await away(5000);
  s = await resumedWithin(back, 10000);
  console.log('4. on another page: captions after', s, 's');
  if (s === null) problems.push('4. no captions after returning to another page of the app');

  // 5. Weak signal: the caption requests fail for a while, then work. The sentences must still appear.
  await p.evaluate((id) => (location.hash = '#/live/' + id), id);
  await p.waitForTimeout(1500);
  const shown = () => p.evaluate(() => document.querySelectorAll('.stream .utt, .stream .q').length);
  const saved = () => p.evaluate(async (id) => (await (await fetch('/api/sessions/' + id)).json()).lines.length, id);
  let failed = 0;
  await p.route('**/api/stt*', (r) => (failed++, r.abort()));
  await p.waitForTimeout(7000);
  const before = await saved();
  await p.unroute('**/api/stt*');
  await p.waitForTimeout(15000);
  const lost = await p.evaluate(() => document.body.innerText.includes('这句没识别出来'));
  console.log(`5. ${failed} failed requests; lines saved ${before} -> ${await saved()}, on screen ${await shown()}`);
  if (!failed) problems.push('5. no caption request was made while the signal was weak');
  if ((await saved()) <= before || lost) problems.push('5. sentences were lost after a weak signal');

  if (errors.length) problems.push('page errors: ' + errors.join(' | '));
  await b.close();
  if (problems.length) {
    console.error('\nFAILED:\n' + problems.join('\n'));
    process.exit(1);
  }
  console.log('\nbackground listening OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
