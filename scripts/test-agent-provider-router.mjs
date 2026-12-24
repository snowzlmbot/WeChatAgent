import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentProviderRouter } from '../components/qq-bridge/src/core/agent-provider-router.js';
import { requiresRestart, withoutLiveSettings } from '../public/console/layout-model.mjs';

test('provider selection follows saved configuration immediately and keeps DSH capability calls routed to DSH', async () => {
  let config = { agent: { provider: 'dsh', openclaw: { agentId: 'main' } } };
  const calls = [];
  const dsh = {
    followup: async (...args) => { calls.push(['dsh', ...args]); return 'RESPOND: DSH'; },
    connectionHealth: async () => ({ ready: true, instanceId: 'dsh-live' }),
  };
  const router = new AgentProviderRouter({
    readConfig: () => config,
    dshClient: dsh,
    createOpenClawClient: settings => ({
      settings,
      followup: async (...args) => { calls.push(['openclaw', settings.agentId, ...args]); return 'RESPOND: OpenClaw'; },
      connectionHealth: async () => ({ ready: true, instanceId: 'openclaw-' + settings.agentId }),
    }),
  });
  assert.equal(await router.followup('wechat:private:1', 'hello', {}), 'RESPOND: DSH');
  config = { agent: { provider: 'openclaw', openclaw: { agentId: 'main' } } };
  assert.equal(await router.followup('wechat:private:1', 'hello', {}), 'RESPOND: OpenClaw');
  assert.equal((await router.connectionHealth()).instanceId, 'wechatagent-agent-router-v1');
  assert.equal((await router.connectionHealth()).provider, 'openclaw');
  assert.equal(await router.followup('wechat:private:1', 'image', { images: [{ id: 'x' }] }), 'RESPOND: DSH');
  assert.equal(await router.followup('wechat:private:1', 'assistant chat', { workMode: 'assistant' }), 'RESPOND: OpenClaw');
  assert.equal(await router.followup('wechat:private:1', 'new task', { workMode: 'assistant', assistantTaskRequest: true }), 'RESPOND: DSH');
  assert.equal(await router.followup('wechat:private:1', 'continue task', { workMode: 'assistant', assistantParentId: 'task-1' }), 'RESPOND: DSH');
  assert.equal(await router.followup('wechat:private:1', 'file task', { workMode: 'assistant', files: [{ id: 'file-1' }] }), 'RESPOND: DSH');
  assert.equal(await router.followup('wechat:private:1', 'image', { images: [{ id: 'x' }] }), 'RESPOND: DSH');
  assert.equal(await router.followup('wechat:private:1', 'web', { webReaderUrls: ['https://example.test'] }), 'RESPOND: OpenClaw');
  assert.deepEqual(calls.map(row => row[0]), ['dsh', 'openclaw', 'dsh', 'openclaw', 'dsh', 'dsh', 'dsh', 'dsh', 'openclaw']);
});

test('agent provider settings are live settings rather than stale restart prompts', () => {
  assert.equal(requiresRestart('agent.provider'), false);
  assert.equal(requiresRestart('agent.openclaw.agentId'), false);
  const before = { agent: { provider: 'dsh', openclaw: { agentId: 'old' } }, dsh: { model: 'old' }, wechat: { search: { enabled: false } } };
  const after = { agent: { provider: 'openclaw', openclaw: { agentId: 'new' } }, dsh: { model: 'new' }, wechat: { search: { enabled: true } } };
  assert.deepEqual(withoutLiveSettings(before), { dsh: { model: 'old' }, wechat: {} });
  assert.deepEqual(withoutLiveSettings(after), { dsh: { model: 'new' }, wechat: {} });
});
