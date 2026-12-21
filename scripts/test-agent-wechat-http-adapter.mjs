import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  AgentWechatHttpAdapter,
  agentWechatFileId,
  agentWechatImageId,
  agentWechatVoiceId,
  onebotId,
} from '../components/qq-bridge/src/adapters/wechat/agent-wechat-http-adapter.js';

const token = 'local-fixture-token';

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function fixture(t, handler) {
  const serverErrors = [];
  const server = http.createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch((error) => {
      serverErrors.push(error);
      if (!response.headersSent) json(response, 500, { error: 'fixture_error' });
      else response.destroy(error);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(serverErrors, []);
  });
  return {
    server,
    adapter(config = {}) {
      return new AgentWechatHttpAdapter({
        baseUrl: 'http://127.0.0.1:' + server.address().port,
        accountId: 'account-1',
        token,
        requestTimeoutMs: 1500,
        streamIdleTimeoutMs: 5000,
        sendTimeoutMs: 1500,
        pollIntervalMs: 10,
        reconnectDelayMs: 20,
        ...config,
      });
    },
  };
}

function sse(cursor, kind, data) {
  const event = { cursor, kind, data, createdAt: '2026-12-20T00:00:00Z' };
  return 'id: ' + cursor + '\nevent: ' + kind + '\ndata: ' + JSON.stringify(event) + '\n\n';
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('timed out waiting for fixture state');
}

function recordRequest(request) {
  return {
    method: request.method,
    url: request.url,
    authorization: request.headers.authorization,
    idempotencyKey: request.headers['idempotency-key'],
  };
}

function temporaryStateFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wechat-http-adapter-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'thread-map.json');
}

function standardFields(message) {
  return {
    platform: message.platform,
    adapter: message.adapter,
    kind: message.kind,
    conversation_id: message.conversation_id,
    sender_id: message.sender_id,
    sender_name: message.sender_name,
    message_id: message.message_id,
    message_type: message.message_type,
    text: message.text,
  };
}

