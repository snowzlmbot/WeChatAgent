import test from 'node:test';
import assert from 'node:assert/strict';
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

test('resolves the default macOS application executable', () => {
  assert.equal(dshExecutable({ runtime: {} }, { platform: 'darwin' }), '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
});

test('launches non-Windows DSH detached with sanitized environment', () => {
  const calls = [];
  const child = { unref() { calls.push('unref'); } };
  const executable = launchDsh({
    config: { runtime: { dshDesktop: '/Applications/DeepSeek Harness.app' } },
    platform: 'darwin',
    env: { all_proxy: 'socks5h://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890', ELECTRON_RUN_AS_NODE: '1' },
    spawnImpl(file, args, options) { calls.push({ file, args, options }); return child; },
  });
  assert.equal(executable, '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
  assert.equal(calls[0].file, '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.env.all_proxy, 'http://127.0.0.1:7890');
  assert.equal('ELECTRON_RUN_AS_NODE' in calls[0].options.env, false);
  assert.deepEqual(calls.slice(1), ['unref']);
});
