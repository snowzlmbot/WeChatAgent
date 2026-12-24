/**
 * Selects the text-reply agent from the live project configuration while
 * keeping DSH as the capability host for features not exposed by the
 * OpenClaw Chat Completions endpoint.
 */
export class AgentProviderRouter {
  constructor({ readConfig, dshClient, createOpenClawClient }) {
    if (typeof readConfig !== 'function' || !dshClient || typeof createOpenClawClient !== 'function') {
      throw new TypeError('AgentProviderRouter requires a config reader, DSH client, and OpenClaw client factory');
    }
    Object.assign(this, { readConfig, dshClient, createOpenClawClient });
  }

  selection() {
    const config = this.readConfig();
    const provider = config?.agent?.provider ?? 'dsh';
    if (provider !== 'dsh' && provider !== 'openclaw') throw new Error('AGENT_PROVIDER_INVALID');
    return { provider, settings: config?.agent?.openclaw ?? {} };
  }

  provider() { return this.selection().provider; }

  requiresDsh(metadata = {}) {
    return metadata.workMode === 'assistant'
      || metadata.assistantTaskRequest === true
      || metadata.assistantParentId != null
      || (Array.isArray(metadata.images) && metadata.images.length > 0)
      || (Array.isArray(metadata.webReaderUrls) && metadata.webReaderUrls.length > 0)
      || (Array.isArray(metadata.memberObservations) && metadata.memberObservations.length > 0)
      || metadata.fishNotebookRequest != null
      || metadata.requiresDshCapabilities === true;
  }

  clientFor(metadata = {}) {
    const { provider, settings } = this.selection();
    if (provider === 'dsh' || this.requiresDsh(metadata)) return this.dshClient;
    return this.createOpenClawClient(settings);
  }

  async dshReady(options) {
    try { return (await this.dshClient.connectionHealth(options))?.ready === true; }
    catch { return false; }
  }

  async capability(method, ...args) {
    if (typeof this.dshClient[method] !== 'function') throw Object.assign(new Error('DSH_CAPABILITY_UNAVAILABLE'), { code: 'DSH_CAPABILITY_UNAVAILABLE' });
    if (!(await this.dshReady())) throw Object.assign(new Error('DSH_CAPABILITY_UNAVAILABLE'), { code: 'DSH_CAPABILITY_UNAVAILABLE' });
    return this.dshClient[method](...args);
  }

  followup(conversationKey, message, metadata) {
    const client = this.clientFor(metadata);
    if (client === this.dshClient && typeof this.dshClient.connectionHealth === 'function') {
      return Promise.resolve(this.dshClient.connectionHealth())
        .then(health => {
          if (health?.ready !== true) throw Object.assign(new Error('DSH_CAPABILITY_UNAVAILABLE'), { code: 'DSH_CAPABILITY_UNAVAILABLE' });
          return client.followup(conversationKey, message, metadata);
        });
    }
    return client.followup(conversationKey, message, metadata);
  }

  connectionHealth(options) {
    const { provider } = this.selection();
    const selected = this.clientFor().connectionHealth(options);
    const dsh = provider === 'openclaw' ? Promise.resolve(this.dshClient.connectionHealth(options)).catch(() => ({ ready: false })) : selected;
    return Promise.all([selected, dsh]).then(([health, dshHealth]) => ({
      ...health,
      // Agent switching is not a transport disconnect. Keep the bridge's
      // persisted receive/delivery epoch stable across provider changes.
      instanceId: 'wechatagent-agent-router-v1',
      provider,
      dshReady: dshHealth?.ready === true,
      ...(dshHealth?.instanceId ? { dshInstanceId: dshHealth.instanceId } : {}),
    }));
  }
}
