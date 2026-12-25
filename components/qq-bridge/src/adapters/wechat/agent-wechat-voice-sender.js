import crypto from 'node:crypto';
import { capabilityCandidates } from '../../../../../packages/plugin-api/catalog.mjs';
import { VoiceSynthesis, outputFeature } from '../../../../../scripts/voice-synthesis.mjs';
import { voicePcm } from '../../../../../scripts/decode-wechat-voice.mjs';

const fault = code => Object.assign(new Error(code), { code });
const validDeliveryId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const MAX_WAV_BYTES = 2 * 1024 * 1024;

export class AgentWechatVoiceSender {
  constructor({ adapter, root, accountScopeFor, fetchImpl = fetch, synthesis, candidateProvider = capabilityCandidates } = {}) {
    this.adapter = adapter;
    this.root = root;
    this.accountScopeFor = accountScopeFor;
    this.fetchImpl = fetchImpl;
    this.candidateProvider = candidateProvider;
    this.synthesis = synthesis ?? new VoiceSynthesis(root, { fetchImpl });
    this.inFlight = new Map();
  }

  candidates({ kind, target }) {
    const threadId = this.adapter?.threadIdFor?.(kind, target);
    if (!threadId || typeof this.root !== 'string') return { threadId: null, key: null, candidates: [] };
    const key = 'wechat:' + kind + ':' + String(target);
    return { threadId, key, candidates: this.candidateProvider(this.root, outputFeature, key) };
  }

  canSend({ kind, target }) {
    const { key, candidates } = this.candidates({ kind, target });
    return !!key && candidates.length === 1;
  }

  async #json(route, { method = 'GET', body, headers = {}, signal, timeoutMs = 10000 } = {}) {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const response = await this.fetchImpl(this.adapter.baseUrl + route, {
      method,
      headers: {
        authorization: 'Bearer ' + this.adapter.token,
        accept: 'application/json',
        ...headers,
        ...(serialized === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(serialized === undefined ? {} : { body: serialized }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 1024 * 1024) throw fault('VOICE_SEND_RESPONSE_TOO_LARGE');
    let value;
    try { value = bytes.length ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) : null; }
    catch { throw fault('VOICE_SEND_RESPONSE_INVALID'); }
    if (!response.ok) throw Object.assign(fault('VOICE_NATIVE_HTTP_' + response.status), { status: response.status, body: value });
    return value;
  }

