// Drives the real UI through a large search and reports timings. The same script
// runs in the Tauri webview (initialization script) and in Chromium (Playwright).
(() => {
  if (window.top !== window) return;
  const tauri = () => window.__TAURI_INTERNALS__;
  const send = message => {
    const line = JSON.stringify(message);
    return window.__spikeReport ? window.__spikeReport(line) : tauri().invoke('report', { line });
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  async function until(find, timeoutMs = 60_000) {
    const started = performance.now();
    for (;;) {
      const found = find();
      if (found) return found;
      if (performance.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${find}`);
      await sleep(8);
    }
  }
  function type(input, text) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const hash = location.hash;
  const rowsTarget = Number(/spike-rows=(\d+)/.exec(location.hash)?.[1] ?? 1000);
  const rows = () => document.querySelectorAll('.file-item-card').length;
  const button = text => [...document.querySelectorAll('button')].find(candidate => candidate.textContent.trim() === text);

  /** Scroll the whole list in a fixed time and record how late each frame arrived. */
  async function scrollTest(durationMs = 4_000) {
    let scroller = document.querySelector('.file-item-card').parentElement;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(scroller).overflowY)))
      scroller = scroller.parentElement;
    scroller ??= document.scrollingElement;
    const distance = scroller.scrollHeight - scroller.clientHeight;
    const gaps = [];
    const started = performance.now();
    let last = started;
    for (;;) {
      const now = await frame();
      gaps.push(now - last);
      last = now;
      const progress = (now - started) / durationMs;
      if (progress >= 1) break;
      scroller.scrollTop = distance * progress;
    }
    scroller.scrollTop = 0;
    gaps.sort((a, b) => a - b);
    const at = quantile => Math.round(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * quantile))] * 10) / 10;
    return { rows: rows(), distancePx: distance, frames: gaps.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99),
      maxMs: at(1), over34Ms: gaps.filter(gap => gap > 34).length, over100Ms: gaps.filter(gap => gap > 100).length };
  }

  async function run() {
    const loginForm = 'form[aria-label="Log in to Sockseek"]';
    await until(() => document.querySelector(`#global-search-simple, ${loginForm}`));
    const form = document.querySelector(loginForm);
    const bootMs = Math.round(performance.now());
    if (form) {
      type(form.elements.username, 'admin');
      type(form.elements.password, 'test-only-password');
      form.requestSubmit();
    }
    let input = await until(() => document.querySelector('#global-search-simple'));
    if (hash.includes('spike-reopen')) {
      await frame(); await frame();
      await send({ phase: 'reopened', at: Date.now(), sinceNavigationMs: Math.round(performance.now()), loginNeeded: Boolean(form) });
      return;
    }
    await send({ phase: 'boot', userAgent: navigator.userAgent, firstScreenMs: bootMs, viewport: [innerWidth, innerHeight],
      devicePixelRatio, notificationApi: typeof Notification, notificationPermission: window.Notification?.permission ?? null,
      secureContext: isSecureContext });
    await sleep(5_000); // the runner samples idle memory here

    input = document.querySelector('#global-search-simple');
    type(input, 'Fixture');
    const submitted = performance.now();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    await until(() => rows() > 0);
    const firstRowMs = Math.round(performance.now() - submitted);
    await until(() => rows() >= 100 && document.querySelector('.search-results-summary')
      && !document.querySelector('.search-results-summary .search-status-badge'), 120_000);
    await frame();
    const completeMs = Math.round(performance.now() - submitted);
    await send({ phase: 'search', firstRowMs, completeMs, rows: rows(), domNodes: document.querySelectorAll('*').length });
    await send({ phase: 'scroll', ...await scrollTest() });

    const loadMoreMs = [], requestMs = [], longTaskMs = [];
    // Where a slow click spends its time: waiting for the daemon, or blocking the main thread.
    const observed = [];
    for (const type of ['resource', 'longtask']) {
      try { new PerformanceObserver(list => observed.push(...list.getEntries())).observe({ type }); } catch { /* not in this engine */ }
    }
    const spent = (type, since) => Math.round(observed.filter(entry => entry.entryType === type && entry.startTime >= since)
      .reduce((total, entry) => total + entry.duration, 0));
    // Rows mount progressively, so wait for each page to finish before the next.
    for (let expected = rows() + 100; expected <= rowsTarget && button('Load more'); expected += 100) {
      const clicked = performance.now();
      button('Load more').click();
      await until(() => rows() >= expected);
      await frame(); await frame();
      loadMoreMs.push(Math.round(performance.now() - clicked));
      await sleep(0); // observer callbacks
      requestMs.push(spent('resource', clicked)); longTaskMs.push(spent('longtask', clicked));
    }
    await send({ phase: 'load-more', loadMoreMs, requestMs, longTaskMs, rows: rows(), domNodes: document.querySelectorAll('*').length });
    await send({ phase: 'scroll', ...await scrollTest() });

    // Force a full style and layout pass over the long list, as a theme switch or resize would.
    const restyles = [];
    for (let pass = 0; pass < 5; pass++) {
      const started = performance.now();
      document.documentElement.style.fontSize = `${100 + (pass % 2)}%`;
      void document.body.offsetHeight;
      await frame(); await frame();
      restyles.push(Math.round(performance.now() - started));
    }
    document.documentElement.style.fontSize = '';
    await send({ phase: 'restyle', restyleMs: restyles });

    let notification = 'not a Tauri window';
    if (tauri()) {
      try {
        await tauri().invoke('plugin:notification|notify', { options: { title: 'Sockseek spike', body: 'Sent by the daemon-served page through the shell.' } });
        notification = 'sent';
      } catch (error) { notification = `failed: ${error}`; }
    }
    await send({ phase: 'loaded', notification });
    await sleep(5_000); // the runner samples loaded memory here
    if (hash.includes('spike-tray')) { await tauri().invoke('tray_cycle'); return; }
    await send({ phase: 'hiding' });
    if (window.__spikeHide) await window.__spikeHide(); else await tauri().invoke('set_visible', { visible: false });
  }

  addEventListener('DOMContentLoaded', () => run().catch(error => send({ phase: 'error', message: String(error?.stack ?? error) })));
})();
