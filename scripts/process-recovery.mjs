import path from 'node:path';
import crypto from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import {runConsoleCommand,windowsPowerShellExecutable} from './console-process.mjs';

const execFile = promisify(nodeExecFile);
const failure = message => Object.assign(new Error(message), {status:409});
const processChanged = () => failure('进程或端口已变化，请重新检查后再确认。');
const commandHash = value => crypto.createHash('sha256').update(String(value ?? '')).digest('hex');

async function windowsHelper(root,mode,request) {
  let output='';
  const code=await runConsoleCommand({exe:windowsPowerShellExecutable(),args:['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(root,'scripts/process-recovery.ps1'),'-Mode',mode,'-RequestBase64',Buffer.from(JSON.stringify(request)).toString('base64')]},chunk=>{output=(output+chunk).slice(-1024*1024);},{cwd:root,timeoutMs:25000});
  let result;try{result=JSON.parse(output.trim());}catch{throw failure('无法检查进程，请查看系统权限后重新检查。');}
  if(code!==0||result.error)throw failure(result.stopped?.length?'部分进程已停止，请重新检查剩余进程。':result.error==='PROCESS_CHANGED'?'进程或端口已变化，请重新检查后再确认。':'进程操作未完成，请重新检查。系统进程或无权确认身份的进程不会被停止。');
  return result;
}

function parseLinuxStartTime(value) {
  const close = value.lastIndexOf(')');
  if (close < 0) return null;
  const fields = value.slice(close + 1).trim().split(/\s+/);
  // /proc/<pid>/stat field 22 (starttime); fields[0] is field 3 (state).
  return fields.length > 19 ? { start: fields[19], state: fields[0] } : null;
}

function parseLinuxListeners(value, ports) {
  const wanted = new Set(ports);
  const owners = new Map();
  for (const line of value.split(/\r?\n/).slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== '0A') continue;
    const localPort = Number.parseInt(fields[1].split(':').at(-1), 16);
    const inode = fields[9];
    if (!wanted.has(localPort) || !/^\d+$/.test(inode)) continue;
    owners.set(inode, localPort);
  }
  return owners;
}

async function execText(executable, args, execute = execFile) {
  try {
    const { stdout } = await execute(executable, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    return String(stdout ?? '');
  } catch (error) {
    // lsof/ps use exit code 1 for an empty match only when they emit no output.
    const stdout = String(error?.stdout ?? error?.output?.[1] ?? '');
    const stderr = String(error?.stderr ?? error?.output?.[2] ?? '');
    if (Number(error?.code) === 1 && stdout.length === 0 && stderr.length === 0) return stdout;
    throw error;
  }
}

async function inspectLinuxProcess(pid, { procRoot }) {
  const directory = path.join(procRoot, String(pid));
  try {
    const [exe, commandBytes, statText, owner] = await Promise.all([
      readlink(path.join(directory, 'exe')), readFile(path.join(directory, 'cmdline')),
      readFile(path.join(directory, 'stat'), 'utf8'), stat(directory),
    ]);
    const parsed = parseLinuxStartTime(statText);
    const argv = commandBytes.toString().split('\0').filter((part, index, values) => part || index < values.length - 1);
    if (!parsed || parsed.state === 'Z' || !exe || !argv.length) return null;
    const commandLine = argv.join(' ');
    return { pid, path: exe, name: path.basename(exe), start: parsed.start, commandLine, commandHash: commandHash(commandLine), uid: owner.uid };
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error?.code)) return null;
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { pid, path: '', name: 'PID ' + pid, start: '', commandLine: '', commandHash: '', uid: null, unverifiable: true };
    throw error;
  }
}

async function linuxPortOwners(ports, procRoot) {
  if (!ports.length) return new Map();
  const inodeToPort = new Map();
  for (const filename of ['net/tcp', 'net/tcp6']) {
    let contents;
    try { contents = await readFile(path.join(procRoot, filename), 'utf8'); }
    catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    for (const [inode, port] of parseLinuxListeners(contents, ports)) inodeToPort.set(inode, port);
  }
  const owners = new Map();
  if (!inodeToPort.size) return owners;
  const pids = await readdir(procRoot);
  for (const name of pids) {
    if (!/^\d+$/.test(name)) continue;
    const fdDirectory = path.join(procRoot, name, 'fd');
    let descriptors;
    try { descriptors = await readdir(fdDirectory); }
    catch (error) { if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error?.code)) continue; throw error; }
    const processPorts = new Set();
    for (const descriptor of descriptors) {
      let target;
      try { target = await readlink(path.join(fdDirectory, descriptor)); }
      catch (error) { if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error?.code)) continue; throw error; }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && inodeToPort.has(match[1])) processPorts.add(inodeToPort.get(match[1]));
    }
    if (processPorts.size) owners.set(Number(name), [...processPorts].sort((a, b) => a - b));
  }
  return owners;
}

