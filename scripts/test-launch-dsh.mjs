import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dshDotEnvEnvironment, dshEnvironment, dshExecutable, launchDsh, prepareMacZshLoginEnvironment } from './launch-dsh.mjs';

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

test('wraps macOS zsh startup files and sanitizes proxy values after login startup', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zsh-launch-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, 'state', 'dsh-launch', 'zsh-login');
  const env = prepareMacZshLoginEnvironment({
    HOME: home, SHELL: '/bin/zsh', ALL_PROXY: 'http://127.0.0.1:7890',
    all_proxy: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890',
    http_proxy: 'http://127.0.0.1:7890',
  }, directory);
  assert.equal(env.ZDOTDIR, directory);
  assert.equal(env.WECHATAGENT_DSH_ORIGINAL_ZDOTDIR, home);
  assert.match(fs.readFileSync(path.join(directory, '.zshenv'), 'utf8'), /source "\$local_rc"/);
  assert.match(fs.readFileSync(path.join(directory, '.zprofile'), 'utf8'), /\.zprofile/);
  assert.match(fs.readFileSync(path.join(directory, '.zshrc'), 'utf8'), /\.zshrc/);
  assert.match(fs.readFileSync(path.join(directory, '.zlogin'), 'utf8'), /ALL_PROXY:l/);
  assert.match(fs.readFileSync(path.join(directory, '.zlogin'), 'utf8'), /http_proxy:l/);
});

test('macOS login-shell probe does not reintroduce SOCKS ALL_PROXY from .zshenv', { skip: process.platform !== 'darwin' }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zsh-probe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, '.zshenv'), 'export ALL_PROXY=socks5h://fixture-proxy\nexport all_proxy=socks5h://fixture-proxy\n');
  fs.writeFileSync(path.join(home, '.zprofile'), 'export DSH_FIXTURE_PROFILE=loaded\n');
  fs.writeFileSync(path.join(home, '.zshrc'), 'export DSH_FIXTURE_RC=loaded\n');
  fs.writeFileSync(path.join(home, '.zlogin'), 'export DSH_FIXTURE_LOGIN=loaded\n');
  const env = prepareMacZshLoginEnvironment({
    HOME: home, SHELL: '/bin/zsh', HTTP_PROXY: 'http://fixture-proxy',
    http_proxy: 'http://fixture-proxy', ALL_PROXY: 'http://fixture-proxy',
    all_proxy: 'http://fixture-proxy',
  }, path.join(home, 'state', 'dsh-launch', 'zsh-login'));
  const child = spawnSync('/bin/zsh', ['-ilc', 'env -0'], { encoding: 'utf8', env, timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  const values = Object.fromEntries(child.stdout.split('\0').filter(Boolean).map(item => {
    const split = item.indexOf('='); return [item.slice(0, split), item.slice(split + 1)];
  }));
  assert.equal(values.ALL_PROXY, 'http://fixture-proxy');
  assert.equal(values.all_proxy, 'http://fixture-proxy');
  assert.equal(values.DSH_FIXTURE_PROFILE, 'loaded');
  assert.equal(values.DSH_FIXTURE_RC, 'loaded');
  assert.equal(values.DSH_FIXTURE_LOGIN, 'loaded');
});

