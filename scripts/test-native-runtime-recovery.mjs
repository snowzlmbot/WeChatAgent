import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureNativeRuntime } from './native-runtime-recovery.mjs';

test('uses an already resolved native runtime without reinstalling', async () => {
  const calls = [];
  const runtime = {
    async resolveNative(options) { calls.push(['resolve', options.root]); return 'resolved-wx'; },
    async installNative() { calls.push(['install']); throw new Error('must not install'); },
  };
  assert.equal(await ensureNativeRuntime(runtime, { root: 'fixture-root' }), 'resolved-wx');
  assert.deepEqual(calls, [['resolve', 'fixture-root']]);
});

test('recovers when Windows reports EBUSY after the atomic install rename', async () => {
  const calls = [];
  let installed = false;
  const runtime = {
    async resolveNative(options) {
      calls.push(['resolve', options.root]);
      if (!installed) throw Object.assign(new Error('missing native runtime'), { code: 'ENOENT' });
      return 'recovered-wx';
    },
    async installNative(options) {
      calls.push(['install', options.root]);
      installed = true;
      throw Object.assign(new Error('EBUSY: resource busy or locked, unlink temporary.exe'), { code: 'EBUSY' });
    },
  };
  assert.equal(await ensureNativeRuntime(runtime, { root: 'fixture-root', wait: async () => {} }), 'recovered-wx');
  assert.deepEqual(calls, [
    ['resolve', 'fixture-root'],
    ['install', 'fixture-root'],
    ['resolve', 'fixture-root'],
  ]);
});

test('does not hide non-retryable native installation errors', async () => {
  const runtime = {
    async resolveNative() { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    async installNative() { throw Object.assign(new Error('checksum mismatch'), { code: 'EINVAL' }); },
  };
  await assert.rejects(() => ensureNativeRuntime(runtime, { root: 'fixture-root', wait: async () => {} }), /checksum mismatch/);
});
