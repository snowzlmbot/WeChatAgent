import fs from 'node:fs';
import path from 'node:path';
import { OpenClawAgentClient } from '../components/qq-bridge/src/openclaw/openclaw-agent-client.js';

export function createOpenClawConsole({ root, configFor, fetchImpl = fetch }) {
  const tokenFile = path.join(root, 'state', 'openclaw', 'gateway-token.txt');

  function token() {
    if (!fs.existsSync(tokenFile)) return '';
    const info = fs.lstatSync(tokenFile);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error('OPENCLAW_TOKEN_FILE_INVALID');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  }

  function configured() { return token().length > 0; }

  async function status() {
    const settings = configFor()?.agent?.openclaw ?? {};
    if (!configured()) return { configured: false, baseUrl: settings.baseUrl ?? '', agentId: settings.agentId ?? 'default' };
    const client = new OpenClawAgentClient({
      baseUrl: settings.baseUrl,
      token: token(),
      agentId: settings.agentId ?? 'default',
      fetchImpl,
      timeoutMs: 5000,
    });
    return { configured: true, baseUrl: client.baseUrl, agentId: client.agentId, ...(await client.connectionHealth()) };
  }

  function saveToken(value) {
    if (typeof value !== 'string' || value.trim().length < 16 || value.length > 4096 || /[\0\r\n]/.test(value)) {
      throw new Error('OPENCLAW_TOKEN_INVALID');
    }
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    const temporary = tokenFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, value.trim(), { encoding: 'utf8', flag: 'w', mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, tokenFile);
  }

  function client() {
    const settings = configFor()?.agent?.openclaw ?? {};
    return new OpenClawAgentClient({
      baseUrl: settings.baseUrl,
      token: token(),
      agentId: settings.agentId ?? 'default',
      fetchImpl,
    });
  }

  return { client, configured, saveToken, status, tokenFile };
}
