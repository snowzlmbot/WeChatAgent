import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FileTransfers } from '../packages/dsh-social-bridge-plugin/file-transfers.mjs';

const token = 'fixture-agent-wechat-file-token-0123456789';
const accountId = 'account-1';
const threadId = 'thread-1';
const messageId = 'message-file-1';
const assetId = 'asset-file-1';
const senderId = 'wxid-owner';
const key = 'wechat:private:123';
const fileId = crypto.createHash('sha256').update('agent-wechat-file\0' + accountId + '\0' + messageId + '\0' + assetId).digest('hex');

test('Agent WeChat file references download one bound asset into the selected DSH workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wechat-file-transfer-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state/agent-wechat'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('name,amount\nfixture,42\n');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const calls = [];
  let assetState = 'pending';
  const server = http.createServer(async (request, response) => {
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    if (request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/messages/message-file-1/media') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [{ id: assetId, accountId, messageId, kind: 'file', state: assetState,
        filename: 'report.csv', byteLength: assetState === 'available' ? bytes.length : null, sha256: assetState === 'available' ? sha256 : null }] }));
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/accounts/account-1/messages/message-file-1/media-transfers') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), { messageId, assetId, quality: 'original' });
      response.writeHead(202, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'download-job-1', accountId, kind: 'download', state: 'available' }));
      assetState = 'available';
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/media/asset-file-1/content') {
      response.writeHead(200, { 'content-type': 'text/csv', 'content-length': String(bytes.length) });
      response.end(bytes);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify({
    runtime: { sender: 'agent-wechat' },
    agentWechat: { baseUrl, accountId },
    wechat: {
      whitelist: { private: [123], groups: [] },
      workModes: { [key]: 'assistant' },
      assistant: { administrators: [senderId], fileTransferChats: { [key]: true } },
    },
  }));
  fs.writeFileSync(path.join(root, 'state/wechat-io-config.json'), JSON.stringify({ agent_wechat: { enabled: true, base_url: baseUrl, account_id: accountId } }));
  fs.writeFileSync(path.join(root, 'state/agent-wechat/api-token.txt'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'state/agent-wechat/file-map.json'), JSON.stringify({ version: 1, accountId, entries: {
    [fileId]: { messageId, assetId, threadId, kind: 'private', conversationId: '123', senderId, name: 'report.csv', size: bytes.length },
  } }));

  const result = await new FileTransfers(root).receive({ id: fileId, key, sender: senderId, cwd: workspace, signal: AbortSignal.timeout(5000) });
  assert.equal(result.status, 'ready');
  assert.equal(result.name, 'report.csv');
  assert.equal(result.sha256, sha256);
  const receivedPath = path.join(workspace, result.path);
  assert.deepEqual(fs.readFileSync(receivedPath), bytes);
  assert.deepEqual(calls.map(call => call.method + ' ' + call.url), [
    'GET /v1/accounts/account-1/messages/message-file-1/media',
    'POST /v1/accounts/account-1/messages/message-file-1/media-transfers',
    'GET /v1/accounts/account-1/messages/message-file-1/media',
    'GET /v1/accounts/account-1/media/asset-file-1/content',
  ]);
  assert(calls.every(call => call.authorization === 'Bearer ' + token));
});
