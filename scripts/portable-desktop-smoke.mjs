import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const [executableArg, dataHomeArg, ...flags] = process.argv.slice(2);
if (!executableArg || !dataHomeArg) throw new Error('Usage: node scripts/portable-desktop-smoke.mjs ELECTRON_EXECUTABLE DATA_HOME [--no-sandbox]');
const executable = path.resolve(executableArg);
const requestedDataHome = path.resolve(dataHomeArg);
if (!fs.existsSync(executable)) throw new Error('Packaged desktop executable was not found');
fs.mkdirSync(requestedDataHome, { recursive: true });
const dataHome = path.join(fs.realpathSync(requestedDataHome), 'run-' + process.pid);
fs.mkdirSync(dataHome, { recursive: true });

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

const port = await freePort();
const daemonPort = await freePort();
const child = spawn(executable, [...flags, '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port], {
  cwd: dataHome,
  env: { ...process.env, WECHATAGENT_TEST_DATA_HOME: dataHome },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let output = '';
const capture = chunk => { output = (output + chunk.toString('utf8')).slice(-8192); };
child.stdout.on('data', capture);
child.stderr.on('data', capture);

let socket;
let lastTargets = [];
let nextMessageId = 0;
let activeTargetId = '';
let pending = new Map();
async function evaluateTarget(target, expression, awaitPromise = false) {
  if (activeTargetId !== target.id) {
    try { socket?.close(); } catch {}
    socket = null;
    pending = new Map();
    activeTargetId = '';
    const next = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to the packaged Electron page')), 3000);
      next.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      next.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Could not connect to the packaged Electron page')); }, { once: true });
    });
    socket = next;
    activeTargetId = target.id;
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error('Packaged Electron CDP request failed: ' + message.error.message));
      else if (message.result?.exceptionDetails) request.reject(new Error('Packaged Electron page evaluation failed: ' + (message.result.exceptionDetails.text ?? 'unknown error')));
      else request.resolve(message.result?.result?.value ?? null);
    });
  }
  return await new Promise((resolve, reject) => {
    const id = ++nextMessageId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Timed out reading the packaged Electron page')); }, 2000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
      expression,
      returnByValue: true,
      awaitPromise,
    } }));
  });
}
async function inspectTarget(target) {
  const page = await evaluateTarget(target, 'JSON.stringify({title:document.title,ready:document.readyState,body:document.body?.innerText?.slice(0,3000) ?? ""})');
  try { return JSON.parse(page); } catch { return null; }
}

let consoleToken = '';
async function consoleRequest(baseUrl, route, { method = 'GET', body } = {}) {
  const headers = consoleToken ? { 'x-console-token': consoleToken } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(new URL(route, baseUrl), {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000),
  });
  let value = null;
  try { value = await response.json(); } catch {}
  return { status: response.status, value };
}