function macExecutableFromLsof(value) {
  return value.split(/\r?\n/).find(line => line.startsWith('n/'))?.slice(1) ?? '';
}

async function inspectMacProcess(pid, { execute }) {
  try {
    const [details, command, files] = await Promise.all([
      execText('/bin/ps', ['-p', String(pid), '-o', 'uid=,lstart='], execute),
      execText('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], execute),
      execText('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'], execute),
    ]);
    const tokens = details.trim().split(/\s+/);
    if (tokens.length < 6 || !command.trim()) return null;
    const uid = Number(tokens.shift());
    const start = tokens.slice(0, 5).join(' ');
    const executable = macExecutableFromLsof(files);
    const commandLine = command.trim();
    return { pid, path: executable, name: executable ? path.basename(executable) : 'PID ' + pid, start, commandLine, commandHash: commandHash(commandLine), uid: Number.isInteger(uid) ? uid : null, unverifiable: !executable };
  } catch (error) {
    if (error?.code === 'ESRCH') return null;
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { pid, path: '', name: 'PID ' + pid, start: '', commandLine: '', commandHash: '', uid: null, unverifiable: true };
    throw error;
  }
}

async function macPortOwners(ports, execute) {
  const owners = new Map();
  for (const port of ports) {
    const output = await execText('/usr/sbin/lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'], execute);
    for (const line of output.split(/\r?\n/)) {
      const match = /^p(\d+)$/.exec(line.trim());
      if (!match) continue;
      const pid = Number(match[1]);
      owners.set(pid, [...new Set([...(owners.get(pid) ?? []), port])].sort((a, b) => a - b));
    }
  }
  return owners;
}

function itemForProcess(info, ports, request, currentUid) {
  const protectedPids = new Set(request.protectedPids ?? []);
  const sameUser = Number.isInteger(info.uid) && currentUid > 0 && info.uid === currentUid;
  const canStop = Boolean(info.path && info.start && info.commandHash && !info.unverifiable
    && sameUser && info.pid > 1 && !protectedPids.has(info.pid));
  const occupiedPorts = [...new Set(ports ?? [])].sort((a, b) => a - b);
  const reason = occupiedPorts.length
    ? '占用或绑定配置端口 ' + occupiedPorts.join('、')
    : request.matchingWeChatOnly
      ? '配置中的匹配微信，确认后停止并重新打开'
      : '另一个微信客户端正在运行';
  const blockedReason = canStop ? '' : '系统进程、其他用户进程或身份无法核实；请手动处理。';
  return { pid: info.pid, name: info.name || 'PID ' + info.pid, path: info.path || '', start: info.start || '', commandHash: info.commandHash || '', ports: occupiedPorts, reason, canStop, blockedReason };
}

