import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  getPlatformServiceStatus,
  normalizeServicePath,
  restartPlatformService,
  startPlatformService,
  stopPlatformService,
} from "./platform-service.mjs";

const TOKEN = "fixture-platform-token-0123456789abcdef";

test("Windows service data-path ownership ignores drive case and the extended-path prefix", () => {
  const expected = normalizeServicePath("C:\\Users\\Runner\\WeChatAgent\\state\\agent-wechat\\hub", "win32");
  assert.equal(normalizeServicePath("c:\\users\\runner\\wechatagent\\state\\agent-wechat\\hub", "win32"), expected);
  assert.equal(normalizeServicePath("\\\\?\\C:\\Users\\Runner\\WeChatAgent\\state\\agent-wechat\\hub", "win32"), expected);
  assert.equal(normalizeServicePath("\\\\?\\UNC\\host\\share\\hub", "win32"), "\\\\host\\share\\hub");
});

class FakeChild extends EventEmitter {
  constructor(pid, { spawnError = null, emitSpawn = true, hasStdin = true, ignoreTerm = false } = {}) {
    super();
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.ignoreTerm = ignoreTerm;
    this.killSignals = [];
    this.stdin = hasStdin ? new PassThrough() : null;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.tokenBytes = [];
    this.stdin?.on("data", (chunk) => this.tokenBytes.push(Buffer.from(chunk)));
    queueMicrotask(() => {
      if (spawnError) this.emit("error", spawnError);
      else if (emitSpawn) this.emit("spawn");
    });
  }

  unref() {}

  kill(signal) {
    this.killed = true;
    this.killSignals.push(signal);
    if (signal === "SIGTERM" && this.ignoreTerm) return true;
    this.signalCode = signal;
    this.exitCode = 0;
    this.stdin?.end();
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", 0, signal);
    return true;
  }
}

function trackedLogs(runner) {
  const opened = [];
  runner.openLog = async (path) => {
    const log = {
      path,
      closed: false,
      stream() {},
      async close() { this.closed = true; },
    };
    opened.push(log);
    return log;
  };
  return opened;
}

function serviceOptions(value) {
  return {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
    startupTimeoutMs: 1000,
  };
}

async function fixture(t, { localDaemon = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "platform-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const bridgeRoot = join(root, "app");
  const bridgeScriptPath = join(bridgeRoot, "components/qq-bridge/src/social-bridge.js");
  const bridgeConfigPath = join(stateDir, "bridge-config.json");
  const wxPath = join(root, "wx-fixture");
  await mkdir(join(bridgeRoot, "components/qq-bridge/src"), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "social-dsh-token.txt"), "fixture-social-dsh-token-0123456789abcdef");
  await writeFile(bridgeScriptPath, "// fake bridge entry\n");
  await writeFile(bridgeConfigPath, JSON.stringify({ fixture: true }));
  await writeFile(wxPath, "#!/bin/sh\nexit 0\n");
  await chmod(wxPath, 0o755);
  const config = {
    runtime: {
      sender: "agent-wechat",
      agentWechat: localDaemon
        ? { localDaemon: true, port: 6174, token: TOKEN, accountId: "account-1" }
        : { localDaemon: false, baseUrl: "http://127.0.0.1:6175", token: TOKEN, accountId: "account-1" },
    },
  };
  const processes = new Map();
  const children = [];
  const spawnCalls = [];
  const kills = [];
  let nextPid = 5000;
  let resolveNativeCalls = 0;
  const runner = {
    platform: process.platform,
    inlineSupervisor: true,
    env: {},
    sleep: async () => {},
    resolveNative: async ({ root: suppliedRoot }) => {
      resolveNativeCalls++;
      assert.equal(suppliedRoot, resolve(root, "cli"));
      return wxPath;
    },
    inspectProcess: async (pid) => processes.get(pid) ?? null,
    listProcesses: async () => [...processes.values()],
    killProcess: async (pid, signal) => {
      kills.push({ pid, signal });
      const child = children.find((candidate) => candidate.pid === pid);
      if (child) child.kill(signal);
      processes.delete(pid);
    },
    probeHub: async ({ localDaemon: managed, pid, dataDir }) => ({
      version: { backend: "native" },
      serverId: "fixture-server",
      ...(managed ? { pid, dataDir } : {}),
    }),
    spawn: (executable, args, spawnOptions) => {
      const pid = nextPid++;
      const child = new FakeChild(pid);
      children.push(child);
      const argv = [spawnOptions.argv0, ...args];
      processes.set(pid, runner.platform === 'win32'
        ? { pid, executable, argv: null, commandLine: argv.join(" ") }
        : { pid, executable, argv, commandLine: argv.join(" ") });
      spawnCalls.push({ executable, args, options: spawnOptions, child });
      if (args[0] === "serve") {
        child.stdout.write(TOKEN.slice(0, 12));
        child.stdout.write(TOKEN.slice(12));
      }
      return child;
    },
    supervisorIdentity: (context) => {
      const marker = `agent-wechat-service:${context.marker}`;
      const identity = {
        pid: 4900,
        executable: process.execPath,
        marker: context.marker,
        ...(runner.platform === 'win32'
          ? { commandLine: [marker, '--test-supervisor'].join(' ') }
          : { argv: [marker, '--test-supervisor'] }),
      };
      processes.set(identity.pid, {
        pid: identity.pid,
        executable: identity.executable,
        ...(identity.argv ? { argv: identity.argv } : { commandLine: identity.commandLine }),
        commandLine: identity.commandLine ?? identity.argv.join(" "),
      });
      return identity;
    },
  };
  return { root, stateDir, bridgeRoot, bridgeScriptPath, bridgeConfigPath, wxPath, config, runner, processes, children, spawnCalls, kills, get resolveNativeCalls() { return resolveNativeCalls; } };
}

