import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FileTransfers } from '../packages/dsh-social-bridge-plugin/file-transfers.mjs';
import { onebotId } from '../components/qq-bridge/src/adapters/wechat/agent-wechat-http-adapter.js';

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

test('authorized DSH file sends upload and poll the native idempotent send job', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wechat-file-send-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state/agent-wechat'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const accountId = 'account-1', threadId = 'private-thread-1', key = 'wechat:private:' + onebotId(threadId);
  const senderId = 'wxid-owner', batchId = 'b'.repeat(64), token = 'fixture-agent-wechat-file-token-0123456789';
  const sourceBytes = Buffer.from('outgoing file payload');
  fs.writeFileSync(path.join(workspace, 'report.txt'), sourceBytes);
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify({
    runtime: { sender: 'agent-wechat' }, agentWechat: { accountId },
    wechat: { whitelist: { private: [Number(onebotId(threadId))], groups: [] }, workModes: { [key]: 'assistant' },
      assistant: { administrators: [senderId], fileTransferChats: { [key]: true } } },
  }));
  fs.writeFileSync(path.join(root, 'state/agent-wechat/api-token.txt'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'state/agent-wechat/thread-map.json'), JSON.stringify({
    version: 1, accountId, byThreadId: { [threadId]: String(onebotId(threadId)) }, byNumericId: { [onebotId(threadId)]: threadId },
  }));
  const calls = [];
  const server = http.createServer(async (request, response) => {
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization, idempotency: request.headers['idempotency-key'] });
    if (request.headers.authorization !== 'Bearer ' + token) return response.writeHead(401).end();
    if (request.method === 'POST' && request.url === '/v1/accounts/account-1/uploads') {
      const chunks=[];for await(const chunk of request)chunks.push(chunk);
      assert(Buffer.concat(chunks).includes(sourceBytes));
      response.writeHead(201, { 'content-type': 'application/json' });response.end(JSON.stringify({ id: 'upload-1', accountId }));return;
    }
    if (request.method === 'POST' && request.url === '/v1/accounts/account-1/sends') {
      const chunks=[];for await(const chunk of request)chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), { kind: 'file', threadId, sourceId: 'upload-1' });
      response.writeHead(202, { 'content-type': 'application/json' });response.end(JSON.stringify({ id: 'send-job-1', accountId, kind: 'send', state: 'queued' }));return;
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/media-jobs/send-job-1') {
      response.writeHead(200, { 'content-type': 'application/json' });response.end(JSON.stringify({ id: 'send-job-1', accountId, kind: 'send', state: 'accepted', serverMessageId: 'wechat-message-42' }));return;
    }
    if (request.method === 'DELETE' && request.url === '/v1/accounts/account-1/uploads/upload-1') {
      response.writeHead(200, { 'content-type': 'application/json' });response.end(JSON.stringify({ released: true }));return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async()=>{server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));});
  const baseUrl='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(root, 'state/wechat-io-config.json'), JSON.stringify({ agent_wechat: { enabled: true, base_url: baseUrl, account_id: accountId } }));
  const transfers=new FileTransfers(root);
  const queued=await transfers.queue({key,sender:senderId,cwd:workspace,file:'report.txt',batchId});
  const sent=await transfers.sendAgent({id:queued.id,key,sender:senderId,fetchImpl:fetch,timeoutMs:1000});
  assert.equal(sent.state,'confirmed');
  assert.equal(sent.receipt,'wechat-message-42');
  const sendCall=calls.find(call=>call.method==='POST'&&call.url.endsWith('/sends'));
  assert.equal(sendCall.idempotency,queued.id);
  assert.equal(calls.at(-1).method,'DELETE');
});