test('SSE maps direct and group text plus image references; outgoing events are skipped', async (t) => {
  const requests = [];
  const f = await fixture(t, async (request, response) => {
    requests.push(recordRequest(request));
    if (request.headers.authorization !== 'Bearer ' + token) return json(response, 401, {});
    if (request.url === '/v1/accounts/account-1/events/stream?newest=true') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.write(sse('1', 'message.committed', {
        direction: 'outgoing', messageId: 'out-1', threadId: 'direct-1', origin: 'local_send',
      }));
      response.write(sse('2', 'message.committed', {
        direction: 'incoming', messageId: 'in-1', threadId: 'group-1', origin: 'live',
      }));
      response.write(sse('3', 'message.committed', {
        direction: 'incoming', messageId: 'photo-1', threadId: 'group-1', origin: 'live',
      }));
      response.write(sse('4', 'message.committed', {
        direction: 'incoming', messageId: 'direct-in-1', threadId: 'direct-1', origin: 'live',
      }));
      return;
    }
    if (request.url === '/v1/accounts/account-1/messages/in-1') {
      return json(response, 200, {
        id: 'in-1', accountId: 'account-1', threadId: 'group-1', senderId: 'wxid-sender',
        type: 1, direction: 'incoming', body: 'hello from a group',
      });
    }
    if (request.url === '/v1/accounts/account-1/messages/photo-1') {
      return json(response, 200, {
        id: 'photo-1', accountId: 'account-1', threadId: 'group-1', senderId: 'wxid-sender',
        type: 3, direction: 'incoming', body: null,
      });
    }
    if (request.url === '/v1/accounts/account-1/messages/direct-in-1') {
      return json(response, 200, {
        id: 'direct-in-1', accountId: 'account-1', threadId: 'direct-1', senderId: 'wxid-alice',
        type: 1, direction: 'incoming', body: 'hello privately',
      });
    }
    if (request.url === '/v1/accounts/account-1/threads/group-1') {
      return json(response, 200, {
        id: 'group-1', accountId: 'account-1', kind: 'group', displayName: 'Fixture Group',
        lastMessage: { id: 'in-1', senderId: 'wxid-sender', senderName: 'Sender Display' },
      });
    }
    if (request.url === '/v1/accounts/account-1/threads/direct-1') {
      return json(response, 200, {
        id: 'direct-1', accountId: 'account-1', kind: 'direct', displayName: 'Alice', lastMessage: null,
      });
    }
    json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t);
  const adapter = f.adapter({ stateFile });
  const messages = [];
  adapter.onMessage((message) => messages.push(message));
  await adapter.start();
  try {
    await waitFor(() => messages.length === 3);
    assert.deepEqual(standardFields(messages[0]), {
      platform: 'wechat',
      adapter: 'agent-wechat',
      kind: 'group',
      conversation_id: String(onebotId('group-1')),
      sender_id: String(onebotId('wxid-sender')),
      sender_name: 'Sender Display',
      message_id: 'in-1',
      message_type: 'text',
      text: 'hello from a group',
    });
    assert.deepEqual(standardFields(messages[2]), {
      platform: 'wechat',
      adapter: 'agent-wechat',
      kind: 'private',
      conversation_id: String(onebotId('direct-1')),
      sender_id: String(onebotId('direct-1')),
      sender_name: 'Alice',
      message_id: 'direct-in-1',
      message_type: 'text',
      text: 'hello privately',
    });
    assert.equal(messages[1].kind, 'group');
    assert.equal(messages[1].message_type, 'image');
    assert.equal(messages[1].conversation_id, String(onebotId('group-1')));
    assert.deepEqual(messages[1].images, [{ id: agentWechatImageId('account-1', 'photo-1') }]);
    assert.equal(Object.hasOwn(messages[0], 'raw'), false);
    assert.equal(adapter.cursor, '4');
    assert.equal(requests.filter((item) => item.url.includes('/messages/')).length, 3);
    assert.equal(requests.some((item) => item.url.endsWith('/messages/out-1')), false);
    assert.equal(requests.some((item) => item.url.endsWith('/threads/group-1')), true);
    assert(requests.every((item) => item.authorization === 'Bearer ' + token));
    assert.equal(requests[0].url, '/v1/accounts/account-1/events/stream?newest=true');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.cursor, '4');
    assert.equal(saved.byThreadId['group-1'], String(onebotId('group-1')));
    assert.equal(saved.byNumericId[String(onebotId('direct-1'))], 'direct-1');
    const imageMap = JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), 'image-map.json'), 'utf8'));
    assert.equal(imageMap.accountId, 'account-1');
    assert.deepEqual(imageMap.entries[agentWechatImageId('account-1', 'photo-1')], {
      messageId: 'photo-1', threadId: 'group-1', kind: 'group', conversationId: String(onebotId('group-1')),
    });
  } finally {
    await adapter.stop();
  }
});

test('incoming file message exposes a stable account-bound attachment reference', async t => {
  const requests = [];
  const f = await fixture(t, async (request, response) => {
    requests.push(recordRequest(request));
    if (request.headers.authorization !== 'Bearer ' + token) return json(response, 401, {});
    if (request.url === '/v1/accounts/account-1/events/stream?newest=true') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse('1', 'message.committed', { direction: 'incoming', messageId: 'file-message-1', threadId: 'group-1' }));
      return;
    }
    if (request.url === '/v1/accounts/account-1/messages/file-message-1') return json(response, 200, {
      id: 'file-message-1', accountId: 'account-1', threadId: 'group-1', senderId: 'wxid-sender',
      type: 49, appMessageType: 6, direction: 'incoming', body: 'report.csv',
    });
    if (request.url === '/v1/accounts/account-1/threads/group-1') return json(response, 200, {
      id: 'group-1', accountId: 'account-1', kind: 'group', displayName: 'Fixture Group',
      lastMessage: { id: 'file-message-1', senderId: 'wxid-sender', senderName: 'Sender Display' },
    });
    if (request.url === '/v1/accounts/account-1/messages/file-message-1/media') return json(response, 200, {
      items: [{ id: 'asset-file-1', accountId: 'account-1', messageId: 'file-message-1', kind: 'file', state: 'pending',
        filename: 'report.csv', advertisedByteLength: 8192 }],
    });
    return json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t);
  const adapter = f.adapter({ stateFile });
  const messages = [];
  adapter.onMessage(message => messages.push(message));
  await adapter.start();
  try {
    await waitFor(() => messages.length === 1);
    const message = messages[0];
    assert.equal(message.message_type, 'file');
    assert.deepEqual(message.files, [{
      id: agentWechatFileId('account-1', 'file-message-1', 'asset-file-1'), name: 'report.csv', size: 8192,
    }]);
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), 'file-map.json'), 'utf8'));
    assert.equal(saved.accountId, 'account-1');
    assert.deepEqual(saved.entries[message.files[0].id], {
      messageId: 'file-message-1', assetId: 'asset-file-1', threadId: 'group-1', kind: 'group',
      conversationId: String(onebotId('group-1')), senderId: 'wxid-sender', name: 'report.csv', size: 8192,
    });
  } finally {
    await adapter.stop();
  }
});

