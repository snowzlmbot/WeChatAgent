import { randomBytes, randomUUID } from "node:crypto";
import { spawn as nodeSpawn, execFile as nodeExecFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { once } from "node:events";
import { promisify } from "node:util";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 as win32Path } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { windowsPowerShellEnvironment } from "./console-process.mjs";

const execFile = promisify(nodeExecFile);
const scriptPath = fileURLToPath(import.meta.url);
const defaultCliRoot = resolve(dirname(scriptPath), "../packages/cli");
const supportedPlatforms = new Set(["darwin", "linux", "win32"]);
const tokenEnvironmentKeys = ["AGENT_WECHAT_TOKEN", "WECHATAGENT_AGENT_WECHAT_TOKEN"];
const startupTimeoutMs = 60_000;
const stopTimeoutMs = 30_000;

function assertPlatform(platform = process.platform) { if (!supportedPlatforms.has(platform)) throw new Error("platform-service requires Windows, macOS or Linux"); }

function isPathInside(parent, candidate) {
  const path = relative(parent, candidate); return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

export function normalizeServicePath(value, platform = process.platform) {
  if (typeof value !== "string" || !value) return "";
  if (platform !== "win32") return resolve(value);
  let normalized = win32Path.resolve(value).replace(/\//g, "\\");
  if (/^\\\\\?\\UNC\\/i.test(normalized)) normalized = "\\\\" + normalized.slice(8);
  else if (normalized.startsWith("\\\\?\\")) normalized = normalized.slice(4);
  return normalized.replace(/\\+$/, "").toLowerCase();
}

function tokenValue(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 1024 || !/^[\x21-\x7e]+$/.test(value))
    throw new Error("Agent WeChat token must contain 32 to 1024 printable ASCII bytes without spaces");
  return value;
}

function parsePort(agentWechat) {
  const candidate = agentWechat.port ?? agentWechat.localPort ?? 6174;
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65535) throw new Error("runtime.agentWechat.port must be an integer from 1 to 65535");
  return candidate;
}