async function addLegacySupervisor(value, { stateDir = join(value.root, 'checkout', 'state'), pid = 4800 } = {}) {
  const marker = 'agent-wechat-service:legacy-checkout-marker';
  const scriptPath = join(value.root, 'checkout', 'scripts', 'platform-service.mjs');
  const configPath = join(value.root, 'checkout', 'config', 'wechatagent.json');
  const argv = [marker, scriptPath, '--supervise', '--config', configPath, '--state-dir', stateDir, '--marker', marker];
  const supervisor = { pid, executable: process.execPath, marker, startedAt: new Date().toISOString(), argv };
  value.processes.set(pid, { pid, executable: process.execPath, argv, commandLine: argv.join(' ') });
  await mkdir(join(stateDir, 'agent-wechat'), { recursive: true });
  await writeFile(join(stateDir, 'agent-wechat/service.json'), JSON.stringify({
    schemaVersion: 1, marker: 'legacy-checkout-marker', startedAt: new Date().toISOString(), phase: 'ready',
    localDaemon: true, baseUrl: 'http://127.0.0.1:6174', accountId: 'account-1', serviceScript: scriptPath,
    supervisor, children: { agentWechat: null, bridge: null },
  }));
  return { pid, stateDir, scriptPath };
}

test("start, status and stop own wx and bridge children; token goes through stdin and never reaches logs", async (t) => {
  const value = await fixture(t);
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
    startupTimeoutMs: 1000,
  };
  const started = await startPlatformService(options, value.runner);
  assert.equal(started.status, "running");
  assert.equal(started.healthy, true);
  assert.equal(value.resolveNativeCalls, 1);
  assert.equal(value.spawnCalls.length, 2);
  const canonicalStateDir = await realpath(value.stateDir);
  assert.deepEqual(value.spawnCalls[0].args, [
    "serve",
    "--exit-with-parent",
    "--data-dir",
    join(canonicalStateDir, "agent-wechat/hub"),
    "--server-config",
    join(canonicalStateDir, "agent-wechat/server-config.toml"),
    "--listen",
    "127.0.0.1:6174",
    "--token-stdin",
  ]);
  assert.deepEqual(value.spawnCalls[1].args.slice(1), [await realpath(value.bridgeConfigPath)]);
  assert.equal(Buffer.concat(value.spawnCalls[0].child.tokenBytes).toString(), TOKEN);
  for (const call of value.spawnCalls) {
    assert.equal(call.options.detached, false);
    assert.equal(call.options.shell, false);
    assert.doesNotMatch(JSON.stringify(call.args), new RegExp(TOKEN));
    for (const key of ["AGENT_WECHAT_TOKEN", "WECHATAGENT_AGENT_WECHAT_TOKEN"]) {
      assert.equal(call.options.env[key], undefined);
    }
  }
  const tokenPath = join(value.stateDir, "agent-wechat/token");
  assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
  assert.equal(await readFile(tokenPath, "utf8"), `${TOKEN}\n`);
  assert.deepEqual(await getPlatformServiceStatus({ ...options }, value.runner), {
    status: "running",
    healthy: true,
    phase: "ready",
    pid: 4900,
    serverId: "fixture-server",
    baseUrl: "http://127.0.0.1:6174",
  });

  const stopped = await stopPlatformService({ stateDir: value.stateDir }, value.runner);
  assert.equal(stopped.stopped, true);
  assert.deepEqual(value.kills.map((item) => item.signal), ["SIGTERM", "SIGTERM", "SIGTERM"]);
  assert.equal(value.processes.size, 0);
  await assert.rejects(readFile(join(value.stateDir, "agent-wechat/service.json")), { code: "ENOENT" });
  const output = await readFile(join(value.stateDir, "logs/agent-wechat.stdout.log"), "utf8");
  assert.doesNotMatch(output, new RegExp(TOKEN));
  assert.match(output, /\[REDACTED\]/);
});

