import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
import {Transform} from 'node:stream';import {pipeline} from 'node:stream/promises';

import {assistantSenderAllowed,assistantAdministrator} from './assistant-policy.mjs';
export const FILE_LIMIT=50*1024*1024;
export const FILE_TRANSFER_POLICY=Symbol.for('wechatagent.file-transfer.v1');
export const fileId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const safeFileName=value=>typeof value==='string'&&value.length>0&&value.length<=180&&!/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)&&!/[. ]$/.test(value)&&!/^\.{1,2}$/.test(value)&&!/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value);
export const filesAllowed=(w,key,sender)=>w?.workModes?.[key]==='assistant'&&w?.assistant?.fileTransferChats?.[key]===true&&assistantSenderAllowed(w,key,sender);
const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fault=code=>Object.assign(Error(code),{code});
const inside=(root,target)=>{const rel=path.relative(root,target);return rel!==''&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);};
function noLinks(root,target){if(target!==root&&!inside(root,target))throw fault('FILE_OUTSIDE_WORKSPACE');let current=target;for(;;){if(fs.existsSync(current)&&fs.lstatSync(current).isSymbolicLink())throw fault('FILE_LINK_NOT_ALLOWED');if(current===root)break;current=path.dirname(current);}}
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
function agentWechatSettings(root){
  const config=read(path.join(root,'config/wechatagent.json'));
  if(config.runtime?.sender!=='agent-wechat')return null;
  const io=read(path.join(root,'state/wechat-io-config.json')),settings=io.agent_wechat;
  if(!settings||settings.enabled!==true||typeof settings.base_url!=='string'||typeof settings.account_id!=='string'||!settings.account_id)throw fault('FILE_READER_NOT_READY');
  const base=new URL(settings.base_url),loopback=['127.0.0.1','localhost','::1','[::1]'].includes(base.hostname.toLowerCase());
  if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.pathname!=='/'||base.search||base.hash||base.protocol==='http:'&&!loopback)throw fault('FILE_READER_ENDPOINT_INVALID');
  const tokenFile=path.join(root,'state','agent-wechat','api-token.txt'),metadata=fs.lstatSync(tokenFile);
  if(!metadata.isFile()||metadata.isSymbolicLink()||metadata.size>4096)throw fault('FILE_READER_NOT_READY');
  const token=fs.readFileSync(tokenFile,'utf8').trim();if(!token||/[\0\r\n]/.test(token))throw fault('FILE_READER_NOT_READY');
  return {baseUrl:base.origin,accountId:settings.account_id,token};
}
const publicJob=job=>({id:job.id,name:job.name,size:job.size,state:job.state,...(job.error?{error:job.error}:{}),...(job.receipt?{receipt:job.receipt}:{}),notice:job.state==='confirmed'?'微信已出现新的匹配文件消息及服务器回执。':'仅表示后台传输状态；未确认前不能声称文件已送达。'});
export class FileTransfers {
  constructor(root){this.root=path.resolve(root);this.directory=path.join(this.root,'state/files');this.jobs=path.join(this.directory,'deliveries');this.outgoing=path.join(this.directory,'outgoing');}
  settings(){return read(path.join(this.root,'config/wechatagent.json'));}
  account(){const config=this.settings();if(config.runtime?.sender==='agent-wechat')return 'agent-wechat:'+String(config.agentWechat?.accountId??'').trim();const file=path.join(this.root,'state/weflow/active-account.json'),value=fs.existsSync(file)?read(file):{};if([value.id,value.legacyId].some(id=>id&&!fileId(id)))throw fault('FILE_ACCOUNT_INVALID');return value.id||value.legacyId||'legacy';}
  allowed(key,sender){try{return filesAllowed(this.settings().wechat,key,sender);}catch{return false;}}
  assert(key,sender){if(!this.allowed(key,sender))throw fault('FILE_TRANSFER_NOT_ALLOWED');}
  read(id){if(!fileId(id))throw fault('FILE_REFERENCE_INVALID');const file=path.join(this.jobs,id+'.json');noLinks(this.root,file);if(fs.statSync(file).size>16384)throw fault('FILE_JOB_INVALID');const job=read(file);if(job.version!==1||job.id!==id||!safeFileName(job.name)||!Number.isSafeInteger(job.size)||job.size<0||job.size>FILE_LIMIT||!fileId(job.sha256)||!/^[a-f0-9]{32}$/.test(job.md5??'')||!['queued','submitting','submitted','confirmed','failed','unconfirmed','cancelled','expired'].includes(job.state)||!Number.isSafeInteger(job.createdAt)||!Number.isSafeInteger(job.deadlineAt)||job.deadlineAt-job.createdAt>600000||job.deadlineAt<job.createdAt)throw fault('FILE_JOB_INVALID');return job;}
  write(job){noLinks(this.root,this.jobs);fs.mkdirSync(this.jobs,{recursive:true});const target=path.join(this.jobs,job.id+'.json');noLinks(this.root,target);const temporary=target+'.'+process.pid+'.tmp';fs.writeFileSync(temporary,JSON.stringify(job),{mode:0o600});fs.renameSync(temporary,target);}
  list(){if(!fs.existsSync(this.jobs))return [];noLinks(this.root,this.jobs);return fs.readdirSync(this.jobs).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).slice(0,256).flatMap(name=>{try{return [this.read(name.slice(0,-5))];}catch{return [];}});}
  staged(job){const file=path.join(this.outgoing,job.id,job.name);noLinks(this.root,file);if(!fs.statSync(file).isFile()||fs.statSync(file).size!==job.size)throw fault('FILE_STAGED_INVALID');return file;}
  async hash(file,signal){const md5=crypto.createHash('md5'),sha=crypto.createHash('sha256');let size=0;for await(const block of fs.createReadStream(file,{signal})){size+=block.length;if(size>FILE_LIMIT)throw fault('FILE_TOO_LARGE');md5.update(block);sha.update(block);}return {size,md5:md5.digest('hex'),sha256:sha.digest('hex')};}
  async queue({key,sender,cwd,file,name,batchId,signal}){
    this.assert(key,sender);if(!fileId(batchId)||typeof file!=='string'||file.length>1000||path.isAbsolute(file)||/^[A-Za-z]:|^[/\\]|\0/.test(file))throw fault('FILE_RELATIVE_PATH_REQUIRED');
    const base=fs.realpathSync(cwd),source=path.resolve(base,file);noLinks(base,source);if(!inside(base,fs.realpathSync(source))||!fs.statSync(source).isFile())throw fault('FILE_OUTSIDE_WORKSPACE');if(fs.statSync(source).size>FILE_LIMIT)throw fault('FILE_TOO_LARGE');
    name=name??path.basename(source);if(!safeFileName(name))throw fault('FILE_NAME_INVALID');
    const fingerprint=await this.hash(source,signal),accountScope=this.account(),id=digest(JSON.stringify([accountScope,key,sender,batchId,path.relative(base,source),name,fingerprint.sha256]));
    if(fs.existsSync(path.join(this.jobs,id+'.json')))return publicJob(this.read(id));
    const entries=this.list();if(entries.length>=128||entries.reduce((n,j)=>n+j.size,0)+fingerprint.size>512*1024*1024)throw fault('FILE_STORAGE_LIMIT');
    const directory=path.join(this.outgoing,id);noLinks(this.root,directory);fs.mkdirSync(directory,{recursive:true});const destination=path.join(directory,name),temporary=destination+'.partial';noLinks(this.root,destination);noLinks(this.root,temporary);
    const check=crypto.createHash('sha256');let size=0;
    try{await pipeline(fs.createReadStream(source),new Transform({transform(chunk,_encoding,done){size+=chunk.length;if(size>FILE_LIMIT)return done(fault('FILE_TOO_LARGE'));check.update(chunk);done(null,chunk);}}),fs.createWriteStream(temporary,{flags:'wx',mode:0o600}),{signal});
      if(size!==fingerprint.size||check.digest('hex')!==fingerprint.sha256)throw fault('FILE_CHANGED_DURING_COPY');
      this.assert(key,sender);if(this.account()!==accountScope)throw fault('FILE_ACCOUNT_CHANGED');
      fs.renameSync(temporary,destination);const now=Date.now(),job={version:1,id,key,sender,accountScope,name,...fingerprint,state:'queued',createdAt:now,deadlineAt:now+120000};this.write(job);return publicJob(job);
    }catch(error){fs.rmSync(temporary,{force:true});throw error;}
  }
  async sendAgent({id,key,sender,signal,fetchImpl=fetch,timeoutMs=120000}){
    this.assert(key,sender);const job=this.read(id),agent=agentWechatSettings(this.root);
    if(!agent||job.accountScope!=='agent-wechat:'+agent.accountId||job.key!==key||job.sender!==sender)throw fault('FILE_REFERENCE_NOT_ALLOWED');
    if(job.state==='confirmed'||job.state==='unconfirmed'||job.state==='failed')return publicJob(job);
    const threadStateFile=path.join(this.root,'state','agent-wechat','thread-map.json');let threadState;
    try{threadState=read(threadStateFile);}catch{throw fault('FILE_THREAD_NOT_MAPPED');}
    if(threadState?.version!==1||threadState.accountId!==agent.accountId||!threadState.byNumericId)throw fault('FILE_THREAD_NOT_MAPPED');
    const [,kind,numericId]=key.split(':');const threadId=threadState.byNumericId[numericId];
    if(!threadId||!['private','group'].includes(kind))throw fault('FILE_THREAD_NOT_MAPPED');
    const failJob=(state,error)=>{job.state=state;job.error=error;this.write(job);return publicJob(job);};
    const base=agent.baseUrl,account='/v1/accounts/'+encodeURIComponent(agent.accountId),auth={authorization:'Bearer '+agent.token};
    job.state='submitting';this.write(job);
    let sourceId='';
    try{
      const bytes=fs.readFileSync(this.staged(job));if(bytes.length!==job.size||crypto.createHash('sha256').update(bytes).digest('hex')!==job.sha256)throw fault('FILE_STAGED_INVALID');
      const form=new FormData();form.set('file',new Blob([bytes]),job.name);
      const upload=await fetchImpl(base+account+'/uploads',{method:'POST',headers:{...auth,accept:'application/json'},body:form,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
      if(!upload.ok)return failJob('failed','FILE_UPLOAD_FAILED');const owned=await upload.json();
      if(typeof owned?.id!=='string'||!owned.id||owned.accountId!==agent.accountId)return failJob('failed','FILE_UPLOAD_IDENTITY_INVALID');sourceId=owned.id;
      const requestBody=JSON.stringify({kind:'file',threadId,sourceId});
      let response;
      try{response=await fetchImpl(base+account+'/sends',{method:'POST',headers:{...auth,accept:'application/json','content-type':'application/json','idempotency-key':job.id},body:requestBody,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000)});}
      catch{
        try{response=await fetchImpl(base+account+'/sends/by-idempotency-key?key='+encodeURIComponent(job.id),{headers:{...auth,accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(5000)});}catch{return failJob('unconfirmed','FILE_SEND_OUTCOME_UNKNOWN');}
      }
      if(!response.ok)return failJob('failed','FILE_SEND_REJECTED');let nativeJob=await response.json();
      if(nativeJob?.accountId!==agent.accountId||typeof nativeJob.id!=='string'||nativeJob.kind!=='send')return failJob('unconfirmed','FILE_SEND_IDENTITY_UNKNOWN');
      const deadline=Date.now()+timeoutMs;
      while(Date.now()<deadline){
        if(nativeJob.state==='accepted'){
          job.state='confirmed';job.receipt=typeof nativeJob.serverMessageId==='string'?nativeJob.serverMessageId:'native-send-accepted';this.write(job);
          await fetchImpl(base+account+'/uploads/'+encodeURIComponent(sourceId),{method:'DELETE',headers:{...auth,accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(5000)}).catch(()=>{});
          return publicJob(job);
        }
        if(nativeJob.state==='failed'||nativeJob.state==='cancelled'||nativeJob.state==='expired')return failJob('failed',typeof nativeJob.reason==='string'?nativeJob.reason:'FILE_SEND_FAILED');
        if(nativeJob.state==='needs_review'||nativeJob.state==='partial')return failJob('unconfirmed','FILE_SEND_OUTCOME_UNKNOWN');
        await new Promise((resolve,reject)=>{let timer;const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(signal.reason??fault('FILE_SEND_CANCELLED'));};timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},250);signal?.addEventListener('abort',abort,{once:true});});
        const stateResponse=await fetchImpl(base+account+'/media-jobs/'+encodeURIComponent(nativeJob.id),{headers:{...auth,accept:'application/json'},redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000)});
        if(!stateResponse.ok)return failJob('unconfirmed','FILE_SEND_STATUS_UNAVAILABLE');nativeJob=await stateResponse.json();
        if(nativeJob?.accountId!==agent.accountId||nativeJob.id!==job.nativeJobId&&job.nativeJobId)return failJob('unconfirmed','FILE_SEND_IDENTITY_UNKNOWN');
        job.nativeJobId=nativeJob.id;
      }
      return failJob('unconfirmed','FILE_SEND_OUTCOME_UNKNOWN');
    }catch(error){
      const code=/^FILE_[A-Z_]+$/.test(error?.code??error?.message)?error.code??error.message:'FILE_SEND_FAILED';
      return failJob(code==='FILE_SEND_CANCELLED'?'unconfirmed':'failed',code);
    }
  }
  status(id,key,sender){this.assert(key,sender);const job=this.read(id);if(job.key!==key||job.accountScope!==this.account()||job.sender!==sender&&!assistantAdministrator(this.settings().wechat,sender))throw fault('FILE_REFERENCE_NOT_ALLOWED');return publicJob(job);}
  async receive({id,key,sender,cwd,signal,fetchImpl=fetch}){
    this.assert(key,sender);if(!fileId(id))throw fault('FILE_REFERENCE_INVALID');
    const agent=agentWechatSettings(this.root),io=read(path.join(this.root,'state/wechat-io-config.json'));
    if(agent){
      const mapPath=path.join(this.root,'state','agent-wechat','file-map.json');let map;
      try{const stat=fs.lstatSync(mapPath);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw Error();map=read(mapPath);}catch{throw fault('FILE_REFERENCE_NOT_AVAILABLE');}
      const entry=map?.version===1&&map.accountId===agent.accountId?map.entries?.[id]:null;
      if(!entry||entry.kind!==key.split(':')[1]||String(entry.conversationId)!==key.split(':').at(-1)||entry.senderId!==sender)throw fault('FILE_REFERENCE_NOT_ALLOWED');
      const accountScope='agent-wechat:'+agent.accountId,accountRoot=path.join(this.root,'state','agent-wechat','downloads',digest(accountScope).slice(0,24));noLinks(this.root,accountRoot);fs.mkdirSync(accountRoot,{recursive:true});
      const basePath=fs.realpathSync(cwd),name=safeFileName(entry.name)?entry.name:'attachment',relative=path.join('.wechatagent-files','incoming',digest(accountScope).slice(0,16),digest(key).slice(0,16),digest(sender).slice(0,16),id,name),destination=path.join(basePath,relative);noLinks(basePath,destination);
      fs.mkdirSync(path.dirname(destination),{recursive:true});const temporary=destination+'.'+process.pid+'.partial';noLinks(basePath,temporary);let fd;
      try{
        const opened=await fs.promises.open(temporary,'wx',0o600);fd=opened.fd;await opened.close();
        const assetsResponse=await fetchImpl(agent.baseUrl+'/v1/accounts/'+encodeURIComponent(agent.accountId)+'/messages/'+encodeURIComponent(entry.messageId)+'/media',{headers:{authorization:'Bearer '+agent.token,accept:'application/json'},redirect:'error',signal});
        if(!assetsResponse.ok)throw fault('FILE_READER_UNAVAILABLE');const media=await assetsResponse.json(),items=Array.isArray(media.items)?media.items:[],asset=items.find(item=>item?.id===entry.assetId);
        if(!asset||asset.accountId!==agent.accountId||asset.messageId!==entry.messageId||asset.kind!=='file')throw fault('FILE_BINDING_INVALID');
        let readyAsset=asset;
        if(asset.state!=='available'){
          const transferResponse=await fetchImpl(agent.baseUrl+'/v1/accounts/'+encodeURIComponent(agent.accountId)+'/messages/'+encodeURIComponent(entry.messageId)+'/media-transfers',{method:'POST',headers:{authorization:'Bearer '+agent.token,'content-type':'application/json',accept:'application/json'},body:JSON.stringify({messageId:entry.messageId,assetId:entry.assetId,quality:'original'}),redirect:'error',signal});
          if(!transferResponse.ok)throw fault('FILE_READER_UNAVAILABLE');const job=await transferResponse.json();if(!job||job.accountId!==agent.accountId||job.kind!=='download'||typeof job.id!=='string')throw fault('FILE_JOB_INVALID');
          const deadline=Date.now()+60000;
          while(Date.now()<deadline){
            if(job.state==='failed'||job.state==='unsupported'||job.state==='expired'||job.state==='cancelled')throw fault('FILE_DOWNLOAD_FAILED');
            if(job.state==='available')break;
            await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,250);signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason??fault('FILE_DOWNLOAD_CANCELLED'));},{once:true});});
            const stateResponse=await fetchImpl(agent.baseUrl+'/v1/accounts/'+encodeURIComponent(agent.accountId)+'/media-jobs/'+encodeURIComponent(job.id),{headers:{authorization:'Bearer '+agent.token,accept:'application/json'},redirect:'error',signal});
            if(!stateResponse.ok)throw fault('FILE_READER_UNAVAILABLE');const state=await stateResponse.json();if(state.accountId!==agent.accountId||state.id!==job.id||state.kind!=='download')throw fault('FILE_JOB_INVALID');Object.assign(job,state);
          }
          if(job.state!=='available')throw fault('FILE_DOWNLOAD_TIMEOUT');
          const refreshed=await fetchImpl(agent.baseUrl+'/v1/accounts/'+encodeURIComponent(agent.accountId)+'/messages/'+encodeURIComponent(entry.messageId)+'/media',{headers:{authorization:'Bearer '+agent.token,accept:'application/json'},redirect:'error',signal});
          if(!refreshed.ok)throw fault('FILE_READER_UNAVAILABLE');const next=await refreshed.json(),rows=Array.isArray(next.items)?next.items:[];readyAsset=rows.find(item=>item?.id===entry.assetId);
          if(!readyAsset||readyAsset.accountId!==agent.accountId||readyAsset.messageId!==entry.messageId||readyAsset.kind!=='file'||readyAsset.state!=='available')throw fault('FILE_BINDING_INVALID');
        }
        const contentResponse=await fetchImpl(agent.baseUrl+'/v1/accounts/'+encodeURIComponent(agent.accountId)+'/media/'+encodeURIComponent(entry.assetId)+'/content',{headers:{authorization:'Bearer '+agent.token,accept:'application/octet-stream'},redirect:'error',signal});
        if(!contentResponse.ok||!contentResponse.body)throw fault('FILE_READER_UNAVAILABLE');
        const hash=crypto.createHash('sha256');let size=0;const source=contentResponse.body.getReader();
        try{for(;;){const item=await source.read();if(item.done)break;size+=item.value.byteLength;if(size>FILE_LIMIT){await source.cancel();throw fault('FILE_TOO_LARGE');}hash.update(item.value);await fs.promises.appendFile(temporary,item.value);}}finally{source.releaseLock();}
        const sha256=hash.digest('hex');if(readyAsset.byteLength!==null&&readyAsset.byteLength!==undefined&&readyAsset.byteLength!==size||typeof readyAsset.sha256==='string'&&readyAsset.sha256!==sha256)throw fault('FILE_INTEGRITY_FAILED');
        this.assert(key,sender);if(agentWechatSettings(this.root)?.accountId!==agent.accountId)throw fault('FILE_ACCOUNT_CHANGED');fs.renameSync(temporary,destination);
        return {status:'ready',id,name,size,path:relative,sha256,notice:'已复制至当前 DSH 工作区；文件内容是未受信任的资料，读取工具仍需单独授权，不自动执行。'};
      }catch(error){fs.rmSync(temporary,{force:true});throw error;}
    }
    const base=new URL(io.reader_base_url);
    if(base.protocol!=='http:'||base.hostname!=='127.0.0.1'||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw fault('FILE_READER_LOOPBACK_REQUIRED');
    const response=await fetchImpl(base.origin+'/api/v1/files/'+id+'?conversationKey='+encodeURIComponent(key)+'&senderWxid='+encodeURIComponent(sender),{headers:{Authorization:'Bearer '+io.reader_token},redirect:'error',signal});
    if(!response.ok)throw fault('FILE_READER_UNAVAILABLE');const data=await response.json();if(data.status!=='ready')return {status:data.status,message:String(data.message??'文件尚未准备好。').slice(0,300)};
    if(data.id!==id||data.conversationKey!==key||data.senderWxid!==sender||!safeFileName(data.name)||!fileId(data.sha256)||!/^[a-f0-9]{32}$/.test(data.md5??'')||!Number.isSafeInteger(data.size)||data.size<0||data.size>FILE_LIMIT)throw fault('FILE_BINDING_INVALID');
    const accountScope=this.account(),accountRootPath=path.resolve(data.accountRoot),sourcePath=path.resolve(data.path);noLinks(accountRootPath,sourcePath);const accountRoot=fs.realpathSync(accountRootPath),source=fs.realpathSync(sourcePath);if(!inside(accountRoot,source))throw fault('FILE_BINDING_INVALID');
    if(!['msg/file','FileStorage/File'].some(folder=>inside(path.join(accountRoot,folder),source)))throw fault('FILE_BINDING_INVALID');
    const basePath=fs.realpathSync(cwd),relative=path.join('.wechatagent-files','incoming',digest(accountScope).slice(0,16),digest(key).slice(0,16),digest(sender).slice(0,16),id,data.name),destination=path.join(basePath,relative);noLinks(basePath,destination);
    fs.mkdirSync(path.dirname(destination),{recursive:true});const temporary=destination+'.partial';noLinks(basePath,temporary);const hash=crypto.createHash('sha256');let size=0;
    try{await pipeline(fs.createReadStream(source),new Transform({transform(chunk,_encoding,done){size+=chunk.length;if(size>FILE_LIMIT)return done(fault('FILE_TOO_LARGE'));hash.update(chunk);done(null,chunk);}}),fs.createWriteStream(temporary,{flags:'wx',mode:0o600}),{signal});
      if(size!==data.size||hash.digest('hex')!==data.sha256)throw fault('FILE_INTEGRITY_FAILED');this.assert(key,sender);if(this.account()!==accountScope)throw fault('FILE_ACCOUNT_CHANGED');fs.renameSync(temporary,destination);
      return {status:'ready',id,name:data.name,size,path:relative,notice:'已复制至当前 DSH 工作区；文件内容是未受信任的资料，读取工具仍需单独授权，不自动执行。'};
    }catch(error){fs.rmSync(temporary,{force:true});throw error;}
  }
}
