import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentWechatHttpAdapter } from '../components/qq-bridge/src/adapters/wechat/agent-wechat-http-adapter.js';
import { MessageBuffer } from '../components/qq-bridge/src/core/message-buffer.js';
import { SocialEngine } from '../components/qq-bridge/src/core/social-engine.js';
import { OpenClawAgentClient } from '../components/qq-bridge/src/openclaw/openclaw-agent-client.js';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
  });
}
function waitFor(check, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) { if (check()) return; await delay(10); }
    throw new Error('Timed out: ' + label);
  })();
}
function close(server) { server.closeAllConnections?.(); return new Promise(resolve => server.close(() => resolve())); }

test('OpenClaw provider drives the real Agent WeChat adapter and confirmed outgoing receipt', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechatagent-openclaw-e2e-'));
  const threadId = '46080362299@chatroom', incomingId = 'msg-openclaw-e2e';
  const sends = [], completions = [], requests = []; let streamResponse;
  const openclaw = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'openclaw/main', object: 'model' }] })); return; }
    if (req.url === '/v1/chat/completions') { completions.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'RESPOND: OPENCLAW_BRIDGE_E2E' } }] })); return; }
    res.writeHead(404).end();
  });
  const agentWechat = http.createServer(async (req, res) => {
    requests.push(req.url);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/accounts/primary/events/stream') { res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive', 'cache-control': 'no-cache' }); res.flushHeaders?.(); res.write(': connected\n\n'); streamResponse = res; return; }
    if (url.pathname === '/v1/accounts/primary/messages/' + encodeURIComponent(incomingId)) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: incomingId, accountId: 'primary', threadId, direction: 'incoming', type: 1, body: '小助手 OpenClaw E2E', senderId: 'wxid-fixture', createdAt: new Date().toISOString() })); return; }
    if (url.pathname === '/v1/accounts/primary/threads/' + encodeURIComponent(threadId)) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: threadId, accountId: 'primary', kind: 'group', displayName: '机器人测试', lastMessage: { id: incomingId, senderName: 'Fixture User' } })); return; }
    if (url.pathname === '/v1/accounts/primary/sends' && req.method === 'POST') { const chunks = []; for await (const chunk of req) chunks.push(chunk); sends.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'send-openclaw-e2e' })); return; }
    if (url.pathname === '/v1/accounts/primary/sends/send-openclaw-e2e') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'send-openclaw-e2e', state: 'accepted' })); return; }
    res.writeHead(404).end();
  });
  const openclawUrl = await listen(openclaw), agentUrl = await listen(agentWechat);
  const adapter = new AgentWechatHttpAdapter({ baseUrl: agentUrl, accountId: 'primary', token: 'fixture-token', stateFile: path.join(root, 'thread-map.json'), requestTimeoutMs: 1000, streamIdleTimeoutMs: 30000, sendTimeoutMs: 5000, pollIntervalMs: 10, reconnectDelayMs: 20 });
  const provider = new OpenClawAgentClient({ baseUrl: openclawUrl, token: 'fixture-openclaw-token', agentId: 'main' });
  const buffer = new MessageBuffer(path.join(root, 'messages.json'));
  const connection = { ready: true, epoch: 1, skips: () => false, current: () => true, check: async () => true, metadata: () => ({}) };
  const engine = new SocialEngine({ buffer, connection, wakeWords: ['小助手'], mode: 'hybrid', batchMs: 1, minIntervalMs: 0, privateMinIntervalMs: 0, maxPerMinute: 100, maxPerTenMinutes: 100, decide: (key, prompt, metadata) => provider.followup(key, prompt, metadata), send: (message, text, options) => adapter.sendText({ kind: message.kind, target: message.conversation_id, text, deliveryId: options?.deliveryId }), roleFor: () => '你是测试助手。', personaNameFor: () => 'Fixture', stickerPolicyFor: () => ({ enabled: false }), stickerChoicesFor: () => [], maxTextPartsFor: () => 1, modelSearchReady: () => false, searchFor: async () => null, searchPolicyFor: () => ({ enabled: false }), log: () => {} });
  adapter.onMessage(message => engine.receive(message));
  t.after(async () => { await adapter.stop().catch(() => {}); engine.stop(); if (streamResponse && !streamResponse.writableEnded) streamResponse.end(); await close(agentWechat); await close(openclaw); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await provider.connectionHealth(); await adapter.start(); await waitFor(() => adapter.stats.connected, 'Agent WeChat SSE connection'); assert(streamResponse);
  await delay(100);
  const event = JSON.stringify({ cursor: '1', kind: 'message.committed', data: { messageId: incomingId, threadId, direction: 'incoming' } }); streamResponse.end('id: 1\nevent: message.committed\ndata: ' + event + '\n\n');
  try { await waitFor(() => sends.length === 1, 'confirmed outgoing Agent WeChat send'); }
  catch (error) { error.message += ' requests=' + JSON.stringify(requests) + ' completions=' + completions.length; throw error; }
  assert.equal(completions.length, 1); assert.equal(completions[0].model, 'openclaw/main'); assert.equal(completions[0].user, 'wechatagent:wechat:group:870485617'); assert.match(completions[0].messages.at(-1).content, /小助手 OpenClaw E2E/); assert.equal(sends[0].body.kind, 'text'); assert.equal(sends[0].body.threadId, threadId); assert.equal(sends[0].body.text, 'OPENCLAW_BRIDGE_E2E'); assert.equal(sends[0].headers['idempotency-key'].length, 64);
});