test("restart stops the previously owned service before starting a fresh healthy instance", async (t) => {
  const value = await fixture(t);
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
    startupTimeoutMs: 1000,
  };

  const first = await startPlatformService(options, value.runner);
  const previousChildren = value.children.map(child => child.pid);
  const restarted = await restartPlatformService(options, value.runner);

  assert.equal(first.healthy, true);
  assert.equal(restarted.status, "running");
  assert.equal(restarted.healthy, true);
  assert.equal(restarted.restarted, true);
  assert.equal(value.kills.length, 3);
  assert.equal(value.spawnCalls.length, 4);
  assert(previousChildren.every(pid => !value.processes.has(pid)));
  const record = JSON.parse(await readFile(join(value.stateDir, "agent-wechat/service.json"), "utf8"));
  assert.notEqual(record.children.agentWechat.pid, previousChildren[0]);
  await stopPlatformService({ stateDir: value.stateDir }, value.runner);
});

test('start stops a matching supervisor whose record belongs to a checkout state root', async (t) => {
  const value = await fixture(t);
  const legacy = await addLegacySupervisor(value);
  const started = await startPlatformService(serviceOptions(value), value.runner);

  assert.equal(started.healthy, true);
  assert.equal(value.processes.has(legacy.pid), false);
  assert.deepEqual(value.kills.filter(item => item.pid === legacy.pid), [{ pid: legacy.pid, signal: 'SIGTERM' }]);
  const current = JSON.parse(await readFile(join(value.stateDir, 'agent-wechat/service.json'), 'utf8'));
  assert.equal(current.accountId, 'account-1');
  await stopPlatformService({ stateDir: value.stateDir }, value.runner);
});

