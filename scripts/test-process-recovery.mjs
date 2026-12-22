import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPosixProcessBackend,createProcessRecovery,startupConflictPorts} from './process-recovery.mjs';
import {dshConfigurationMatches} from './dsh-configuration.mjs';

const config={ports:{weflow:5031,onebot:11229,adapter:8766,dshPlugin:11230},hook:{baseUrl:'http://127.0.0.1:30001',wechatExecutable:'state/hook/Weixin.exe'},dsh:{provider:'fixture',model:'fixture-model'}};
const item={pid:333,name:'node.exe',path:'E:/fixture/node.exe',start:'100',commandHash:'fixture-command',ports:[5031],reason:'占用读取端口',canStop:true};
test('startup conflicts override stale healthy port caches only for configured ports',()=>{
 assert.deepEqual(startupConflictPorts('Adapter startup failed: ADAPTER_PORT_IN_USE stage=adapter-port-bind port=8766 system=EADDRINUSE\nSERVICE_PORT_OWNER_MISMATCH service=reader port=5031 owners=33\nSERVICE_PORT_IN_USE port=9999 owners=1',[5031,8766]),[8766,5031]);
 assert.deepEqual(startupConflictPorts('READER_CONNECTION_RESET port=5031\nchat contains port=8766',[5031,8766]),[]);
});
function fixture(){let items=[{...item}],time=1000;const stopped=[];const recovery=createProcessRecovery({root:process.cwd(),now:()=>time,probe:async()=>({items}),stop:async request=>{stopped.push(request);return {stopped:request.items.map(item=>item.pid)};}});return {recovery,stopped,setItems:next=>{items=next;},expire:()=>{time+=120001;}};}

test('inspection and first confirmation never stop a process; final confirmation is explicit and single-use',async()=>{
  const f=fixture(),scan=await f.recovery.scan(config,'revision');assert.equal(f.stopped.length,0);assert.equal(scan.items[0].commandHash,undefined);
  const prepared=await f.recovery.prepare(scan.scanId,[scan.items[0].id],'revision');assert.equal(f.stopped.length,0);
  await assert.rejects(f.recovery.stop(prepared.confirmation,false,'revision'),/确认/);assert.equal(f.stopped.length,0);
  assert.deepEqual((await f.recovery.stop(prepared.confirmation,true,'revision')).stopped,[333]);assert.equal(f.stopped.length,1);
  await assert.rejects(f.recovery.stop(prepared.confirmation,true,'revision'),/确认/);assert.equal(f.stopped.length,1);
});
test('reused PIDs, changed executables, commands, port owners and permissions are rejected before termination',async()=>{
  for(const update of [{start:'101'},{path:'E:/other.exe'},{commandHash:'different'},{ports:[8766]},{canStop:false}]){
    const f=fixture(),scan=await f.recovery.scan(config,'r'),prepared=await f.recovery.prepare(scan.scanId,[scan.items[0].id],'r');f.setItems([{...item,...update}]);
    await assert.rejects(f.recovery.stop(prepared.confirmation,true,'r'),/变化/);assert.equal(f.stopped.length,0);
  }
});
test('blocked, arbitrary and duplicate selections, expired inspections and changed settings cannot authorize termination',async()=>{
  const f=fixture();f.setItems([{...item,canStop:false}]);const scan=await f.recovery.scan(config,'r');
  for(const ids of [[scan.items[0].id],['333'],[],[scan.items[0].id,scan.items[0].id]])await assert.rejects(f.recovery.prepare(scan.scanId,ids,'r'));
  f.setItems([item]);const next=await f.recovery.scan(config,'r'),prepared=await f.recovery.prepare(next.scanId,[next.items[0].id],'r');
  await assert.rejects(f.recovery.stop(prepared.confirmation,true,'new-revision'),/配置/);f.expire();
  await assert.rejects(f.recovery.prepare(next.scanId,[next.items[0].id],'r'));await assert.rejects(f.recovery.stop(prepared.confirmation,true,'r'));assert.equal(f.stopped.length,0);
});
test('stopping selected conflicts never adds unselected processes',async()=>{
  const f=fixture();f.setItems([item,{...item,pid:444,start:'200',ports:[11230]}]);const scan=await f.recovery.scan(config,'r');
  const prepared=await f.recovery.prepare(scan.scanId,[scan.items[1].id],'r');await f.recovery.stop(prepared.confirmation,true,'r');assert.deepEqual(f.stopped[0].items.map(item=>item.pid),[444]);
});
test('scan returns every conflict and keeps candidates beyond the former 32-item boundary selectable',async()=>{
  const f=fixture(),candidates=Array.from({length:40},(_,index)=>({...item,pid:item.pid+index,start:String(100+index)}));
  f.setItems(candidates);const scan=await f.recovery.scan(config,'all-conflicts');
  assert.equal(scan.items.length,candidates.length);assert.deepEqual(scan.items.map(candidate=>candidate.pid),candidates.map(candidate=>candidate.pid));
  const prepared=await f.recovery.prepare(scan.scanId,[scan.items.at(-1).id],'all-conflicts');
  assert.equal(prepared.items[0].pid,candidates.at(-1).pid);
});

