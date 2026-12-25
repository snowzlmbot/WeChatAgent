import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BaseAdapter } from '../base-adapter.js';
import { normalizeOneBotEvent } from '../../onebot/normalize.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 64 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_ONEBOT_ID = 2147483647;
const MAX_STICKER_METADATA_BYTES = 1024 * 1024;
const MAX_STICKER_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_STICKER_ITEMS = 256;

export function onebotId(threadId) {
  return Number(
    crypto.createHash('sha256').update(String(threadId)).digest().readBigUInt64BE(0) % 2147483647n + 1n,
  );
}

export function agentWechatImageId(accountId, messageId) {
  return crypto.createHash('sha256').update('agent-wechat-image\0' + accountId + '\0' + messageId).digest('hex');
}

export function agentWechatFileId(accountId, messageId, assetId) {
  return crypto.createHash('sha256').update('agent-wechat-file\0' + accountId + '\0' + messageId + '\0' + assetId).digest('hex');
}

export function agentWechatVoiceId(accountId, messageId) {
  return crypto.createHash('sha256').update('agent-wechat-voice\0' + accountId + '\0' + messageId).digest('hex');
}

export function agentWechatStickerId(accountId, sourceKind, stickerId, packId = '') {
  return crypto.createHash('sha256')
    .update('agent-wechat-sticker\0' + accountId + '\0' + sourceKind + '\0' + packId + '\0' + stickerId)
    .digest('hex');
}

function requiredString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(name + ' is required');
  return value.trim();
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new RangeError(name + ' must be an integer from ' + minimum + ' to ' + maximum);
  }
  return number;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A media job reports success as terminal `available` with the server having
// accepted the send; plain text sends report `accepted` directly.
function mediaJobAccepted(status) {
  if (!isRecord(status) || typeof status.state !== 'string') return false;
  if (status.state === 'accepted') return true;
  if (status.state !== 'available') return false;
  return isRecord(status.result) && status.result.serverAcceptance === 'accepted';
}

function normalizeStickerText(value, name, maximum = 120, required = false) {
  if (typeof value !== 'string') {
    if (!required && (value === undefined || value === null)) return '';
    throw new TypeError(name + ' must be a string');
  }
  const text = value.trim();
  if (required && !text) throw new TypeError(name + ' is required');
  if (text.length > maximum || /[\0-\u001f\u007f]/.test(text)) throw new RangeError('invalid ' + name);
  return text;
}

function normalizeStickerTags(value) {
  if (!Array.isArray(value) || value.length > 6) throw new TypeError('tags must contain at most 6 strings');
  const tags = [];
  for (const tag of value) {
    const normalized = normalizeStickerText(tag, 'tag', 16, true);
    if (!tags.includes(normalized)) tags.push(normalized);
  }
  return tags;
}

function stickerLabel(value) {
  if (!isRecord(value) || typeof value.description !== 'string' || !value.description.trim()) return null;
  try {
    return {
      description: normalizeStickerText(value.description, 'description', 120, true),
      tags: normalizeStickerTags(value.tags ?? []),
    };
  } catch {
    return null;
  }
}

function stickerSource(value) {
  if (!isRecord(value) || !['saved', 'pack'].includes(value.kind)) throw new Error('invalid Agent WeChat sticker source');
  const stickerId = requiredString(value.stickerId, 'stickerId');
  if (value.kind === 'pack') return { kind: 'pack', packId: requiredString(value.packId, 'packId'), stickerId };
  return { kind: 'saved', stickerId };
}

function delay(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function readJsonBody(response, maximumBytes) {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    try { await response.body?.cancel(); } catch {}
    throw new Error('Agent WeChat response exceeds the size limit');
  }

  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new Error('Agent WeChat response exceeds the size limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return null;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error('Agent WeChat returned invalid JSON', { cause: error });
  }
}