function endpoint(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an absolute HTTP(S) URL`); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error(`${label} must be an HTTP(S) URL without credentials or a fragment`);
  return url.toString().replace(/\/$/, "");
}

async function loadConfig(options, env) {
  if (options.config && typeof options.config === "object" && !Array.isArray(options.config)) {
    return { config: options.config, configPath: options.configPath ? resolve(options.configPath) : null };
  }
  const configPath = resolve(options.configPath ?? env.WECHATAGENT_CONFIG_PATH ?? env.WECHATAGENT_CONFIG ?? join(process.cwd(), "config.json"));
  let config;
  try {
    config = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`Configuration file not found: ${configPath}`);
    if (error instanceof SyntaxError) throw new Error(`Configuration file is not valid JSON: ${configPath}`);
    throw error;
  }
  return { config, configPath };
}

async function setWindowsPrivateAcl(path, directory, env = process.env) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    directory ? '$acl = New-Object System.Security.AccessControl.DirectorySecurity' : '$acl = New-Object System.Security.AccessControl.FileSecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$acl.SetOwner($sid)',
    'foreach ($value in @($sid.Value, "S-1-5-18")) {',
    '  $identity = New-Object System.Security.Principal.SecurityIdentifier($value)',
    directory
      ? '  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")'
      : '  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, "FullControl", "Allow")',
    '  $acl.AddAccessRule($rule)',
    '}',
    'Set-Acl -LiteralPath $env:WECHATAGENT_PRIVATE_FILE -AclObject $acl',
  ].join('; ');
  try {
    await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: windowsPowerShellEnvironment({ ...env, WECHATAGENT_PRIVATE_FILE: path }), timeout: 15000, maxBuffer: 64 * 1024, windowsHide: true,
    });
  } catch (error) {
    const detail = String(error?.stderr ?? '').trim().slice(-600);
    const code = typeof error?.code === 'string' ? ' (' + error.code + ')' : '';
    throw new Error('Could not restrict Windows private-file ACL' + code + (detail ? ': ' + detail : ''));
  }
}

async function ensurePrivateDirectory(path, options = {}) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  let info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Private service path is not a directory: ' + path);
  if (options.platform === 'win32') await (options.secureWindowsAcl ?? setWindowsPrivateAcl)(path, true, options.env);
  info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Private service path is not a directory: ${path}`);
  await chmod(path, 0o700);
  info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Private service path changed while preparing: ${path}`);
  return await realpath(path);
}

async function verifyPrivateTokenFile(path, { platform = process.platform, env = process.env, verifyWindowsAcl } = {}) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Token file must be a regular local file');
  if (platform !== 'win32') {
    if ((info.mode & 0o777) !== 0o600) throw new Error('Token file permissions must be 0600');
    return;
  }
  const acl = verifyWindowsAcl
    ? await verifyWindowsAcl(path)
    : await (async () => {
        const script = [
          '$ErrorActionPreference = "Stop"',
          '$acl = Get-Acl -LiteralPath $env:WECHATAGENT_PRIVATE_FILE',
          '$owner = (New-Object System.Security.Principal.NTAccount($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value',
          '$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
          '$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [PSCustomObject]@{ sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString() } })',
          '[PSCustomObject]@{ owner = $owner; current = $current; rules = $rules } | ConvertTo-Json -Compress -Depth 4',
        ].join('; ');
        const { stdout } = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          env: windowsPowerShellEnvironment({ ...env, WECHATAGENT_PRIVATE_FILE: path }), timeout: 15000, maxBuffer: 64 * 1024, windowsHide: true,
        });
        try { return JSON.parse(stdout); } catch { throw new Error('Could not verify the Windows token file ACL'); }
      })();
  const allowed = new Set([acl?.current, 'S-1-5-18']);
  if (typeof acl?.current !== 'string' || acl.owner !== acl.current || !Array.isArray(acl.rules)
    || acl.rules.some(rule => rule.type === 'Allow' && !allowed.has(rule.sid))) {
    throw new Error('Token file ACL is not private to the current Windows account');
  }
}

async function readLocalTokenFile(path, dataDir, options = {}) {
  const resolvedPath = resolve(path);
  const canonicalDataDir = await realpath(dataDir);
  if (!isPathInside(canonicalDataDir, resolvedPath)) throw new Error("Token files must be inside state/agent-wechat");
  await verifyPrivateTokenFile(resolvedPath, options);
  const canonical = await realpath(resolvedPath);
  if (!isPathInside(canonicalDataDir, canonical)) throw new Error("Token files must resolve inside state/agent-wechat");
  return tokenValue((await readFile(canonical, "utf8")).trimEnd());
}

async function writePrivateFile(path, contents, options = {}) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  const file = await open(path, flags, 0o600);
  try { await file.writeFile(contents); await file.chmod(0o600); } finally { await file.close(); }
  if (options.platform === 'win32') await (options.secureWindowsAcl ?? setWindowsPrivateAcl)(path, false, options.env);
}

async function prepareContext(options, runner = {}) {
  const env = options.env ?? runner.env ?? process.env;
  const platform = runner.platform ?? process.platform;
  const verifyTokenFile = () => ({ platform, env, verifyWindowsAcl: runner.verifyWindowsAcl });
  const privatePathOptions = () => ({ platform, env, secureWindowsAcl: runner.secureWindowsAcl });
  const { config, configPath } = await loadConfig(options, env);
  if (config?.runtime?.sender !== "agent-wechat") throw new Error("config.runtime.sender must be 'agent-wechat'");
  const agentWechat = config.runtime.agentWechat ?? config.agentWechat ?? {};
  if (!agentWechat || typeof agentWechat !== "object" || Array.isArray(agentWechat)) throw new Error("config.runtime.agentWechat must be an object");
  const stateDir = await ensurePrivateDirectory(resolve(options.stateDir ?? agentWechat.stateDir ?? env.WECHATAGENT_STATE_DIR ?? join(process.cwd(), "state")), privatePathOptions());
  const dataDir = await ensurePrivateDirectory(join(stateDir, "agent-wechat"), privatePathOptions());
  const logsDir = await ensurePrivateDirectory(join(stateDir, "logs"), privatePathOptions());
  const hubDataDir = join(dataDir, "hub");
  await ensurePrivateDirectory(hubDataDir, privatePathOptions());
  const serverConfigPath = join(dataDir, "server-config.toml");
  try {
    const info = await lstat(serverConfigPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Server config must be a regular file");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await writePrivateFile(serverConfigPath, "schemaVersion = 1\n", privatePathOptions());
  }
  const tokenPath = join(dataDir, "token");
  let token;
  const configuredToken = typeof options.token === "string" ? options.token : agentWechat.token;
  if (typeof configuredToken === "string") {
    token = tokenValue(configuredToken);
  } else {
    const configuredTokenFile = options.tokenFile ?? agentWechat.tokenFile
      ?? (await lstat(join(dataDir, 'api-token.txt')).then(() => join(dataDir, 'api-token.txt')).catch(() => null));
    if (configuredTokenFile) {
      const source = resolve(stateDir, configuredTokenFile);
      token = await readLocalTokenFile(source, dataDir, verifyTokenFile());
    } else {
      try {
        token = await readLocalTokenFile(tokenPath, dataDir, verifyTokenFile());
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        token = env.WECHATAGENT_AGENT_WECHAT_TOKEN ?? env.AGENT_WECHAT_TOKEN;
        if (!token && agentWechat.localDaemon === false) {
          throw new Error("External mode requires runtime.agentWechat.token or a local tokenFile");
        }
        token = token ? tokenValue(token) : randomBytes(32).toString("hex");
      }
    }
  }
  token = tokenValue(token);
  await writePrivateFile(join(dataDir, "api-token.txt"), token + String.fromCharCode(10), privatePathOptions());
  await writePrivateFile(tokenPath, `${token}\n`, privatePathOptions());
  await verifyPrivateTokenFile(join(dataDir, "api-token.txt"), verifyTokenFile());
  await verifyPrivateTokenFile(tokenPath, verifyTokenFile());

  const localDaemon = agentWechat.localDaemon !== false;
  const port = localDaemon ? parsePort(agentWechat) : null;
  const baseUrl = localDaemon
    ? `http://127.0.0.1:${port}`
    : endpoint(agentWechat.baseUrl ?? agentWechat.endpoint, "runtime.agentWechat.baseUrl");
  const cliRoot = resolve(options.cliRoot ?? env.WECHATAGENT_AGENT_WECHAT_CLI_ROOT ?? defaultCliRoot);
  const bridgeRoot = resolve(options.bridgeRoot ?? env.WECHATAGENT_ROOT ?? process.cwd());
  const bridgeScript = resolve(options.bridgeScriptPath ?? env.WECHATAGENT_SOCIAL_BRIDGE_SCRIPT ?? join(bridgeRoot, "components/qq-bridge/src/social-bridge.js"));
  let bridgeConfigPath = resolve(options.bridgeConfigPath ?? env.WECHATAGENT_BRIDGE_CONFIG ?? join(stateDir, "bridge-config.json"));
  const bridgeInfo = await lstat(bridgeScript).catch((error) => {
    if (error?.code === "ENOENT") throw new Error(`Social bridge script not found: ${bridgeScript}`);
    throw error;
  });
  if (!bridgeInfo.isFile() || bridgeInfo.isSymbolicLink()) throw new Error("Social bridge script must be a regular file");
  const canonicalBridgeScript = await realpath(bridgeScript);
  const bridgeConfigInfo = await lstat(bridgeConfigPath).catch((error) => {
    if (error?.code === "ENOENT") throw new Error(`Bridge config file not found: ${bridgeConfigPath}`);
    throw error;
  });
  if (!bridgeConfigInfo.isFile() || bridgeConfigInfo.isSymbolicLink()) throw new Error("Bridge config must be a regular file");
  bridgeConfigPath = await realpath(bridgeConfigPath);
  if (!isPathInside(stateDir, bridgeConfigPath)) throw new Error("Bridge config must be inside the selected state directory");
  try {
    JSON.parse(await readFile(bridgeConfigPath, "utf8"));
  } catch {
    throw new Error("Bridge config must contain valid JSON");
  }
  const resolvedConfigPath = configPath ? await realpath(configPath) : null;
  return {
    config,
    configPath: resolvedConfigPath,
    stateDir,
    dataDir,
    logsDir,
    hubDataDir,
    serverConfigPath,
    tokenPath,
    token,
    localDaemon,
    port,
    baseUrl,
    cliRoot,
    bridgeRoot,
    bridgeScript: canonicalBridgeScript,
    bridgeConfigPath,
    marker: options.marker ?? randomUUID(),
    startupTimeoutMs: options.startupTimeoutMs ?? startupTimeoutMs,
    stopTimeoutMs: options.stopTimeoutMs ?? stopTimeoutMs,
    healthTimeoutMs: options.healthTimeoutMs ?? 750,
    serviceRecordPath: join(dataDir, "service.json"),
    serviceScriptPath: runner.serviceScriptPath ?? scriptPath,
  };
}

function argvMarker(marker) {
  return `agent-wechat-service:${marker}`;
}

function cleanServiceEnvironment(env, marker) {
  const result = { ...env, WECHATAGENT_SERVICE_MARKER: marker };
  tokenEnvironmentKeys.forEach((key) => delete result[key]);
  return result;
}

function serializeRecord(record) { return `${JSON.stringify(record, null, 2)}\n`; }

