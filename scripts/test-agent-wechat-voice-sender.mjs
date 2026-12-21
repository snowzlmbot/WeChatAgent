import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AgentWechatVoiceSender } from '../components/qq-bridge/src/adapters/wechat/agent-wechat-voice-sender.js';
import { pcmWav } from './decode-wechat-voice.mjs';

test('authorized voice output synthesizes, uploads and confirms an idempotent native voice send', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wechat-voice-send-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const token='fixture-voice-send-token', accountId='account-1', threadId='thread-1', deliveryId='a'.repeat(64);
  const wav=pcmWav(Buffer.alloc(3200,5)), requests=[], jobs=new Map();let uploadCount=0,sendCount=0,synthesisCount=0;
  const server=http.createServer(async(request,response)=>{
    requests.push({method:request.method,url:request.url,authorization:request.headers.authorization,key:request.headers['idempotency-key']});
    if(request.headers.authorization!=='Bearer '+token)return response.writeHead(401).end();
    if(request.method==='POST'&&request.url==='/v1/accounts/account-1/uploads'){
      const chunks=[];for await(const chunk of request)chunks.push(chunk);const body=Buffer.concat(chunks);assert(body.includes(wav));uploadCount++;
      response.writeHead(201,{'content-type':'application/json'});response.end(JSON.stringify({id:'voice-source-1',accountId}));return;
    }
    if(request.method==='POST'&&request.url==='/v1/accounts/account-1/sends'){
      const chunks=[];for await(const chunk of request)chunks.push(chunk);const send=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.deepEqual(send,{kind:'voice',threadId,sourceId:'voice-source-1',durationMs:100});assert.equal(request.headers['idempotency-key'],deliveryId);sendCount++;
      const job={id:'voice-job-1',accountId,kind:'send',state:'queued'};jobs.set(deliveryId,job);
      response.writeHead(202,{'content-type':'application/json'});response.end(JSON.stringify(job));return;
    }
    if(request.method==='GET'&&request.url==='/v1/accounts/account-1/sends/by-idempotency-key?key='+deliveryId){
      const job=jobs.get(deliveryId);if(!job)return response.writeHead(404,{'content-type':'application/json'}).end('{}');
      response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(job));return;
    }
    if(request.method==='GET'&&request.url==='/v1/accounts/account-1/media-jobs/voice-job-1'){
      const job={id:'voice-job-1',accountId,kind:'send',state:'accepted',serverMessageId:'wechat-voice-42'};jobs.set(deliveryId,job);
      response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(job));return;
    }
    if(request.method==='DELETE'&&request.url==='/v1/accounts/account-1/uploads/voice-source-1'){
      response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({released:true}));return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));});
  const adapter={baseUrl:'http://127.0.0.1:'+server.address().port,accountId,token,stats:{sends:0},threadIdFor:()=>threadId};
  const sender=new AgentWechatVoiceSender({adapter,root,accountScopeFor:()=> 'account-scope-1',candidateProvider:()=>[{id:'speech-synthesis',generation:2,revision:'revision-1'}],synthesis:{generate:async()=>{synthesisCount++;return {wav,allowed:()=>true};}}});
  assert.equal(sender.canSend({kind:'private',target:'123'}),true);
  const first=await sender.send({kind:'private',target:'123',text:'你好',deliveryId});
  assert.equal(first.status,'confirmed');assert.equal(first.serverMessageId,'wechat-voice-42');
  const second=await sender.send({kind:'private',target:'123',text:'你好',deliveryId});
  assert.equal(second.status,'confirmed');
  assert.equal(synthesisCount,1);assert.equal(uploadCount,1);assert.equal(sendCount,1);assert.equal(adapter.stats.sends,1);
});