export class AgentWechatHttpAdapter extends BaseAdapter {
  constructor(config = {}, log = () => {}) {
    super('wechat', { text: true });
    const parsed = new URL(requiredString(config.baseUrl, 'baseUrl'));
    if (
      !['http:', 'https:'].includes(parsed.protocol)
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
    ) {
      throw new TypeError('baseUrl must be an HTTP(S) URL without credentials, query, or fragment');
    }
    this.baseUrl = parsed.toString().replace(/\/+$/, '');
    this.accountId = requiredString(config.accountId, 'accountId');
    this.token = requiredString(config.token, 'token');
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    const configuredCursor = config.cursor === undefined || config.cursor === null ? null : String(config.cursor);
    if (configuredCursor !== null && !/^\d+$/.test(configuredCursor)) {
      throw new TypeError('cursor must be a decimal string');
    }
    this.cursor = null;
    this.stateFile = config.stateFile === undefined || config.stateFile === null
      ? null
      : path.resolve(requiredString(config.stateFile, 'stateFile'));
    this.imageMapFile = config.imageMapFile === undefined || config.imageMapFile === null
      ? (this.stateFile ? path.join(path.dirname(this.stateFile), 'image-map.json') : null)
      : path.resolve(requiredString(config.imageMapFile, 'imageMapFile'));
    this.fileMapFile = config.fileMapFile === undefined || config.fileMapFile === null
      ? (this.stateFile ? path.join(path.dirname(this.stateFile), 'file-map.json') : null)
      : path.resolve(requiredString(config.fileMapFile, 'fileMapFile'));
    this.voiceMapFile = config.voiceMapFile === undefined || config.voiceMapFile === null
      ? (this.stateFile ? path.join(path.dirname(this.stateFile), 'voice-map.json') : null)
      : path.resolve(requiredString(config.voiceMapFile, 'voiceMapFile'));
    this.threadIdToNumericId = new Map();
    this.numericIdToThreadId = new Map();
    this.imageMap = new Map();
    this.fileMap = new Map();
    this.voiceMap = new Map();
    this.stickerMetadataFile = config.metadataFile === undefined || config.metadataFile === null
      ? (config.stickerMetadataFile === undefined || config.stickerMetadataFile === null
        ? (this.stateFile ? path.join(path.dirname(this.stateFile), 'sticker-metadata.json') : null)
        : path.resolve(requiredString(config.stickerMetadataFile, 'stickerMetadataFile')))
      : path.resolve(requiredString(config.metadataFile, 'metadataFile'));
    this.stickerMap = new Map();
    this.stickerLabelMap = new Map();
    this.stickerMetadataLoadedFrom = null;
    this.voiceSender = config.voiceSender ?? null;
    this.#loadThreadMappings();
    this.#loadImageMappings();
    this.#loadFileMappings();
    this.#loadVoiceMappings();
    this.#loadStickerMetadata(this.stickerMetadataFile);
    if (this.cursor === null && configuredCursor !== null) {
      this.cursor = configuredCursor;
      this.#saveThreadMappings({
        byThreadId: this.threadIdToNumericId,
        byNumericId: this.numericIdToThreadId,
      }, this.cursor);
    }
    this.requestTimeoutMs = boundedInteger(config.requestTimeoutMs, 10000, 100, 120000, 'requestTimeoutMs');
    this.streamIdleTimeoutMs = boundedInteger(config.streamIdleTimeoutMs, 60000, 1000, 300000, 'streamIdleTimeoutMs');
    this.sendTimeoutMs = boundedInteger(config.sendTimeoutMs, 30000, 100, 300000, 'sendTimeoutMs');
    this.pollIntervalMs = boundedInteger(config.pollIntervalMs, 100, 10, 10000, 'pollIntervalMs');
    this.reconnectDelayMs = boundedInteger(config.reconnectDelayMs, 250, 10, 30000, 'reconnectDelayMs');
    this.log = typeof log === 'function' ? log : () => {};
    this.running = false;
    this.abortController = null;
    this.streamTask = null;
  }

  #accountPath() {
    return '/v1/accounts/' + encodeURIComponent(this.accountId);
  }

  setVoiceSender(sender) {
    if (!sender || typeof sender.canSend !== 'function' || typeof sender.send !== 'function') throw new TypeError('voiceSender must expose canSend and send');
    this.voiceSender = sender;
  }

  threadIdFor(kind, target) {
    if (!['private', 'group'].includes(kind)) return null;
    const numericTarget = String(target ?? '');
    return /^[1-9]\d{0,9}$/.test(numericTarget) && Number(numericTarget) <= MAX_ONEBOT_ID
      ? this.numericIdToThreadId.get(numericTarget) ?? null
      : null;
  }

  voiceCapability({ kind, target } = {}) {
    return Promise.resolve({ voice: this.voiceSender?.canSend({ kind, target }) === true });
  }

  async sendVoiceText({ kind, target, text, deliveryId, signal } = {}) {
    if (!this.voiceSender) return { status: 'rejected', fallback: true, error: 'VOICE_SEND_UNAVAILABLE' };
    return this.voiceSender.send({ kind, target, text, deliveryId, signal });
  }

  #url(path) {
    return /^https?:\/\//i.test(path) ? path : this.baseUrl + path;
  }

  #headers(extra = {}) {
    return { authorization: 'Bearer ' + this.token, accept: 'application/json', ...extra };
  }

  #loadThreadMappings() {
    if (!this.stateFile) return;
    let state;
    try {
      const metadata = fs.statSync(this.stateFile);
      if (!metadata.isFile() || metadata.size > MAX_RESPONSE_BYTES) {
        throw new Error('Agent WeChat thread mapping state exceeds the size limit');
      }
      state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new Error('Agent WeChat thread mapping state is invalid', { cause: error });
    }
    if (!isRecord(state) || state.version !== 1 || state.accountId !== this.accountId
      || !isRecord(state.byThreadId) || !isRecord(state.byNumericId)) {
      throw new Error('Agent WeChat thread mapping state is invalid');
    }
    if (Object.hasOwn(state, 'cursor')) {
      if (typeof state.cursor !== 'string' || !/^\d+$/.test(state.cursor)) {
        throw new Error('Agent WeChat thread mapping state is invalid');
      }
      this.cursor = state.cursor;
    }

    for (const [threadId, value] of Object.entries(state.byThreadId)) {
      const numericId = String(value);
      if (!threadId || !/^[1-9]\d{0,9}$/.test(numericId) || Number(numericId) > MAX_ONEBOT_ID
        || String(onebotId(threadId)) !== numericId) {
        throw new Error('Agent WeChat thread mapping state is invalid');
      }
      const collision = this.numericIdToThreadId.get(numericId);
      if (collision !== undefined && collision !== threadId) {
        throw new Error('AGENT_WECHAT_THREAD_ID_COLLISION');
      }
      this.threadIdToNumericId.set(threadId, numericId);
      this.numericIdToThreadId.set(numericId, threadId);
    }

    const reverseEntries = Object.entries(state.byNumericId);
    if (reverseEntries.length !== this.threadIdToNumericId.size) {
      throw new Error('Agent WeChat thread mapping state is invalid');
    }
    for (const [numericId, threadId] of reverseEntries) {
      if (typeof threadId !== 'string' || this.numericIdToThreadId.get(numericId) !== threadId) {
        throw new Error('Agent WeChat thread mapping state is invalid');
      }
    }
  }

  #loadImageMappings() {
    if (!this.imageMapFile) return;
    let state;
    try {
      const metadata = fs.lstatSync(this.imageMapFile);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_RESPONSE_BYTES) {
        throw new Error('Agent WeChat image mapping state exceeds the size limit');
      }
      state = JSON.parse(fs.readFileSync(this.imageMapFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new Error('Agent WeChat image mapping state is invalid', { cause: error });
    }
    if (!isRecord(state) || state.version !== 1 || state.accountId !== this.accountId
      || !isRecord(state.entries) || Object.keys(state.entries).length > 4096) {
      throw new Error('Agent WeChat image mapping state is invalid');
    }
    for (const [imageId, entry] of Object.entries(state.entries)) {
      if (!/^[a-f0-9]{64}$/.test(imageId) || !isRecord(entry)
        || typeof entry.messageId !== 'string' || !entry.messageId
        || typeof entry.threadId !== 'string' || !entry.threadId
        || !['private', 'group'].includes(entry.kind)
        || !/^[1-9]\d{0,9}$/.test(String(entry.conversationId))
        || imageId !== agentWechatImageId(this.accountId, entry.messageId)) {
        throw new Error('Agent WeChat image mapping state is invalid');
      }
      this.imageMap.set(imageId, {
        messageId: entry.messageId,
        threadId: entry.threadId,
        kind: entry.kind,
        conversationId: String(entry.conversationId),
      });
    }
  }

  #rememberImage(messageId, threadId, kind, conversationId) {
    if (!this.imageMapFile) throw new Error('Agent WeChat image mapping storage is not configured');
    const imageId = agentWechatImageId(this.accountId, messageId);
    this.imageMap.delete(imageId);
    this.imageMap.set(imageId, { messageId, threadId, kind, conversationId: String(conversationId) });
    let state;
    while (this.imageMap.size > 0) {
      state = JSON.stringify({
        version: 1,
        accountId: this.accountId,
        entries: Object.fromEntries(this.imageMap),
      });
      if (this.imageMap.size <= 4096 && Buffer.byteLength(state, 'utf8') <= MAX_RESPONSE_BYTES) break;
      this.imageMap.delete(this.imageMap.keys().next().value);
    }
    if (typeof state !== 'string' || Buffer.byteLength(state, 'utf8') > MAX_RESPONSE_BYTES) throw new RangeError('Agent WeChat image mapping state exceeds the size limit');
    fs.mkdirSync(path.dirname(this.imageMapFile), { recursive: true });
    const temporaryFile = this.imageMapFile + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporaryFile, state, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporaryFile, this.imageMapFile);
    } catch (error) {
      try { fs.unlinkSync(temporaryFile); } catch {}
      throw error;
    }
    return imageId;
  }

  #loadFileMappings() {
    if (!this.fileMapFile) return;
    let state;
    try {
      const metadata = fs.lstatSync(this.fileMapFile);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_RESPONSE_BYTES) throw new Error('Agent WeChat file mapping state exceeds the size limit');
      state = JSON.parse(fs.readFileSync(this.fileMapFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new Error('Agent WeChat file mapping state is invalid', { cause: error });
    }
    if (!isRecord(state) || state.version !== 1 || state.accountId !== this.accountId || !isRecord(state.entries) || Object.keys(state.entries).length > 4096) {
      throw new Error('Agent WeChat file mapping state is invalid');
    }
    for (const [fileId, entry] of Object.entries(state.entries)) {
      if (!/^[a-f0-9]{64}$/.test(fileId) || !isRecord(entry) || typeof entry.messageId !== 'string' || !entry.messageId
        || typeof entry.assetId !== 'string' || !entry.assetId || typeof entry.threadId !== 'string' || !entry.threadId
        || !['private', 'group'].includes(entry.kind) || !/^[1-9]\d{0,9}$/.test(String(entry.conversationId))
        || typeof entry.senderId !== 'string' || !entry.senderId || fileId !== agentWechatFileId(this.accountId, entry.messageId, entry.assetId)) {
        throw new Error('Agent WeChat file mapping state is invalid');
      }
      this.fileMap.set(fileId, {
        messageId: entry.messageId, assetId: entry.assetId, threadId: entry.threadId,
        kind: entry.kind, conversationId: String(entry.conversationId), senderId: entry.senderId,
        name: typeof entry.name === 'string' ? entry.name : 'attachment', size: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : 0,
      });
    }
  }

  #rememberFile(messageId, asset, threadId, kind, conversationId, senderId) {
    if (!this.fileMapFile) throw new Error('Agent WeChat file mapping storage is not configured');
    const fileId = agentWechatFileId(this.accountId, messageId, asset.id);
    const name = typeof asset.filename === 'string' && asset.filename.length <= 180 && !/[\\/:*?"<>|\0\u0001-\u001f\u007f]/.test(asset.filename)
      ? asset.filename : 'attachment';
    const size = Number.isSafeInteger(asset.byteLength) && asset.byteLength >= 0
      ? asset.byteLength
      : Number.isSafeInteger(asset.advertisedByteLength) && asset.advertisedByteLength >= 0 ? asset.advertisedByteLength : 0;
    this.fileMap.delete(fileId);
    this.fileMap.set(fileId, { messageId, assetId: asset.id, threadId, kind, conversationId: String(conversationId), senderId, name, size });
    let state;
    while (this.fileMap.size > 0) {
      state = JSON.stringify({ version: 1, accountId: this.accountId, entries: Object.fromEntries(this.fileMap) });
      if (this.fileMap.size <= 4096 && Buffer.byteLength(state, 'utf8') <= MAX_RESPONSE_BYTES) break;
      this.fileMap.delete(this.fileMap.keys().next().value);
    }
    if (typeof state !== 'string' || Buffer.byteLength(state, 'utf8') > MAX_RESPONSE_BYTES) throw new RangeError('Agent WeChat file mapping state exceeds the size limit');
    fs.mkdirSync(path.dirname(this.fileMapFile), { recursive: true });
    const temporary = this.fileMapFile + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, state, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, this.fileMapFile);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
    return { id: fileId, name, size };
  }

  #loadVoiceMappings() {
    if (!this.voiceMapFile) return;
    let state;
    try {
      const metadata = fs.lstatSync(this.voiceMapFile);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_RESPONSE_BYTES) throw new Error('Agent WeChat voice mapping state exceeds the size limit');
      state = JSON.parse(fs.readFileSync(this.voiceMapFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new Error('Agent WeChat voice mapping state is invalid', { cause: error });
    }
    if (!isRecord(state) || state.version !== 1 || state.accountId !== this.accountId || !isRecord(state.entries) || Object.keys(state.entries).length > 4096) {
      throw new Error('Agent WeChat voice mapping state is invalid');
    }
    for (const [voiceId, entry] of Object.entries(state.entries)) {
      if (!/^[a-f0-9]{64}$/.test(voiceId) || !isRecord(entry) || typeof entry.messageId !== 'string' || !entry.messageId
        || typeof entry.threadId !== 'string' || !entry.threadId || !['private', 'group'].includes(entry.kind)
        || !/^[1-9]\d{0,9}$/.test(String(entry.conversationId)) || typeof entry.senderId !== 'string' || !entry.senderId
        || voiceId !== agentWechatVoiceId(this.accountId, entry.messageId)) throw new Error('Agent WeChat voice mapping state is invalid');
      this.voiceMap.set(voiceId, { messageId: entry.messageId, threadId: entry.threadId, kind: entry.kind, conversationId: String(entry.conversationId), senderId: entry.senderId });
    }
  }

  #loadStickerMetadata(metadataFile = this.stickerMetadataFile) {
    if (metadataFile === null) {
      this.stickerMetadataLoadedFrom = null;
      return;
    }
    const resolved = path.resolve(requiredString(metadataFile, 'metadataFile'));
    this.stickerMetadataFile = resolved;
    this.stickerMap = new Map();
    this.stickerLabelMap = new Map();
    let state;
    try {
      const metadata = fs.lstatSync(resolved);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_STICKER_METADATA_BYTES) {
        throw new Error('Agent WeChat sticker metadata exceeds the size limit');
      }
      state = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.stickerMetadataLoadedFrom = resolved;
        return;
      }
      throw new Error('Agent WeChat sticker metadata is invalid', { cause: error });
    }
    if (!isRecord(state) || state.version !== 1 || state.accountId !== this.accountId
      || !isRecord(state.entries) || Object.keys(state.entries).length > MAX_STICKER_ITEMS * 4
      || !isRecord(state.labels)) {
      throw new Error('Agent WeChat sticker metadata is invalid');
    }
    for (const [id, entry] of Object.entries(state.entries)) {
      if (!/^[a-f0-9]{64}$/.test(id) || !isRecord(entry)) throw new Error('Agent WeChat sticker metadata is invalid');
      const source = stickerSource(entry.source);
      const expected = agentWechatStickerId(this.accountId, source.kind, source.stickerId, source.packId ?? '');
      if (expected !== id) throw new Error('Agent WeChat sticker metadata is invalid');
      const tags = normalizeStickerTags(entry.tags ?? []);
      const name = normalizeStickerText(entry.name, 'name', 120, true);
      const description = normalizeStickerText(entry.description, 'description', 120, false);
      this.stickerMap.set(id, {
        source, name, description, tags,
        ...(typeof entry.sourceSha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sourceSha256) ? { sourceSha256: entry.sourceSha256 } : {}),
        ...(typeof entry.addedAt === 'number' && Number.isFinite(entry.addedAt) ? { addedAt: entry.addedAt } : {}),
      });
    }
    for (const [id, label] of Object.entries(state.labels)) {
      if (!/^[a-f0-9]{64}$/.test(id) || !this.stickerMap.has(id)) throw new Error('Agent WeChat sticker metadata is invalid');
      const normalized = stickerLabel({ id, ...label });
      if (!normalized) throw new Error('Agent WeChat sticker metadata is invalid');
      this.stickerLabelMap.set(id, normalized);
    }
    this.stickerMetadataLoadedFrom = resolved;
  }

  #saveStickerMetadata(metadataFile = this.stickerMetadataFile) {
    if (metadataFile === null) return;
    const resolved = path.resolve(requiredString(metadataFile, 'metadataFile'));
    this.stickerMetadataFile = resolved;
    const state = JSON.stringify({
      version: 1,
      accountId: this.accountId,
      entries: Object.fromEntries(this.stickerMap),
      labels: Object.fromEntries(this.stickerLabelMap),
    });
    if (Buffer.byteLength(state, 'utf8') > MAX_STICKER_METADATA_BYTES) {
      throw new RangeError('Agent WeChat sticker metadata exceeds the size limit');
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const temporary = resolved + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, state, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, resolved);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
    this.stickerMetadataLoadedFrom = resolved;
  }

  #rememberVoice(messageId, threadId, kind, conversationId, senderId) {
    if (!this.voiceMapFile) throw new Error('Agent WeChat voice mapping storage is not configured');
    const voiceId = agentWechatVoiceId(this.accountId, messageId);
    this.voiceMap.delete(voiceId);
    this.voiceMap.set(voiceId, { messageId, threadId, kind, conversationId: String(conversationId), senderId });
    let state;
    while (this.voiceMap.size > 0) {
      state = JSON.stringify({ version: 1, accountId: this.accountId, entries: Object.fromEntries(this.voiceMap) });
      if (this.voiceMap.size <= 4096 && Buffer.byteLength(state, 'utf8') <= MAX_RESPONSE_BYTES) break;
      this.voiceMap.delete(this.voiceMap.keys().next().value);
    }
    if (typeof state !== 'string' || Buffer.byteLength(state, 'utf8') > MAX_RESPONSE_BYTES) throw new RangeError('Agent WeChat voice mapping state exceeds the size limit');
    fs.mkdirSync(path.dirname(this.voiceMapFile), { recursive: true });
    const temporary = this.voiceMapFile + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, state, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, this.voiceMapFile);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
    return voiceId;
  }

  #mappingCandidate(threadIds) {
    const byThreadId = new Map(this.threadIdToNumericId);
    const byNumericId = new Map(this.numericIdToThreadId);
    for (const threadId of threadIds) {
      if (typeof threadId !== 'string' || !threadId.length) throw new TypeError('threadId is required');
      const numericId = String(onebotId(threadId));
      const previousId = byThreadId.get(threadId);
      const previousThread = byNumericId.get(numericId);
      if (previousId !== undefined && previousId !== numericId) {
        throw new Error('AGENT_WECHAT_THREAD_MAPPING_INVALID');
      }
      if (previousThread !== undefined && previousThread !== threadId) {
        throw new Error('AGENT_WECHAT_THREAD_ID_COLLISION');
      }
      byThreadId.set(threadId, numericId);
      byNumericId.set(numericId, threadId);
    }
    return { byThreadId, byNumericId };
  }

  #saveThreadMappings(candidate, cursor = this.cursor) {
    if (!this.stateFile) return;
    if (cursor !== null && (typeof cursor !== 'string' || !/^\d+$/.test(cursor))) {
      throw new TypeError('cursor must be a decimal string');
    }
    const orderedObject = map => Object.fromEntries([...map.entries()].sort(([left], [right]) => (
      left < right ? -1 : left > right ? 1 : 0
    )));
    const state = JSON.stringify({
      version: 1,
      accountId: this.accountId,
      ...(cursor === null ? {} : { cursor }),
      byThreadId: orderedObject(candidate.byThreadId),
      byNumericId: orderedObject(candidate.byNumericId),
    });
    if (Buffer.byteLength(state, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new RangeError('Agent WeChat thread mapping state exceeds the size limit');
    }
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temporaryFile = this.stateFile + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporaryFile, state, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temporaryFile, this.stateFile);
    } catch (error) {
      try { fs.unlinkSync(temporaryFile); } catch {}
      throw error;
    }
  }

  #rememberThreads(threadIds) {
    const candidate = this.#mappingCandidate(threadIds);
    if (candidate.byThreadId.size !== this.threadIdToNumericId.size) {
      this.#saveThreadMappings(candidate);
      this.threadIdToNumericId = candidate.byThreadId;
      this.numericIdToThreadId = candidate.byNumericId;
    }
    return candidate;
  }

  #rememberThread(threadId) {
    return this.#rememberThreads([threadId]).byThreadId.get(threadId);
  }

  async #requestJson(path, {
    method = 'GET',
    body,
    headers: extraHeaders = {},
    timeoutMs = this.requestTimeoutMs,
  } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Agent WeChat request timed out')), timeoutMs);
    try {
      const headers = this.#headers(extraHeaders);
      let serializedBody;
      if (body !== undefined) {
        serializedBody = JSON.stringify(body);
        if (Buffer.byteLength(serializedBody, 'utf8') > 128 * 1024) {
          throw new RangeError('Agent WeChat request exceeds the size limit');
        }
        headers['content-type'] = 'application/json';
      }
      const response = await this.fetchImpl(this.#url(path), {
        method,
        headers,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
        signal: controller.signal,
        redirect: 'error',
      });
      const data = await readJsonBody(response, MAX_RESPONSE_BYTES);
      if (!response.ok) throw new Error('Agent WeChat HTTP request failed with status ' + response.status);
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  #setConnected(connected) {
    if (this.stats.connected === connected) return;
    this.stats.connected = connected;
    this.emit(connected ? 'open' : 'close');
  }

  #reportError(error) {
    this.stats.errors++;
    if (this.listenerCount('error')) {
      try {
        this.emit('error', error);
      } catch (listenerError) {
        this.log('[Agent WeChat] error listener failed: ' + String(listenerError?.message ?? listenerError));
      }
    } else {
      this.log('[Agent WeChat] ' + String(error?.message ?? error));
    }
  }

  async #runStream(signal) {
    while (!signal.aborted) {
      try {
        await this.#consumeStream(signal);
      } catch (error) {
        if (!signal.aborted) this.#reportError(error);
      } finally {
        this.#setConnected(false);
      }
      if (!signal.aborted) await delay(this.reconnectDelayMs, signal);
    }
  }

  async #readStreamChunk(reader, controller) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('Agent WeChat event stream was idle too long');
        controller.abort(error);
        reject(error);
      }, this.streamIdleTimeoutMs);
    });
    try {
      return await Promise.race([reader.read(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #consumeStream(parentSignal) {
    const controller = new AbortController();
    const abortFromParent = () => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener('abort', abortFromParent, { once: true });
    let headerTimer;
    let reader;
    try {
      const url = new URL(this.#url(this.#accountPath() + '/events/stream'));
      if (this.cursor === null) url.searchParams.set('newest', 'true');
      else url.searchParams.set('after', this.cursor);
      headerTimer = setTimeout(
        () => controller.abort(new Error('Agent WeChat stream request timed out')),
        this.requestTimeoutMs,
      );
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: this.#headers({ accept: 'text/event-stream' }),
        signal: controller.signal,
        redirect: 'error',
      });
      clearTimeout(headerTimer);
      headerTimer = undefined;
      if (!response.ok) throw new Error('Agent WeChat event stream failed with status ' + response.status);
      if (response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream') {
        throw new Error('Agent WeChat response is not an event stream');
      }
      if (!response.body?.getReader) throw new Error('Agent WeChat event stream has no response body');
      reader = response.body.getReader();
      this.#setConnected(true);

      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      let frameBytes = 0;
      let eventName = '';
      let eventId = null;
      let dataLines = [];

      const dispatch = async () => {
        if (dataLines.length) await this.#handleSseFrame({ eventName, eventId, data: dataLines.join('\n') });
        eventName = '';
        eventId = null;
        dataLines = [];
        frameBytes = 0;
      };
      const line = async (rawLine) => {
        const value = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        frameBytes += Buffer.byteLength(rawLine, 'utf8') + 1;
        if (frameBytes > MAX_SSE_EVENT_BYTES) throw new Error('Agent WeChat SSE event exceeds the size limit');
        if (value === '') {
          await dispatch();
          return;
        }
        if (value.startsWith(':')) return;
        const colon = value.indexOf(':');
        const field = colon < 0 ? value : value.slice(0, colon);
        let fieldValue = colon < 0 ? '' : value.slice(colon + 1);
        if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
        if (field === 'data') dataLines.push(fieldValue);
        else if (field === 'event') eventName = fieldValue;
        else if (field === 'id' && !fieldValue.includes('\0')) eventId = fieldValue;
      };

      while (!parentSignal.aborted) {
        const { done, value } = await this.#readStreamChunk(reader, controller);
        if (done) throw new Error('Agent WeChat event stream closed');
        pending += decoder.decode(value, { stream: true });
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const rawLine = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          await line(rawLine);
        }
        if (Buffer.byteLength(pending, 'utf8') + frameBytes > MAX_SSE_EVENT_BYTES) {
          throw new Error('Agent WeChat SSE event exceeds the size limit');
        }
      }
    } finally {
      clearTimeout(headerTimer);
      parentSignal.removeEventListener('abort', abortFromParent);
      if (reader) {
        try { await reader.cancel(); } catch {}
        try { reader.releaseLock(); } catch {}
      }
      this.#setConnected(false);
    }
  }

  async #handleSseFrame(frame) {
    let event;
    try {
      event = JSON.parse(frame.data);
    } catch (error) {
      this.#reportError(new Error('Agent WeChat sent invalid SSE JSON', { cause: error }));
      this.#advanceCursor(frame.eventId);
      return;
    }
    if (!isRecord(event)) {
      this.#advanceCursor(frame.eventId);
      return;
    }
    const cursor = typeof event.cursor === 'string' ? event.cursor : frame.eventId;
    if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) {
      this.#reportError(new Error('Agent WeChat event has no valid cursor'));
      return;
    }
    const kind = typeof event.kind === 'string' ? event.kind : frame.eventName;
    if (kind === 'message.committed') await this.#handleMessageCommitted(event.data);
    this.#advanceCursor(cursor);
  }

  #advanceCursor(cursor) {
    if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) return;
    if (this.cursor !== null && BigInt(cursor) < BigInt(this.cursor)) return;
    if (cursor === this.cursor) return;
    this.#saveThreadMappings({
      byThreadId: this.threadIdToNumericId,
      byNumericId: this.numericIdToThreadId,
    }, cursor);
    this.cursor = cursor;
  }

  async #handleMessageCommitted(data) {
    if (!isRecord(data) || data.direction !== 'incoming') return;
    if (
      typeof data.messageId !== 'string'
      || !data.messageId
      || typeof data.threadId !== 'string'
      || !data.threadId
    ) return;

    const accountPath = this.#accountPath();
    const message = await this.#requestJson(accountPath + '/messages/' + encodeURIComponent(data.messageId));
    if (!isRecord(message) || message.id !== data.messageId || message.accountId !== this.accountId) return;
    const imageMessage = message.type === 3 || message.type === 47;
    const fileMessage = message.type === 49 && message.appMessageType === 6;
    const voiceMessage = message.type === 34;
    if (message.threadId !== data.threadId || message.direction !== 'incoming'
      || (!imageMessage && !fileMessage && !voiceMessage && message.type !== 1)
      || (message.type === 1 && typeof message.body !== 'string')) return;
    if (typeof message.senderId !== 'string' || !message.senderId) return;

    const thread = await this.#requestJson(accountPath + '/threads/' + encodeURIComponent(message.threadId));
    if (!isRecord(thread) || thread.id !== message.threadId || thread.accountId !== this.accountId) return;
    const kind = thread.kind === 'direct' ? 'private' : thread.kind === 'group' ? 'group' : null;
    if (!kind) return;

    const latest = isRecord(thread.lastMessage) && thread.lastMessage.id === message.id ? thread.lastMessage : null;
    const senderName = (typeof latest?.senderName === 'string' && latest.senderName)
      || (kind === 'private' && typeof thread.displayName === 'string' && thread.displayName)
      || message.senderId;
    let numericConversationId;
    try {
      numericConversationId = this.#rememberThread(message.threadId);
    } catch (error) {
      if (error?.message === 'AGENT_WECHAT_THREAD_ID_COLLISION') {
        this.#reportError(error);
        return;
      }
      throw error;
    }
    const numericSenderId = kind === 'private' ? Number(numericConversationId) : onebotId(message.senderId);
    const createdAt = typeof message.createdAt === 'string' ? Date.parse(message.createdAt) / 1000 : NaN;
    const messageText = typeof message.body === 'string' ? message.body : '';
    const segments = [];
    if (messageText) segments.push({ type: 'text', data: { text: messageText } });
    if (imageMessage) {
      const imageId = this.#rememberImage(message.id, message.threadId, kind, numericConversationId);
      segments.push({ type: 'image', data: {
        file: 'wechatagent://image/' + imageId,
        media_id: imageId,
        ...(message.type === 47 ? { media_kind: 'sticker' } : {}),
      } });
    }
    if (fileMessage) {
      try {
        const assetsResponse = await this.#requestJson(accountPath + '/messages/' + encodeURIComponent(message.id) + '/media');
        const assets = Array.isArray(assetsResponse?.items) ? assetsResponse.items : [];
        const asset = assets.find(item => isRecord(item) && typeof item.id === 'string' && item.kind === 'file');
        if (asset) {
          const file = this.#rememberFile(message.id, asset, message.threadId, kind, numericConversationId, message.senderId);
          segments.push({ type: 'file', data: { id: file.id, name: file.name, size: file.size } });
        }
      } catch (error) {
        this.#reportError(new Error('Agent WeChat file metadata is unavailable', { cause: error }));
      }
    }
    if (voiceMessage) {
      const voiceId = this.#rememberVoice(message.id, message.threadId, kind, numericConversationId, message.senderId);
      const durationValue = Number(message.durationSeconds ?? message.audioDurationSeconds ?? (Number.isFinite(message.durationMs) ? message.durationMs / 1000 : NaN));
      segments.push({ type: 'record', data: {
        file: 'wechatagent://voice/' + voiceId,
        voice_id: voiceId,
        ...(Number.isFinite(durationValue) && durationValue > 0 && durationValue <= 60 ? { duration: durationValue } : {}),
      } });
    }
    if (!segments.length) return;
    const event = {
      post_type: 'message',
      message_type: kind,
      user_id: numericSenderId,
      self_id: '',
      time: Number.isFinite(createdAt) ? createdAt : Date.now() / 1000,
      message_id: message.id,
      raw_message: messageText || '[图片]',
      message: segments,
      sender: { user_id: numericSenderId, nickname: senderName, card: senderName },
      wechatagent: { senderWxid: message.senderId },
      ...(kind === 'group'
        ? { group_id: Number(numericConversationId), group_name: thread.displayName || message.threadId }
        : {}),
    };
    const standardMessage = normalizeOneBotEvent('wechat', 'agent-wechat', event);
    if (!standardMessage) return;
    delete standardMessage.raw;
    this.stats.messages++;
    try {
      this.emit('message', standardMessage);
    } catch (error) {
      this.#reportError(error);
    }
  }

  async start() {
    if (this.running) return this;
    this.running = true;
    this.abortController = new AbortController();
    this.streamTask = this.#runStream(this.abortController.signal);
    return this;
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    this.abortController?.abort();
    await this.streamTask;
    this.streamTask = null;
    this.abortController = null;
    this.#setConnected(false);
  }

  async listThreads() {
    const accountPath = this.#accountPath();
    const rows = [];
    const seenCursors = new Set();
    let cursor = null;
    for (let pageNumber = 0; pageNumber < 1000; pageNumber++) {
      const query = new URLSearchParams({ limit: '200' });
      if (cursor !== null) query.set('cursor', cursor);
      const page = await this.#requestJson(accountPath + '/threads?' + query.toString());
      if (!isRecord(page) || !Array.isArray(page.items)) throw new Error('Agent WeChat thread list is invalid');
      for (const thread of page.items) {
        if (
          !isRecord(thread)
          || typeof thread.id !== 'string'
          || !thread.id
          || thread.accountId !== this.accountId
        ) continue;
        if (thread.kind !== 'direct' && thread.kind !== 'group') continue;
        rows.push(thread);
      }
      if (page.nextCursor === undefined || page.nextCursor === null) {
        const mapping = this.#rememberThreads(rows.map(thread => thread.id));
        return rows.map(thread => {
          const numericId = mapping.byThreadId.get(thread.id);
          const displayName = typeof thread.displayName === 'string' && thread.displayName
            ? thread.displayName
            : thread.id;
          return {
            id: Number(numericId),
            threadId: thread.id,
            kind: thread.kind === 'direct' ? 'private' : 'group',
            name: displayName,
            displayName: typeof thread.displayName === 'string' ? thread.displayName : null,
            details: {
              peerId: typeof thread.peerId === 'string' ? thread.peerId : null,
              kind: thread.kind,
              unreadCount: Number.isSafeInteger(thread.unreadCount) ? thread.unreadCount : null,
              muted: typeof thread.muted === 'boolean' ? thread.muted : null,
              pinned: typeof thread.pinned === 'boolean' ? thread.pinned : null,
              folded: typeof thread.folded === 'boolean' ? thread.folded : null,
              lastMessage: isRecord(thread.lastMessage) ? {
                id: typeof thread.lastMessage.id === 'string' ? thread.lastMessage.id : null,
                senderId: typeof thread.lastMessage.senderId === 'string' ? thread.lastMessage.senderId : null,
                senderName: typeof thread.lastMessage.senderName === 'string' ? thread.lastMessage.senderName : null,
                direction: typeof thread.lastMessage.direction === 'string' ? thread.lastMessage.direction : null,
                text: typeof thread.lastMessage.text === 'string' ? thread.lastMessage.text : '',
              } : null,
            },
          };
        });
      }
      if (typeof page.nextCursor !== 'string' || !page.nextCursor || seenCursors.has(page.nextCursor)) {
        throw new Error('Agent WeChat thread cursor is invalid');
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new Error('Agent WeChat thread list exceeded the page limit');
  }

  #stickerMetadata(metadataFile) {
    const resolved = metadataFile === undefined || metadataFile === null
      ? this.stickerMetadataFile
      : path.resolve(requiredString(metadataFile, 'metadataFile'));
    if (resolved !== this.stickerMetadataLoadedFrom) this.#loadStickerMetadata(resolved);
    return resolved;
  }

  #stickerEntry(id, metadataFile) {
    this.#stickerMetadata(metadataFile);
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new TypeError('invalid Agent WeChat sticker ID');
    const entry = this.stickerMap.get(id);
    if (!entry) throw new Error('AGENT_WECHAT_STICKER_NOT_MAPPED');
    return entry;
  }

  #stickerDescription(entry, officialCaption) {
    const label = this.stickerLabelMap.get(entry.id);
    if (label) return label;
    const description = normalizeStickerText(officialCaption, 'caption', 120, false);
    return { description, tags: [] };
  }

  #stickerCandidate(id, source, official = {}, metadataFile = this.stickerMetadataFile) {
    const normalizedSource = stickerSource(source);
    const syntheticId = agentWechatStickerId(
      this.accountId, normalizedSource.kind, normalizedSource.stickerId, normalizedSource.packId ?? '',
    );
    this.#stickerMetadata(metadataFile);
    const previous = this.stickerMap.get(syntheticId);
    const label = this.stickerLabelMap.get(syntheticId);
    const caption = normalizeStickerText(official.caption, 'caption', 120, false);
    const description = label?.description ?? previous?.description ?? caption;
    const tags = label?.tags ?? previous?.tags ?? [];
    const name = (previous?.name ?? description) || 'Agent WeChat 表情';
    const entry = {
      source: normalizedSource,
      name: normalizeStickerText(name, 'name', 120, true),
      description: normalizeStickerText(description, 'description', 120, false),
      tags: normalizeStickerTags(tags),
      ...(previous?.sourceSha256 ? { sourceSha256: previous.sourceSha256 } : {}),
      ...(previous?.addedAt !== undefined ? { addedAt: previous.addedAt } : { addedAt: Date.now() }),
    };
    this.stickerMap.set(syntheticId, entry);
    return {
      id: syntheticId,
      description: entry.description,
      tags: entry.tags,
      receivedAt: entry.addedAt,
      ...(normalizedSource.kind === 'pack' ? { source: 'agent-wechat-pack', packId: normalizedSource.packId } : { source: 'agent-wechat-saved' }),
    };
  }

  #stickerScope() {
    return crypto.createHash('sha256').update('agent-wechat-stickers\0' + this.accountId).digest('hex');
  }

  #stickerRevision(officialRevision) {
    return crypto.createHash('sha256').update(JSON.stringify([
      this.accountId, officialRevision, [...this.stickerMap.entries()].sort(), [...this.stickerLabelMap.entries()].sort(),
    ])).digest('hex');
  }

  async #requestBytes(pathname, maximumBytes = MAX_STICKER_IMPORT_BYTES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Agent WeChat request timed out')), this.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(this.#url(pathname), {
        method: 'GET', headers: this.#headers({ accept: '*/*' }), signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) throw new Error('Agent WeChat HTTP request failed with status ' + response.status);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maximumBytes) throw new Error('Agent WeChat response exceeds the size limit');
      return { bytes, mime: response.headers.get('content-type')?.split(';', 1)[0].trim() || 'application/octet-stream' };
    } finally {
      clearTimeout(timer);
    }
  }

  async #uploadSticker(bytes, name, mime) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Agent WeChat upload timed out')), this.sendTimeoutMs);
    try {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime }), name);
      const response = await this.fetchImpl(this.#url(this.#accountPath() + '/uploads'), {
        method: 'POST', headers: this.#headers(), body: form, signal: controller.signal, redirect: 'error',
      });
      const data = await readJsonBody(response, MAX_RESPONSE_BYTES);
      if (!response.ok) throw new Error('Agent WeChat upload failed with status ' + response.status);
      if (!isRecord(data) || typeof data.id !== 'string' || !data.id) throw new Error('Agent WeChat upload response has no source ID');
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async #pollJob(pathname, { terminal = new Set(['available', 'accepted', 'failed', 'needs_review', 'cancelled', 'expired', 'unsupported']),
    fallbackPath = null } = {}) {
    const deadline = Date.now() + this.sendTimeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { state: 'needs_review', confirmed: false };
      let status;
      try {
        status = await this.#requestJson(pathname, { timeoutMs: Math.min(this.requestTimeoutMs, remaining) });
      } catch (error) {
        if (!fallbackPath) throw error;
        status = await this.#requestJson(fallbackPath, { timeoutMs: Math.min(this.requestTimeoutMs, remaining) });
      }
      if (!isRecord(status) || typeof status.state !== 'string') throw new Error('Agent WeChat job status is invalid');
      if (terminal.has(status.state)) return status;
      await delay(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  async #listOfficialStickers(metadataFile = this.stickerMetadataFile) {
    this.#stickerMetadata(metadataFile);
    const accountPath = this.#accountPath();
    const saved = await this.#requestJson(accountPath + '/custom-stickers');
    if (!isRecord(saved) || !Array.isArray(saved.items) || typeof saved.revision !== 'string') {
      throw new Error('Agent WeChat custom sticker list is invalid');
    }
    const candidates = [];
    for (const item of saved.items.slice(0, MAX_STICKER_ITEMS)) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue;
      candidates.push(this.#stickerCandidate(item.id && agentWechatStickerId(this.accountId, 'saved', item.id), { kind: 'saved', stickerId: item.id }, item, metadataFile));
    }
    // Added official packs are optional. Saved stickers remain usable when the pack catalog is unavailable.
    try {
      const packs = await this.#requestJson(accountPath + '/sticker-packs?membership=added');
      if (isRecord(packs) && Array.isArray(packs.items)) {
        for (const pack of packs.items.slice(0, 32)) {
          if (!isRecord(pack) || typeof pack.id !== 'string' || pack.membership === 'not_added') continue;
          const details = await this.#requestJson(accountPath + '/sticker-packs/' + encodeURIComponent(pack.id) + '/stickers?language=default');
          if (!isRecord(details) || !Array.isArray(details.items)) continue;
          for (const item of details.items.slice(0, MAX_STICKER_ITEMS - candidates.length)) {
            if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue;
            candidates.push(this.#stickerCandidate(item.id, { kind: 'pack', packId: pack.id, stickerId: item.id }, item, metadataFile));
            if (candidates.length >= MAX_STICKER_ITEMS) break;
          }
          if (candidates.length >= MAX_STICKER_ITEMS) break;
        }
      }
    } catch (error) {
      this.log('[Agent WeChat] sticker pack catalog unavailable: ' + String(error?.message ?? error));
    }
    this.#saveStickerMetadata(metadataFile);
    return { saved, candidates };
  }

  async listStickers({ metadataFile } = {}) {
    const resolved = this.#stickerMetadata(metadataFile);
    const { saved, candidates } = await this.#listOfficialStickers(resolved);
    const savedItems = candidates.filter(item => item.source === 'agent-wechat-saved');
    const items = savedItems.map(item => {
      const entry = this.stickerMap.get(item.id);
      const label = this.stickerLabelMap.get(item.id);
      const official = saved.items.find(row => row?.id === entry?.source?.stickerId);
      const original = official?.original;
      const bytes = Number(original?.byteLength);
      const animated = Number(original?.animationFrames) > 1 || original?.contentType === 'image/gif';
      return {
        id: item.id, name: entry?.name || entry?.description || 'Agent WeChat 表情',
        description: label?.description ?? entry?.description ?? '', tags: label?.tags ?? entry?.tags ?? [],
        addedAt: entry?.addedAt ?? Date.now(), animated,
        width: 0, height: 0, bytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0,
        manual: true,
      };
    });
    return {
      scope: crypto.createHash('sha256').update(this.accountId).digest('hex'), revision: saved.revision,
      items, count: items.length, limit: 50, waiting: 0,
    };
  }

  async getStickerPreview(id, { animated = false, metadataFile } = {}) {
    const entry = this.#stickerEntry(id, metadataFile);
    if (entry.source.kind !== 'saved') throw new Error('AGENT_WECHAT_STICKER_PREVIEW_UNAVAILABLE');
    const item = await this.#requestJson(this.#accountPath() + '/custom-stickers/' + encodeURIComponent(entry.source.stickerId));
    const original = item?.original;
    const media = animated ? original : (original?.preview ?? original);
    if (!isRecord(media) || (typeof media.contentUrl !== 'string' || !media.contentUrl) && (typeof media.id !== 'string' || !media.id)) {
      throw new Error('AGENT_WECHAT_STICKER_PREVIEW_UNAVAILABLE');
    }
    const contentUrl = typeof media.contentUrl === 'string' && media.contentUrl
      ? media.contentUrl
      : this.#accountPath() + '/media/' + encodeURIComponent(media.id) + '/content';
    const result = await this.#requestBytes(contentUrl, MAX_STICKER_IMPORT_BYTES);
    return { mime: media.contentType || result.mime, base64: result.bytes.toString('base64') };
  }

  async stickerChoices({ kind, target, query, metadataFile } = {}) {
    if (!['private', 'group'].includes(kind)) throw new TypeError('invalid Agent WeChat kind');
    const { candidates } = await this.#listOfficialStickers(this.#stickerMetadata(metadataFile));
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    return candidates.filter(item => !needle || [item.description, ...(item.tags ?? [])].join(' ').toLowerCase().includes(needle)).slice(0, 20);
  }

  async stickerLabels({ kind, target, ids, metadataFile } = {}) {
    if (!['private', 'group'].includes(kind) || !Array.isArray(ids)) throw new TypeError('invalid Agent WeChat sticker label request');
    this.#stickerMetadata(metadataFile);
    const result = [];
    for (const id of ids.slice(0, 64)) {
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) continue;
      const entry = this.stickerMap.get(id);
      const label = this.stickerLabelMap.get(id);
      if (entry && (label || entry.description)) result.push({ id, description: label?.description ?? entry.description, tags: label?.tags ?? entry.tags ?? [] });
    }
    return result;
  }

  async saveStickerLabels({ kind, target, labels, metadataFile } = {}) {
    if (!['private', 'group'].includes(kind) || !Array.isArray(labels)) throw new TypeError('invalid Agent WeChat sticker label request');
    const resolved = this.#stickerMetadata(metadataFile);
    for (const item of labels.slice(0, 64)) {
      if (!isRecord(item) || typeof item.id !== 'string') throw new TypeError('invalid Agent WeChat sticker label');
      if (!this.stickerMap.has(item.id)) throw new Error('AGENT_WECHAT_STICKER_NOT_MAPPED');
      const label = stickerLabel(item);
      if (!label) throw new TypeError('invalid Agent WeChat sticker label');
      this.stickerLabelMap.set(item.id, label);
      const entry = this.stickerMap.get(item.id);
      this.stickerMap.set(item.id, { ...entry, description: label.description, tags: label.tags });
    }
    this.#saveStickerMetadata(resolved);
    return { saved: labels.length };
  }

  async sendSticker({ kind, target, id, deliveryId, receiptOnly = false, deferReceipt = false, deadlineAt, abandon = false } = {}) {
    if (!['private', 'group'].includes(kind)) throw new TypeError('invalid Agent WeChat kind');
    const numericTarget = String(target ?? '');
    if (!/^[1-9]\d{0,9}$/.test(numericTarget) || Number(numericTarget) > MAX_ONEBOT_ID) throw new TypeError('target must be a mapped numeric thread ID');
    const destination = this.numericIdToThreadId.get(numericTarget);
    if (!destination) throw new Error('AGENT_WECHAT_THREAD_NOT_MAPPED');
    const entry = this.#stickerEntry(id);
    const key = deliveryId === undefined || deliveryId === null || deliveryId === ''
      ? crypto.randomUUID() : requiredString(String(deliveryId), 'deliveryId');
    if (/[\r\n]/.test(key) || Buffer.byteLength(key, 'utf8') > 256) throw new TypeError('invalid deliveryId');
    const accountPath = this.#accountPath();
    if (abandon) return { released: true, deliveryId: key };
    if (receiptOnly) {
      try {
        const existing = await this.#requestJson(accountPath + '/sends/by-idempotency-key?key=' + encodeURIComponent(key));
        if (isRecord(existing) && typeof existing.state === 'string') {
          if (mediaJobAccepted(existing)) return { accepted: true, confirmed: true, delivered: 'confirmed', deliveryId: key, response: existing };
          if (['failed', 'cancelled'].includes(existing.state)) return { accepted: false, confirmed: true, delivered: existing.state, deliveryId: key, response: existing };
        }
      } catch { /* A missing key is an unknown receipt, never a new submission. */ }
      return { accepted: false, attempted: true, confirmed: false, delivered: 'unconfirmed', deliveryId: key };
    }
    // Saved and added-pack stickers can be listed before their bytes have been
    // acquired locally. Acquire the official media first; otherwise the daemon
    // accepts the send job and later fails it as media_processing_failed.
    const download = await this.#requestJson(this.#accountPath() + '/sticker-downloads', {
      method: 'POST',
      body: entry.source.kind === 'pack'
        ? { packId: entry.source.packId, stickerId: entry.source.stickerId }
        : { stickerId: entry.source.stickerId },
      headers: { 'idempotency-key': key + '-download' },
      timeoutMs: this.requestTimeoutMs,
    });
    if (isRecord(download) && typeof download.id === 'string' && download.id
      && !['available', 'accepted'].includes(download.state)) {
      const acquired = await this.#pollJob(this.#accountPath() + '/media-jobs/' + encodeURIComponent(download.id), {
        fallbackPath: this.#accountPath() + '/jobs/' + encodeURIComponent(download.id),
      });
      if (!['available', 'accepted'].includes(acquired.state)) {
        return { accepted: false, attempted: false, confirmed: true, delivered: 'failed', deliveryId: key,
          errorCode: acquired.reason ?? 'sticker_download_failed' };
      }
    }
    const intent = await this.#requestJson(accountPath + '/sends', {
      method: 'POST',
      body: { kind: 'sticker', threadId: destination, source: entry.source },
      headers: { 'idempotency-key': key },
      timeoutMs: Math.min(this.requestTimeoutMs, Number.isFinite(Number(deadlineAt)) ? Math.max(100, Number(deadlineAt) - Date.now()) : this.requestTimeoutMs),
    });
    if (!isRecord(intent) || typeof intent.id !== 'string' || !intent.id) throw new Error('Agent WeChat sticker send response has no job ID');
    const status = intent.state === 'accepted' ? intent : await this.#pollJob(
      accountPath + '/media-jobs/' + encodeURIComponent(intent.id),
      { fallbackPath: accountPath + '/sends/' + encodeURIComponent(intent.id) },
    );
    if (mediaJobAccepted(status)) {
      this.stats.sends++;
      return { accepted: true, confirmed: true, delivered: 'confirmed', deliveryId: key, sendId: intent.id, response: status };
    }
    if (status.state === 'failed' || status.state === 'cancelled') {
      return { accepted: false, attempted: true, confirmed: true, delivered: status.state, deliveryId: key, sendId: intent.id,
        ...(typeof status.reason === 'string' ? { errorCode: status.reason } : {}) };
    }
    return { accepted: false, attempted: true, confirmed: false, delivered: 'unconfirmed', status: status.state, deliveryId: key, sendId: intent.id,
      ...(typeof status.reason === 'string' ? { errorCode: status.reason } : {}) };
  }

  async importSticker({ name, description, tags = [], base64, metadataFile } = {}) {
    const resolved = this.#stickerMetadata(metadataFile);
    const filename = normalizeStickerText(name, 'name', 120, true);
    const text = normalizeStickerText(description ?? filename, 'description', 120, true);
    const normalizedTags = normalizeStickerTags(tags);
    if (typeof base64 !== 'string' || !base64.trim()) throw new TypeError('base64 is required');
    let encoded = base64.trim();
    let mime = 'image/png';
    const dataUrl = /^data:([^;,]+);base64,(.*)$/is.exec(encoded);
    if (dataUrl) { mime = dataUrl[1].toLowerCase(); encoded = dataUrl[2]; }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) throw new TypeError('invalid base64');
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length > MAX_STICKER_IMPORT_BYTES) throw new RangeError('sticker exceeds 8 MiB');
    if (!/^image\/(?:gif|png|jpeg|webp)$/i.test(mime)) {
      const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
      mime = ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' })[extension] ?? mime;
    }
    let upload;
    try {
      upload = await this.#uploadSticker(bytes, filename, mime);
      const known = [...this.stickerMap.entries()].find(([, entry]) => entry.sourceSha256 === upload.sha256);
      const beforeSaved = await this.#requestJson(this.#accountPath() + '/custom-stickers');
      const beforeIds = new Set(Array.isArray(beforeSaved?.items) ? beforeSaved.items.map(item => item?.id).filter(Boolean) : []);
      const preparation = await this.#requestJson(this.#accountPath() + '/sticker-preparations', {
        method: 'POST', body: { sourceId: upload.id, fit: true, maxEdge: 1024 },
        headers: { 'idempotency-key': crypto.randomUUID() },
      });
      if (!isRecord(preparation) || typeof preparation.id !== 'string' || !preparation.id) throw new Error('Agent WeChat sticker preparation has no job ID');
      const prepared = preparation.state === 'available' ? preparation : await this.#pollJob(
        this.#accountPath() + '/sticker-preparations/' + encodeURIComponent(preparation.id),
      );
      if (prepared.state !== 'available') throw new Error('AGENT_WECHAT_STICKER_PREPARATION_' + String(prepared.state).toUpperCase());
      const saved = await this.#requestJson(this.#accountPath() + '/custom-stickers', {
        method: 'POST', body: { source: { kind: 'prepared', preparationId: preparation.id } },
        headers: { 'idempotency-key': crypto.randomUUID() },
      });
      if (!isRecord(saved) || typeof saved.id !== 'string' || !saved.id) throw new Error('Agent WeChat sticker save has no job ID');
      const savedJob = saved.state === 'available' ? saved : await this.#pollJob(
        this.#accountPath() + '/media-jobs/' + encodeURIComponent(saved.id),
        { fallbackPath: this.#accountPath() + '/jobs/' + encodeURIComponent(saved.id) },
      );
      if (savedJob.state !== 'available') throw new Error('AGENT_WECHAT_STICKER_SAVE_' + String(savedJob.state).toUpperCase());
      let officialId = savedJob.result?.stickerId ?? savedJob.result?.id ?? savedJob.result?.sticker?.id;
      if (typeof officialId !== 'string' || !officialId) {
        const after = await this.#requestJson(this.#accountPath() + '/custom-stickers');
        officialId = Array.isArray(after?.items) ? after.items.find(item => item?.id && !beforeIds.has(item.id))?.id : null;
      }
      if (typeof officialId !== 'string' || !officialId) officialId = known?.[1]?.source?.stickerId ?? null;
      if (typeof officialId !== 'string' || !officialId) throw new Error('AGENT_WECHAT_STICKER_ID_UNAVAILABLE');
      const id = agentWechatStickerId(this.accountId, 'saved', officialId);
      this.stickerMap.set(id, { source: { kind: 'saved', stickerId: officialId }, name: filename, description: text, tags: normalizedTags, sourceSha256: upload.sha256, addedAt: Date.now() });
      this.#saveStickerMetadata(resolved);
      return this.listStickers({ metadataFile: resolved });
    } finally {
      if (upload?.id) {
        try { await this.#requestJson(this.#accountPath() + '/uploads/' + encodeURIComponent(upload.id), { method: 'DELETE' }); }
        catch (error) { this.log('[Agent WeChat] upload cleanup deferred: ' + String(error?.message ?? error)); }
      }
    }
  }

  async editSticker({ id, name, description, tags = [], metadataFile, revision } = {}) {
    const resolved = this.#stickerMetadata(metadataFile);
    const current = await this.listStickers({ metadataFile: resolved });
    if (revision !== undefined && revision !== current.revision) throw new Error('AGENT_WECHAT_STICKER_REVISION_MISMATCH');
    const entry = this.#stickerEntry(id, resolved);
    const next = { ...entry, name: normalizeStickerText(name, 'name', 120, true), description: normalizeStickerText(description, 'description', 120, true), tags: normalizeStickerTags(tags) };
    this.stickerMap.set(id, next);
    this.#saveStickerMetadata(resolved);
    return this.listStickers({ metadataFile: resolved });
  }

  async deleteSticker({ id, revision, metadataFile } = {}) {
    const resolved = this.#stickerMetadata(metadataFile);
    const current = await this.listStickers({ metadataFile: resolved });
    if (revision !== undefined && revision !== current.revision) throw new Error('AGENT_WECHAT_STICKER_REVISION_MISMATCH');
    const entry = this.#stickerEntry(id, resolved);
    if (entry.source.kind !== 'saved') throw new Error('AGENT_WECHAT_STICKER_DELETE_UNSUPPORTED');
    const job = await this.#requestJson(this.#accountPath() + '/custom-stickers/' + encodeURIComponent(entry.source.stickerId), {
      method: 'DELETE', headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': current.revision },
    });
    if (isRecord(job) && typeof job.id === 'string' && job.id && job.state !== 'available') {
      const status = await this.#pollJob(this.#accountPath() + '/media-jobs/' + encodeURIComponent(job.id), { fallbackPath: this.#accountPath() + '/jobs/' + encodeURIComponent(job.id) });
      if (!['available', 'accepted'].includes(status.state)) throw new Error('AGENT_WECHAT_STICKER_DELETE_' + String(status.state).toUpperCase());
    }
    this.stickerMap.delete(id);
    this.stickerLabelMap.delete(id);
    this.#saveStickerMetadata(resolved);
    return this.listStickers({ metadataFile: resolved });
  }

  async sendText({ kind, target, text, deliveryId } = {}) {
    if (kind !== 'private' && kind !== 'group') throw new TypeError('invalid Agent WeChat kind');
    const numericTarget = String(target ?? '');
    if (!/^[1-9]\d{0,9}$/.test(numericTarget) || Number(numericTarget) > MAX_ONEBOT_ID) {
      throw new TypeError('target must be a mapped numeric thread ID');
    }
    const destination = this.numericIdToThreadId.get(numericTarget);
    if (!destination) throw new Error('AGENT_WECHAT_THREAD_NOT_MAPPED');
    if (typeof text !== 'string' || !text.length) throw new TypeError('text is required');
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new RangeError('text exceeds 64 KiB');
    if (text.includes('\0')) throw new TypeError('text must not contain NUL');
    const key = deliveryId === undefined || deliveryId === null || deliveryId === ''
      ? crypto.randomUUID()
      : requiredString(String(deliveryId), 'deliveryId');
    if (/[\r\n]/.test(key) || Buffer.byteLength(key, 'utf8') > 256) throw new TypeError('invalid deliveryId');

    const accountPath = this.#accountPath();
    const intent = await this.#requestJson(accountPath + '/sends', {
      method: 'POST',
      body: { kind: 'text', threadId: destination, text },
      headers: { 'idempotency-key': key },
      timeoutMs: this.requestTimeoutMs,
    });
    if (!isRecord(intent) || typeof intent.id !== 'string' || !intent.id) {
      throw new Error('Agent WeChat send response has no send ID');
    }

    const sendId = intent.id;
    const deadline = Date.now() + this.sendTimeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this.#unconfirmedSend(key, sendId, 'unknown');
      const status = await this.#requestJson(accountPath + '/sends/' + encodeURIComponent(sendId), {
        timeoutMs: Math.min(this.requestTimeoutMs, remaining),
      });
      if (!isRecord(status) || typeof status.state !== 'string') {
        throw new Error('Agent WeChat send status is invalid');
      }
      if (status.state === 'accepted') {
        this.stats.sends++;
        return { accepted: true, confirmed: true, delivered: 'confirmed', deliveryId: key, sendId, response: status };
      }
      if (status.state === 'failed') {
        return { accepted: false, attempted: true, confirmed: true, delivered: 'failed', deliveryId: key, sendId,
          ...(typeof status.errorCode === 'string' ? { errorCode: status.errorCode } : {}) };
      }
      if (status.state === 'needs_review') {
        return this.#unconfirmedSend(key, sendId, 'needs_review', status.errorCode);
      }
      if (status.state === 'cancelled') {
        return { accepted: false, attempted: true, confirmed: true, delivered: 'cancelled', deliveryId: key, sendId };
      }
      await delay(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  #unconfirmedSend(deliveryId, sendId, status, errorCode) {
    return {
      accepted: false,
      attempted: true,
      confirmed: false,
      delivered: 'unconfirmed',
      status,
      deliveryId,
      sendId,
      ...(typeof errorCode === 'string' ? { errorCode } : {}),
    };
  }
}
