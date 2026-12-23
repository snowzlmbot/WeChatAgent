import fs from 'node:fs';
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
  const httpProxy = result.HTTP_PROXY || result.http_proxy || '';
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
  const command = bundlePath ? '/usr/bin/open' : executable;
  const args = bundlePath ? ['-a', bundlePath] : [];
  let child;
  try {
    child = spawnImpl(command, args, {
      cwd: bundlePath ? path.dirname(bundlePath) : path.dirname(executable),
      detached: !bundlePath,
      stdio: 'ignore',
      env: dshEnvironment(dshDotEnvEnvironment(env)),
    });
  } catch (error) {
    throw launcherError(executable, error);
  }

  const requested = {
    ok: true,
    status: 'launch-requested',
    verified: false,
    executable,
    pid: bundlePath ? null : Number.isInteger(child?.pid) ? child.pid : null,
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
      child.removeListener?.('close', onClose);
    };
    const onError = error => {
      if (settled) return;
      settled = true;
      removeListeners();
      reject(launcherError(executable, error));
    };
    const onClose = (code, signal) => {
      if (!bundlePath || settled) return;
      settled = true;
      removeListeners();
      if (code === 0) {
        resolve({ ...requested, status: 'opened', verified: true });
        return;
      }
      const error = new Error('Launch Services exited with ' + (signal ? 'signal ' + signal : 'code ' + code));
      error.code = 'OPEN_FAILED';
      reject(launcherError(executable, error));
    };
    const onSpawn = () => {
      if (settled) return;
      if (bundlePath) return;
      settled = true;
      removeListeners();
      // Keep an error listener on the detached child so a later OS error does
      // not become an unhandled event after the launcher result was returned.
      child.once('error', () => {});
      child.unref?.();
      resolve({ ...requested, status: 'spawned', verified: true, pid: Number.isInteger(child.pid) ? child.pid : requested.pid });
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
    child.once('close', onClose);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = path.join(root, 'config', 'wechatagent.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^﻿/, ''));
  const result = await launchDsh({ config });
  console.log('DSH launch requested: ' + JSON.stringify(result));
}
