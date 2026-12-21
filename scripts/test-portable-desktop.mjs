import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const [executableArg, dataHomeArg, ...flags] = process.argv.slice(2);
if (!executableArg || !dataHomeArg) throw new Error('Usage: node scripts/test-portable-desktop.mjs ELECTRON_EXECUTABLE DATA_HOME [--no-sandbox]');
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
async function inspectTarget(target) {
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
      const resolve = pending.get(message.id);
      if (resolve) { pending.delete(message.id); resolve(message.result?.result?.value ?? null); }
    });
  }
  return await new Promise((resolve, reject) => {
    const id = ++nextMessageId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Timed out reading the packaged Electron page')); }, 2000);
    pending.set(id, value => { clearTimeout(timer); resolve(value); });
    socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
      expression: 'JSON.stringify({title:document.title,ready:document.readyState,body:document.body?.innerText?.slice(0,3000) ?? ""})',
      returnByValue: true,
    } }));
  });
}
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
          const page = await inspectTarget(target);
          try { pageState = JSON.parse(page); } catch { pageState = null; }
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
} finally {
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