async function writeRecord(context, record) {
  const temporary = `${context.serviceRecordPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, serializeRecord(record), { flag: "wx", mode: 0o600 });
  await chmod(temporary, 0o600); await rename(temporary, context.serviceRecordPath);
}

async function readRecord(path) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024) throw new Error("Invalid platform-service state record");
  const value = JSON.parse(await readFile(path, "utf8"));
  if (value?.schemaVersion !== 1 || typeof value.marker !== "string" || !value.supervisor || !value.children) {
    throw new Error("Invalid platform-service state record");
  }
  return value;
}

async function inspectProcess(pid, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  if (platform === "linux") {
    try {
      const [exePath, cmdline] = await Promise.all([readlink(`/proc/${pid}/exe`), readFile(`/proc/${pid}/cmdline`)]);
      const argv = cmdline.toString().split("\0");
      if (argv.at(-1) === "") argv.pop();
      if (argv.length === 0 || !argv[0]) return null;
      return { pid, executable: await realpath(exePath), argv, commandLine: argv.join(" ") };
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(error?.code)) return null;
      throw new Error(`Could not verify process ${pid}`);
    }
  }
  if (platform === "darwin") {
    try {
      const [{ stdout: commandLine }, { stdout: descriptors }] = await Promise.all([
        execFile("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { maxBuffer: 64 * 1024 }),
        execFile("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { maxBuffer: 64 * 1024 }),
      ]);
      const executableLine = descriptors.split(/\r?\n/).find((line) => line.startsWith("n/"));
      if (!commandLine.trim() || !executableLine) return null;
      return { pid, executable: await realpath(executableLine.slice(1)), argv: null, commandLine: commandLine.trim() };
    } catch (error) {
      if (error?.code === "ESRCH" || error?.code === 1) return null;
      const stderr = String(error?.stderr ?? "");
      if (/no such process/i.test(stderr)) return null;
      throw new Error(`Could not verify process ${pid}`);
    }
  }
  if (platform === "win32") {
    try {
      const executable = process.env.SystemRoot
        ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        : "powershell.exe";
      const script = "$ErrorActionPreference='Stop';$p=Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "';if($p){[ordered]@{pid=[int]$p.ProcessId;executable=[string]$p.ExecutablePath;commandLine=[string]$p.CommandLine}|ConvertTo-Json -Compress}else{'null'}";
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const { stdout } = await execFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { env: windowsPowerShellEnvironment(process.env), windowsHide: true, maxBuffer: 65536, timeout: 15000 });
      const value = JSON.parse(stdout.trim() || 'null');
      if (!value || !value.executable || !value.commandLine) return null;
      return { pid: value.pid, executable: await realpath(value.executable).catch(() => resolve(value.executable)), argv: null, commandLine: value.commandLine };
    } catch (error) {
      if (error?.code === 'ESRCH' || error?.code === 'ENOENT' || /no matching CIM instances/i.test(String(error?.stderr ?? ''))) return null;
      throw new Error('Could not verify process ' + pid);
    }
  }
  assertPlatform(platform);
  return null;
}

function processMatches(entry, observed, platform = process.platform) {
  const sameExecutable = normalizeServicePath(observed?.executable ?? '', platform)
    === normalizeServicePath(entry.executable ?? '', platform);
  if (!observed || observed.pid !== entry.pid || !sameExecutable) return false;
  if (platform === 'win32') return typeof entry.commandLine === 'string' && entry.commandLine === observed.commandLine;
  const command = observed.commandLine ?? observed.argv?.join(" ") ?? ""; if (!command.includes(entry.marker)) return false;
  if (entry.argv && observed.argv) return JSON.stringify(entry.argv) === JSON.stringify(observed.argv);
  return Boolean(entry.commandLine && entry.commandLine === observed.commandLine);
}

function splitCommandLine(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine) return [];
  return commandLine.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+/g)?.map((part) => {
    if ((part.startsWith('\"') && part.endsWith('\"')) || (part.startsWith("'") && part.endsWith("'"))) return part.slice(1, -1);
    return part;
  }) ?? [];
}

function processArguments(observed) {
  return Array.isArray(observed?.argv) ? observed.argv : splitCommandLine(observed?.commandLine);
}

function argumentValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function argumentPath(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const values = [];
  for (let cursor = index + 1; cursor < args.length && !args[cursor].startsWith('--'); cursor++) values.push(args[cursor]);
  return values.length ? values.join(' ') : null;
}

function platformSupervisorDescriptor(observed, platform) {
  if (!observed || !Number.isSafeInteger(observed.pid) || observed.pid < 1) return null;
  const args = processArguments(observed);
  const superviseIndex = args.indexOf('--supervise');
  if (superviseIndex < 0) return null;
  const script = args.slice(1, superviseIndex).join(' ');
  const scriptName = platform === 'win32' ? win32Path.basename(script) : script.split('/').at(-1);
  const stateDir = argumentPath(args, '--state-dir');
  const configPath = argumentPath(args, '--config');
  const marker = args.find((value) => typeof value === 'string' && value.startsWith('agent-wechat-service:'))
    ?? argumentValue(args, '--marker');
  const absolute = (value) => typeof value === 'string' && (platform === 'win32' ? win32Path.isAbsolute(value) : isAbsolute(value));
  if (scriptName?.toLowerCase() !== 'platform-service.mjs' || !absolute(script) || !absolute(stateDir) || !absolute(configPath)
    || typeof marker !== 'string' || !marker.startsWith('agent-wechat-service:')) return null;
  return { pid: observed.pid, scriptPath: script, stateDir, configPath, marker };
}

async function listObservedProcesses(runner, platform) {
  if (typeof runner.listProcesses === 'function') {
    const items = await runner.listProcesses();
    if (!Array.isArray(items)) throw new Error('Could not enumerate local service processes');
    return items;
  }
  const candidates = [];
  if (platform === 'linux') {
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let commandLine;
      try { commandLine = (await readFile(`/proc/${name}/cmdline`)).toString().replaceAll('\0', ' ').trim(); }
      catch (error) { if (['ENOENT', 'ESRCH', 'EACCES'].includes(error?.code)) continue; throw error; }
      if (!commandLine.includes('platform-service.mjs') || !commandLine.includes('--supervise')) continue;
      const observed = await inspectProcess(Number(name), platform);
      if (observed) candidates.push(observed);
    }
    return candidates;
  }
  if (platform === 'darwin') {
    const { stdout } = await execFile('/bin/ps', ['-axo', 'pid=,command='], { maxBuffer: 4 * 1024 * 1024 });
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match || !match[2].includes('platform-service.mjs') || !match[2].includes('--supervise')) continue;
      const observed = await inspectProcess(Number(match[1]), platform);
      if (observed) candidates.push(observed);
    }
    return candidates;
  }
  if (platform === 'win32') {
    const executable = process.env.SystemRoot
      ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const script = [
      `$ErrorActionPreference='Stop'`,
      `$items=@(Get-CimInstance Win32_Process | Where-Object {$_.Name -match '^node(?:\\.exe)?$' -and $_.CommandLine -match 'platform-service\\.mjs' -and $_.CommandLine -match '--supervise'} | ForEach-Object {[ordered]@{pid=[int]$_.ProcessId;executable=[string]$_.ExecutablePath;commandLine=[string]$_.CommandLine}})`,
      '$items | ConvertTo-Json -Compress -Depth 4',
    ].join('; ');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: windowsPowerShellEnvironment(process.env), windowsHide: true, maxBuffer: 2 * 1024 * 1024, timeout: 15000,
    });
    let items;
    try { items = JSON.parse(stdout.trim() || '[]'); } catch { throw new Error('Could not parse local service process inventory'); }
    return (Array.isArray(items) ? items : items ? [items] : []).map((item) => ({
      pid: item.pid, executable: item.executable, commandLine: item.commandLine, argv: null,
    }));
  }
  assertPlatform(platform);
  return candidates;
}

async function serviceSupervisors(runner, platform) {
  const processes = await listObservedProcesses(runner, platform);
  return processes.flatMap((observed) => {
    const descriptor = platformSupervisorDescriptor(observed, platform);
    return descriptor ? [{ observed, descriptor }] : [];
  });
}

function serviceIdentity(config) {
  const agentWechat = config?.runtime?.agentWechat ?? config?.agentWechat ?? {};
  const localDaemon = agentWechat.localDaemon !== false;
  const baseUrl = localDaemon
    ? `http://127.0.0.1:${parsePort(agentWechat)}`
    : endpoint(agentWechat.baseUrl ?? agentWechat.endpoint, 'runtime.agentWechat.baseUrl');
  return { accountId: String(agentWechat.accountId ?? ''), baseUrl, localDaemon };
}

