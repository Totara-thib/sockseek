// node run.mjs tauri|chromium [fixture]
// Starts the e2e test daemon with a large search fixture, opens the UI in one
// engine with probe.js, and records the probe's timings plus process-tree memory.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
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

// Windows process sampling. procs.ps1 streams a snapshot of every process four times a
// second; the watchdog and the memory samples read the latest one.
// Memory is private working set; CPU is user + kernel time in 100 ns units.
const userDataMarker = 'io.sockseek.desktop.spike'; // WebView2's user data folder is named after the shell's identifier
const sampler = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', here('procs.ps1'), userDataMarker], { stdio: ['ignore', 'pipe', 'inherit'] });
let snapshot, finishing = false;
const snapshotWaiters = [];
const started = new Map(); // pid -> creation time of every process this script started
createInterface({ input: sampler.stdout }).on('line', line => {
  const { p, w } = JSON.parse(line);
  snapshot = { at: Date.now(), webViews: w,
    processes: new Map(p.map(([pid, parent, name, privateKb, cpu, created]) => [pid, { pid, parent, name, privateKb, cpu, created }])) };
  for (const { pid, created } of processTree(process.pid, true)) started.set(pid, created);
  for (const resolve of snapshotWaiters.splice(0)) resolve();
});
sampler.on('exit', () => { if (!finishing) killAll('the process sampler exited'); });
const nextSnapshot = () => new Promise(resolve => snapshotWaiters.push(resolve));
/** The root and its descendants; with webViews, also the shell's WebView2 processes found by user data folder. */
function processTree(root, webViews = false) {
  const tree = new Map();
  const visit = pid => {
    const info = snapshot.processes.get(pid);
    if (!info || tree.has(pid)) return;
    tree.set(pid, info);
    // A parent ID can be reused after its process exits, so a child is never older than its parent.
    for (const child of snapshot.processes.values()) if (child.parent === pid && child.created >= info.created) visit(child.pid);
  };
  visit(root);
  const descendants = tree.size;
  if (webViews) for (const pid of snapshot.webViews) visit(pid);
  return Object.assign([...tree.values()], { outsideTree: tree.size - descendants });
}
function sample(root) {
  const byName = {};
  let privateKb = 0, cpu = 0;
  const tree = processTree(root, engine === 'tauri');
  for (const { name, privateKb: kb, cpu: used } of tree) {
    privateKb += kb; cpu += used;
    byName[name] = Math.round(((byName[name] ?? 0) * 1024 + kb) / 1024);
  }
  return { privateMb: Math.round(privateKb / 1024), cpu, byName, processes: tree.length, webViewProcessesOutsideTree: tree.outsideTree };
}
const stillRunning = () => !snapshot ? [] : [...started].filter(([pid, created]) => pid !== process.pid && snapshot.processes.get(pid)?.created === created)
  .map(([pid]) => snapshot.processes.get(pid));
await nextSnapshot();

const results = { engine, fixture, phases: [], lowestAvailableMb: Infinity, peakTreeMb: 0 };
const rowsTarget = Number(process.env.SPIKE_ROWS ?? 1000);
const target = `${url}/jobs#spike-rows=${rowsTarget}${process.env.SPIKE_TRAY ? '&spike-tray' : ''}`;

// Never take the machine down: stop everything this script started when free
// memory falls below the floor, the tree grows past its cap, or time runs out.
const floorMb = Number(process.env.SPIKE_FLOOR_MB ?? 3000), capMb = Number(process.env.SPIKE_CAP_MB ?? 3000);
function killAll(reason) {
  finishing = true;
  const keep = reason ? [] : processTree(sampler.pid).map(({ pid }) => pid); // the sampler stays for the leftover check
  for (const { pid } of stillRunning()) if (!keep.includes(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  if (reason) { console.log(`ABORTED: ${reason}`, JSON.stringify(results)); process.exit(2); }
}
setInterval(() => {
  if (finishing) return;
  const availableMb = Math.round(freemem() / 2 ** 20); // available physical memory on Windows
  if (Date.now() - snapshot.at > 5_000) killAll('the process sampler stalled');
  results.lowestAvailableMb = Math.min(results.lowestAvailableMb, availableMb);
  const tree = sample(process.pid);
  results.peakTreeMb = Math.max(results.peakTreeMb, tree.privateMb);
  if (availableMb < floorMb) killAll(`available memory ${availableMb} MB; tree ${JSON.stringify(tree.byName)}`);
  if (tree.privateMb > capMb) killAll(`process tree at ${tree.privateMb} MB: ${JSON.stringify(tree.byName)}`);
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
    if (message.phase === 'loaded') {
      await sleep(1_500);
      // The toast is on screen now, if it is going to appear at all.
      if (process.env.SPIKE_SHOT) spawn('pwsh', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $s=[Windows.Forms.SystemInformation]::VirtualScreen; $b=[Drawing.Bitmap]::new($s.Width,$s.Height); [Drawing.Graphics]::FromImage($b).CopyFromScreen($s.Location,[Drawing.Point]::Empty,$s.Size); $b.Save($env:SPIKE_SHOT)']);
      await sleep(2_500);
      results.loadedMemory = sample(root());
    }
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
      results.hiddenCpuPercentOfOneCore = Math.round((after.cpu - before.cpu) / 1e7 / seconds * 1000) / 10;
      resolve();
    }
  };
});

if (engine === 'tauri') {
  const shell = spawn(process.env.SPIKE_SHELL ?? here('shell/target/release/sockseek-desktop-spike.exe'), [target],
    { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, SPIKE_PROBE: here('probe.js'), SPIKE_AUTOSTART: '1' } });
  createInterface({ input: shell.stdout }).on('line', line => { if (line.startsWith('SPIKE ')) void results.onLine(line.slice(6)); else console.log(line); });
  root = () => shell.pid;
  close = async () => { shell.kill(); };
} else {
  const { chromium } = createRequire(`${webui}package.json`)('@playwright/test');
  await nextSnapshot();
  const before = new Set(processTree(process.pid).map(({ pid }) => pid));
  const browser = await chromium.launch({ headless: false, args: ['--window-size=1264,853'] });
  await nextSnapshot();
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
await sleep(2_000);
await nextSnapshot();
const samplerTree = processTree(sampler.pid).map(({ pid }) => pid);
results.leftovers = stillRunning().filter(({ pid }) => !samplerTree.includes(pid)).map(({ pid, name }) => `${name} ${pid}`);
sampler.kill();
delete results.onLine;
writeFileSync(here(`results-${engine}.json`), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
process.exit(0);