function linuxFixture(t,{pid=533,start='1000',port=5031,inode='9001',executable='/opt/fixture-server',uid=typeof process.getuid==='function'?process.getuid():1000}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wechat-process-linux-'));t.after(()=>{assert(root.startsWith(os.tmpdir()+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  const procRoot=path.join(root,'proc'),directory=path.join(procRoot,String(pid));
  fs.mkdirSync(path.join(directory,'fd'),{recursive:true});fs.mkdirSync(path.join(procRoot,'net'),{recursive:true});
  const writeProcess=(next={})=>{
    const exe=next.executable??executable,when=next.start??start;
    fs.rmSync(path.join(directory,'exe'),{force:true});fs.symlinkSync(exe,path.join(directory,'exe'));
    fs.writeFileSync(path.join(directory,'cmdline'),Buffer.from([exe,'--fixture-listener'].join(String.fromCharCode(0))+String.fromCharCode(0)));
    const tail=['S',...Array(18).fill('0'),when];fs.writeFileSync(path.join(directory,'stat'),String(pid)+' (fixture-server) '+tail.join(' '));
    fs.rmSync(path.join(directory,'fd','7'),{force:true});fs.symlinkSync('socket:['+inode+']',path.join(directory,'fd','7'));
  };
  const hex=port.toString(16).toUpperCase().padStart(4,'0');
  const newline=String.fromCharCode(10);
  fs.writeFileSync(path.join(procRoot,'net','tcp'),['  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode','  0: 0100007F:'+hex+' 00000000:0000 0A 00000000:00000000 00:00000000 00000000 '+uid+' 0 '+inode].join(newline)+newline);
  fs.writeFileSync(path.join(procRoot,'net','tcp6'),'  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'+newline);
  writeProcess();
  return {procRoot,directory,writeProcess,pid,port,executable,uid};
}

function nativeRequest({port=5031,root='/fixture'}={}){
  return {root,ports:[port],wechatExecutable:path.join(root,'state/hook/Weixin.exe'),protectedPids:[process.pid],includeMatchingWeChat:false,matchingWeChatOnly:false};
}

test('Linux UI recovery path maps a configured listener and requires the existing explicit confirmation flow',async t=>{
  const f=linuxFixture(t),signals=[];
  const backend=createPosixProcessBackend({platform:'linux',procRoot:f.procRoot,currentUid:f.uid,signal:(pid,signal)=>{signals.push([pid,signal]);if(signal==='SIGTERM')fs.rmSync(f.directory,{recursive:true,force:true});}});
  const recovery=createProcessRecovery({root:process.cwd(),platform:'linux',processBackend:backend});
  const scan=await recovery.scan(config,'revision');
  assert.equal(scan.items.length,1);assert.equal(scan.items[0].pid,f.pid);assert.deepEqual(scan.items[0].ports,[f.port]);assert.equal(scan.items[0].canStop,true);
  const prepared=await recovery.prepare(scan.scanId,[scan.items[0].id],'revision');
  assert.deepEqual(await recovery.stop(prepared.confirmation,true,'revision'),{ok:true,stopped:[f.pid],message:'进程处理完成。请重新打开所需程序，再重试原操作。'});
  assert.deepEqual(signals,[[f.pid,'SIGTERM']]);
});

test('Linux backend rejects a process whose start-time changed after inspection',async t=>{
  const f=linuxFixture(t),signals=[];
  const backend=createPosixProcessBackend({platform:'linux',procRoot:f.procRoot,currentUid:f.uid,signal:(pid,signal)=>signals.push([pid,signal])});
  const request=nativeRequest({port:f.port,executable:f.executable}),before=(await backend.probe(request)).items[0];
  f.writeProcess({start:'2000'});
  await assert.rejects(backend.stop({...request,items:[before]}),/变化/);assert.deepEqual(signals,[]);
});

test('Linux backend reports foreign-owner or protected processes as non-stoppable',async t=>{
  const f=linuxFixture(t),backend=createPosixProcessBackend({platform:'linux',procRoot:f.procRoot,currentUid:f.uid+1});
  const request=nativeRequest({port:f.port,executable:f.executable}),result=await backend.probe(request);
  assert.equal(result.items[0].canStop,false);assert.match(result.items[0].blockedReason,/身份无法核实/);
});

test('POSIX stop escalates to SIGKILL only after the same process identity survives SIGTERM',async t=>{
  const f=linuxFixture(t),signals=[];let clock=0;
  const backend=createPosixProcessBackend({platform:'linux',procRoot:f.procRoot,currentUid:f.uid,now:()=>clock,sleep:async ms=>{clock+=ms;},gracefulTimeoutMs:60,forceTimeoutMs:60,signal:(pid,signal)=>{signals.push([pid,signal]);if(signal==='SIGKILL')fs.rmSync(f.directory,{recursive:true,force:true});}});
  const request=nativeRequest({port:f.port,executable:f.executable}),result=await backend.probe(request);
  assert.deepEqual(await backend.stop({...request,items:result.items}),{stopped:[f.pid]});
  assert.deepEqual(signals,[[f.pid,'SIGTERM'],[f.pid,'SIGKILL']]);
});