test('incoming voice message exposes a conversation-bound transcription reference when duration is absent', async t => {
  const f = await fixture(t, async (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + token) return json(response, 401, {});
    if (request.url === '/v1/accounts/account-1/events/stream?newest=true') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse('1', 'message.committed', { direction: 'incoming', messageId: 'voice-message-1', threadId: 'direct-1' }));
      return;
    }
    if (request.url === '/v1/accounts/account-1/messages/voice-message-1') return json(response, 200, {
      id: 'voice-message-1', accountId: 'account-1', threadId: 'direct-1', senderId: 'wxid-alice',
      type: 34, direction: 'incoming', body: null,
    });
    if (request.url === '/v1/accounts/account-1/threads/direct-1') return json(response, 200, {
      id: 'direct-1', accountId: 'account-1', kind: 'direct', displayName: 'Alice', lastMessage: null,
    });
    return json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t), adapter = f.adapter({ stateFile }), messages = [];
  adapter.onMessage(message => messages.push(message));
  await adapter.start();
  try {
    await waitFor(() => messages.length === 1);
    const voiceId = agentWechatVoiceId('account-1', 'voice-message-1');
    assert.equal(messages[0].message_type, 'record');
    assert.deepEqual(messages[0].voice, { id: voiceId, durationSeconds: null });
    const map = JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), 'voice-map.json'), 'utf8'));
    assert.deepEqual(map.entries[voiceId], {
      messageId: 'voice-message-1', threadId: 'direct-1', kind: 'private',
      conversationId: String(onebotId('direct-1')), senderId: 'wxid-alice',
    });
  } finally {
    await adapter.stop();
  }
});

test('sendText posts idempotently and polls accepted', async (t) => {
  const requests = [];
  let polls = 0;
  const f = await fixture(t, async (request, response) => {
    requests.push(recordRequest(request));
    if (request.headers.authorization !== 'Bearer ' + token) return json(response, 401, {});
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/threads?limit=200') {
      return json(response, 200, {
        items: [{
          id: 'direct-1', accountId: 'account-1', peerId: 'direct-1', kind: 'direct',
          displayName: 'Alice', unreadCount: 0,
        }],
        nextCursor: 'cursor-2',
      });
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/threads?limit=200&cursor=cursor-2') {
      return json(response, 200, {
        items: [{
          id: 'group-1', accountId: 'account-1', peerId: 'group-1', kind: 'group', displayName: 'Fixture Group',
        }],
        nextCursor: null,
      });
    }
    if (request.method === 'POST' && request.url === '/v1/accounts/account-1/sends') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.at(-1).body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return json(response, 202, { id: 'send-1', state: 'queued' });
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/sends/send-1') {
      polls++;
      return json(response, 200, { id: 'send-1', state: polls < 2 ? 'submitting' : 'accepted', serverId: 'server-1' });
    }
    json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t);
  const mapper = f.adapter({ stateFile });
  const threads = await mapper.listThreads();
  assert.equal(threads.length, 2);
  assert.equal(threads[0].threadId, 'direct-1');
  assert.equal(threads[0].id, onebotId('direct-1'));
  assert.equal(threads[0].displayName, 'Alice');
  assert.equal(threads[1].threadId, 'group-1');
  const adapter = f.adapter({ stateFile });
  const result = await adapter.sendText({
    kind: 'private', target: String(threads[0].id), text: 'hello out', deliveryId: 'delivery-42',
  });
  assert.equal(result.accepted, true);
  assert.equal(result.confirmed, true);
  assert.equal(result.sendId, 'send-1');
  const post = requests.find((item) => item.method === 'POST');
  assert.deepEqual(post.body, { kind: 'text', threadId: 'direct-1', text: 'hello out' });
  assert.equal(post.idempotencyKey, 'delivery-42');
  assert.equal(post.authorization, 'Bearer ' + token);
  assert.equal(requests.filter((item) => item.method === 'POST').length, 1);
  assert.equal(polls, 2);
});

