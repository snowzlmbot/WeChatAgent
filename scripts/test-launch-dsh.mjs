import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { dshDotEnvEnvironment, dshEnvironment, dshExecutable, launchDsh } from './launch-dsh.mjs';

test('converts unsupported SOCKS all_proxy to the configured HTTP proxy', () => {
  const env = dshEnvironment({ all_proxy: 'socks5h://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890' });
  assert.equal(env.all_proxy, 'http://127.0.0.1:7890');
});

test('removes SOCKS all_proxy when no HTTP proxy is available', () => {
  const env = dshEnvironment({ ALL_PROXY: 'socks5://127.0.0.1:7890' });
  assert.equal('ALL_PROXY' in env, false);
});

test('removes Electron Node mode before launching the DSH desktop application', () => {
  const env = dshEnvironment({ ELECTRON_RUN_AS_NODE: '1', PATH: '/usr/bin' });
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false);
  assert.equal(env.PATH, '/usr/bin');
});

test('loads the DSH profile environment before sanitizing proxy variables', () => {
  const files = { '/home/TARGET/.dsh/.env': 'ALL_PROXY=http://127.0.0.1:7890\n' };
  const env = dshDotEnvEnvironment({ HOME: '/home/TARGET', ALL_PROXY: 'socks5h://127.0.0.1:7890' }, { readFileSync(file) { return files[file]; } });
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7890');
});

test('reads CFBundleExecutable from a configured macOS app instead of guessing the bundle name', () => {
  const files = {
    '/Applications/DSH Client.app/Contents/Info.plist': '<?xml version="1.0"?><plist><dict><key>CFBundleExecutable</key><string>HarnessLauncher</string></dict></plist>',
  };
  assert.equal(dshExecutable({ runtime: { dshDesktop: '/Applications/DSH Client.app' } }, {
    platform: 'darwin',
    fsImpl: { readFileSync(file) { return files[file]; } },
  }), '/Applications/DSH Client.app/Contents/MacOS/HarnessLauncher');
});

test('resolves the default macOS application executable from its Info.plist', () => {
  assert.equal(dshExecutable({ runtime: {} }, {
    platform: 'darwin',
    fsImpl: { readFileSync() { return '<key>CFBundleExecutable</key><string>HarnessFromPlist</string>'; } },
  }), '/Applications/DeepSeek Harness.app/Contents/MacOS/HarnessFromPlist');
});

test('opens macOS DSH bundles through Launch Services so the GUI window is presented', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.pid = 4321;
  const launch = launchDsh({
    config: { runtime: { dshDesktop: '/Applications/DSH Client.app' } },
    platform: 'darwin',
    env: { HOME: '/Users/TARGET', ALL_PROXY: 'socks5h://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890' },
    fsImpl: { readFileSync(file) {
      assert.equal(file, '/Applications/DSH Client.app/Contents/Info.plist');
      return '<key>CFBundleExecutable</key><string>HarnessLauncher</string>';
    } },
    spawnImpl(file, args, options) { calls.push({ file, args, options }); return child; },
  });
  process.nextTick(() => { child.emit('spawn'); child.emit('close', 0, null); });
  const result = await launch;
  assert.deepEqual(result, { ok: true, status: 'opened', verified: true, executable: '/Applications/DSH Client.app/Contents/MacOS/HarnessLauncher', pid: null });
  assert.equal(calls[0].file, '/usr/bin/open');
  assert.deepEqual(calls[0].args, ['-a', '/Applications/DSH Client.app']);
  assert.equal(calls[0].options.detached, false);
  assert.equal(calls[0].options.env.ALL_PROXY, 'http://127.0.0.1:7890');
});

test('launches a Linux DSH path with sanitized environment and a verifiable result', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.pid = 4321;
  child.unref = () => calls.push('unref');
  const launch = launchDsh({
    config: { runtime: { dshDesktop: '/opt/dsh/bin/dsh' } },
    platform: 'linux',
    env: { all_proxy: 'socks5h://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890', ELECTRON_RUN_AS_NODE: '1' },
    spawnImpl(file, args, options) { calls.push({ file, args, options }); return child; },
  });
  process.nextTick(() => child.emit('spawn'));
  const result = await launch;
  assert.deepEqual(result, { ok: true, status: 'spawned', verified: true, executable: '/opt/dsh/bin/dsh', pid: 4321 });
  assert.equal(calls[0].file, '/opt/dsh/bin/dsh');
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.env.all_proxy, 'http://127.0.0.1:7890');
  assert.equal('ELECTRON_RUN_AS_NODE' in calls[0].options.env, false);
  assert.deepEqual(calls.slice(1), ['unref']);
});

test('turns an asynchronous spawn error into a diagnostic launcher failure', async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const pending = launchDsh({
    config: { runtime: { dshDesktop: '/opt/dsh/missing' } },
    platform: 'linux',
    spawnImpl() { return child; },
  });
  process.nextTick(() => child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
  await assert.rejects(pending, error => {
    assert.equal(error.message, 'DSH_LAUNCH_FAILED: cannot start DSH "/opt/dsh/missing": ENOENT: not found');
    return true;
  });
});

test('turns a synchronous spawn throw into a diagnostic launcher failure', async () => {
  await assert.rejects(launchDsh({
    config: { runtime: { dshDesktop: '/opt/dsh/denied' } },
    platform: 'linux',
    spawnImpl() { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); },
  }), /DSH_LAUNCH_FAILED: cannot start DSH ".*denied": EACCES: permission denied/);
});

test('keeps the Windows launcher behavior testable without starting DSH', () => {
  const source = fs.readFileSync(new URL('./launch-dsh.ps1', import.meta.url), 'utf8');
  assert.match(source, /Test-Path -LiteralPath \$dshPath -PathType Leaf/);
  assert.match(source, /DSH_NOT_CONFIGURED: DSH executable was not found/);
  assert.match(source, /Start-Process -FilePath \$dshPath/);
  assert.match(source, /-ErrorAction Stop/);
  assert.match(source, /DSH_LAUNCH_FAILED: unable to start DSH/);
  assert.match(source, /finally \{\$env:DSH_HOME=\$previousDshHome\}/);
});