function sameServiceIdentity(record, identity) {
  return Boolean(identity && record?.accountId === identity.accountId
    && record.baseUrl === identity.baseUrl && record.localDaemon === identity.localDaemon);
}

async function canonicalExistingPath(value, platform) {
  if (typeof value !== 'string' || !value) return '';
  if (platform === 'win32') return normalizeServicePath(value, platform);
  return normalizeServicePath(await realpath(value).catch(() => resolve(value)), platform);
}

function recordServiceScript(record, platform) {
  const declared = typeof record?.serviceScript === 'string' ? record.serviceScript : null;
  const descriptor = platformSupervisorDescriptor(record?.supervisor, platform);
  const value = declared ?? descriptor?.scriptPath;
  return value ? normalizeServicePath(value, platform) : null;
}

async function stopServiceRecord(context, record, runner = {}) {
  const owners = await verifyRecord(context, record, runner);
  const children = [record.children.agentWechat, record.children.bridge].filter(Boolean);
  for (const child of children) {
    if (owners.get(child.pid)) await signalAndWait(child, runner, context.stopTimeoutMs);
  }
  if (owners.get(record.supervisor.pid)) await signalAndWait(record.supervisor, runner, context.stopTimeoutMs);
  const current = await readRecord(context.serviceRecordPath);
  if (current?.marker === record.marker) await rm(context.serviceRecordPath, { force: true });
}

async function reconcileOtherSupervisors(context, identity, runner = {}) {
  const platform = runner.platform ?? process.platform;
  if (!identity) return 0;
  const currentStateDir = await canonicalExistingPath(context.stateDir, platform);
  let stopped = 0;
  for (const { observed, descriptor } of await serviceSupervisors(runner, platform)) {
    if (observed.pid === process.pid) continue;
    const candidateStateDir = await canonicalExistingPath(descriptor.stateDir, platform);
    if (candidateStateDir === currentStateDir) continue;
    let record = null;
    const recordPath = join(descriptor.stateDir, 'agent-wechat', 'service.json');
    try { record = await readRecord(recordPath); } catch { /* The supervisor command line remains independently verifiable. */ }
    const candidateIdentity = record ?? await (async () => {
      try { return serviceIdentity((await loadConfig({ configPath: descriptor.configPath }, context.env ?? process.env)).config); } catch { return null; }
    })();
    if (!sameServiceIdentity(candidateIdentity, identity)) continue;
    if (record && !processMatches(record.supervisor, observed, platform)) {
      throw new Error('PID ' + observed.pid + ' failed process identity validation; no process was signalled');
    }
    if (record?.supervisor?.pid === observed.pid && record.marker === descriptor.marker
      && processMatches(record.supervisor, observed, platform)) {
      const oldContext = await stateContext({ stateDir: descriptor.stateDir, stopTimeoutMs: context.stopTimeoutMs }, runner);
      await stopServiceRecord(oldContext, record, runner);
    } else {
      const entry = {
        pid: observed.pid, executable: observed.executable, marker: descriptor.marker, startedAt: new Date().toISOString(),
        ...(Array.isArray(observed.argv) ? { argv: observed.argv } : { commandLine: observed.commandLine }),
      };
      await signalAndWait(entry, runner, context.stopTimeoutMs);
    }
    stopped++;
  }
  return stopped;
}

async function resolveNativeBinary(context, runner) {
  if (runner.resolveNative) return await runner.resolveNative({ root: context.cliRoot });
  const modulePath = join(context.cliRoot, "scripts/native-runtime.mjs"); const runtime = await import(pathToFileURL(modulePath).href);
  if (typeof runtime.resolveNative !== "function") throw new Error("CLI native runtime does not export resolveNative");
  return runtime.resolveNative({ root: context.cliRoot });
}

async function readJsonResponse(response, limit = 128 * 1024) {
  if (!response.ok) throw new Error("Service health request failed");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw new Error("Service health response is too large");
  const text = await response.text();
  if (Buffer.byteLength(text) > limit) throw new Error("Service health response is too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Service health response is not valid JSON");
  }
}

