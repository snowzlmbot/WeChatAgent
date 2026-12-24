import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { windowsPowerShellEnvironment } from './console-process.mjs';

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_QR_BYTES = 2 * 1024 * 1024;
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,160}$/.test(value);

function readToken(file) {
  if (!file || !fs.existsSync(file)) return '';
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error('AGENT_WECHAT_TOKEN_FILE_INVALID');
  const token = fs.readFileSync(file, 'utf8').trim();
  if (/[\0\r\n]/.test(token)) throw new Error('AGENT_WECHAT_TOKEN_INVALID');
  return token;
}

function secureWindowsAcl(file, directory) {
  if (process.platform !== 'win32') return;
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    directory ? '$acl = New-Object System.Security.AccessControl.DirectorySecurity' : '$acl = New-Object System.Security.AccessControl.FileSecurity',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$acl.SetOwner($sid)',
    'foreach ($value in @($sid.Value, "S-1-5-18")) {',
    '  $identity = New-Object System.Security.Principal.SecurityIdentifier($value)',
    directory
      ? '  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")'
      : '  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, "FullControl", "Allow")',
    '  $acl.AddAccessRule($rule)',
    '}',
    'Set-Acl -LiteralPath $env:WECHATAGENT_PRIVATE_FILE -AclObject $acl',
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: windowsPowerShellEnvironment({ ...process.env, WECHATAGENT_PRIVATE_FILE: file }), stdio: 'ignore', timeout: 15000, windowsHide: true,
  });
}

async function readLimited(response, limit) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > limit) {
    await response.body?.cancel();
    throw new Error('AGENT_WECHAT_RESPONSE_TOO_LARGE');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('AGENT_WECHAT_RESPONSE_TOO_LARGE');
      }
      parts.push(Buffer.from(item.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, size);
}

export function createAgentWechatConsole({ root, configFor, fetchImpl = fetch }) {
  const tokenFile = path.join(root, 'state', 'agent-wechat', 'api-token.txt');

  function connection() {
    const settings = configFor()?.agentWechat ?? {};
    const base = typeof settings.baseUrl === 'string' ? settings.baseUrl.trim() : '';
    const accountId = typeof settings.accountId === 'string' ? settings.accountId.trim() : '';
    if (!base) throw new Error('AGENT_WECHAT_URL_NOT_CONFIGURED');
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('AGENT_WECHAT_URL_INVALID');
    }
    const token = readToken(tokenFile);
    if (!token) throw new Error('AGENT_WECHAT_TOKEN_NOT_CONFIGURED');
    return { baseUrl: url.toString().replace(/\/+$/, ''), accountId, token };
  }

  async function request(route, { method = 'GET', body, signal, timeoutMs = 5000 } = {}) {
    const current = connection();
    if (typeof route !== 'string' || !route.startsWith('/v1/') || route.startsWith('//')) throw new Error('AGENT_WECHAT_ROUTE_INVALID');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(current.baseUrl + route, {
        method,
        headers: {
          authorization: 'Bearer ' + current.token,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        redirect: 'error',
      });
      const bytes = await readLimited(response, MAX_JSON_BYTES);
      if (!response.ok) throw new Error('AGENT_WECHAT_HTTP_' + response.status);
      if (!bytes.length) return null;
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new Error('AGENT_WECHAT_JSON_INVALID'); }
    } finally {
      clearTimeout(timer);
    }
  }

  async function accounts() {
    const result = await request('/v1/accounts');
    const rows = Array.isArray(result?.accounts) ? result.accounts : Array.isArray(result?.items) ? result.items : Array.isArray(result) ? result : [];
    return rows.filter(item => item && typeof item.id === 'string').map(item => ({
      id: item.id,
      alias: typeof item.alias === 'string' ? item.alias : null,
      authenticated: item.authenticated === true,
      authentication: typeof item.authentication === 'string' ? item.authentication : null,
      connection: typeof item.connection === 'string' ? item.connection : null,
      contactSyncReady: item.contactSyncReady === true,
    }));
  }

  async function status() {
    const current = connection();
    const healthResponse = await fetchImpl(current.baseUrl + '/health', {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!healthResponse.ok) throw new Error('AGENT_WECHAT_HEALTH_HTTP_' + healthResponse.status);
    const healthBytes = await readLimited(healthResponse, 64 * 1024);
    let health;
    try { health = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(healthBytes)); }
    catch { throw new Error('AGENT_WECHAT_HEALTH_INVALID'); }
    const daemon = await request('/v1/status');
    const available = await accounts();
    const selected = current.accountId ? available.find(item => item.id === current.accountId) ?? null : null;
    return { ok: health?.status === 'ok' && daemon?.version?.product === 'agent-wechat' && daemon?.version?.backend === 'native', baseUrl: current.baseUrl, accountId: current.accountId, account: selected, accounts: available, daemon };
  }

  async function beginQrLogin() {
    const current = connection();
    let accountId = current.accountId;
    if (!accountId) {
      accountId = 'primary';
      const existing = await accounts();
      if (!existing.some(item => item.id === accountId)) {
        await request('/v1/accounts', { method: 'POST', body: { id: accountId, alias: 'WeChatAgent' } });
      }
    }
    if (!safeId(accountId)) throw new Error('AGENT_WECHAT_ACCOUNT_ID_INVALID');
    const operation = await request('/v1/accounts/' + encodeURIComponent(accountId) + '/auth/login', {
      method: 'POST',
      body: { strategy: 'qr', forceQr: true, computerName: 'WeChatAgent' },
    });
    if (!operation || typeof operation.id !== 'string' || !safeId(operation.id)) throw new Error('AGENT_WECHAT_LOGIN_OPERATION_INVALID');
    return { accountId, operationId: operation.id, state: operation.state ?? null };
  }

  async function loginOperation(accountId, operationId) {
    if (!safeId(accountId) || !safeId(operationId)) throw new Error('AGENT_WECHAT_LOGIN_OPERATION_INVALID');
    return request('/v1/accounts/' + encodeURIComponent(accountId) + '/account-operations/' + encodeURIComponent(operationId));
  }

  async function loginQr(accountId, operationId) {
    if (!safeId(accountId) || !safeId(operationId)) throw new Error('AGENT_WECHAT_LOGIN_OPERATION_INVALID');
    const current = connection();
    const response = await fetchImpl(current.baseUrl + '/v1/accounts/' + encodeURIComponent(accountId) + '/account-operations/' + encodeURIComponent(operationId) + '/qr', {
      headers: { authorization: 'Bearer ' + current.token, accept: 'image/png' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('AGENT_WECHAT_QR_HTTP_' + response.status);
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('image/png')) throw new Error('AGENT_WECHAT_QR_TYPE_INVALID');
    return readLimited(response, MAX_QR_BYTES);
  }

  function saveToken(token) {
    if (typeof token !== 'string' || token.length > 4096 || /[\0\r\n]/.test(token)) throw new Error('AGENT_WECHAT_TOKEN_INVALID');
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    secureWindowsAcl(path.dirname(tokenFile), true);
    const temporary = tokenFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    secureWindowsAcl(temporary, false);
    fs.writeFileSync(temporary, token.trim(), { encoding: 'utf8', flag: 'w', mode: 0o600 });
    fs.renameSync(temporary, tokenFile);
  }

  function tokenConfigured() {
    return !!readToken(tokenFile);
  }

  return { accounts, beginQrLogin, connection, loginOperation, loginQr, request, saveToken, status, tokenConfigured, tokenFile };
}
