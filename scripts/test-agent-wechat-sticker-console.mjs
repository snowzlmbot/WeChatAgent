import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsole } from './console-server.mjs';

test('Agent WeChat console sticker routes use the native account API without WeFlow', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechatagent-native-sticker-console-'));
  const config = JSON.parse(fs.readFileSync('config/wechatagent.example.json', 'utf8'));
  config.runtime.sender = 'agent-wechat';
  config.agentWechat = { baseUrl: 'http://127.0.0.1:6174', accountId: 'primary', localDaemon: false };
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state', 'agent-wechat'), { recursive: true });
  fs.mkdirSync(path.join(root, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'wechatagent.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'state', 'agent-wechat', 'api-token.txt'), 'fixture-agent-wechat-token-1234567890abcdef', { mode: 0o600 });
  const stickerId = 'saved-sticker-1';
  const bytes = Buffer.from('fixture-sticker-preview');
  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ path: url.pathname + url.search, method: options.method ?? 'GET' });
    if (url.pathname === '/v1/accounts/primary/custom-stickers')
      return Response.json({ revision: 'a'.repeat(64), freshness: 'profile', items: [{ id: stickerId, caption: '你好', original: null }] });
    if (url.pathname === '/v1/accounts/primary/sticker-packs')
      return Response.json({ items: [] });
    if (url.pathname === '/v1/accounts/primary/custom-stickers/' + stickerId)
      return Response.json({ id: stickerId, caption: '你好', original: { id: 'media-1', state: 'available', contentType: 'image/png' } });
    if (url.pathname === '/v1/accounts/primary/media/media-1/content')
      return new Response(bytes, { headers: { 'content-type': 'image/png' } });
    throw new Error('Unexpected Agent WeChat request: ' + url.pathname);
  };
  const app = createConsole({ root, port: 0, fetchImpl, runner: async () => 0 });
  const address = await app.start();
  const base = 'http://127.0.0.1:' + address.port;
  const info = await (await fetch(base + '/api/info')).json();
  const headers = { 'X-Console-Token': info.token };
  t.after(async () => {
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const libraryResponse = await fetch(base + '/api/sticker-manager', { headers });
  assert.equal(libraryResponse.status, 200);
  const library = await libraryResponse.json();
  assert.equal(library.count, 1);
  assert.equal(library.items[0].name, '你好');
  assert.match(library.scope, /^[a-f0-9]{64}$/);

  const poolResponse = await fetch(base + '/api/sticker-pool', { headers });
  assert.equal(poolResponse.status, 200);
  assert.equal((await poolResponse.json()).count, 1);

  const previewResponse = await fetch(base + '/api/sticker-manager/image?id=' + library.items[0].id + '&scope=' + library.scope, { headers });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.mime, 'image/png');
  assert.equal(Buffer.from(preview.base64, 'base64').toString(), bytes.toString());
  assert(calls.some(call => call.path === '/v1/accounts/primary/custom-stickers'));
  assert(calls.some(call => call.path === '/v1/accounts/primary/media/media-1/content'));
  assert(!calls.some(call => call.path.includes('/api/v1/stickers/manage')));
});