async function probeHub(baseUrl, token, timeoutMs) {
  const healthResponse = await fetch(`${baseUrl}/health`, {
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const health = await readJsonResponse(healthResponse, 16 * 1024);
  if (health.status !== "ok" && health.ok !== true) throw new Error("Agent WeChat hub is not healthy");
  const statusResponse = await fetch(`${baseUrl}/v1/status`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  return await readJsonResponse(statusResponse);
}

async function openLog(path, tokenValues) {
  const writer = createWriteStream(path, { flags: "a", mode: 0o600 });
  await once(writer, "open");
  await chmod(path, 0o600);
  let pending = Buffer.alloc(0);
  const secrets = (Array.isArray(tokenValues) ? tokenValues : [tokenValues]).filter(value => typeof value === 'string' && value.length).map(value => Buffer.from(value));
  const replacement = Buffer.from("[REDACTED]");
  const flushSafe = (bytes, final = false) => {
    if (writer.writableEnded) return;
    const combined = Buffer.concat([pending, bytes]);
    let splitAt = combined.length;
    if (!final) {
      const longest = Math.max(0, ...secrets.map(secret => secret.length));
      splitAt = Math.max(0, combined.length - longest + 1);
      for (const secret of secrets) {
        for (let start = splitAt; start < combined.length; start++) {
          const suffix = combined.subarray(start);
          if (suffix.length < secret.length && secret.subarray(0, suffix.length).equals(suffix)) {
            splitAt = start;
            break;
          }
        }
        let matchAt = combined.indexOf(secret);
        while (matchAt >= 0) {
          if (matchAt < splitAt && matchAt + secret.length > splitAt) splitAt = matchAt;
          matchAt = combined.indexOf(secret, matchAt + 1);
        }
      }
    }
    const ready = combined.subarray(0, splitAt);
    pending = Buffer.from(combined.subarray(splitAt));
    let offset = 0;
    while (offset < ready.length) {
      let match = -1;
      let matchedSecret = null;
      for (const secret of secrets) {
        const candidate = ready.indexOf(secret, offset);
        if (candidate >= 0 && (match < 0 || candidate < match || candidate === match && secret.length > matchedSecret.length)) {
          match = candidate;
          matchedSecret = secret;
        }
      }
      if (match < 0) break;
      if (match > offset) writer.write(ready.subarray(offset, match));
      writer.write(replacement);
      offset = match + matchedSecret.length;
    }
    if (offset < ready.length) writer.write(ready.subarray(offset));
  };
  const stream = (source) => {
    if (!source?.on) return;
    source.on("data", (chunk) => flushSafe(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    source.on("end", () => {
      flushSafe(Buffer.alloc(0), true);
      if (!writer.writableEnded) writer.end();
    });
    source.on("error", () => { if (!writer.writableEnded) writer.end(); });
  };
  return { stream, close: () => writer.writableFinished ? Promise.resolve() : new Promise((resolveClose) => writer.writableEnded ? writer.once("finish", resolveClose) : writer.end(resolveClose)) };
}

function childErrorPromise(child) {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve({ type: "exit", code: child.exitCode, signal: child.signalCode });
  return new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ type: "error", error })); child.once("exit", (code, signal) => resolveExit({ type: "exit", code, signal }));
  });
}

function waitForSpawn(child) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const cleanup = () => {
      child.removeListener("spawn", onSpawn);
      child.removeListener("error", onError);
    };
    const onSpawn = () => { cleanup(); resolveSpawn(); };
    const onError = (error) => { cleanup(); rejectSpawn(error); };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

function childHasExited(child) {
  return child.exitCode != null || child.signalCode != null;
}

function waitForChildExit(child, timeoutMs = null) {
  if (childHasExited(child)) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    let timer = null;
    const finish = (exited) => {
      if (timer !== null) clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
    if (timeoutMs !== null) timer = setTimeout(() => finish(false), timeoutMs);
  });
}

async function terminateSpawnedChild(child) {
  if (childHasExited(child)) return;
  const gracefulExit = waitForChildExit(child, 1000);
  try { child.kill("SIGTERM"); } catch {}
  if (await gracefulExit) return;
  const forcedExit = waitForChildExit(child);
  try { child.kill("SIGKILL"); } catch {}
  await forcedExit;
}

async function spawnOwned(context, runner, { role, executable, args, token, stdinToken = false }) {
  const spawnImpl = runner.spawn ?? nodeSpawn;
  const marker = randomUUID();
  const argv0 = argvMarker(marker);
  const env = cleanServiceEnvironment(context.env ?? runner.env ?? process.env, marker);
  const logSecrets = [token];
  if (role === "bridge") {
    const dshTokenPath = join(context.stateDir, "social-dsh-token.txt");
    const dshToken = (await readFile(dshTokenPath, "utf8")).trim();
    if (!dshToken) throw new Error("WeChatAgent DSH token is missing");
    env.SOCIAL_DSH_TOKEN = dshToken;
    logSecrets.push(dshToken);
  }
  const logPrefix = role === "agent-wechat" ? "agent-wechat" : "bridge";
  const logs = [];
  const openLogImpl = runner.openLog ?? openLog;
  try {
    logs.push(await openLogImpl(join(context.logsDir, logPrefix + ".stdout.log"), logSecrets));
    logs.push(await openLogImpl(join(context.logsDir, logPrefix + ".stderr.log"), logSecrets));
  } catch (error) {
    await Promise.all(logs.map(log => log.close().catch(() => {})));
    throw error;
  }
  let child;
  let didSpawn = false;
  try {
    child = spawnImpl(executable, args, {
      argv0,
      cwd: context.bridgeRoot ?? context.stateDir,
      detached: false,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child) throw new Error(`Could not start ${role}`);
    // Keep an error listener after spawn so a late ChildProcess error is also handled.
    child.on("error", () => {});
    await waitForSpawn(child);
    didSpawn = true;
    if (!Number.isSafeInteger(child.pid) || child.pid < 1) throw new Error(`Could not start ${role}`);
    const observed = await (runner.inspectProcess ?? inspectProcess)(child.pid, runner.platform ?? process.platform);
    const expectedArgv = [argv0, ...args];
    if (!observed || observed.executable !== executable || (observed.argv && JSON.stringify(observed.argv) !== JSON.stringify(expectedArgv))) {
      throw new Error(`Could not verify the started ${role} process`);
    }
    if ((runner.platform ?? process.platform) !== 'win32' && !observed.commandLine?.includes(marker) && !observed.argv?.[0]?.includes(marker)) {
      throw new Error(`Could not verify the ${role} process marker`);
    }
    const entry = {
      pid: child.pid,
      executable,
      marker,
      startedAt: new Date().toISOString(),
      ...(observed.argv ? { argv: observed.argv } : { commandLine: observed.commandLine }),
    };
    logs[0].stream(child.stdout);
    logs[1].stream(child.stderr);
    if (stdinToken) {
      if (!child.stdin) throw new Error("Could not write the local token through the private stdin pipe");
      child.stdin.end(token);
    }
    return { child, entry, logs, args, marker };
  } catch (error) {
    if (child && (didSpawn || Number.isSafeInteger(child.pid) && child.pid > 0) && !childHasExited(child)) {
      try { await terminateSpawnedChild(child); } catch {}
    }
    await Promise.all(logs.map(log => log.close().catch(() => {})));
    throw error;
  }
}

async function verifyHub(context, childEntry, runner) {
  const probe = runner.probeHub ?? (({ baseUrl, token, timeoutMs }) => probeHub(baseUrl, token, timeoutMs));
  const status = await probe({
    baseUrl: context.baseUrl,
    token: context.token,
    timeoutMs: context.healthTimeoutMs,
    localDaemon: context.localDaemon,
    pid: childEntry?.pid ?? null,
    dataDir: context.hubDataDir,
  });
  if (!status || status.version?.backend !== "native" || typeof status.serverId !== "string") {
    throw new Error("The configured endpoint is not a healthy native agent-wechat hub");
  }
  if (context.localDaemon && status.pid !== childEntry?.pid) {
    throw new Error("The local listener PID " + String(status.pid ?? "unknown") + " does not match the started wx PID " + String(childEntry?.pid ?? "unknown"));
  }
  if (context.localDaemon && normalizeServicePath(status.dataDir, runner.platform ?? process.platform)
    !== normalizeServicePath(context.hubDataDir, runner.platform ?? process.platform)) {
    throw new Error("The local listener data directory does not match the owned wx data directory");
  }
  return status;
}

async function waitForHub(context, owned, runner) {
  const wait = runner.sleep ?? ((milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)));
  const deadline = Date.now() + context.startupTimeoutMs;
  while (Date.now() < deadline) {
    if (owned && (owned.child.exitCode !== null || owned.child.signalCode)) {
      throw new Error("The wx service exited during startup");
    }
    try {
      return await verifyHub(context, owned?.entry ?? null, runner);
    } catch (error) {
      if (error.message.includes("does not belong") || error.message.includes("not a healthy native")) throw error;
      await wait(150);
    }
  }
  throw new Error("The agent-wechat service did not become healthy before the startup deadline");
}