async function runConsoleJob(baseUrl, action) {
  const accepted = await consoleRequest(baseUrl, '/api/jobs', { method: 'POST', body: { action } });
  const id = accepted.value?.id;
  if (accepted.status !== 202 || typeof id !== 'string') throw new Error('Packaged desktop did not accept the ' + action + ' operation');
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const result = await consoleRequest(baseUrl, '/api/job?id=' + encodeURIComponent(id));
    const job = result.value;
    if (result.status !== 200 || !job) throw new Error('Packaged desktop lost the ' + action + ' operation status');
    if (job.state === 'succeeded') return job;
    if (job.state === 'failed') {
      const detail = typeof job.output === 'string' ? job.output.slice(-3000).trim() : '';
      throw new Error('Packaged desktop ' + action + ' failed' + (job.code ? ' (' + job.code + ')' : '') + (job.message ? ': ' + job.message : '') + (detail ? '\n' + detail : ''));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Packaged desktop ' + action + ' operation timed out');
}
let consoleUrl = '';
let serviceMayBeRunning = false;
try {
  const deadline = Date.now() + 60_000;
  let pageState = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Packaged Electron exited during startup: ' + output);
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const targets = await response.json();
        lastTargets = targets.map(({ id, type, title, url }) => ({ id, type, title, url }));
        const target = targets.find(item => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string');
        if (target) {
          consoleUrl = target.url;
          const page = await inspectTarget(target);
          pageState = page;
          const consoleReady = pageState?.body.length > 500 && !pageState.body.includes('正在连接本机控制台…')
            && /微信助手的运行情况|Agent WeChat daemon|请选择聊天/.test(pageState.body);
          if (pageState?.ready === 'complete' && /WeChatAgent/i.test(pageState.title + '\n' + pageState.body) && consoleReady) break;
        }
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!pageState || pageState.ready !== 'complete' || pageState.body.length <= 500 || pageState.body.includes('正在连接本机控制台…')
    || !/WeChatAgent/i.test(pageState.title + '\n' + pageState.body) || !/微信助手的运行情况|Agent WeChat daemon|请选择聊天/.test(pageState.body)) {
    throw new Error('Packaged Electron UI did not render the WeChatAgent console: ' + JSON.stringify({ pageState, targets: lastTargets }) + '\n' + output);
  }
  console.log('Packaged Electron console startup passed: ' + JSON.stringify({ title: pageState.title, ready: pageState.ready, bodyCharacters: pageState.body.length, visibleText: pageState.body.slice(0, 220) }));
  const origin = new URL(consoleUrl).origin;
  const info = await consoleRequest(origin, '/api/info');
  if (info.status !== 200 || typeof info.value?.token !== 'string' || info.value.token.length < 32) throw new Error('Packaged Electron console API did not provide its local session token');
  consoleToken = info.value.token;
  const current = await consoleRequest(origin, '/api/config');
  if (current.status !== 200 || !current.value?.config || typeof current.value.revision !== 'string') throw new Error('Packaged Electron console did not return its isolated configuration');
  current.value.config.agentWechat = {
    ...current.value.config.agentWechat,
    baseUrl: 'http://127.0.0.1:' + daemonPort,
    localDaemon: true,
    port: daemonPort,
  };
  const saved = await consoleRequest(origin, '/api/config', { method: 'POST', body: { revision: current.value.revision, config: current.value.config } });
  if (saved.status !== 200 || saved.value?.dshRestartRequired === true) throw new Error('Agent WeChat settings incorrectly require DSH to restart');
  serviceMayBeRunning = true;
  await runConsoleJob(origin, 'start');
  const daemon = await consoleRequest(origin, '/api/agent-wechat/status');
  if (daemon.status !== 200 || daemon.value?.ok !== true || daemon.value?.daemon?.version?.product !== 'agent-wechat'
    || daemon.value?.daemon?.version?.backend !== 'native' || !Array.isArray(daemon.value?.accounts) || daemon.value.accounts.length !== 0) {
    throw new Error('Packaged Electron did not report the isolated native Agent WeChat daemon as ready');
  }
  await runConsoleJob(origin, 'stop');
  serviceMayBeRunning = false;
  const stoppedDeadline = Date.now() + 10_000;
  let stopped = false;
  const daemonHealthUrl = 'http://127.0.0.1:' + daemonPort + '/health';
  while (Date.now() < stoppedDeadline) {
    try {
      await fetch(daemonHealthUrl, { signal: AbortSignal.timeout(500) });
    } catch {
      if (!fs.existsSync(path.join(dataHome, 'workspace', 'state', 'agent-wechat', 'service.json'))) { stopped = true; break; }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!stopped) throw new Error('Packaged Electron did not report a clean Agent WeChat daemon shutdown');
  console.log('Packaged Electron Agent WeChat service lifecycle passed: ' + JSON.stringify({ startup: 'ready', backend: daemon.value.daemon.version.backend, accounts: daemon.value.accounts.length, shutdown: 'clean' }));
} finally {
  if (serviceMayBeRunning && consoleUrl) {
    try {
      const origin = new URL(consoleUrl).origin;
      if (!consoleToken) {
        const info = await consoleRequest(origin, '/api/info');
        consoleToken = typeof info.value?.token === 'string' ? info.value.token : '';
      }
      if (consoleToken) await runConsoleJob(origin, 'stop');
    } catch {}
  }
  try { socket?.close(); } catch {}
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      await exec('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { timeout: 5000, windowsHide: true }).catch(() => {});
    } else {
      child.kill('SIGTERM');
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
