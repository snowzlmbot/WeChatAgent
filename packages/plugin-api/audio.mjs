import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const fault=code=>Object.assign(new Error(code),{code});
function agentConfig(root){
  const io=JSON.parse(fs.readFileSync(path.join(root,'state/wechat-io-config.json'),'utf8').replace(/^\uFEFF/,'')),settings=io.agent_wechat;
  if(settings?.enabled!==true||typeof settings.base_url!=='string'||typeof settings.account_id!=='string'||!settings.account_id)throw fault('VOICE_READER_NOT_READY');
  const base=new URL(settings.base_url),loopback=['127.0.0.1','localhost','::1','[::1]'].includes(base.hostname.toLowerCase());
  if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.pathname!=='/'||base.search||base.hash||base.protocol==='http:'&&!loopback)throw fault('VOICE_READER_ENDPOINT_INVALID');
  const file=path.join(root,'state','agent-wechat','api-token.txt'),info=fs.lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink()||info.size>4096)throw fault('VOICE_READER_NOT_READY');
  const token=fs.readFileSync(file,'utf8').trim();if(!token||/[\0\r\n]/.test(token))throw fault('VOICE_READER_NOT_READY');
  return {baseUrl:base.origin,accountId:settings.account_id,token};
}
async function boundedBytes(response,maxBytes=2*1024*1024){
  const declared=Number(response.headers.get('content-length'));if(Number.isFinite(declared)&&declared>maxBytes){await response.body?.cancel();throw fault('VOICE_AUDIO_TOO_LARGE');}
  const reader=response.body?.getReader();if(!reader)throw fault('VOICE_AUDIO_INVALID');const chunks=[];let size=0;
  try{for(;;){const item=await reader.read();if(item.done)break;size+=item.value.byteLength;if(size>maxBytes){await reader.cancel();throw fault('VOICE_AUDIO_TOO_LARGE');}chunks.push(Buffer.from(item.value));}}finally{reader.releaseLock();}
  if(!size)throw fault('VOICE_AUDIO_INVALID');return Buffer.concat(chunks,size);
}
async function waitForAgentVoiceJob(agent,jobId,signal,fetchImpl){
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){
    signal?.throwIfAborted();
    const response=await fetchImpl(agent.baseUrl+'/v1/accounts/'+encodeURIComponent(agent.accountId)+'/media-jobs/'+encodeURIComponent(jobId),{headers:{authorization:'Bearer '+agent.token,accept:'application/json'},redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000)});
    if(!response.ok)throw fault('VOICE_READER_UNAVAILABLE');const job=await response.json();
    if(job.accountId!==agent.accountId||job.id!==jobId||job.kind!=='download')throw fault('VOICE_JOB_INVALID');
    if(job.state==='available')return;
    if(['failed','unsupported','expired','cancelled','needs_review'].includes(job.state))throw fault('VOICE_MEDIA_UNAVAILABLE');
    await new Promise((resolve,reject)=>{let timer;const abort=()=>{clearTimeout(timer);reject(signal.reason??fault('VOICE_INPUT_CANCELLED'));};timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},250);signal?.addEventListener('abort',abort,{once:true});});
  }
  throw fault('VOICE_DOWNLOAD_TIMEOUT');
}
async function agentAudio(root,id,key,format,{signal,fetchImpl}){
  if(!['wav','silk'].includes(format))throw fault('VOICE_REFERENCE_INVALID');
  const agent=agentConfig(root),file=path.join(root,'state','agent-wechat','voice-map.json');let map;
  try{const info=fs.lstatSync(file);if(!info.isFile()||info.isSymbolicLink()||info.size>1024*1024)throw Error();map=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{throw fault('VOICE_REFERENCE_NOT_AVAILABLE');}
  const entry=map?.version===1&&map.accountId===agent.accountId?map.entries?.[id]:null;
  if(!entry||!['private','group'].includes(entry.kind)||key!=='wechat:'+entry.kind+':'+entry.conversationId||typeof entry.messageId!=='string'||!entry.messageId)throw fault('VOICE_CONVERSATION_MISMATCH');
  const accountPath='/v1/accounts/'+encodeURIComponent(agent.accountId),headers={authorization:'Bearer '+agent.token,accept:'application/json'};
  const listed=await fetchImpl(agent.baseUrl+accountPath+'/messages/'+encodeURIComponent(entry.messageId)+'/media',{headers,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000)});
  if(!listed.ok)throw fault('VOICE_READER_UNAVAILABLE');const body=await listed.json(),assets=Array.isArray(body.items)?body.items:[];
  let asset=assets.find(item=>item?.kind==='voice'&&item.variant===(format==='silk'?'encoded':'normal'))??assets.find(item=>item?.kind==='voice');
  if(!asset||asset.accountId!==agent.accountId||asset.messageId!==entry.messageId||typeof asset.id!=='string')throw fault('VOICE_AUDIO_NOT_FOUND');
  if(asset.state!=='available'){
    const transfer=await fetchImpl(agent.baseUrl+accountPath+'/messages/'+encodeURIComponent(entry.messageId)+'/media-transfers',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({messageId:entry.messageId,assetId:asset.id,quality:format==='silk'?'encoded':'normal'}),redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000)});
    if(!transfer.ok)throw fault('VOICE_READER_UNAVAILABLE');const job=await transfer.json();if(job.accountId!==agent.accountId||job.kind!=='download'||typeof job.id!=='string')throw fault('VOICE_JOB_INVALID');
    await waitForAgentVoiceJob(agent,job.id,signal,fetchImpl);
    const refreshed=await fetchImpl(agent.baseUrl+accountPath+'/messages/'+encodeURIComponent(entry.messageId)+'/media',{headers,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000)});
    if(!refreshed.ok)throw fault('VOICE_READER_UNAVAILABLE');const next=await refreshed.json();asset=(Array.isArray(next.items)?next.items:[]).find(item=>item?.id===asset.id);
    if(!asset||asset.accountId!==agent.accountId||asset.messageId!==entry.messageId||asset.kind!=='voice'||asset.state!=='available')throw fault('VOICE_AUDIO_NOT_FOUND');
  }
  const response=await fetchImpl(agent.baseUrl+accountPath+'/media/'+encodeURIComponent(asset.id)+'/content',{headers:{authorization:'Bearer '+agent.token,accept:'application/octet-stream'},redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});
  if(!response.ok)throw fault('VOICE_READER_UNAVAILABLE');const bytes=await boundedBytes(response);
  if(typeof asset.sha256==='string'&&crypto.createHash('sha256').update(bytes).digest('hex')!==asset.sha256)throw fault('VOICE_INTEGRITY_FAILED');
  const mime=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()??asset.contentType;
  if(mime==='audio/silk'){
    const {decodeVoice}=await import('../../scripts/decode-wechat-voice.mjs');
    const decoded=await decodeVoice(bytes);
    if(format==='wav')return {id,mime:'audio/wav',filename:'voice.wav',b64:decoded.b64,durationSeconds:decoded.durationSeconds,sampleRate:16000};
    return {id,mime:'audio/silk',filename:'voice.silk',b64:bytes.toString('base64'),durationSeconds:decoded.durationSeconds,sampleRate:16000};
  }
  if(mime==='audio/wav'){
    const {voicePcm}=await import('../../scripts/decode-wechat-voice.mjs');
    const pcm=voicePcm(bytes);
    if(format==='silk')throw fault('VOICE_AUDIO_FORMAT_UNAVAILABLE');
    return {id,mime:'audio/wav',filename:'voice.wav',b64:bytes.toString('base64'),durationSeconds:pcm.length/32000,sampleRate:16000};
  }
  throw fault('VOICE_AUDIO_FORMAT_UNAVAILABLE');
}