test('start replaces a same-state supervisor whose recorded script is still in the checkout', async (t) => {
  const value = await fixture(t);
  const options = serviceOptions(value);
  await startPlatformService(options, value.runner);
  const previousChildren = value.children.map(child => child.pid);
  const recordPath = join(value.stateDir, 'agent-wechat/service.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  record.serviceScript = join(value.root, 'checkout', 'scripts', 'platform-service.mjs');
  await writeFile(recordPath, JSON.stringify(record));

  const started = await startPlatformService(options, value.runner);
  assert.equal(started.healthy, true);
  assert(previousChildren.every(pid => !value.processes.has(pid)));
  assert.equal(value.spawnCalls.length, 4);
  await stopPlatformService({ stateDir: value.stateDir }, value.runner);
});

test('restart and stop reconcile a matching supervisor even when only the installed state root is selected', async (t) => {
  const value = await fixture(t);
  const legacy = await addLegacySupervisor(value);
  const options = { ...serviceOptions(value), config: value.config };
  const restarted = await restartPlatformService(options, value.runner);

  assert.equal(restarted.status, 'running');
  assert.equal(restarted.restarted, true);
  assert.equal(value.processes.has(legacy.pid), false);
  const stopped = await stopPlatformService({ stateDir: value.stateDir, config: value.config }, value.runner);
  assert.equal(stopped.stopped, true);
  assert.equal(value.processes.size, 0);
});

test('Windows stop accepts case-insensitive executable identity while retaining exact command-line identity', async (t) => {
  const value = await fixture(t);
  value.runner.platform = 'win32';
  value.runner.secureWindowsAcl = async () => {};
  value.runner.verifyWindowsAcl = async () => ({
    owner: 'S-1-5-21-current', current: 'S-1-5-21-current',
    rules: [{ sid: 'S-1-5-21-current', type: 'Allow' }, { sid: 'S-1-5-18', type: 'Allow' }],
  });
  await startPlatformService(serviceOptions(value), value.runner);
  for (const [pid, observed] of value.processes) value.processes.set(pid, { ...observed, executable: observed.executable.toUpperCase() });

  const stopped = await stopPlatformService({ stateDir: value.stateDir }, value.runner);
  assert.equal(stopped.stopped, true);
  assert.equal(value.processes.size, 0);
});

test("stop refuses a recorded PID whose executable or command marker changed", async (t) => {
  const value = await fixture(t);
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
  };
  await startPlatformService(options, value.runner);
  const record = JSON.parse(await readFile(join(value.stateDir, "agent-wechat/service.json"), "utf8"));
  const ownedPid = record.children.agentWechat.pid;
  value.processes.set(ownedPid, {
    pid: ownedPid,
    executable: record.children.agentWechat.executable,
    argv: ["unrelated-process"],
    commandLine: "unrelated-process",
  });
  await assert.rejects(stopPlatformService({ stateDir: value.stateDir }, value.runner), /identity validation/);
  assert.equal(value.kills.length, 0);
});

test("localDaemon false probes the configured baseUrl and starts only the bridge", async (t) => {
  const value = await fixture(t, { localDaemon: false });
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
  };
  const started = await startPlatformService(options, value.runner);
  assert.equal(started.baseUrl, "http://127.0.0.1:6175");
  assert.equal(value.resolveNativeCalls, 0);
  assert.equal(value.spawnCalls.length, 1);
  assert.equal(value.spawnCalls[0].args[0], await realpath(value.bridgeScriptPath));
  const record = JSON.parse(await readFile(join(value.stateDir, "agent-wechat/service.json"), "utf8"));
  assert.equal(record.children.agentWechat, null);
  assert.ok(record.children.bridge);
  await stopPlatformService({ stateDir: value.stateDir }, value.runner);
});

test("start requires the agent-wechat runtime sender and a private local token file", async (t) => {
  const value = await fixture(t);
  const options = {
    config: { runtime: { sender: "other", agentWechat: { localDaemon: true } } },
    stateDir: value.stateDir,
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
  };
  await assert.rejects(startPlatformService(options, value.runner), /runtime.sender/);
});

test("configured token files outside state/agent-wechat are rejected before service startup", async (t) => {
  const value = await fixture(t);
  const externalTokenPath = join(value.root, "outside-token");
  await writeFile(externalTokenPath, `${TOKEN}\n`, { mode: 0o600 });
  await chmod(externalTokenPath, 0o600);
  const options = {
    config: {
      runtime: { sender: "agent-wechat", agentWechat: { localDaemon: false, baseUrl: "http://127.0.0.1:6175", tokenFile: externalTokenPath } },
    },
    stateDir: value.stateDir,
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
  };
  await assert.rejects(startPlatformService(options, value.runner), /inside state\/agent-wechat/);
  assert.equal(value.spawnCalls.length, 0);
});

