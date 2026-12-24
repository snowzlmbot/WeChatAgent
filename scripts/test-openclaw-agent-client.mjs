import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { OpenClawAgentClient } from '../components/qq-bridge/src/openclaw/openclaw-agent-client.js';

async function serverFor(t, handler) {
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('OpenClaw agent model probe and chat turn use bearer auth and a stable conversation session', async t => {
  const requests = [];
  const baseUrl = await serverFor(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'openclaw/default' }, { id: 'openclaw/researcher' }] }));
    if (req.url === '/v1/chat/completions') return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'RESPOND: hello from OpenClaw' } }] }));
    res.writeHead(404).end();
  });
  const client = new OpenClawAgentClient({ baseUrl, token: 'fixture-openclaw-token-1234567890', agentId: 'researcher' });
  assert.deepEqual(await client.connectionHealth(), { ready: true, instanceId: client.instanceId, provider: 'openclaw', agentId: 'researcher' });
  const output = await client.followup('wechat:private:123', 'reply in the project format\nwith a second line');
  assert.equal(output, 'RESPOND: hello from OpenClaw');
  assert.equal(requests[0].auth, 'Bearer fixture-openclaw-token-1234567890');
  assert.equal(requests[1].url, '/v1/chat/completions');
  assert.equal(requests[1].body.model, 'openclaw/researcher');
  assert.equal(requests[1].body.user, 'wechatagent:wechat:private:123');
  assert.equal(requests[1].body.messages[0].content, 'reply in the project format\nwith a second line');
  assert.equal(await client.modelSearchReady(), false);
});

test('OpenClaw URL and endpoint errors stay explicit', async t => {
  assert.throws(() => new OpenClawAgentClient({ baseUrl: 'file:///tmp/gateway', token: 'fixture-token-0123456789abcdef' }), /HTTP\(S\) origin/);
  assert.throws(() => new OpenClawAgentClient({ baseUrl: 'https://user:pass@example.test', token: 'fixture-token-0123456789abcdef' }), /HTTP\(S\) origin/);
  const baseUrl = await serverFor(t, async (_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'gateway_unavailable' } }));
  });
  const client = new OpenClawAgentClient({ baseUrl, token: 'fixture-openclaw-token-1234567890' });
  assert.equal((await client.connectionHealth()).ready, false);
  await assert.rejects(client.followup('wechat:private:1', 'hello'), error => error.status === 503 && error.code === 'gateway_unavailable');
});

test('OpenClaw keeps the persona as system context and appends image limitations to the user turn', async t => {
  const requests = [];
  const baseUrl = await serverFor(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/v1/chat/completions') requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'openclaw/default' }] }));
    return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'RESPOND: ok' } }] }));
  });
  const client = new OpenClawAgentClient({ baseUrl, token: 'fixture-openclaw-token-1234567890' });
  await client.followup('wechat:private:2', 'describe the attachment', { persona: '简短、温和。', images: [{ id: 'img-1' }] });
  const body = requests.at(-1);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /简短、温和/);
  assert.equal(body.messages.at(-1).role, 'user');
  assert.match(body.messages.at(-1).content, /附件状态：图片附件/);
});
