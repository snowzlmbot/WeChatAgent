import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {PLUGIN_HOST_FILES} from '../packages/plugin-api/contract.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectRoleText } from '../components/qq-bridge/src/role-card.js';
import {personaError} from '../public/console/persona-files.mjs';
import {upsertToolCatalogPatch} from '../packages/dsh-social-bridge-plugin/plugin-catalog.mjs';
import {upsertAssistantPresetPatch} from '../packages/dsh-social-bridge-plugin/assistant-preset.mjs';
import { migrateConnections } from './migrate-io-config.mjs';
import { validateStickerSettings } from '../components/qq-bridge/src/core/sticker-policy.js';
import { validateSearchSettings } from '../packages/dsh-social-bridge-plugin/search-policy.mjs';
import {validateProactiveSettings} from '../components/qq-bridge/src/core/proactive-policy.js';
import { validateContextSettings } from '../packages/dsh-social-bridge-plugin/context-policy.mjs';
import {validateHistorySettings,migrateHistorySettings} from '../packages/dsh-social-bridge-plugin/history-policy.mjs';
import { validateWebReaderSettings } from '../packages/dsh-social-bridge-plugin/web-reader-policy.mjs';
import {validateMemeLibrarySettings} from '../packages/dsh-social-bridge-plugin/meme-library-policy.mjs';
import {validateFishNotebook} from '../packages/dsh-social-bridge-plugin/fish-notebook-policy.mjs';
import {validateMemberMemory} from '../packages/dsh-social-bridge-plugin/member-memory-policy.mjs';