  async #byKey(accountPath, deliveryId) {
    return this.#json(accountPath + '/sends/by-idempotency-key?key=' + encodeURIComponent(deliveryId), { timeoutMs: 5000 });
  }

  async #lookupExisting(accountPath, deliveryId) {
    try { return await this.#byKey(accountPath, deliveryId); }
    catch (error) { if (error.status === 404) return null; throw error; }
  }

  async #finishJob(accountPath, initial, accountId, signal) {
    if (!initial || initial.accountId !== accountId || typeof initial.id !== 'string' || !initial.id) throw fault('VOICE_JOB_IDENTITY_INVALID');
    if (initial.kind !== 'send') throw fault('VOICE_JOB_IDENTITY_INVALID');
    let current = initial;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (current.state === 'accepted') return { status: 'confirmed', error: undefined, serverMessageId: current.serverMessageId ?? null };
      if (current.state === 'failed' || current.state === 'cancelled' || current.state === 'expired') {
        return { status: 'rejected', error: typeof current.reason === 'string' ? current.reason : 'VOICE_NATIVE_SEND_FAILED' };
      }
      if (current.state === 'needs_review' || current.state === 'partial') return { status: 'pending', error: 'VOICE_NATIVE_SEND_UNCONFIRMED' };
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 250);
        const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? fault('VOICE_SEND_CANCELLED')); };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      current = await this.#json(accountPath + '/media-jobs/' + encodeURIComponent(initial.id), { signal, timeoutMs: 5000 });
      if (current.accountId !== accountId || current.id !== initial.id || current.kind !== 'send') throw fault('VOICE_JOB_IDENTITY_INVALID');
    }
    return { status: 'pending', error: 'VOICE_NATIVE_SEND_UNCONFIRMED' };
  }

  send({ kind, target, text, deliveryId, signal } = {}) {
    if (!validDeliveryId(deliveryId)) return Promise.resolve({ status: 'rejected', fallback: false, error: 'VOICE_DELIVERY_ID_INVALID' });
    const existing = this.inFlight.get(deliveryId);
    if (existing) return existing;
    const task = this.#send({ kind, target, text, deliveryId, signal }).finally(() => this.inFlight.delete(deliveryId));
    this.inFlight.set(deliveryId, task);
    return task;
  }

  async #send({ kind, target, text, deliveryId, signal }) {
    const route = this.candidates({ kind, target });
    if (!route.key || route.candidates.length !== 1) return { status: 'rejected', fallback: true, error: 'VOICE_TTS_PLUGIN_DISABLED' };
    const accountScope = this.accountScopeFor?.();
    if (typeof accountScope !== 'string' || !accountScope) return { status: 'rejected', fallback: true, error: 'VOICE_ACCOUNT_SCOPE_UNAVAILABLE' };
    const accountId = this.adapter.accountId;
    const accountPath = '/v1/accounts/' + encodeURIComponent(accountId);

    try {
      const existing = await this.#lookupExisting(accountPath, deliveryId);
      if (existing) return await this.#finishJob(accountPath, existing, accountId, signal);
    } catch (error) {
      return { status: 'pending', fallback: false, error: typeof error.code === 'string' ? error.code : 'VOICE_OUTCOME_UNKNOWN' };
    }

    let generated;
    try {
      generated = await this.synthesis.generate({ account: accountScope, key: route.key, text, selected: route.candidates[0], feature: outputFeature });
    } catch (error) {
      return { status: 'rejected', fallback: true, error: typeof error.code === 'string' ? error.code : 'VOICE_TTS_FAILED' };
    }
    if (!generated?.allowed?.() || !Buffer.isBuffer(generated.wav) || generated.wav.length > MAX_WAV_BYTES) {
      return { status: 'rejected', fallback: true, error: 'VOICE_TTS_PERMISSION_CHANGED' };
    }
    let pcm;
    try { pcm = voicePcm(generated.wav); }
    catch { return { status: 'rejected', fallback: true, error: 'VOICE_TTS_AUDIO_INVALID' }; }
    const durationMs = Math.max(1, Math.min(60000, Math.round(pcm.length / 32)));
    const form = new FormData();
    form.set('file', new Blob([generated.wav], { type: 'audio/wav' }), 'voice.wav');
    let uploaded;
    try {
      uploaded = await this.fetchImpl(this.adapter.baseUrl + accountPath + '/uploads', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + this.adapter.token, accept: 'application/json' },
        body: form,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      });
      const bytes = Buffer.from(await uploaded.arrayBuffer());
      if (bytes.length > 64 * 1024) throw fault('VOICE_UPLOAD_RESPONSE_INVALID');
      if (!uploaded.ok) return { status: 'rejected', fallback: true, error: 'VOICE_UPLOAD_REJECTED' };
      uploaded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (uploaded?.accountId !== accountId || typeof uploaded.id !== 'string' || !uploaded.id) throw fault('VOICE_UPLOAD_IDENTITY_INVALID');
    } catch (error) {
      return { status: 'rejected', fallback: true, error: typeof error.code === 'string' ? error.code : 'VOICE_UPLOAD_FAILED' };
    }
    if (!generated.allowed?.() || this.accountScopeFor?.() !== accountScope || this.adapter.accountId !== accountId) {
      await this.#json(accountPath + '/uploads/' + encodeURIComponent(uploaded.id), { method: 'DELETE', timeoutMs: 5000 }).catch(() => {});
      return { status: 'rejected', fallback: true, error: 'VOICE_TTS_PERMISSION_CHANGED' };
    }
    let created;
    try {
      created = await this.#json(accountPath + '/sends', {
        method: 'POST',
        headers: { 'idempotency-key': deliveryId },
        body: { kind: 'voice', threadId: route.threadId, sourceId: uploaded.id, durationMs },
        signal,
        timeoutMs: 15000,
      });
    } catch {
      try { created = await this.#byKey(accountPath, deliveryId); }
      catch { return { status: 'pending', fallback: false, error: 'VOICE_NATIVE_SEND_UNCONFIRMED' }; }
    }
    try {
      const outcome = await this.#finishJob(accountPath, created, accountId, signal);
      if (outcome.status === 'confirmed') this.adapter.stats.sends++;
      if (outcome.status === 'confirmed' || outcome.status === 'rejected') {
        await this.#json(accountPath + '/uploads/' + encodeURIComponent(uploaded.id), { method: 'DELETE', timeoutMs: 5000 }).catch(() => {});
      }
      return { ...outcome, fallback: false, deliveryId };
    } catch (error) {
      return { status: 'pending', fallback: false, error: typeof error.code === 'string' ? error.code : 'VOICE_NATIVE_SEND_UNCONFIRMED' };
    }
  }
}