async function waitForChildAlive(child, runner, timeoutMs = 200) {
  const wait = runner.sleep ?? ((milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)));
  if (child.exitCode !== null || child.signalCode) throw new Error("The social bridge exited during startup");
  await wait(timeoutMs);
  if (child.exitCode !== null || child.signalCode) throw new Error("The social bridge exited during startup");
}

async function ownProcessEntry(context, runner) {
  const identity = typeof runner.supervisorIdentity === "function"
    ? await runner.supervisorIdentity(context)
    : runner.supervisorIdentity;
  if (identity) {
    return {
      pid: identity.pid,
      executable: identity.executable,
      marker: identity.marker ?? context.marker,
      startedAt: identity.startedAt ?? new Date().toISOString(),
      ...(identity.argv ? { argv: identity.argv } : { commandLine: identity.commandLine }),
    };
  }
  const observed = await (runner.inspectProcess ?? inspectProcess)(process.pid, runner.platform ?? process.platform);
  if (!observed || observed.executable !== await realpath(process.execPath)) throw new Error("Could not verify the service supervisor process");
  const command = observed.commandLine ?? observed.argv?.join(" ") ?? "";
  if (!command.includes(context.marker)) throw new Error("Service supervisor marker is missing from its command line");
  return {
    pid: process.pid,
    executable: observed.executable,
    marker: context.marker,
    startedAt: new Date().toISOString(),
    ...(observed.argv ? { argv: observed.argv } : { commandLine: observed.commandLine }),
  };
}

