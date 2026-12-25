import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function dshEnvironment(env = process.env) {
  const result = { ...env };
  // The console launches Node scripts through Electron's embedded Node runtime
  // on packaged macOS/Linux builds. That flag must not leak into the separate
  // DSH Electron application or it starts in Node mode instead of opening UI.
  delete result.ELECTRON_RUN_AS_NODE;
  const httpProxy = [result.HTTP_PROXY, result.http_proxy]
    .find(value => typeof value === 'string' && /^https?:\/\//i.test(value)) || '';
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() !== 'all_proxy') continue;
    const value = String(result[key] ?? '');
    if (!/^socks(?:4|5|5h)?:/i.test(value)) continue;
    if (httpProxy) result[key] = httpProxy;
    else delete result[key];
  }
  return result;
}

export function dshDotEnvEnvironment(env = process.env, fsImpl = fs) {
  const home = typeof env.HOME === 'string' && env.HOME ? env.HOME : '';
  if (!home) return { ...env };
  const file = path.join(home, '.dsh', '.env');
  let text;
  try { text = fsImpl.readFileSync(file, 'utf8'); } catch { return { ...env }; }
  const result = { ...env };
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}

function configuredPath(config) {
  const value = config?.runtime?.dshDesktop;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function macBundlePath(config) {
  const configured = configuredPath(config);
  if (configured) return configured.toLowerCase().endsWith('.app') ? configured : '';
  return '/Applications/DeepSeek Harness.app';
}

function zshRcSource(fileName) {
  if (fileName === '.zshenv') {
    return [
      'if [[ -n "${WECHATAGENT_DSH_ORIGINAL_ZDOTDIR:-}" ]]; then',
      '  export ZDOTDIR="$WECHATAGENT_DSH_ORIGINAL_ZDOTDIR"',
      '  local_rc="$ZDOTDIR/.zshenv"',
      '  if [[ -r "$local_rc" ]]; then source "$local_rc"; fi',
      '  export WECHATAGENT_DSH_USER_ZDOTDIR="${ZDOTDIR:-$WECHATAGENT_DSH_ORIGINAL_ZDOTDIR}"',
      'fi',
      'export ZDOTDIR="$WECHATAGENT_DSH_LAUNCH_ZDOTDIR"',
    ].join('\n');
  }
  return [
    'export ZDOTDIR="${WECHATAGENT_DSH_USER_ZDOTDIR:-$WECHATAGENT_DSH_ORIGINAL_ZDOTDIR}"',
    'local_rc="$ZDOTDIR/' + fileName + '"',
    'if [[ -r "$local_rc" ]]; then source "$local_rc"; fi',
    'export WECHATAGENT_DSH_USER_ZDOTDIR="${ZDOTDIR:-$WECHATAGENT_DSH_USER_ZDOTDIR}"',
    'export ZDOTDIR="$WECHATAGENT_DSH_LAUNCH_ZDOTDIR"',
  ].join('\n');
}

function zshProxySanitizer() {
  return [
    'case "${ALL_PROXY:l}" in',
    '  socks:*|socks4:*|socks5:*|socks5h:*)',
    '    case "${HTTP_PROXY:l}" in',
    '      http://*|https://*) export ALL_PROXY="$HTTP_PROXY" ;;',
    '      *) case "${http_proxy:l}" in',
    '           http://*|https://*) export ALL_PROXY="$http_proxy" ;;',
    '           *) unset ALL_PROXY ;;',
    '         esac ;;',
    '    esac ;;',
    'esac',
    'case "${all_proxy:l}" in',
    '  socks:*|socks4:*|socks5:*|socks5h:*)',
    '    case "${http_proxy:l}" in',
    '      http://*|https://*) export all_proxy="$http_proxy" ;;',
    '      *) case "${HTTP_PROXY:l}" in',
    '           http://*|https://*) export all_proxy="$HTTP_PROXY" ;;',
    '           *) unset all_proxy ;;',
    '         esac ;;',
    '    esac ;;',
    'esac',
    'export ZDOTDIR="${WECHATAGENT_DSH_USER_ZDOTDIR:-$WECHATAGENT_DSH_ORIGINAL_ZDOTDIR}"',
  ].join('\n');
}

/** Preserve the user's zsh startup settings, then normalize proxy values after .zlogin. */
export function prepareMacZshLoginEnvironment(env, directory, { fsImpl = fs } = {}) {
  if (path.basename(String(env.SHELL || '/bin/zsh')) !== 'zsh') return { ...env };
  if (typeof env.HOME !== 'string' || !env.HOME) throw new Error('DSH_LOGIN_SHELL_HOME_MISSING');
  const launchDirectory = path.resolve(directory);
  const originalDirectory = path.resolve(env.ZDOTDIR || env.HOME);
  fsImpl.mkdirSync(launchDirectory, { recursive: true, mode: 0o700 });
  const directoryInfo = fsImpl.lstatSync(launchDirectory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('DSH_LOGIN_SHELL_DIRECTORY_INVALID');
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && directoryInfo.uid !== currentUid) throw new Error('DSH_LOGIN_SHELL_DIRECTORY_OWNER_INVALID');
  if ((directoryInfo.mode & 0o077) !== 0) fsImpl.chmodSync(launchDirectory, 0o700);
  const files = {
    '.zshenv': zshRcSource('.zshenv'),
    '.zprofile': zshRcSource('.zprofile'),
    '.zshrc': zshRcSource('.zshrc'),
    '.zlogin': zshRcSource('.zlogin') + '\n' + zshProxySanitizer(),
  };
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(launchDirectory, name);
    try {
      const existing = fsImpl.lstatSync(file);
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('DSH_LOGIN_SHELL_FILE_INVALID: ' + name);
      if (currentUid !== undefined && existing.uid !== currentUid) throw new Error('DSH_LOGIN_SHELL_FILE_OWNER_INVALID: ' + name);
      if ((existing.mode & 0o077) !== 0) fsImpl.chmodSync(file, 0o600);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const temporary = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fsImpl.writeFileSync(temporary, contents + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fsImpl.renameSync(temporary, file);
    } finally {
      try { fsImpl.unlinkSync(temporary); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
  }
  return {
    ...env,
    ZDOTDIR: launchDirectory,
    WECHATAGENT_DSH_ORIGINAL_ZDOTDIR: originalDirectory,
    WECHATAGENT_DSH_LAUNCH_ZDOTDIR: launchDirectory,
  };
}

function plistExecutable(contents) {
  const text = Buffer.isBuffer(contents) ? contents.toString('utf8') : String(contents ?? '');
  const match = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([\s\S]*?)<\/string>/i.exec(text);
  if (!match) return '';
  return match[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

export function macBundleExecutable(bundlePath, { fsImpl = fs, execFileSyncImpl = execFileSync } = {}) {
  const infoPath = path.join(bundlePath, 'Contents', 'Info.plist');
  let contents;
  try {
    contents = fsImpl.readFileSync(infoPath);
  } catch (error) {
    throw new Error('DSH_NOT_CONFIGURED: cannot read macOS DSH Info.plist at "' + infoPath + '": ' + (error?.message ?? error), { cause: error });
  }

  let executableName = plistExecutable(contents);
  if (!executableName && Buffer.isBuffer(contents) && contents.subarray(0, 8).toString('ascii') === 'bplist00') {
    try {
      executableName = String(execFileSyncImpl('/usr/bin/plutil', [
        '-extract', 'CFBundleExecutable', 'raw', '-o', '-', infoPath,
      ], { encoding: 'utf8' })).trim();
    } catch (error) {
      throw new Error('DSH_NOT_CONFIGURED: cannot extract CFBundleExecutable from "' + infoPath + '": ' + (error?.message ?? error), { cause: error });
    }
  }
  if (!executableName || executableName.includes('/') || executableName.includes('\\')) {
    throw new Error('DSH_NOT_CONFIGURED: macOS DSH Info.plist does not define a valid CFBundleExecutable at "' + infoPath + '"');
  }
  return path.join(bundlePath, 'Contents', 'MacOS', executableName);
}

export function dshExecutable(config, {
  platform = process.platform,
  home = process.env.HOME ?? '',
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  const configured = configuredPath(config);
  if (configured) {
    if (platform === 'darwin' && configured.toLowerCase().endsWith('.app')) {
      return macBundleExecutable(configured, { fsImpl, execFileSyncImpl });
    }
    return configured;
  }
  if (platform === 'darwin') return macBundleExecutable('/Applications/DeepSeek Harness.app', { fsImpl, execFileSyncImpl });
  if (platform === 'linux') {
    for (const candidate of [
      path.join(home, '.local', 'bin', 'dsh'),
      path.join(home, '.local', 'bin', 'deepseek-harness'),
      'dsh',
      'deepseek-harness',
    ]) {
      if (!path.isAbsolute(candidate) || fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error('DSH_NOT_CONFIGURED: select the installed DSH executable before opening it');
}

function launcherError(executable, error) {
  const detail = error?.code && error?.message ? error.code + ': ' + error.message : String(error?.message ?? error);
  return new Error('DSH_LAUNCH_FAILED: cannot start DSH "' + executable + '": ' + detail, { cause: error });
}

export async function launchDsh({
  config,
  platform = process.platform,
  env = process.env,
  spawnImpl = spawn,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  const executable = dshExecutable(config, { platform, home: env.HOME, fsImpl, execFileSyncImpl });
  if (platform === 'win32') throw new Error('Use launch-dsh.ps1 on Windows');
  const bundlePath = platform === 'darwin' ? macBundlePath(config) : '';
  const sanitizedEnvironment = dshEnvironment(dshDotEnvEnvironment(env, fsImpl));
  const childEnvironment = platform === 'darwin'
    ? prepareMacZshLoginEnvironment(sanitizedEnvironment, path.join(root, 'state', 'dsh-launch', 'zsh-login'), { fsImpl })
    : sanitizedEnvironment;
  let child;
  try {
    // Start the actual executable with the sanitized environment first. A
    // subsequent Launch Services request activates the already-running app
    // (Electron's single-instance lock routes it to this process) and makes
    // the GUI window and Host visible/ready without replacing its environment.
    child = spawnImpl(executable, [], {
      cwd: path.dirname(executable),
      detached: true,
      stdio: 'ignore',
      env: childEnvironment,
    });
  } catch (error) {
    throw launcherError(executable, error);
  }

  const requested = {
    ok: true,
    status: 'launch-requested',
    verified: false,
    executable,
    pid: Number.isInteger(child?.pid) ? child.pid : null,
  };
  if (!child || typeof child.once !== 'function') {
    child?.unref?.();
    return requested;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const removeListeners = () => {
      child.removeListener?.('spawn', onSpawn);
      child.removeListener?.('error', onError);
    };
    const onError = error => {
      if (settled) return;
      settled = true;
      removeListeners();
      reject(launcherError(executable, error));
    };
    const onSpawn = async () => {
      if (settled) return;
      settled = true;
      removeListeners();
      // Keep an error listener on the detached child so a later OS error does
      // not become an unhandled event after the launcher result was returned.
      child.once('error', () => {});
      child.unref?.();
      if (!bundlePath) {
        resolve({ ...requested, status: 'spawned', verified: false, pid: Number.isInteger(child.pid) ? child.pid : requested.pid });
        return;
      }
      let activationError;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) await new Promise(done => setTimeout(done, 150 * (2 ** (attempt - 1))));
        try {
          execFileSyncImpl('/usr/bin/open', ['-a', bundlePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
          resolve({ ...requested, status: 'activation-requested', verified: false, pid: Number.isInteger(child.pid) ? child.pid : requested.pid });
          return;
        } catch (error) {
          activationError = error;
        }
      }
      const detail = [
        activationError?.code,
        activationError?.stderr?.toString?.().trim(),
        activationError?.stdout?.toString?.().trim(),
        activationError?.message,
      ].filter(Boolean).join(': ');
      resolve({ ...requested, status: 'spawned', verified: false, pid: Number.isInteger(child.pid) ? child.pid : requested.pid, activationError: detail || 'Launch Services activation failed after 4 attempts' });
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = path.join(root, 'config', 'wechatagent.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^﻿/, ''));
  const result = await launchDsh({ config });
  console.log('DSH launch requested: ' + JSON.stringify(result));
}
