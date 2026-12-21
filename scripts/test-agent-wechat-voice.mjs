import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createAudioReader } from '../packages/plugin-api/audio.mjs';
import { encodeVoice, pcmWav } from './decode-wechat-voice.mjs';
import { agentWechatVoiceId } from '../components/qq-bridge/src/adapters/wechat/agent-wechat-http-adapter.js';

test('Agent WeChat voice reference reads and verifies a native WAV media asset', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wechat-voice-reader-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'state/agent-wechat'), { recursive: true });
  const accountId = 'account-1', messageId = 'voice-message-1', assetId = 'voice-asset-normal', encodedAssetId = 'voice-asset-encoded';
  const senderId = 'wxid-alice', key = 'wechat:private:123', token = 'fixture-agent-wechat-voice-token-123456';
  const voiceId = agentWechatVoiceId(accountId, messageId);
  const wav = pcmWav(Buffer.alloc(3200, 3));
  const silk = (await encodeVoice(wav)).silk;
  const normalSha256 = crypto.createHash('sha256').update(wav).digest('hex');
  const encodedSha256 = crypto.createHash('sha256').update(silk).digest('hex');
  const calls = [];
  const server = http.createServer((request, response) => {
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    if (request.headers.authorization !== 'Bearer ' + token) return response.writeHead(401).end();
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/messages/voice-message-1/media') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ items: [
        { id: assetId, accountId, messageId, kind: 'voice', variant: 'normal', state: 'available', byteLength: wav.length, sha256: normalSha256, contentType: 'audio/wav' },
        { id: encodedAssetId, accountId, messageId, kind: 'voice', variant: 'encoded', state: 'available', byteLength: silk.length, sha256: encodedSha256, contentType: 'audio/silk' },
      ] }));
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/media/' + assetId + '/content') {
      response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
      response.end(wav);
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/accounts/account-1/media/' + encodedAssetId + '/content') {
      response.writeHead(200, { 'content-type': 'audio/silk', 'content-length': String(silk.length) });
      response.end(silk);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(root, 'state/wechat-io-config.json'), JSON.stringify({
    reader_base_url: baseUrl,
    reader_token: 'unused',
    agent_wechat: { enabled: true, base_url: baseUrl, account_id: accountId },
  }));
  fs.writeFileSync(path.join(root, 'state/agent-wechat/api-token.txt'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'state/agent-wechat/voice-map.json'), JSON.stringify({ version: 1, accountId, entries: {
    [voiceId]: { messageId, threadId: 'direct-1', kind: 'private', conversationId: '123', senderId },
  } }));
  const audio = await createAudioReader(root)(voiceId, key, 'speech-recognition', { format: 'wav' });
  assert.deepEqual({ mime: audio.mime, filename: audio.filename, durationSeconds: audio.durationSeconds, sampleRate: audio.sampleRate }, {
    mime: 'audio/wav', filename: 'voice.wav', durationSeconds: 0.1, sampleRate: 16000,
  });
  assert.deepEqual(Buffer.from(audio.b64, 'base64'), wav);
  const encoded = await createAudioReader(root)(voiceId, key, 'speech-recognition', { format: 'silk' });
  assert.equal(encoded.mime, 'audio/silk');
  assert.equal(encoded.filename, 'voice.silk');
  assert.equal(encoded.b64, silk.toString('base64'));
  const converted = await createAudioReader(root)(voiceId, key, 'speech-recognition', { format: 'wav' });
  assert.equal(converted.mime, 'audio/wav');
  assert.deepEqual(Buffer.from(converted.b64, 'base64'), wav);
  assert.equal(converted.durationSeconds, 0.1);
  await assert.rejects(createAudioReader(root)(voiceId, 'wechat:private:456', 'speech-recognition', { format: 'wav' }), /VOICE_CONVERSATION_MISMATCH/);
  assert(calls.every(call => call.authorization === 'Bearer ' + token));
});
