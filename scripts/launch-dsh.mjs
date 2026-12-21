import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function dshEnvironment(env = process.env) {
  const result = { ...env };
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

function configuredPath(config) {
  const value = config?.runtime?.dshDesktop;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

export function dshExecutable(config, { platform = process.platform, home = process.env.HOME ?? '' } = {}) {
  const configured = configuredPath(config);
  if (configured) {
    if (platform === 'darwin' && configured.endsWith('.app')) {
      const name = path.basename(configured, '.app');
      return path.join(configured, 'Contents', 'MacOS', name);
    }
    return configured;
  }
  if (platform === 'darwin') return '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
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

export function launchDsh({ config, platform = process.platform, env = process.env, spawnImpl = spawn } = {}) {
  const executable = dshExecutable(config, { platform, home: env.HOME });
  if (platform === 'win32') throw new Error('Use launch-dsh.ps1 on Windows');
  const launchFile = platform === 'darwin' ? '/usr/bin/open' : executable;
  const launchArgs = platform === 'darwin'
    ? ['-a', path.dirname(path.dirname(path.dirname(executable)))]
    : [];
  const child = spawnImpl(launchFile, launchArgs, {
    cwd: path.dirname(executable),
    detached: true,
    stdio: 'ignore',
    env: dshEnvironment(env),
  });
  child.unref();
  return platform === 'darwin' ? launchArgs[1] : executable;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = path.join(root, 'config', 'wechatagent.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^﻿/, ''));
  console.log('DSH launch requested: ' + launchDsh({ config }));
}