async function signalAndWait(entry, runner, timeoutMs) {
  if (!entry) return;
  const platform = runner.platform ?? process.platform;
  const inspect = runner.inspectProcess ?? inspectProcess;
  let observed = await inspect(entry.pid, platform);
  if (!observed) return;
  if (!processMatches(entry, observed, platform)) throw new Error(`PID ${entry.pid} no longer matches its recorded service identity`);
  const kill = runner.killProcess ?? ((pid, signal) => process.kill(pid, signal));
  try {
    await kill(entry.pid, "SIGTERM");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
  const wait = runner.sleep ?? ((milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    observed = await inspect(entry.pid, platform);
    if (!observed) return;
    if (!processMatches(entry, observed, platform)) throw new Error(`PID ${entry.pid} changed owner while stopping`);
    await wait(100);
  }
  throw new Error(`Process ${entry.pid} did not exit after SIGTERM`);
}

async function startSupervisor(context, runner = {}) {
  const supervisor = await ownProcessEntry(context, runner);
  const record = {
    schemaVersion: 1,
    marker: context.marker,
    startedAt: new Date().toISOString(),
    phase: "starting",
    localDaemon: context.localDaemon,
    baseUrl: context.baseUrl,
    accountId: String((context.config.runtime.agentWechat ?? context.config.agentWechat)?.accountId ?? ''),
    serviceScript: context.serviceScriptPath,
    supervisor,
    children: { agentWechat: null, bridge: null },
  };
  await writeRecord(context, record);
  const children = [];
  try {
    let hubStatus;
    if (context.localDaemon) {
      const wxPath = await resolveNativeBinary(context, runner);
      if (typeof wxPath !== "string" || !isAbsolute(wxPath)) throw new Error("resolveNative did not return an absolute wx executable path");
      const wxExecutable = await realpath(wxPath);
      await access(wxExecutable, constants.X_OK);
      const wxArgs = [
        "serve",
        "--exit-with-parent",
        "--data-dir",
        context.hubDataDir,
        "--server-config",
        context.serverConfigPath,
        "--listen",
        `127.0.0.1:${context.port}`,
        "--token-stdin",
      ];
      const wx = await spawnOwned(context, runner, {
        role: "agent-wechat",
        executable: wxExecutable,
        args: wxArgs,
        token: context.token,
        stdinToken: true,
      });
      children.push(wx);
      record.children.agentWechat = wx.entry;
      await writeRecord(context, record);
      hubStatus = await waitForHub(context, wx, runner);
    } else {
      hubStatus = await waitForHub(context, null, runner);
    }
    if (record.accountId) {
      const nodeExecutable = await realpath(process.execPath);
      const bridgeArgs = [context.bridgeScript, context.bridgeConfigPath];
      const bridge = await spawnOwned(context, runner, {
        role: "bridge",
        executable: nodeExecutable,
        args: bridgeArgs,
        token: context.token,
      });
      children.push(bridge);
      record.children.bridge = bridge.entry;
      await writeRecord(context, record);
      await waitForChildAlive(bridge.child, runner, 200);
    }
    record.phase = "ready";
    record.serverId = hubStatus.serverId;
    await writeRecord(context, record);
    let stopped = false;
    const shutdown = async () => {
      if (stopped) return;
      stopped = true;
      record.phase = "stopping";
      await writeRecord(context, record).catch(() => {});
      for (const child of [...children].reverse()) await signalAndWait(child.entry, runner, context.stopTimeoutMs);
      for (const child of children) {
        await Promise.all(child.logs.map((log) => log.close().catch(() => {})));
      }
      const current = await readRecord(context.serviceRecordPath).catch(() => null);
      if (current?.marker === context.marker) await rm(context.serviceRecordPath, { force: true });
    };
    return { status: { status: "running", healthy: true, phase: "ready", pid: supervisor.pid, serverId: hubStatus.serverId, baseUrl: context.baseUrl }, shutdown, record, children };
  } catch (error) {
    for (const child of [...children].reverse()) {
      try {
        await signalAndWait(child.entry, runner, context.stopTimeoutMs);
      } catch {}
      await Promise.all(child.logs.map((log) => log.close().catch(() => {})));
    }
    await rm(context.serviceRecordPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function verifyRecord(context, record, runner = {}) {
  const inspect = runner.inspectProcess ?? inspectProcess;
  const platform = runner.platform ?? process.platform;
  const entries = [record.supervisor, record.children.agentWechat, record.children.bridge].filter(Boolean);
  const processes = new Map();
  for (const entry of entries) {
    const observed = await inspect(entry.pid, runner.platform ?? process.platform);
    if (observed && !processMatches(entry, observed, platform)) {
      throw new Error(`PID ${entry.pid} failed process identity validation; no process was signalled`);
    }
    processes.set(entry.pid, Boolean(observed));
  }
  return processes;
}

async function stateContext(options, runner) {
  const env = options.env ?? runner.env ?? process.env;
  const stateDir = await realpath(resolve(options.stateDir ?? env.WECHATAGENT_STATE_DIR ?? join(process.cwd(), "state"))).catch((error) => {
    if (error?.code === "ENOENT") return resolve(options.stateDir ?? env.WECHATAGENT_STATE_DIR ?? join(process.cwd(), "state"));
    throw error;
  });
  const dataDir = join(stateDir, "agent-wechat");
  try {
    const info = await lstat(dataDir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("The local agent-wechat state path is not a private directory");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { serviceRecordPath: join(dataDir, "service.json"), stateDir, stopTimeoutMs: options.stopTimeoutMs ?? stopTimeoutMs, env };
}

export async function startPlatformService(options = {}, runner = {}) {
  assertPlatform(runner.platform ?? process.platform);
  const env = options.env ?? runner.env ?? process.env;
  const context = await prepareContext(options, runner);
  context.env = env;
  await reconcileOtherSupervisors(context, serviceIdentity(context.config), runner);
  const previous = await readRecord(context.serviceRecordPath);
  if (previous) {
    const owners = await verifyRecord(context, previous, runner);
    if ([...owners.values()].some(Boolean)) {
      const previousScript = recordServiceScript(previous, runner.platform ?? process.platform);
      const currentScript = normalizeServicePath(context.serviceScriptPath, runner.platform ?? process.platform);
      const sameScript = !previousScript || previousScript === currentScript;
      if (previous.phase === "ready" && sameScript) {
        const status = await getPlatformServiceStatus({ stateDir: context.stateDir, config: context.config, configPath: context.configPath, env }, runner);
        if (status.healthy) return status;
        await stopServiceRecord(context, previous, runner);
      } else if (previous.phase === "ready" || !sameScript) {
        await stopServiceRecord(context, previous, runner);
      } else {
        throw new Error("An agent-wechat supervisor is already starting or stopping");
      }
    } else await rm(context.serviceRecordPath, { force: true });
  }
  if (runner.inlineSupervisor) {
    const handle = await startSupervisor(context, runner);
    return handle.status;
  }
  if (!context.configPath) throw new Error("Detached service startup requires configPath");
  const marker = context.marker;
  const args = [
    scriptPath,
    "--supervise",
    "--config",
    context.configPath,
    "--state-dir",
    context.stateDir,
    "--cli-root",
    context.cliRoot,
    "--bridge-script",
    context.bridgeScript,
    "--bridge-config",
    context.bridgeConfigPath,
    "--marker",
    marker,
  ];
  const supervisorExecutable = await realpath(process.execPath);
  const startupFailurePath = join(context.logsDir, "agent-wechat-supervisor-startup.log");
  await rm(startupFailurePath, { force: true });
  const child = (runner.spawn ?? nodeSpawn)(supervisorExecutable, args, {
    argv0: argvMarker(marker),
    detached: true,
    env: cleanServiceEnvironment(env, marker),
    shell: false,
    stdio: "ignore",
  });
  child.once?.("error", () => {});
  const observed = await (runner.inspectProcess ?? inspectProcess)(child.pid, runner.platform ?? process.platform);
  const supervisorEntry = { pid: child.pid, executable: supervisorExecutable, marker, startedAt: new Date().toISOString(), ...(observed?.argv ? { argv: observed.argv } : { commandLine: observed?.commandLine }) };
  if (!processMatches(supervisorEntry, observed, runner.platform ?? process.platform)) {
    try { child.kill("SIGTERM"); } catch {}
    throw new Error("Could not verify the detached platform-service supervisor");
  }
  child.unref?.();
  const wait = runner.sleep ?? ((milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)));
  const deadline = Date.now() + context.startupTimeoutMs;
  try {
    while (Date.now() < deadline) {
      const record = await readRecord(context.serviceRecordPath);
      if (record) {
        if (record.phase === "failed") throw new Error(record.error ?? "The platform-service supervisor failed during startup");
        const owners = await verifyRecord(context, record, runner);
        if (!owners.get(record.supervisor.pid)) throw new Error("The platform-service supervisor exited before reporting ready");
        if (record.phase === "ready") {
          const status = await getPlatformServiceStatus({ stateDir: context.stateDir, config: context.config, configPath: context.configPath, env }, runner);
          if (status.healthy) return status;
        }
      } else if (child.exitCode !== null || child.signalCode) {
        const detail = await readFile(startupFailurePath, "utf8").catch(() => "");
        throw new Error(detail.trim() || "The platform-service supervisor exited before reporting ready");
      }
      await wait(100);
    }
    throw new Error("The platform-service supervisor did not report healthy startup in time");
  } catch (error) {
    try { await signalAndWait(supervisorEntry, runner, context.stopTimeoutMs); } catch {}
    throw error;
  }
}

export async function getPlatformServiceStatus(options = {}, runner = {}) {
  assertPlatform(runner.platform ?? process.platform);
  const context = await stateContext(options, runner);
  const record = await readRecord(context.serviceRecordPath);
  if (!record) return { status: "stopped", healthy: false };
  const owners = await verifyRecord(context, record, runner);
  if ([...owners.values()].every((running) => !running)) return { status: "stopped", healthy: false, staleRecord: true };
  if (record.phase !== "ready") return { status: record.phase, healthy: false, pid: record.supervisor.pid };
  const loaded = await loadConfig(options, options.env ?? runner.env ?? process.env);
  const config = loaded.config;
  if (config?.runtime?.sender !== "agent-wechat") throw new Error("config.runtime.sender must be 'agent-wechat'");
  const agentWechat = config.runtime.agentWechat ?? config.agentWechat ?? {};
  const accountId = String(agentWechat.accountId ?? '');
  const dataDir = join(context.stateDir, "agent-wechat");
  const tokenPath = join(dataDir, "token");
  const token = await readLocalTokenFile(tokenPath, await realpath(dataDir));
  const localDaemon = agentWechat.localDaemon !== false;
  const baseUrl = localDaemon ? `http://127.0.0.1:${parsePort(agentWechat)}` : endpoint(agentWechat.baseUrl ?? agentWechat.endpoint, "runtime.agentWechat.baseUrl");
  const probe = runner.probeHub ?? (({ baseUrl, token, timeoutMs }) => probeHub(baseUrl, token, timeoutMs));
  try {
    const hubStatus = await probe({ baseUrl, token, timeoutMs: options.healthTimeoutMs ?? 750, localDaemon, pid: record.children.agentWechat?.pid ?? null, dataDir: join(dataDir, "hub") });
    const supervisorAlive = owners.get(record.supervisor.pid);
    const wxAlive = !localDaemon || owners.get(record.children.agentWechat.pid);
    const bridgeAlive = !record.children.bridge || Boolean(owners.get(record.children.bridge.pid));
    const healthy =
      hubStatus?.version?.backend === "native" &&
      typeof hubStatus.serverId === "string" &&
      hubStatus.serverId === record.serverId &&
      record.accountId === accountId &&
      supervisorAlive &&
      wxAlive &&
      bridgeAlive;
    if (localDaemon && healthy && (hubStatus.pid !== record.children.agentWechat.pid
      || normalizeServicePath(hubStatus.dataDir, runner.platform ?? process.platform)
        !== normalizeServicePath(join(dataDir, "hub"), runner.platform ?? process.platform))) {
      throw new Error("The local listener no longer matches the recorded wx owner");
    }
    return { status: healthy ? "running" : "degraded", healthy, phase: record.phase, pid: record.supervisor.pid, serverId: hubStatus?.serverId ?? record.serverId, baseUrl };
  } catch {
    return { status: "degraded", healthy: false, phase: record.phase, pid: record.supervisor.pid, serverId: record.serverId, baseUrl };
  }
}

export async function stopPlatformService(options = {}, runner = {}) {
  assertPlatform(runner.platform ?? process.platform);
  const context = await stateContext(options, runner);
  const record = await readRecord(context.serviceRecordPath);
  let identity = null;
  const env = options.env ?? runner.env ?? process.env;
  if (options.config || options.configPath || env.WECHATAGENT_CONFIG_PATH || env.WECHATAGENT_CONFIG) {
    try { identity = serviceIdentity((await loadConfig(options, env)).config); } catch { /* A verified service record still permits stopping its owner. */ }
  }
  if (record) {
    identity ??= { accountId: record.accountId, baseUrl: record.baseUrl, localDaemon: record.localDaemon };
    await stopServiceRecord(context, record, runner);
  }
  const reconciled = await reconcileOtherSupervisors(context, identity, runner);
  return { status: "stopped", stopped: Boolean(record) || reconciled > 0 };
}

export async function restartPlatformService(options = {}, runner = {}) {
  const stopped = await stopPlatformService({
    stateDir: options.stateDir,
    config: options.config,
    configPath: options.configPath,
    env: options.env,
    stopTimeoutMs: options.stopTimeoutMs,
  }, runner);
  const started = await startPlatformService(options, runner);
  return { ...started, restarted: stopped.stopped || started.status === "running" };
}

async function supervisorMain(options) {
  const runner = {};
  try {
    const context = await prepareContext(options, runner);
    context.env = process.env;
    const handle = await startSupervisor(context, runner);
    const stopSignal = new Promise((resolveSignal) => {
      const receive = (signal) => resolveSignal(signal);
      process.once("SIGTERM", receive);
      process.once("SIGINT", receive);
      process.once("SIGHUP", receive);
    });
    const exits = handle.children.map(({ child }) => childErrorPromise(child));
    await Promise.race([stopSignal, ...exits]);
    await handle.shutdown();
  } catch (error) {
    const logsDir = join(resolve(options.stateDir ?? join(process.cwd(), "state")), "logs");
    let message = String(error?.message ?? "platform-service supervisor failed").replace(/[\r\n]+/g, " ").slice(0, 2000);
    for (const name of ["agent-wechat.stderr.log", "agent-wechat.stdout.log"]) {
      const tail = await readFile(join(logsDir, name), "utf8").catch(() => "");
      if (tail.trim()) message += "\n" + name + ":\n" + tail.slice(-3000);
    }
    message = message.slice(0, 8000);
    try { await mkdir(logsDir, { recursive: true }); await writeFile(join(logsDir, "agent-wechat-supervisor-startup.log"), message + "\n", { mode: 0o600 }); } catch {}
    throw error;
  }
}

function parseArguments(argv) {
  const result = { positional: [], env: process.env };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (!value.startsWith("--")) {
      result.positional.push(value);
      continue;
    }
    const name = value.slice(2);
    if (name === "supervise") {
      result.supervise = true;
      continue;
    }
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) throw new Error(`Missing value for --${name}`);
    result[name] = next;
    index++;
  }
  return result;
}

function printUsage() {
  process.stdout.write("Usage: node scripts/platform-service.mjs <start|stop|restart|status> [--config PATH] [--state-dir PATH] [--cli-root PATH] [--bridge-script PATH] [--bridge-config PATH]\n");
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArguments(argv);
  if (args.supervise === true) {
    await supervisorMain({
      configPath: args.config,
      stateDir: args["state-dir"],
      cliRoot: args["cli-root"],
      bridgeScriptPath: args["bridge-script"],
      bridgeConfigPath: args["bridge-config"],
      marker: args.marker,
    });
    return;
  }
  const [command] = args.positional;
  if (!["start", "stop", "restart", "status"].includes(command)) {
    printUsage();
    process.exitCode = command ? 2 : 0;
    return;
  }
  const options = {
    configPath: args.config,
    stateDir: args["state-dir"],
    cliRoot: args["cli-root"],
    bridgeScriptPath: args["bridge-script"],
    bridgeConfigPath: args["bridge-config"],
  };
  if (command === "start" || command === "restart") {
    const projectRoot = dirname(resolve(options.stateDir ?? process.cwd() + "/state"));
    const project = await import(pathToFileURL(join(dirname(scriptPath), "project-config.mjs")).href);
    project.prepare(projectRoot);
  }
  const result = command === "start"
    ? await startPlatformService(options)
    : command === "restart"
      ? await restartPlatformService(options)
    : command === "stop"
      ? await stopPlatformService(options)
      : await getPlatformServiceStatus(options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath === scriptPath) {
  main().catch((error) => {
    process.stderr.write(`${error.message ?? "platform-service failed"}\n`);
    process.exitCode = 1;
  });
}
