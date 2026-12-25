import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsole } from './console-server.mjs';

test('a healthy Agent WeChat start is successful while stale DSH configuration remains a visible warning', async t => {
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-start-warning-'));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  const config = JSON.parse(fs.readFileSync(path.join(source, 'config/wechatagent.example.json'), 'utf8'));
  config.runtime.sender = 'agent-wechat';
  config.agentWechat = { baseUrl: 'http://127.0.0.1:6174', accountId: 'primary', localDaemon: true };
  fs.writeFileSync(path.join(root, 'config/wechatagent.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'state/social-dsh-token.txt'), 'fixture-dsh-token');
  fs.writeFileSync(path.join(root, 'state/console-state.json'), JSON.stringify({ pendingApply: true, dshRestartRequired: true }));

  const commands = [];
  const app = createConsole({
    root,
    port: 0,
    runner: async (spec, output) => {
      commands.push(spec);
      output('{"status":"running","healthy":true,"phase":"ready","pid":56447}\n');
      return 0;
    },
    fetchImpl: async () => Response.json({ ok: false, reason: 'DSH has not loaded the pending profile' }),
  });
  const address = await app.start();
  t.after(async () => {
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    assert(root.startsWith(os.tmpdir() + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${address.port}`;
  const info = await fetch(base + '/api/info').then(response => response.json());
  const headers = { 'X-Console-Token': info.token, 'Content-Type': 'application/json' };
  const started = await fetch(base + '/api/jobs', { method: 'POST', headers, body: JSON.stringify({ action: 'start' }) });
  assert.equal(started.status, 202);
  const initial = await started.json();
  let job = initial;
  for (let index = 0; index < 50 && job.state === 'running'; index++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    job = await fetch(base + '/api/job?id=' + encodeURIComponent(initial.id), { headers }).then(response => response.json());
  }

  assert.equal(commands.length, 1);
  assert.equal(job.state, 'succeeded');
  assert.equal(job.exitCode, 0);
  assert.match(job.warning, /Agent WeChat 服务已启动/);
  assert.match(job.warning, /DSH 尚未加载/);
  assert.match(job.output, /"healthy":true/);
  assert.match(job.output, /请完整重启 DSH/);
  const preferences = JSON.parse(fs.readFileSync(path.join(root, 'state/console-state.json'), 'utf8'));
  assert.equal(preferences.pendingApply, true);
  assert.equal(preferences.dshRestartRequired, true);
});