test('needs_review returns unknown and unconfirmed without resubmitting', async (t) => {
  const requests = [];
  const f = await fixture(t, async (request, response) => {
    requests.push(recordRequest(request));
    if (request.headers.authorization !== 'Bearer ' + token) return json(response, 401, {});
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/threads?limit=200') {
      return json(response, 200, {
        items: [{ id: 'group-1', accountId: 'account-1', kind: 'group', displayName: 'Fixture Group' }],
        nextCursor: null,
      });
    }
    if (request.method === 'POST' && request.url === '/v1/accounts/account-1/sends') {
      for await (const _chunk of request) { /* consume request body */ }
      return json(response, 202, { id: 'send-review', state: 'queued' });
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/sends/send-review') {
      return json(response, 200, { id: 'send-review', state: 'needs_review', errorCode: 'delivery_uncertain' });
    }
    json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t);
  const threads = await f.adapter({ stateFile }).listThreads();
  const adapter = f.adapter({ stateFile });
  const result = await adapter.sendText({
    kind: 'group', target: String(threads[0].id), text: 'one attempt', deliveryId: 'delivery-review',
  });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.accepted, false);
  assert.equal(result.confirmed, false);
  assert.equal(result.delivered, 'unconfirmed');
  assert.equal(result.errorCode, 'delivery_uncertain');
  assert.equal(requests.filter((item) => item.method === 'POST').length, 1);
  assert.equal(requests.filter((item) => item.url.endsWith('/sends/send-review')).length, 1);
});

test('stop aborts the open SSE request and clears connected state', async (t) => {
  let requestClosed = false;
  const f = await fixture(t, (request, response) => {
    if (request.url !== '/v1/accounts/account-1/events/stream?after=7') return json(response, 404, {});
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': connected\n\n');
    response.on('close', () => { requestClosed = true; });
  });
  const adapter = f.adapter({ cursor: '7' });
  await adapter.start();
  await waitFor(() => adapter.stats.connected);
  await adapter.stop();
  await waitFor(() => requestClosed);
  assert.equal(adapter.stats.connected, false);
  assert.equal(adapter.running, false);
  assert.equal(adapter.streamTask, null);
});