export function createAudioReader(root, {fetchImpl = fetch} = {}) {
  return async (id, key, pluginId, {format = 'wav', signal} = {}) => {
    if (!/^[a-f0-9]{64}$/.test(id) || !['wav', 'silk'].includes(format)) throw Error('VOICE_REFERENCE_INVALID');
    const io = JSON.parse(fs.readFileSync(path.join(root, 'state/wechat-io-config.json'), 'utf8').replace(/^\uFEFF/, ''));
    if(io.agent_wechat?.enabled===true)return agentAudio(root,id,key,format,{signal,fetchImpl});
    const base = new URL(io.reader_base_url);
    if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw Error('VOICE_READER_LOOPBACK_REQUIRED');
    const query = new URLSearchParams({conversationKey: key, pluginId, format});
    const response = await fetchImpl(base.origin+'/api/v1/voices/'+id+'?'+query, {
      headers: {Authorization: 'Bearer '+io.reader_token}, redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(9000), ...(signal ? [signal] : [])]),
    });
    const chunks = []; let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length; if (size > 3*1024*1024) throw Error('VOICE_AUDIO_TOO_LARGE'); chunks.push(chunk);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!response.ok) throw Error(/^VOICE_[A-Z_]{3,80}$/.test(result.error ?? '') ? result.error : 'VOICE_READER_UNAVAILABLE');
    if (result.id !== id || result.conversationKey !== key) throw Error('VOICE_CONVERSATION_MISMATCH');
    if (result.mime !== (format === 'wav' ? 'audio/wav' : 'audio/silk') || result.filename !== 'voice.'+format || !Number.isFinite(result.durationSeconds) || result.durationSeconds <= 0 || result.durationSeconds > 60 || typeof result.b64 !== 'string') throw Error('VOICE_AUDIO_INVALID');
    const bytes = Buffer.from(result.b64, 'base64');
    if (!bytes.length || bytes.length > 2*1024*1024 || bytes.toString('base64') !== result.b64 || crypto.createHash('sha256').update(bytes).digest('hex') !== result.sha256) throw Error('VOICE_INTEGRITY_FAILED');
    return {id, mime: result.mime, filename: result.filename, b64: result.b64, durationSeconds: result.durationSeconds, sampleRate: format === 'wav' ? 16000 : 0};
  };
}
