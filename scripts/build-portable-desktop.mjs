import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { projectRoot } from './project-config.mjs';

const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder');

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function safeProjectCopy(root, destination) {
  const excluded = new Set(['.git', 'node_modules', 'release', 'state', 'work']);
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  const copyDirectory = (source, target, prefix = '') => {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink() || relative.split('/').some(part => excluded.has(part))
        || entry.name === '.env' || entry.name === 'wechatagent.json') continue;
      const input = path.join(source, entry.name);
      const output = path.join(target, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(output, { recursive: true });
        copyDirectory(input, output, relative);
      } else if (entry.isFile()) {
        fs.copyFileSync(input, output);
      }
    }
  };
  copyDirectory(root, destination);
}

function dependencyDirectory(root, name) {
  const entry = require.resolve(name, { paths: [root] });
  for (let directory = path.dirname(entry); directory !== path.dirname(directory); directory = path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    try {
      if (JSON.parse(fs.readFileSync(manifest, 'utf8')).name === name) return directory;
    } catch {}
  }
  throw new Error('Could not locate runtime dependency: ' + name);
}

function copyRuntimeDependencies(root, destination, initialNames) {
  const copied = new Set();
  const copy = name => {
    if (copied.has(name)) return;
    copied.add(name);
    const source = dependencyDirectory(root, name);
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const target = path.join(destination, 'node_modules', ...name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(source, target, {
      recursive: true,
      dereference: false,
      filter: entry => {
        const relative = path.relative(source, entry);
        const parts = relative.split(path.sep);
        if (parts.some(part => ['.git', 'src', 'test', 'tests', '__tests__', '__fixtures__'].includes(part))) return false;
        if (/\.(?:d\.ts|map|ts)$/.test(entry)) return false;
        if (/^(?:README|CHANGELOG|HISTORY|CONTRIBUTING)/i.test(path.basename(entry)) && entry !== source) return false;
        return true;
      },
    });
    for (const dependency of Object.keys(manifest.dependencies ?? {})) copy(dependency);
  };
  for (const name of initialNames) copy(name);
}

function projectFiles(root) {
  const files = [];
  const visit = (directory, prefix = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(path.join(directory, entry.name), relative);
      else if (entry.isFile() && relative !== 'deployment.json') files.push(relative);
    }
  };
  visit(root);
  return files;
}

async function macIcon(source, output, sharp) {
  const iconset = output.replace(/\.icns$/, '.iconset');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  const images = [
    ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
  ];
  for (const [name, size] of images) {
    await sharp(source).resize(size, size, { fit: 'contain' }).ensureAlpha().png().toFile(path.join(iconset, name));
  }
  const iconutil = spawnSync('iconutil', ['-c', 'icns', iconset, '-o', output], { encoding: 'utf8' });
  if (iconutil.error || iconutil.status !== 0) throw new Error(`macOS icon compilation failed: ${iconutil.stderr || iconutil.error?.message || iconutil.status}`);
  return output;
}