test('reconnect resumes from the last handled cursor', async (t) => {
  const streamUrls = [];
  let messageCount = 0;
  const f = await fixture(t, (request, response) => {
    streamUrls.push(request.url);
    if (request.url === '/v1/accounts/account-1/events/stream?newest=true') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse('5', 'account.connection', { state: 'connected' }));
      response.end();
      return;
    }
    if (request.url === '/v1/accounts/account-1/events/stream?after=5') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse('6', 'message.committed', {
        direction: 'incoming', messageId: 'resume-1', threadId: 'direct-1', origin: 'live',
      }));
      response.end();
      return;
    }
    if (request.url === '/v1/accounts/account-1/events/stream?after=6') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      return;
    }
    if (request.url === '/v1/accounts/account-1/messages/resume-1') {
      return json(response, 200, {
        id: 'resume-1', accountId: 'account-1', threadId: 'direct-1', senderId: 'wxid-alice',
        type: 1, direction: 'incoming', body: 'resumed message',
      });
    }
    if (request.url === '/v1/accounts/account-1/threads/direct-1') {
      return json(response, 200, { id: 'direct-1', accountId: 'account-1', kind: 'direct', displayName: 'Alice' });
    }
    json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t);
  const firstAdapter = f.adapter({ stateFile, reconnectDelayMs: 1000 });
  await firstAdapter.start();
  try {
    await waitFor(() => firstAdapter.cursor === '5');
  } finally {
    await firstAdapter.stop();
  }
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).cursor, '5');

  const adapter = f.adapter({ stateFile });
  adapter.onMessage(() => { messageCount++; });
  await adapter.start();
  try {
    await waitFor(() => messageCount === 1);
    await waitFor(() => streamUrls.includes('/v1/accounts/account-1/events/stream?after=6'));
    assert(streamUrls.includes('/v1/accounts/account-1/events/stream?newest=true'));
    assert(streamUrls.includes('/v1/accounts/account-1/events/stream?after=5'));
    assert.equal(adapter.cursor, '6');
  } finally {
    await adapter.stop();
  }
});

test('missing deliveryId is replaced by a UUID and oversized text is rejected locally', async (t) => {
  const requests = [];
  const f = await fixture(t, async (request, response) => {
    requests.push(recordRequest(request));
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/threads?limit=200') {
      return json(response, 200, {
        items: [{ id: 'direct-1', accountId: 'account-1', kind: 'direct', displayName: 'Alice' }],
        nextCursor: null,
      });
    }
    if (request.method === 'POST') {
      for await (const _chunk of request) { /* consume request body */ }
      return json(response, 202, { id: 'send-generated', state: 'queued' });
    }
    if (request.url === '/v1/accounts/account-1/sends/send-generated') {
      return json(response, 200, { id: 'send-generated', state: 'accepted' });
    }
    json(response, 404, {});
  });
  const stateFile = temporaryStateFile(t);
  const threads = await f.adapter({ stateFile }).listThreads();
  const adapter = f.adapter({ stateFile });
  const result = await adapter.sendText({ kind: 'private', target: String(threads[0].id), text: 'generated key' });
  assert.match(result.deliveryId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const post = requests.find(item => item.method === 'POST');
  assert.equal(post.idempotencyKey, result.deliveryId);
  await assert.rejects(
    adapter.sendText({ kind: 'private', target: String(threads[0].id), text: 'x'.repeat(65537) }),
    /64 KiB/,
  );
  assert.equal(requests.filter((item) => item.method === 'POST').length, 1);
});

test('URL validation rejects non-HTTP schemes and embedded credentials', () => {
  const config = { accountId: 'account-1', token };
  assert.throws(() => new AgentWechatHttpAdapter({ ...config, baseUrl: 'file:///tmp/fixture' }), /HTTP\(S\)/);
  assert.throws(
    () => new AgentWechatHttpAdapter({ ...config, baseUrl: 'https://user:pass@example.test' }),
    /HTTP\(S\)/,
  );
});

test('listThreads refuses deterministic numeric ID collisions without saving a partial map', async (t) => {
  const f = await fixture(t, (request, response) => {
    if (request.url !== '/v1/accounts/account-1/threads?limit=200') return json(response, 404, {});
    return json(response, 200, {
      items: [
        { id: 'collision-fixture-29949', accountId: 'account-1', kind: 'direct', displayName: 'First' },
        { id: 'collision-fixture-30243', accountId: 'account-1', kind: 'direct', displayName: 'Second' },
      ],
      nextCursor: null,
    });
  });
  const stateFile = temporaryStateFile(t);
  const adapter = f.adapter({ stateFile });
  assert.equal(onebotId('collision-fixture-29949'), 1199735732);
  assert.equal(onebotId('collision-fixture-30243'), 1199735732);
  await assert.rejects(adapter.listThreads(), /AGENT_WECHAT_THREAD_ID_COLLISION/);
  assert.equal(fs.existsSync(stateFile), false);
});
