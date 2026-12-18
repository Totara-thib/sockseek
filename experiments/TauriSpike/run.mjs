// node run.mjs tauri|chromium [fixture]
// Starts the e2e test daemon with a large search fixture, opens the UI in one
// engine with probe.js, and records the probe's timings plus process-tree memory.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [engine = 'tauri', fixture = 'large-music-search'] = process.argv.slice(2);
const here = path => fileURLToPath(new URL(path, import.meta.url));
const webui = here('../../webui/');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const daemon = spawn('dotnet', [`${webui}e2e/daemon/bin/Release/Sockseek.WebUi.TestHost.dll`, `${webui}dist/`], { stdio: ['pipe', 'pipe', 'inherit'] });
const daemonLines = createInterface({ input: daemon.stdout });
const daemonLine = prefix => new Promise(resolve => {
  const received = line => { if (line.startsWith(prefix)) { daemonLines.off('line', received); resolve(line.slice(prefix.length)); } };
  daemonLines.on('line', received);
});
let ready = daemonLine('E2E_READY ');
daemon.stdin.write(JSON.stringify({ Uploads: false, Metrics: false, ApplicationLogs: false }) + '\n');
const { url } = JSON.parse(await ready);
for (const command of ['webui-settings:flat:dark:track:relevance', fixture]) {
  ready = daemonLine(`E2E_ACK ${command}`);
  daemon.stdin.write(command + '\n');
  await ready;
}

function processTree(root) {
  const parents = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      parents.set(Number(entry), { parent: Number(fields[1]), ticks: Number(fields[11]) + Number(fields[12]),
        name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')) });
    } catch { /* exited */ }
  }
  const tree = [];
  const visit = pid => { const info = parents.get(pid); if (!info) return; tree.push({ pid, ...info });
    for (const [child, { parent }] of parents) if (parent === pid) visit(child); };
  visit(root);
  return tree;
}
function sample(root) {
  const byName = {};
  let pssKb = 0, ticks = 0;
  for (const { pid, name, ticks: used } of processTree(root)) {
    try {
      const kb = Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]);
      pssKb += kb; ticks += used;
      byName[name] = Math.round(((byName[name] ?? 0) * 1024 + kb) / 1024);
    } catch { /* exited or not readable */ }
  }
  return { pssMb: Math.round(pssKb / 1024), ticks, byName };
}

const results = { engine, fixture, phases: [], lowestAvailableMb: Infinity, peakTreeMb: 0 };
const rowsTarget = Number(process.env.SPIKE_ROWS ?? 1000);
const target = `${url}/jobs#spike-rows=${rowsTarget}${process.env.SPIKE_TRAY ? '&spike-tray' : ''}`;

// Never take the machine down: stop everything this script started when free
// memory falls below the floor, the tree grows past its cap, or time runs out.
const floorMb = Number(process.env.SPIKE_FLOOR_MB ?? 3000), capMb = Number(process.env.SPIKE_CAP_MB ?? 3000);
function killAll(reason) {
  for (const { pid } of processTree(process.pid).slice(1)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  if (reason) { console.log(`ABORTED: ${reason}`, JSON.stringify(results)); process.exit(2); }
}
setInterval(() => {
  const availableMb = Math.round(Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) / 1024);
  results.lowestAvailableMb = Math.min(results.lowestAvailableMb, availableMb);
  const tree = sample(process.pid);
  results.peakTreeMb = Math.max(results.peakTreeMb, tree.pssMb);
  if (availableMb < floorMb) killAll(`available memory ${availableMb} MB; tree ${JSON.stringify(tree.byName)}`);
  if (tree.pssMb > capMb) killAll(`process tree at ${tree.pssMb} MB: ${JSON.stringify(tree.byName)}`);
}, 250);
process.on('uncaughtException', error => killAll(String(error.stack)));
process.on('unhandledRejection', error => killAll(String(error?.stack ?? error)));
setTimeout(() => killAll('timed out'), Number(process.env.SPIKE_TIMEOUT_S ?? 180) * 1000);
let root, hide, close;
const finished = new Promise(resolve => {
  results.onLine = async line => {
    let message;
    try { message = JSON.parse(line); } catch { message = { phase: 'raw', line }; }
    console.log(engine, JSON.stringify(message));
    results.phases.push(message);
    if (message.phase === 'boot') { await sleep(4_000); results.idleMemory = sample(root()); }
    if (message.phase === 'loaded') { await sleep(4_000); results.loadedMemory = sample(root()); }
    if (message.phase === 'error') resolve();
    if (message.phase === 'destroyed' && !results.shellOnly) {
      results.shellOnly = [];
      for (const seconds of [10, 20, 30]) { await sleep(10_000); results.shellOnly.push({ seconds, ...sample(root()) }); }
    }
    if (message.phase === 'reopen-start') results.reopenStartedAt = message.at;
    if (message.phase === 'reopened') {
      (results.reopenMs ??= []).push(message.at - results.reopenStartedAt);
      if (results.reopenMs.length === 3) { await sleep(4_000); results.reopenedMemory = sample(root()); resolve(); }
    }
    if (message.phase === 'hiding') {
      await sleep(10_000);
      const before = sample(root()), seconds = 30;
      await sleep(seconds * 1000);
      const after = sample(root());
      results.hiddenMemory = after;
      results.hiddenCpuPercentOfOneCore = Math.round((after.ticks - before.ticks) / seconds * 10) / 10; // 100 ticks/s
      resolve();
    }
  };
});

if (engine === 'tauri') {
  const shell = spawn(here('shell/target/release/sockseek-desktop-spike'), [target],
    { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, SPIKE_PROBE: here('probe.js'), SPIKE_AUTOSTART: '1' } });
  createInterface({ input: shell.stdout }).on('line', line => { if (line.startsWith('SPIKE ')) void results.onLine(line.slice(6)); else console.log(line); });
  root = () => shell.pid;
  close = async () => { shell.kill(); };
} else {
  const { chromium } = createRequire(`${webui}package.json`)('@playwright/test');
  const before = new Set(processTree(process.pid).map(({ pid }) => pid));
  const browser = await chromium.launch({ headless: false, args: ['--window-size=1280,887'] });
  const browserPid = processTree(process.pid).find(({ pid, parent }) => parent === process.pid && !before.has(pid)).pid;
  root = () => browserPid;
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  await context.exposeBinding('__spikeReport', (_, line) => void results.onLine(line));
  await context.exposeBinding('__spikeHide', async () => {
    const session = await context.newCDPSession(page);
    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  });
  await context.addInitScript({ path: here('probe.js') });
  await page.goto(target);
  close = () => browser.close();
}

await finished;
await close();
killAll();
daemon.stdin.end();
delete results.onLine;
writeFileSync(here(`results-${engine}.json`), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
process.exit(0);