export async function buildPortableDesktop(root) {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw new Error('Portable desktop builds require Windows, macOS or Linux.');
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = packageJson.releaseVersion ?? packageJson.version;
  const appDirectory = path.join(root, 'release', 'portable-app');
  const projectDirectory = path.join(root, 'release', 'portable-project');
  const cliPackageDirectory = path.join(root, 'node_modules/@agent-wechat/cli');
  if (!fs.existsSync(path.join(cliPackageDirectory, 'scripts/native-runtime.mjs'))) throw new Error('Install the official @agent-wechat/cli package before packaging.');
  const nativeRuntime = await import(pathToFileURL(path.join(cliPackageDirectory, 'scripts/native-runtime.mjs')).href);
  try { await nativeRuntime.resolveNative({ root: cliPackageDirectory }); }
  catch { await nativeRuntime.installNative({ root: cliPackageDirectory }); }
  const appResources = appDirectory;
  fs.rmSync(appDirectory, { recursive: true, force: true });
  fs.mkdirSync(appResources, { recursive: true });
  safeProjectCopy(root, projectDirectory);
  copyRuntimeDependencies(root, projectDirectory, ['htmlparser2']);

  const desktopSource = path.join(root, 'apps/console-desktop');
  for (const name of ['main.cjs', 'preload.cjs', 'shutdown.cjs', 'storage-location.cjs', 'desktop-policy.cjs', 'deployment.cjs', 'appearance.cjs', 'loading-preload.cjs', 'loading.html', 'loading.css', 'loading.js']) {
    fs.copyFileSync(path.join(desktopSource, name), path.join(appResources, name));
  }
  const iconSource = path.join(root, 'public/console/app-icon.png');
  const { buildIcons } = await import('./build-icons.mjs');
  await buildIcons(root, appResources, require('sharp'));
  if (process.platform === 'darwin') await macIcon(iconSource, path.join(appResources, 'icon.icns'), require('sharp'));
  fs.writeFileSync(path.join(appResources, 'package.json'), JSON.stringify({
    name: 'wechatagent-desktop',
    productName: 'WeChatAgent',
    version: packageJson.version,
    releaseVersion: version,
    description: 'WeChatAgent desktop console',
    main: 'main.cjs',
    license: 'SEE LICENSES.md',
  }, null, 2));

  const files = projectFiles(projectDirectory);
  const sourceHashes = Object.fromEntries(files.map(file => [file, sha256(fs.readFileSync(path.join(projectDirectory, file)))]));
  const buildId = sha256(Buffer.from(JSON.stringify(sourceHashes))).slice(0, 16);
  fs.writeFileSync(path.join(projectDirectory, 'deployment.json'), JSON.stringify({
    version, buildId, files, sourceHashes, portable: true, runtimeRevision: 'host-node', dshBundled: false,
    platforms: [process.platform], privateAccountDataIncluded: false,
  }, null, 2));

  const arch = process.arch === 'arm64' ? Arch.arm64 : Arch.x64;
  const platform = process.platform === 'darwin' ? Platform.MAC : process.platform === 'linux' ? Platform.LINUX : Platform.WINDOWS;
  const target = process.platform === 'darwin' ? 'zip' : process.platform === 'linux' ? 'AppImage' : 'zip';
  await build({
    targets: platform.createTarget(target, arch),
    config: {
      appId: 'local.wechatagent.desktop',
      productName: 'WeChatAgent',
      artifactName: 'WeChatAgent-' + version + '-' + process.arch + '.${ext}',
      directories: { app: appDirectory, output: path.join(root, 'release', 'portable') },
      electronDist: path.join(root, 'node_modules/electron/dist'),
      electronVersion: JSON.parse(fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8')).version,
      asar: true,
      npmRebuild: false,
      buildDependenciesFromSource: false,
      files: ['**/*'],
      extraResources: [
        { from: projectDirectory, to: 'project', filter: ['**/*'] },
        { from: cliPackageDirectory, to: 'agent-wechat-cli', filter: ['**/*', '!node_modules/**'] },
      ],
      afterPack: async context => {
        const appBundle = process.platform === 'darwin'
          ? fs.readdirSync(context.appOutDir).map(name => path.join(context.appOutDir, name)).find(candidate => candidate.endsWith('.app'))
          : null;
        const resourcesDirectory = process.platform === 'darwin'
          ? appBundle ? path.join(appBundle, 'Contents', 'Resources') : path.basename(context.appOutDir) === 'Contents' ? path.join(context.appOutDir, 'Resources') : path.join(context.appOutDir, 'Contents', 'Resources')
          : path.join(context.appOutDir, 'resources');
        const resourceProject = path.join(resourcesDirectory, 'project');
        const sourceModules = path.join(projectDirectory, 'node_modules');
        const targetModules = path.join(resourceProject, 'node_modules');
        if (fs.existsSync(sourceModules) && !fs.existsSync(targetModules)) {
          fs.mkdirSync(resourceProject, { recursive: true });
          fs.cpSync(sourceModules, targetModules, { recursive: true, dereference: false });
        }
        if (process.platform === 'darwin') {
          const chmodTarget = appBundle ?? (path.basename(context.appOutDir) === 'Contents' ? path.dirname(context.appOutDir) : context.appOutDir);
          const permissions = spawnSync('/bin/chmod', ['-R', 'u+w', chmodTarget], { encoding: 'utf8' });
          if (permissions.error || permissions.status !== 0) throw new Error('Could not prepare the app bundle for metadata cleanup: ' + (permissions.stderr || permissions.error?.message || permissions.status));
          const result = spawnSync('xattr', ['-cr', chmodTarget], { encoding: 'utf8' });
          if (result.error || result.status !== 0) throw new Error('Could not clear macOS resource metadata before signing: ' + (result.stderr || result.error?.message || result.status));
        }
      },
      ...(process.platform === 'win32' ? { extraFiles: [{ from: process.execPath, to: 'runtime/node.exe' }] } : {}),
      ...(process.platform === 'darwin' ? { mac: { identity: null, hardenedRuntime: false, gatekeeperAssess: false, category: 'public.app-category.utilities', icon: path.join(appResources, 'icon.icns'), target: ['zip'] } }
        : process.platform === 'linux' ? { linux: { category: 'Utility', executableName: 'wechatagent', icon: path.join(appResources, 'icon.png'), target: ['AppImage'] } }
          : { win: { target: ['zip'], signAndEditExecutable: false, icon: path.join(appResources, 'icon.ico') } }),
      compression: 'normal',
      publish: null,
    },
  });
  console.log(`Portable desktop built in release/portable for ${process.platform}-${process.arch}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildPortableDesktop(projectRoot);
}
