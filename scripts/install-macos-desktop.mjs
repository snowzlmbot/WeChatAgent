import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(process.argv[2] ?? path.join(root, 'release/portable/mac-arm64/WeChatAgent.app'));
const destination = '/Applications/WeChatAgent.app';
const alternateDestination = path.join(os.homedir(), 'Applications/WeChatAgent.app');
const temporary = '/Applications/.WeChatAgent.installing.app';
const previousStage = '/Applications/.WeChatAgent.previous';
const backupRoot = path.join(os.homedir(), 'Library/Application Support/WeChatAgent/install-backups');
const storageName = 'storage.ini';
const defaultDataHome = path.join(os.homedir(), 'Library/Application Support/WeChatAgent/data');

function run(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function bundleId(appPath) {
  return run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(appPath, 'Contents/Info.plist')]);
}

function bundleVersion(appPath) {
  return run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(appPath, 'Contents/Info.plist')]);
}

function readStorage(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const values = {};
  let inStorage = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inStorage = /^\[Storage\]$/i.test(line);
      continue;
    }
    if (!inStorage) continue;
    const match = /^(dataHome|migrationSource)=(.*)$/i.exec(line);
    if (match) values[match[1].toLowerCase()] = match[2].trim();
  }
  return values;
}

function assertAbsoluteSetting(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/.test(value)) {
    throw new Error(label + ' must be an absolute local path without line breaks');
  }
  return path.resolve(value);
}

function runningAt(appPath) {
  const executable = path.join(appPath, 'Contents/MacOS/WeChatAgent');
  const output = run('/bin/ps', ['-axo', 'pid=,command=']);
  return output.split(/\r?\n/).some(line => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[1]) !== process.pid
      && (match[2] === executable || match[2].startsWith(executable + ' '));
  });
}

if (process.platform !== 'darwin') throw new Error('This installer targets macOS; use the Windows/Linux package on those platforms.');
if (!fs.existsSync(path.join(source, 'Contents/Info.plist'))) throw new Error('WeChatAgent.app is missing Contents/Info.plist: ' + source);
if (bundleId(source) !== 'local.wechatagent.desktop') throw new Error('Unexpected WeChatAgent bundle identifier: ' + bundleId(source));
if (fs.existsSync(temporary) || fs.existsSync(previousStage)) throw new Error('An unfinished WeChatAgent installation already exists in /Applications.');
if (runningAt(destination)) throw new Error('Quit the running /Applications/WeChatAgent.app instance before installing the update.');
if (fs.existsSync(alternateDestination) && runningAt(alternateDestination)) throw new Error('Quit the running ~/Applications/WeChatAgent.app instance before consolidating installations.');

const priorStorage = readStorage(path.join(destination, 'Contents', storageName));
const dataHome = assertAbsoluteSetting(process.env.WECHATAGENT_DATA_HOME ?? priorStorage.datahome ?? defaultDataHome, 'WECHATAGENT_DATA_HOME');
const requestedMigrationSource = process.env.WECHATAGENT_MIGRATION_SOURCE ?? priorStorage.migrationsource ?? '';
const migrationSource = requestedMigrationSource ? assertAbsoluteSetting(requestedMigrationSource, 'WECHATAGENT_MIGRATION_SOURCE') : '';
const storageText = '[Storage]\ndataHome=' + dataHome + (migrationSource ? '\nmigrationSource=' + migrationSource : '') + '\n';
const previousBackup = path.join(backupRoot, 'WeChatAgent.previous-' + new Date().toISOString().replace(/[:.]/g, '-'));
let oldStaged = false;

try {
  fs.mkdirSync(backupRoot, { recursive: true });
  run('/usr/bin/ditto', ['--rsrc', '--extattr', source, temporary]);
  fs.writeFileSync(path.join(temporary, 'Contents', storageName), storageText, { mode: 0o600 });
  if (bundleId(temporary) !== 'local.wechatagent.desktop') throw new Error('Staged app bundle verification failed.');
  if (fs.existsSync(path.join(temporary, 'Contents/Resources/project/deployment.json'))) {
    JSON.parse(fs.readFileSync(path.join(temporary, 'Contents/Resources/project/deployment.json'), 'utf8'));
  }

  if (fs.existsSync(destination)) run('/usr/bin/ditto', ['--rsrc', '--extattr', destination, previousBackup]);
  if (fs.existsSync(destination)) {
    fs.renameSync(destination, previousStage);
    oldStaged = true;
  }
  try {
    fs.renameSync(temporary, destination);
  } catch (error) {
    if (oldStaged && !fs.existsSync(destination)) fs.renameSync(previousStage, destination);
    oldStaged = false;
    throw error;
  }

  if (bundleId(destination) !== 'local.wechatagent.desktop') throw new Error('Installed app bundle verification failed.');
  if (oldStaged) {
    fs.rmSync(previousStage, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    oldStaged = false;
  }

  const removedAlternate = [];
  if (fs.existsSync(alternateDestination)) {
    if (bundleId(alternateDestination) !== 'local.wechatagent.desktop') {
      throw new Error('A different bundle occupies ~/Applications/WeChatAgent.app; it was left untouched.');
    }
    const alternateBackup = previousBackup + '.alternate';
    run('/usr/bin/ditto', ['--rsrc', '--extattr', alternateDestination, alternateBackup]);
    fs.rmSync(alternateDestination, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    removedAlternate.push({ path: alternateDestination, backup: alternateBackup });
  }

  console.log(JSON.stringify({
    installed: destination,
    bundleId: bundleId(destination),
    version: bundleVersion(destination),
    dataHome,
    migrationSource: migrationSource || null,
    previousBackup: fs.existsSync(previousBackup) ? previousBackup : null,
    removedAlternate,
    storage: path.join(destination, 'Contents', storageName),
  }));
} catch (error) {
  if (fs.existsSync(temporary)) fs.rmSync(temporary, { recursive: true, force: true });
  if (oldStaged && !fs.existsSync(destination) && fs.existsSync(previousStage)) fs.renameSync(previousStage, destination);
  throw error;
}