function samePath(left, right, platform) {
  if (!left || !right) return false;
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isWechatCandidate(info, request, platform) {
  if (!info?.path) return false;
  const selected = path.resolve(request.wechatExecutable ?? '');
  const selectedMatch = samePath(path.resolve(info.path), selected, platform);
  if (request.matchingWeChatOnly) return selectedMatch;
  const base = path.basename(info.path).toLowerCase().replace(/\.exe$/, '');
  if (!['wechat', 'weixin'].includes(base)) return false;
  return request.includeMatchingWeChat === true || !selectedMatch;
}

function processFingerprint(item, platform) {
  const executable = platform === 'win32' ? item.path?.toLowerCase() : item.path;
  return JSON.stringify([item.pid, item.start, executable, item.commandHash, [...(item.ports ?? [])].sort((a, b) => a - b)]);
}

export function createPosixProcessBackend({
  platform = process.platform, procRoot = '/proc', currentUid = typeof process.getuid === 'function' ? process.getuid() : null,
  execute = execFile, signal = process.kill, sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  now = Date.now, gracefulTimeoutMs = 1000, forceTimeoutMs = 1000,
} = {}) {
  if (!['linux', 'darwin'].includes(platform)) throw new TypeError('POSIX process recovery requires Linux or macOS');
  const inspect = pid => platform === 'linux' ? inspectLinuxProcess(pid, { procRoot }) : inspectMacProcess(pid, { execute });

  async function collect(request) {
    const owners = platform === 'linux' ? await linuxPortOwners(request.ports ?? [], procRoot) : await macPortOwners(request.ports ?? [], execute);
    const candidates = new Set(owners.keys());
    if (platform === 'linux') {
      for (const name of await readdir(procRoot)) if (/^\d+$/.test(name)) candidates.add(Number(name));
    } else {
      const listing = await execText('/bin/ps', ['-axo', 'pid=,comm='], execute);
      for (const line of listing.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const executable = match[2].trim();
        const basename = path.basename(executable).toLowerCase().replace(/\.exe$/, '');
        if (['wechat', 'weixin'].includes(basename) || samePath(path.resolve(executable), path.resolve(request.wechatExecutable ?? ''), platform)) candidates.add(Number(match[1]));
      }
    }
    const items = [];
    for (const pid of [...candidates].sort((a, b) => a - b)) {
      let info;
      try { info = await inspect(pid); }
      catch (error) {
        if (!['EACCES', 'EPERM'].includes(error?.code)) throw error;
        info = { pid, path: '', name: 'PID ' + pid, start: '', commandLine: '', commandHash: '', uid: null, unverifiable: true };
      }
      if (!info) continue;
      const ports = owners.get(pid) ?? [];
      const matchingOnly = request.matchingWeChatOnly === true;
      if (matchingOnly ? !isWechatCandidate(info, request, platform) : !ports.length && !isWechatCandidate(info, request, platform)) continue;
      items.push(itemForProcess(info, ports, request, currentUid));
    }
    return items;
  }

  async function waitForExit(expected, request, timeoutMs) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const current = await inspect(expected.pid);
      if (!current) return true;
      const observed = itemForProcess(current, expected.ports, request, currentUid);
      if (processFingerprint(observed, platform) !== processFingerprint(expected, platform)) throw processChanged();
      await sleep(Math.min(50, Math.max(1, deadline - now())));
    }
    return !(await inspect(expected.pid));
  }

  async function probe(request) {
    try { return { items: await collect(request) }; }
    catch (error) { if (error?.status) throw error; throw failure('无法检查进程，请查看系统权限后重新检查。'); }
  }

  async function stop(request) {
    try {
    const selected = request.items;
    if (!Array.isArray(selected) || selected.length < 1 || selected.length > 16) throw failure('请选择需要停止的进程。');
    const latest = await collect(request);
    const validated = selected.map(item => {
      const current = latest.find(candidate => candidate.pid === item.pid);
      if (!current || !current.canStop || !item.canStop || processFingerprint(current, platform) !== processFingerprint(item, platform)) throw processChanged();
      return current;
    });
    // Re-read every identity before signalling any process, matching the Windows all-before-stop behavior.
    for (const expected of validated) {
      const current = await inspect(expected.pid);
      if (!current) throw processChanged();
      const observed = itemForProcess(current, expected.ports, request, currentUid);
      if (!observed.canStop || processFingerprint(observed, platform) !== processFingerprint(expected, platform)) throw processChanged();
    }
    const stopped = [];
    for (const expected of validated) {
      const current = await inspect(expected.pid);
      if (!current) { stopped.push(expected.pid); continue; }
      const observed = itemForProcess(current, expected.ports, request, currentUid);
      if (!observed.canStop || processFingerprint(observed, platform) !== processFingerprint(expected, platform)) throw processChanged();
      try { signal(expected.pid, 'SIGTERM'); }
      catch (error) { if (error?.code !== 'ESRCH') throw failure('进程操作未完成，请重新检查。系统进程或无权确认身份的进程不会被停止。'); }
      if (!(await waitForExit(expected, request, gracefulTimeoutMs))) {
        const beforeForce = await inspect(expected.pid);
        if (beforeForce) {
          const forceIdentity = itemForProcess(beforeForce, expected.ports, request, currentUid);
          if (!forceIdentity.canStop || processFingerprint(forceIdentity, platform) !== processFingerprint(expected, platform)) throw processChanged();
          try { signal(expected.pid, 'SIGKILL'); }
          catch (error) { if (error?.code !== 'ESRCH') throw failure('进程操作未完成，请重新检查。系统进程或无权确认身份的进程不会被停止。'); }
          if (!(await waitForExit(expected, request, forceTimeoutMs))) throw failure('已发送停止信号，但进程仍在运行；请重新检查后再操作。');
        }
      }
      stopped.push(expected.pid);
    }
    return { stopped };
    } catch (error) {
      if (error?.status) throw error;
      throw failure('进程操作未完成，请重新检查。系统进程或无权确认身份的进程不会被停止。');
    }
  }

  return { probe, stop };
}