test('Windows process identity comparison remains case-insensitive for executable paths',async()=>{
  let reads=0;const stopped=[];
  const recovery=createProcessRecovery({root:process.cwd(),platform:'win32',probe:async()=>({items:[{...item,path:++reads===1?'E:/Fixture/node.exe':'e:/fixture/node.exe'}]}),stop:async request=>{stopped.push(request.items[0].pid);return {stopped:[request.items[0].pid]};}});
  const scan=await recovery.scan(config,'windows-path');const prepared=await recovery.prepare(scan.scanId,[scan.items[0].id],'windows-path');
  assert.deepEqual((await recovery.stop(prepared.confirmation,true,'windows-path')).stopped,[item.pid]);assert.deepEqual(stopped,[item.pid]);
});

test('macOS backend discovers TCP listener owners through lsof and ps, then stops the selected process',async()=>{
  const pid=733,port=11230,executable='/opt/fixture-server';let running=true;const signals=[];
  const execute=async(_exe,args)=>{
    const joined=args.join(' ');
    const newline=String.fromCharCode(10);
    if(joined.includes('-iTCP:'+port))return {stdout:running?'p'+pid+newline:''};
    if(joined.includes('-axo'))return {stdout:running?String(pid)+' '+executable+newline:''};
    if(joined.includes('-p '+pid)&&joined.includes('uid=,lstart='))return {stdout:running?'501 Tue Jun 2 12:34:56 2026'+newline:''};
    if(joined.includes('-p '+pid)&&joined.includes('command='))return {stdout:running?executable+' --fixture-listener'+newline:''};
    if(joined.includes('-a -p '+pid))return {stdout:running?'p'+pid+newline+'ftxt'+newline+'n'+executable+newline:''};
    const error=new Error('no process');error.code=1;error.stdout='';throw error;
  };
  const backend=createPosixProcessBackend({platform:'darwin',currentUid:501,execute,signal:(target,signal)=>{signals.push([target,signal]);running=false;}});
  const request=nativeRequest({port,executable}),result=await backend.probe(request);
  assert.equal(result.items.length,1);assert.equal(result.items[0].pid,pid);assert.equal(result.items[0].canStop,true);
  assert.deepEqual(await backend.stop({...request,items:result.items}),{stopped:[pid]});assert.deepEqual(signals,[[pid,'SIGTERM']]);
});

test('macOS lsof exit code 1 with stderr is a probe failure, not an empty owner list',async()=>{
  const execute=async()=>{const error=new Error('Command failed');error.code=1;error.stdout='';error.stderr='lsof: permission denied';throw error;};
  const backend=createPosixProcessBackend({platform:'darwin',currentUid:501,execute});
  await assert.rejects(backend.probe(nativeRequest({port:11230})),/无法检查进程/);
});

test('macOS ps exit code 1 with stderr is a probe failure, not a missing process',async()=>{
  const pid=734,port=11230;
  const execute=async(_exe,args)=>{
    const joined=args.join(' ');
    if(joined.includes('-iTCP:'+port))return {stdout:'p'+pid+'\n'};
    if(joined.includes('uid=,lstart=')){const error=new Error('Command failed');error.code=1;error.stdout='';error.stderr='ps: operation not permitted';throw error;}
    if(joined.includes('command='))return {stdout:'/opt/fixture-server --fixture-listener\n'};
    if(joined.includes('-a -p '+pid))return {stdout:'p'+pid+'\nftxt\nn/opt/fixture-server\n'};
    return {stdout:''};
  };
  const backend=createPosixProcessBackend({platform:'darwin',currentUid:501,execute});
  await assert.rejects(backend.probe(nativeRequest({port})),/无法检查进程/);
});

test('DSH restart verification requires the actual project, model, plugin revision and selected account',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wechat-dsh-revision-'));t.after(()=>{assert(root.startsWith(os.tmpdir()+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  fs.mkdirSync(path.join(root,'packages/dsh-social-bridge-plugin'),{recursive:true});fs.mkdirSync(path.join(root,'state/weflow'),{recursive:true});
  fs.writeFileSync(path.join(root,'packages/dsh-social-bridge-plugin/cordis.patch.yml'),'name: file:///fixture/native-context.mjs?wechatagent=aaaaaaaaaaaaaaaa');
  fs.writeFileSync(path.join(root,'state/weflow/active-account.json'),JSON.stringify({id:'account-a'}));
  const health={ok:true,project:'WeChatAgent',projectRoot:root,provider:'fixture',model:'fixture-model',pluginRevision:'aaaaaaaaaaaaaaaa',accountScope:'account-a'};
  assert(dshConfigurationMatches(root,config,health));
  for(const change of [{ok:false},{projectRoot:root+'-other'},{provider:'other'},{model:'old-model'},{pluginRevision:'bbbbbbbbbbbbbbbb'},{accountScope:'account-b'}])assert.equal(dshConfigurationMatches(root,config,{...health,...change}),false);
});
