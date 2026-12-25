import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const projectDirectory = path.resolve(process.argv[2] ?? 'release/portable-project');
const cliRoot = path.resolve(process.argv[3] ?? 'node_modules/@agent-wechat/cli');
if (!fs.existsSync(path.join(projectDirectory, 'deployment.json'))) throw new Error('Portable project template not found');
if (!fs.existsSync(path.join(cliRoot, 'scripts/native-runtime.mjs'))) throw new Error('Bundled Agent WeChat CLI not found');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wechatagent-portable-runtime-'));
const workspace = path.join(home, 'workspace');
fs.cpSync(projectDirectory, workspace, { recursive: true, dereference: false, filter: source => !fs.lstatSync(source).isSymbolicLink() });

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    probe.close(error => error ? reject(error) : resolve(address.port));
  });
});

let started = false;
try {
  const configFile = path.join(workspace, 'config', 'wechatagent.json');
  const config = JSON.parse(fs.readFileSync(path.join(workspace, 'config', 'wechatagent.example.json'), 'utf8'));
  config.runtime.sender = 'agent-wechat';
  config.runtime.weflowMode = 'agent-wechat';
  config.agentWechat = { baseUrl: 'http://127.0.0.1:' + port, port, accountId: '', localDaemon: true };
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  const project = await import(pathToFileURL(path.join(workspace, 'scripts', 'project-config.mjs')).href);
  project.prepare(workspace);
  const service = await import(pathToFileURL(path.join(workspace, 'scripts', 'platform-service.mjs')).href);
  const options = {
    configPath: configFile,
    stateDir: path.join(workspace, 'state'),
    cliRoot,
    bridgeScriptPath: path.join(workspace, 'components', 'qq-bridge', 'src', 'social-bridge.js'),
    bridgeConfigPath: path.join(workspace, 'state', 'bridge-config.json'),
  };
  const ready = await service.startPlatformService(options);
  started = true;
  assert.equal(ready.healthy, true);
  assert.equal(ready.status, 'running');
  const token = fs.readFileSync(path.join(options.stateDir, 'agent-wechat', 'api-token.txt'), 'utf8').trim();
  const statusResponse = await fetch(ready.baseUrl + '/v1/status', {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(statusResponse.status, 200);
  const daemonStatus = await statusResponse.json();
  assert.equal(daemonStatus.version.product, 'agent-wechat');
  assert.equal(daemonStatus.version.backend, 'native');
  const accountsResponse = await fetch(ready.baseUrl + '/v1/accounts', {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(accountsResponse.status, 200);
  assert.deepEqual((await accountsResponse.json()).items, []);
  const stopped = await service.stopPlatformService({ stateDir: options.stateDir });
  assert.equal(stopped.stopped, true);
  started = false;
  await assert.rejects(fetch(ready.baseUrl + '/health', { signal: AbortSignal.timeout(1000) }));
  console.log(JSON.stringify({ ok: true, platform: process.platform, arch: process.arch, daemon: 'ready', accounts: 'ready', shutdown: 'clean' }));
} finally {
  if (started) {
    const service = await import(pathToFileURL(path.join(workspace, 'scripts', 'platform-service.mjs')).href);
    await service.stopPlatformService({ stateDir: path.join(workspace, 'state') }).catch(() => {});
  }
  fs.rmSync(home, { recursive: true, force: true });
}