import {validateConversationSettings,conversationMode} from '../packages/dsh-social-bridge-plugin/conversation-policy.mjs';
import {migrateDshSettings} from '../packages/dsh-social-bridge-plugin/dsh-migration.mjs';
import {hookProfile} from './hook-profiles.mjs';
import {INPUT_BACKEND,inputSettings} from './input-sender.mjs';
export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
};
export function validateConfig(config) {
  validateFishNotebook(config.wechat?.fishNotebook);
  validateHistorySettings(config.wechat?.history);
  validateMemberMemory(config.wechat?.memberMemory);
  validateMemeLibrarySettings(config.wechat?.memeLibrary);
  validateConversationSettings(config.wechat);
  validateStickerSettings(config.wechat?.stickers);
  validateSearchSettings(config.wechat?.search);
  validateProactiveSettings(config.wechat?.proactive);
  validateContextSettings(config.wechat?.context);
  validateWebReaderSettings(config.wechat?.webReader);
  if (config.version !== 1) throw new Error('Unsupported WeChatAgent config version');
  const provider = config.agent?.provider ?? 'dsh';
  if (!['dsh', 'openclaw'].includes(provider)) throw new Error('agent.provider must be dsh or openclaw');
  if (provider === 'openclaw') {
    const settings = config.agent?.openclaw;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Configure the OpenClaw Gateway connection');
    if (typeof settings.baseUrl !== 'string' || settings.baseUrl.length > 2048 || /[\0\r\n]/.test(settings.baseUrl)) throw new Error('Invalid OpenClaw Gateway URL');
    const url = new URL(settings.baseUrl);
    const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(url.hostname.toLowerCase());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.protocol === 'http:' && !loopback) throw new Error('OpenClaw Gateway must use HTTPS or an HTTP loopback URL');
    if (typeof settings.agentId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(settings.agentId)) throw new Error('Invalid OpenClaw agent ID');
  }
  const agentWechat = config.runtime?.sender === 'agent-wechat';
  if (!['nt', 'bundled', 'existing', ...(agentWechat ? ['agent-wechat'] : [])].includes(config.runtime?.weflowMode ?? 'nt')) throw new Error('weflowMode must be nt, bundled, existing or agent-wechat');
  if (agentWechat && config.runtime.weflowMode !== 'agent-wechat') throw new Error('Agent WeChat transport requires runtime.weflowMode=agent-wechat');
  if (!['wechat-hook', INPUT_BACKEND, 'agent-wechat'].includes(config.runtime?.sender)) throw new Error('sender must be wechat-hook, wechat-input or agent-wechat; the UIA and Helper senders have been removed');
  if (agentWechat) {
    config.agentWechat ??= { baseUrl: 'http://127.0.0.1:6174', accountId: '', localDaemon: true };
    const settings = config.agentWechat;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Agent WeChat API settings are required');
    for (const [key, limit] of [['baseUrl', 2048], ['accountId', 256]]) {
      const value = settings[key] ?? '';
      if (typeof value !== 'string' || value.length > limit || /[\0\r\n]/.test(value)) throw new Error('Invalid Agent WeChat ' + key);
    }
    if (settings.localDaemon !== undefined && typeof settings.localDaemon !== 'boolean') throw new Error('Agent WeChat localDaemon must be a boolean');
    if (settings.baseUrl) {
      const url = new URL(settings.baseUrl);
      const loopback = ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(url.hostname.toLowerCase());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.protocol === 'http:' && !loopback) throw new Error('Agent WeChat API must use HTTPS or an HTTP loopback URL');
    }
  } else if ((config.runtime?.weflowMode ?? 'nt') !== 'nt' && config.runtime?.sender === INPUT_BACKEND) throw new Error('Foreground input requires the NT reader for account and receipt checks');
  if (config.runtime.sender === INPUT_BACKEND) {
    if ((config.runtime.weflowMode ?? 'nt') !== 'nt') throw new Error('Foreground input requires the NT reader for account and receipt checks');
    try { inputSettings(config, projectRoot); } catch (error) { throw new Error('Invalid foreground input settings: ' + error.message); }
  }
  if (config.runtime.sender === 'wechat-hook') {
    if ((config.runtime.weflowMode ?? 'nt') !== 'nt') throw new Error('WeChat-Hook requires the NT reader for account and receipt checks');
    const url = new URL(config.hook?.baseUrl ?? '');
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Hook API must be an HTTP loopback base URL');
    if (!hookProfile(config.hook.expectedVersion) || !config.hook.wechatExecutable || /[\r\n"\0]/.test(config.hook.wechatExecutable)) throw new Error('Configure a supported, exactly matching WeChat-Hook executable and version');
    for (const [key, low, high] of [['requestTimeoutMs',1000,5000],['receiptTimeoutMs',1000,18000],['maxConcurrentSends',1,4]]) {
      const value = config.hook[key];
      if (!Number.isInteger(value) || value < low || value > high) throw new Error('Invalid Hook ' + key);
    }
    const port = Number(url.port || 80);
    if (Object.values(config.ports ?? {}).includes(port)) throw new Error('Hook port must be distinct from the four project ports');
  }
  const ports = Object.values(config.ports ?? {});
  if (ports.length !== 4 || ports.some(p => !Number.isInteger(p) || p < 1024 || p > 65535) || new Set(ports).size !== 4) throw new Error('Configure four distinct service ports between 1024 and 65535');
  if (!['weflow','onebot','adapter','dshPlugin'].every(key => Number.isInteger(config.ports[key]))) throw new Error('Required ports: weflow, onebot, adapter, dshPlugin');
  if (!agentWechat && (!config.runtime?.python || !Array.isArray(config.account?.nicknames) || !config.account.nicknames.length)) throw new Error('Python and account nicknames are required');
  for (const kind of ['groups', 'private']) {
    if (!Array.isArray(config.wechat?.whitelist?.[kind]) || config.wechat.whitelist[kind].some(id => !/^\d+$/.test(String(id)) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) throw new Error(`Invalid ${kind} OneBot IDs; use the numeric IDs in Bridge logs`);
  }
  const role = value => typeof value === 'string' && /^[^\\/\0.][^\\/\0]{0,60}$/.test(value) && !value.includes('..');
  if (!role(config.persona?.default) || Object.values(config.persona?.chats ?? {}).some(value => !role(value))) throw new Error('Invalid persona name');
  if (!['hybrid', 'mention'].includes(config.wechat.wake_mode)) throw new Error('wake_mode must be hybrid or mention');
  if (!config.dsh?.provider || !config.dsh?.model || /[\r\n]/.test(config.dsh.provider + config.dsh.model)) throw new Error('Configure DSH provider and model IDs');
  return config;
}
export function prepare(root = projectRoot) {
  const configFile = path.join(root, 'config', 'wechatagent.json');
  if (!fs.existsSync(configFile)) fs.copyFileSync(path.join(root, 'config', 'wechatagent.example.json'), configFile);
  migrateConnections(root);
  const config = read(configFile);
  config.agent ??= { provider: 'dsh', openclaw: { baseUrl: 'http://127.0.0.1:18789', agentId: 'default' } };
  config.agent.provider ??= 'dsh';
  config.agent.openclaw ??= { baseUrl: 'http://127.0.0.1:18789', agentId: 'default' };
  validateConfig(config);
  if(migrateHistorySettings(config)){validateConfig(config);write(configFile,config);}
  const migratedMeme=migrateDshSettings(root,config);if(migratedMeme!==null){validateConfig(config);write(configFile,config);}
  const state = path.join(root, 'state');
  for (const dir of ['logs', 'weflow', 'attachments']) fs.mkdirSync(path.join(state, dir), { recursive: true });
  if (config.runtime.sender === 'wechat-hook') {
    const hookDir = path.join(state, 'hook');
    fs.mkdirSync(hookDir, { recursive: true });
    const hookToken = path.join(hookDir, 'native-token.txt');
    if (!fs.existsSync(hookToken)) fs.writeFileSync(hookToken, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    if (!/^[a-f0-9]{64}$/.test(fs.readFileSync(hookToken, 'utf8').trim())) throw new Error('Invalid native Hook token');
  }
  const tokenFile = path.join(state, 'social-dsh-token.txt');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  const roleTexts=new Map();
  for (const name of new Set([config.persona.default, ...Object.values(config.persona.chats ?? {})])) {
    const file=path.join(root, 'roles', `${name}.md`);
    if (!fs.existsSync(file)) throw new Error(`Persona file missing: ${name}.md`);
    const raw=fs.readFileSync(file,'utf8'),rawError=personaError(name,raw);
    if(rawError)throw new Error(`人格“${name}”：${rawError}`);
    const selected=selectRoleText(raw,'v2'),selectedError=personaError(name,selected);
    if(selectedError)throw new Error(`人格“${name}”在当前模式下无有效内容，请检查人格卡的模式标记。${selectedError}`);
    roleTexts.set(name,selected);
  }
  const ioFile = path.join(state, 'wechat-io-config.json');
  const previousIo = fs.existsSync(ioFile) ? read(ioFile) : {};
  write(ioFile, { reader_base_url: `http://127.0.0.1:${config.ports.weflow}`,
    reader_token: previousIo.reader_token || crypto.randomBytes(32).toString('hex'),
    ...(config.runtime.sender==='agent-wechat'?{agent_wechat:{enabled:true,base_url:config.agentWechat.baseUrl,account_id:config.agentWechat.accountId||'primary'}}:{}),
    self_wxid: previousIo.self_wxid || '', onebot_ws_url: `ws://127.0.0.1:${config.ports.onebot}/ws` });
  const roleText = name => roleTexts.get(name);
  if(config.runtime.sender==='agent-wechat')fs.mkdirSync(path.join(state,'agent-wechat'),{recursive:true});
  if(config.agent.provider==='openclaw')fs.mkdirSync(path.join(state,'openclaw'),{recursive:true});
  const agentConfig = {
    provider: config.agent.provider,
    ...(config.agent.provider === 'openclaw' ? {
      openclaw: {
        ...config.agent.openclaw,
        tokenFile: path.join(state, 'openclaw/gateway-token.txt'),
      },
    } : {}),
  };
  write(path.join(state, 'bridge-config.json'), {
    project_root:root,
    agent: agentConfig,
    platforms: { wechat: { enabled: true, adapter: config.runtime.sender==='agent-wechat'?'agent-wechat':'wechat-onebot', ...(config.runtime.sender==='agent-wechat'?{agentWechat:{...config.agentWechat,tokenFile:path.join(state,'agent-wechat/api-token.txt'),stateFile:path.join(state,'agent-wechat/thread-map.json'),imageMapFile:path.join(state,'agent-wechat/image-map.json'),fileMapFile:path.join(state,'agent-wechat/file-map.json'),voiceMapFile:path.join(state,'agent-wechat/voice-map.json')}}:{onebot:{server:{host:'127.0.0.1',port:config.ports.onebot,path:'/ws',timeoutMs:45000}}}), ...config.wechat } },
    dsh_plugin: { url: `http://127.0.0.1:${config.ports.dshPlugin}`, timeoutMs: 190000 },
    sticker_policy_file: configFile,
    search_policy_file: configFile,
    search_state_file: path.join(state,'search/state.json'),
    proactive_policy_file:configFile,
    proactive_state_file:path.join(state,'proactive/state.json'),
    context_policy_file:configFile,
    message_buffer: { path: path.join(state, 'social-messages.json'), max_messages_per_chat: 300 },
    // Original Bridge accepts inline persona text; it needs no source/path changes.
    persona_name: config.persona.default,
    role: roleText(config.persona.default), roles: Object.fromEntries(Object.entries(config.persona.chats ?? {}).map(([key, name]) => [key, { name, persona: roleText(name) }])), social: config.social,
  });
  const bufferFile = path.join(state, 'social-messages.json');
  if (fs.existsSync(bufferFile)) {
    const buffer = read(bufferFile);
    let changed = false;
    for (const [key, rows] of Object.entries(buffer.chats ?? {})) {
      const match = /^wechat:(private|group):(\d+)$/.exec(key);
      if (match && !config.wechat.whitelist[match[1] === 'group' ? 'groups' : 'private'].map(String).includes(match[2])) {
        for (const row of rows) if (!row.processed) { row.processed = true; changed = true; }
      }
    }
    if (changed) write(bufferFile, buffer);
  }
  // Bundle config is read again when DSH fully restarts. Secrets stay in state.
  const patchFile = path.join(root, 'packages', 'dsh-social-bridge-plugin', 'cordis.patch.yml');
  if (fs.existsSync(patchFile)) {
    const existingPatch=fs.readFileSync(patchFile,'utf8');
    const before=upsertAssistantPresetPatch(upsertToolCatalogPatch(existingPatch,root),root);
    let after = before.replace(/^(        provider:).*/m, `$1 ${JSON.stringify(config.dsh.provider)}`).replace(/^(        model:).*/m, `$1 ${JSON.stringify(config.dsh.model)}`);
    const moduleDir=path.dirname(patchFile),sources=['fish-notebook.mjs','fish-notebook-policy.mjs','fish-notebook-store.mjs','memory-summary.mjs','reply-layout-policy.mjs','assistant-notifications.mjs','assistant-feedback.mjs','assistant-tasks.mjs','file-tools.mjs','file-transfers.mjs','assistant-policy.mjs','plugin-catalog.mjs','work-modes.mjs','assistant-preset.mjs','local-policy.mjs','image-input.mjs','deadline.mjs','prompt-context.mjs','member-memory.mjs','member-memory-policy.mjs','meme-library.mjs','meme-library-policy.mjs','native-context.mjs','session-groups.mjs','conversation-policy.mjs','dsh-access.mjs','dsh-bundled.mjs','sticker-pool-review.mjs','dsh-migration.mjs','web-reader.mjs','web-reader-policy.mjs','web-reader-content.mjs','web-reader-fetch.mjs','web-reader-zxsj.mjs','skills/web-reader/skill.json','skills/web-reader/SKILL.md','skills/web-reader/references/quotes.md','skills/web-reader/references/video.md','model-search.mjs','dsh-search.mjs','search-provider.mjs','skills/search/skill.json','skills/search/SKILL.md','search-budget.mjs','search-policy.mjs','weather-query.mjs','weather-source.mjs','social-tool-policy.mjs','social-tool-restrict.mjs','context-policy.mjs','history-policy.mjs','history-store.mjs','history-runtime.mjs','usage-summary.mjs','request-window.mjs'].map(name=>path.join(moduleDir,name));
    for(const name of ['index.mjs','catalog.mjs','snapshots.mjs']){const file=path.join(root,'packages/extension-runtime',name);if(fs.existsSync(file))sources.push(file);}
    if(fs.existsSync(path.join(root,'packages/plugin-api')))for(const name of PLUGIN_HOST_FILES){const file=path.join(root,name);if(!fs.existsSync(file))throw new Error('插件宿主文件不完整，请更新 WeChatAgent：'+name);sources.push(file);}
    if(sources.every(file=>fs.existsSync(file))){
      const revision=crypto.createHash('sha256').update(Buffer.concat(sources.map(file=>fs.readFileSync(file)))).digest('hex').slice(0,16);
      // Revision inputs may grow or move; the Cordis plugin entry stays fixed.
      const entry=pathToFileURL(path.join(moduleDir,'native-context.mjs')).href+'?wechatagent='+revision;
      after=after.replace(/(    - id: dsh-social-bridge-plugin\r?\n      name:).*/,'$1 '+JSON.stringify(entry));
      const restrictEntry=pathToFileURL(path.join(moduleDir,'social-tool-restrict.mjs')).href+'?wechatagent='+revision;
      after=after.replace(/(          - id: social-tool-restrict\r?\n            name:).*/,'$1 '+JSON.stringify(restrictEntry));
    }
    after = /^        port:/m.test(after) ? after.replace(/^        port:.*/m, `        port: ${config.ports.dshPlugin}`) : after.replace(/^(        model:.*)$/m, `$1\n        port: ${config.ports.dshPlugin}`);
    if(migratedMeme&&Object.keys(migratedMeme).length&&!/^        memeSearch:/m.test(after))after=after.replace(/^(        port:.*)$/m,'$1\n        memeSearch: '+JSON.stringify(migratedMeme));
    if (existingPatch !== after) fs.writeFileSync(patchFile, after);
  }
  // Original WeFlow owns its encrypted configuration in every provider mode.
  return config;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepare(); console.log('WeChatAgent configuration prepared; secrets were not printed.');
}