const fingerprint=(item,platform=process.platform)=>processFingerprint(item,platform);
const publicItem=item=>({id:item.id,pid:item.pid,name:item.name,path:item.path,ports:item.ports??[],reason:item.reason,canStop:item.canStop===true,blockedReason:item.blockedReason??''});
export function startupConflictPorts(output,allowedPorts){
  const allowed=new Set(allowedPorts),ports=new Set();
  for(const line of String(output??'').split(/\r?\n/))if(/ADAPTER_PORT_(?:IN_USE|DENIED)|SERVICE_PORT_(?:IN_USE|DENIED|OWNER_MISMATCH)|ADAPTER_IDENTITY_MISMATCH/.test(line)){
    const port=Number(/\bport=(\d{1,5})\b/.exec(line)?.[1]);if(allowed.has(port))ports.add(port);
  }
  return [...ports];
}

export function createProcessRecovery({root,platform=process.platform,probe,stop,processBackend,backendOptions={},now=Date.now,ttlMs=120000}={}) {
  const backend=processBackend??(platform==='win32'?null:createPosixProcessBackend({platform,...backendOptions}));
  const probeProcess=probe??(request=>platform==='win32'?windowsHelper(root,'Inspect',request):backend.probe(request));
  const stopProcesses=stop??(request=>platform==='win32'?windowsHelper(root,'Stop',request):backend.stop(request));
  const scans=new Map(),confirmations=new Map();let busy=false;
  const prune=()=>{for(const map of [scans,confirmations])for(const [id,value] of map)if(value.expiresAt<=now())map.delete(id);};
  const request=(config,healthyPorts,includeMatchingWeChat,matchingWeChatOnly)=>({root,ports:matchingWeChatOnly?[]:[...Object.values(config.ports),Number(new URL(config.hook.baseUrl).port||80)].filter(port=>!healthyPorts.includes(port)),wechatExecutable:path.resolve(root,config.hook.wechatExecutable),protectedPids:[process.pid],includeMatchingWeChat,matchingWeChatOnly});
  return {
    async scan(config,revision,{healthyPorts=[],includeMatchingWeChat=false,matchingWeChatOnly=false}={}) {
      prune();const input=request(config,healthyPorts,includeMatchingWeChat,matchingWeChatOnly),result=await probeProcess(input);
      const items=(Array.isArray(result)?result:result.items??[]).filter(item=>!matchingWeChatOnly||path.resolve(item.path??'').toLowerCase()===input.wechatExecutable.toLowerCase()).map(item=>({...item,id:crypto.randomUUID()}));
      const id=crypto.randomUUID(),scan={revision,input,items,expiresAt:now()+ttlMs};scans.set(id,scan);
      while(scans.size>4)scans.delete(scans.keys().next().value);
      return {scanId:id,expiresAt:scan.expiresAt,items:items.map(publicItem)};
    },
    async prepare(scanId,ids,revision) {
      prune();const scan=scans.get(scanId);
      if(!scan||scan.revision!==revision)throw failure('检查结果或配置已变化，请重新检查进程。');
      if(!Array.isArray(ids)||!ids.length||ids.length>16||new Set(ids).size!==ids.length)throw failure('请选择需要停止的进程。');
      const items=ids.map(id=>scan.items.find(item=>item.id===id));
      if(items.some(item=>!item||item.canStop!==true))throw failure('所选进程不能停止，请重新检查。');
      const token=crypto.randomUUID(),confirmation={revision,input:scan.input,items,expiresAt:now()+ttlMs};confirmations.set(token,confirmation);
      while(confirmations.size>4)confirmations.delete(confirmations.keys().next().value);
      return {confirmation:token,expiresAt:confirmation.expiresAt,items:items.map(publicItem)};
    },
    async stop(token,confirmed,revision) {
      prune();const confirmation=confirmations.get(token);
      if(!confirmation||confirmed!==true||confirmation.revision!==revision)throw failure('确认已过期或配置已变化，请重新检查并再次确认。');
      if(busy)throw failure('正在停止进程，请等待完成。');
      confirmations.delete(token);busy=true;
      try {
        const result=await probeProcess(confirmation.input),current=Array.isArray(result)?result:result.items??[];
        for(const item of confirmation.items)if(!current.some(next=>next.canStop===true&&fingerprint(next,platform)===fingerprint(item,platform)))throw processChanged();
        const resultStop=await stopProcesses({...confirmation.input,items:confirmation.items.map(({id,...item})=>item)});
        return {ok:true,stopped:resultStop.stopped??[],message:'进程处理完成。请重新打开所需程序，再重试原操作。'};
      } finally {busy=false;}
    }
  };
}