test('macOS wrapper honors ZDOTDIR selected by the user .zshenv', { skip: process.platform !== 'darwin' }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zdotdir-probe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const userZdotdir = path.join(home, '.config', 'zsh');
  fs.mkdirSync(userZdotdir, { recursive: true });
  fs.writeFileSync(path.join(home, '.zshenv'), 'export ZDOTDIR="$HOME/.config/zsh"\n');
  fs.writeFileSync(path.join(userZdotdir, '.zprofile'), 'export DSH_FIXTURE_PROFILE=loaded\n');
  fs.writeFileSync(path.join(userZdotdir, '.zshrc'), 'export DSH_FIXTURE_RC=loaded\n');
  fs.writeFileSync(path.join(userZdotdir, '.zlogin'), 'export DSH_FIXTURE_LOGIN=loaded\n');
  const env = prepareMacZshLoginEnvironment({
    HOME: home, SHELL: '/bin/zsh', HTTP_PROXY: 'http://fixture-proxy',
    ALL_PROXY: 'http://fixture-proxy', all_proxy: 'http://fixture-proxy', http_proxy: 'http://fixture-proxy',
  }, path.join(home, 'state', 'dsh-launch', 'zsh-login'));
  const child = spawnSync('/bin/zsh', ['-ilc', 'env -0'], { encoding: 'buffer', env, timeout: 10000 });
  assert.equal(child.status, 0, String(child.stderr));
  const values = Object.fromEntries(String(child.stdout).split('\0').filter(Boolean).map(item => {
    const split = item.indexOf('='); return [item.slice(0, split), item.slice(split + 1)];
  }));
  assert.equal(values.DSH_FIXTURE_PROFILE, 'loaded');
  assert.equal(values.DSH_FIXTURE_RC, 'loaded');
  assert.equal(values.DSH_FIXTURE_LOGIN, 'loaded');
  assert.equal(values.ZDOTDIR, userZdotdir);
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

test('launches DSH with sanitized macOS environment then activates the same app instance', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.pid = 4321;
  child.unref = () => calls.push('unref');
  const launch = launchDsh({
    config: { runtime: { dshDesktop: '/Applications/DSH Client.app' } },
    platform: 'darwin',
    env: { HOME: '/Users/TARGET', SHELL: '/bin/bash', ALL_PROXY: 'socks5h://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890' },
    fsImpl: { readFileSync(file) {
      assert.equal(file, '/Applications/DSH Client.app/Contents/Info.plist');
      return '<key>CFBundleExecutable</key><string>HarnessLauncher</string>';
    } },
    spawnImpl(file, args, options) { calls.push({ file, args, options }); return child; },
    execFileSyncImpl(file, args, options) { calls.push({ file, args, options }); return ''; },
  });
  process.nextTick(() => child.emit('spawn'));
  const result = await launch;
  assert.deepEqual(result, { ok: true, status: 'activation-requested', verified: false, executable: '/Applications/DSH Client.app/Contents/MacOS/HarnessLauncher', pid: 4321 });
  assert.equal(calls[0].file, '/Applications/DSH Client.app/Contents/MacOS/HarnessLauncher');
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.env.ALL_PROXY, 'http://127.0.0.1:7890');
  assert.equal(calls[1], 'unref');
  assert.equal(calls[2].file, '/usr/bin/open');
  assert.deepEqual(calls[2].args, ['-a', '/Applications/DSH Client.app']);
  assert.deepEqual(calls[2].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(calls.length, 3, 'one executable spawn plus one activation request');
});

test('retries transient macOS Launch Services activation without spawning another DSH', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.pid = 8765;
  child.unref = () => calls.push('unref');
  let activationAttempts = 0;
  const launch = launchDsh({
    config: { runtime: { dshDesktop: '/Applications/DSH Client.app' } },
    platform: 'darwin',
    env: { HOME: '/Users/TARGET', SHELL: '/bin/bash' },
    fsImpl: { readFileSync() { return '<key>CFBundleExecutable</key><string>HarnessLauncher</string>'; } },
    spawnImpl(file, args, options) { calls.push({ file, args, options }); return child; },
    execFileSyncImpl(file) {
      calls.push(file);
      activationAttempts++;
      if (activationAttempts < 3) throw Object.assign(new Error('Launch Services is not ready'), { code: 'EAGAIN' });
      return '';
    },
  });
  process.nextTick(() => child.emit('spawn'));
  const result = await launch;
  assert.equal(result.status, 'activation-requested');
  assert.equal(result.verified, false);
  assert.equal(result.pid, 8765);
  assert.equal(calls.filter(item => item?.file === '/Applications/DSH Client.app/Contents/MacOS/HarnessLauncher').length, 1);
  assert.equal(calls.filter(item => item === '/usr/bin/open').length, 3);
});

test('reports GUI activation failure without claiming DSH launch failed or leaking the child handle', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.pid = 9876;
  child.unref = () => calls.push('unref');
  const launch = launchDsh({
    config: { runtime: { dshDesktop: '/Applications/DSH Client.app' } },
    platform: 'darwin',
    env: { HOME: '/Users/TARGET', SHELL: '/bin/bash' },
    fsImpl: { readFileSync() { return '<key>CFBundleExecutable</key><string>HarnessLauncher</string>'; } },
    spawnImpl() { return child; },
    execFileSyncImpl() { throw Object.assign(new Error('activation denied'), { code: 'EACCES', stderr: Buffer.from('Launch Services denied activation') }); },
  });
  process.nextTick(() => child.emit('spawn'));
  const result = await launch;
  assert.equal(result.status, 'spawned');
  assert.equal(result.verified, false);
  assert.equal(result.pid, 9876);
  assert.match(result.activationError, /EACCES: Launch Services denied activation: activation denied/);
  assert.deepEqual(calls, ['unref']);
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
  assert.deepEqual(result, { ok: true, status: 'spawned', verified: false, executable: '/opt/dsh/bin/dsh', pid: 4321 });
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