test("Windows token files use a current-user ACL check instead of POSIX mode bits", async (t) => {
  const value = await fixture(t);
  value.runner.platform = "win32";
  const checked = [];
  const secured = [];
  value.runner.secureWindowsAcl = async (path, directory) => secured.push({ path, directory });
  value.runner.verifyWindowsAcl = async (path) => {
    checked.push(path);
    return {
      owner: "S-1-5-21-current",
      current: "S-1-5-21-current",
      rules: [
        { sid: "S-1-5-21-current", type: "Allow" },
        { sid: "S-1-5-18", type: "Allow" },
      ],
    };
  };
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
    startupTimeoutMs: 1000,
  };
  const started = await startPlatformService(options, value.runner);
  assert.equal(started.status, "running");
  assert.equal(checked.length, 2);
  assert(secured.some(entry => entry.path.endsWith("/agent-wechat") && entry.directory));
  assert(secured.some(entry => entry.path.endsWith("/agent-wechat/token") && !entry.directory));
  await stopPlatformService({ stateDir: value.stateDir }, value.runner);
});

test("a token ACL shared with another account is rejected before either service starts", async (t) => {
  const value = await fixture(t);
  value.runner.platform = "win32";
  value.runner.secureWindowsAcl = async () => {};
  value.runner.verifyWindowsAcl = async () => ({
    owner: "S-1-5-21-current",
    current: "S-1-5-21-current",
    rules: [
      { sid: "S-1-5-21-current", type: "Allow" },
      { sid: "S-1-5-32-544", type: "Allow" },
    ],
  });
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
  };
  await assert.rejects(startPlatformService(options, value.runner), /ACL is not private/);
  assert.equal(value.spawnCalls.length, 0);
});

test("log file setup failure is detected before spawning the daemon", async (t) => {
  const value = await fixture(t);
  await mkdir(join(value.stateDir, "logs/agent-wechat.stderr.log"), { recursive: true });
  const options = {
    config: value.config,
    stateDir: value.stateDir,
    cliRoot: join(value.root, "cli"),
    bridgeRoot: value.bridgeRoot,
    bridgeScriptPath: value.bridgeScriptPath,
    bridgeConfigPath: value.bridgeConfigPath,
  };
  await assert.rejects(startPlatformService(options, value.runner));
  assert.equal(value.spawnCalls.length, 0);
});

test("spawn error closes opened logs and preserves the original error", async (t) => {
  const value = await fixture(t);
  const opened = trackedLogs(value.runner);
  const spawnError = new Error("fixture native spawn error");
  value.runner.spawn = () => new FakeChild(undefined, { spawnError });

  await assert.rejects(startPlatformService(serviceOptions(value), value.runner), error => error === spawnError);
  assert.equal(opened.length, 2);
  assert(opened.every(log => log.closed));
});

test("synchronous spawn failure closes opened logs and preserves the original error", async (t) => {
  const value = await fixture(t);
  const opened = trackedLogs(value.runner);
  const spawnError = new Error("fixture synchronous spawn error");
  value.runner.spawn = () => { throw spawnError; };

  await assert.rejects(startPlatformService(serviceOptions(value), value.runner), error => error === spawnError);
  assert.equal(opened.length, 2);
  assert(opened.every(log => log.closed));
});

test("process identity failure terminates and waits for the child, closes logs, and preserves the error", async (t) => {
  const value = await fixture(t);
  const opened = trackedLogs(value.runner);
  const originalSpawn = value.runner.spawn;
  value.runner.spawn = (...args) => {
    const child = originalSpawn(...args);
    child.ignoreTerm = true;
    return child;
  };
  value.runner.inspectProcess = async () => null;

  await assert.rejects(startPlatformService(serviceOptions(value), value.runner), /Could not verify the started agent-wechat process/);
  const child = value.children[0];
  assert(child.killed);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.signalCode, "SIGKILL");
  assert.equal(child.exitCode, 0);
  assert(opened.every(log => log.closed));
});

test("missing stdin terminates and waits for the child, closes logs, and preserves the error", async (t) => {
  const value = await fixture(t);
  const opened = trackedLogs(value.runner);
  const originalSpawn = value.runner.spawn;
  value.runner.spawn = (...args) => {
    const child = originalSpawn(...args);
    child.stdin = null;
    return child;
  };

  await assert.rejects(startPlatformService(serviceOptions(value), value.runner), /Could not write the local token through the private stdin pipe/);
  const child = value.children[0];
  assert(child.killed);
  assert.equal(child.signalCode, "SIGTERM");
  assert.equal(child.exitCode, 0);
  assert(opened.every(log => log.closed));
});
