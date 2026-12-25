import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentWechatConsole } from './agent-wechat-console.mjs';

test('Agent WeChat console lists accounts from the native items response and starts QR login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wechat-console-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname + parsed.search, method: options.method ?? 'GET', authorization: options.headers?.authorization });
    if (parsed.pathname === '/health') return Response.json({ status: 'ok' });
    if (parsed.pathname === '/v1/status') return Response.json({ version: { product: 'agent-wechat', backend: 'native' } });
    if (parsed.pathname === '/v1/accounts') return Response.json({ items: [{ id: 'primary', alias: 'WeChatAgent', authenticated: true, authentication: 'authenticated', connection: 'online', contactSyncReady: true }] });
    if (parsed.pathname === '/v1/accounts/primary/auth/login') return Response.json({ id: 'login-op-1', state: 'queued' });
    if (parsed.pathname === '/v1/accounts/primary/account-operations/login-op-1') return Response.json({ id: 'login-op-1', state: 'awaiting_scan' });
    if (parsed.pathname === '/v1/accounts/primary/account-operations/login-op-1/qr') {
      return new Response(Buffer.from('png-fixture'), { headers: { 'content-type': 'image/png' } });
    }
    return Response.json({}, { status: 404 });
  };
  const client = createAgentWechatConsole({
    root,
    configFor: () => ({ agentWechat: { baseUrl: 'http://127.0.0.1:6174', accountId: 'primary' } }),
    fetchImpl,
  });
  client.saveToken('fixture-console-token-0123456789abcdef');
  const status = await client.status();
  assert.equal(status.ok, true);
  assert.equal(status.account.id, 'primary');
  assert.equal(status.account.authenticated, true);
  assert.equal(status.account.connection, 'online');
  assert.equal(status.account.contactSyncReady, true);
  assert.deepEqual(status.accounts.map(account => account.id), ['primary']);
  const login = await client.beginQrLogin();
  assert.deepEqual(login, { accountId: 'primary', operationId: 'login-op-1', state: 'queued' });
  assert.equal((await client.loginOperation(login.accountId, login.operationId)).state, 'awaiting_scan');
  assert.equal((await client.loginQr(login.accountId, login.operationId)).toString(), 'png-fixture');
  assert(calls.every(call => call.path === '/health' || call.authorization === 'Bearer fixture-console-token-0123456789abcdef'));
});
