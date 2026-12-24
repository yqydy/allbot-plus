// 最小 PostgreSQL 线协议客户端（v3.0 简单查询协议）。
// 仅依赖 node:net / node:tls / node:crypto，支持 trust、cleartext、MD5、SCRAM-SHA-256。
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const DEFAULT_CONNECTION_TIMEOUT_MS = 5000;
const PROTOCOL_VERSION = 0x00030000;
const SSL_REQUEST_CODE = 80877103;

function wireError(code, message, details = {}) {
  const error = new Error(message ?? code, details.cause !== undefined ? { cause: details.cause } : undefined);
  error.code = code;
  if (details.pgCode) error.pgCode = details.pgCode;
  if (details.severity) error.severity = details.severity;
  return error;
}

function safeCauseCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : null;
}

export function validateIdentifier(name, label = 'identifier') {
  if (typeof name !== 'string' || !IDENTIFIER_PATTERN.test(name)) {
    throw wireError('PG_INVALID_IDENTIFIER', `非法的 PostgreSQL 标识符（${label}）`);
  }
  return name;
}

export function quoteIdentifier(name, label = 'identifier') {
  return `"${validateIdentifier(name, label)}"`;
}

export function qualifiedTableName(schema, table) {
  return `${quoteIdentifier(schema, 'schema')}.${quoteIdentifier(table, 'table')}`;
}

function throwInvalidLiteral() {
  throw wireError('PG_INVALID_LITERAL', '非法的 SQL 字面量');
}

// 标准字符串字面量（standard_conforming_strings=on）：只把单引号翻倍，反斜杠保持普通字符。
export function escapeLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throwInvalidLiteral();
    return String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throwInvalidLiteral();
    return escapeLiteral(value.toISOString());
  }
  if (typeof value === 'string') {
    if (value.includes('\u0000')) throwInvalidLiteral();
    return `'${value.replace(/'/g, "''")}'`;
  }
  if (typeof value === 'object') {
    const json = JSON.stringify(value);
    if (typeof json !== 'string') throwInvalidLiteral();
    return escapeLiteral(json);
  }
  throwInvalidLiteral();
}

function decodeUrlComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSslMode(value) {
  if (value === false) return 'disable';
  if (value === true) return 'require';
  if (typeof value === 'string') {
    const mode = value.trim().toLowerCase();
    if (mode === 'disable' || mode === 'false' || mode === '0' || mode === 'off') return 'disable';
    if (mode === 'require' || mode === 'true' || mode === '1' || mode === 'on') return 'require';
    if (mode === 'verify-full' || mode === 'verify_full' || mode === 'verifyfull') return 'verify-full';
  }
  throw wireError('PG_CONFIG_INVALID', 'PostgreSQL ssl 配置非法（仅支持 disable / require / verify-full）');
}

export function parsePostgresConfig(input) {
  let raw = input;
  if (typeof raw === 'string') raw = { url: raw };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const result = {
    host: '127.0.0.1',
    port: 5432,
    user: '',
    password: undefined,
    database: '',
    ssl: 'disable',
    connectionTimeoutMs: DEFAULT_CONNECTION_TIMEOUT_MS,
    schema: 'public',
  };

  if (typeof raw.url === 'string' && raw.url.length > 0) {
    let url;
    try {
      url = new URL(raw.url);
    } catch {
      // 不把原始 URL（可能含密码）写进错误信息。
      throw wireError('PG_CONFIG_INVALID', 'PostgreSQL URL 无法解析');
    }
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
      throw wireError('PG_CONFIG_INVALID', 'PostgreSQL URL 协议必须是 postgres:// 或 postgresql://');
    }
    const hostname = url.hostname;
    const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    if (host) result.host = host;
    result.port = url.port ? Number(url.port) : 5432;
    result.user = decodeUrlComponent(url.username);
    result.password = url.password === '' ? undefined : decodeUrlComponent(url.password);
    result.database = decodeUrlComponent(url.pathname.replace(/^\//, ''));
    const sslmode = url.searchParams.get('sslmode');
    if (sslmode) result.ssl = normalizeSslMode(sslmode);
    const connectTimeout = url.searchParams.get('connect_timeout');
    if (connectTimeout) {
      const seconds = Number(connectTimeout);
      if (Number.isFinite(seconds) && seconds > 0) result.connectionTimeoutMs = Math.round(seconds * 1000);
    }
  }

  if (raw.host !== undefined && raw.host !== null && raw.host !== '') result.host = String(raw.host);
  if (raw.port !== undefined && raw.port !== null && raw.port !== '') result.port = Number(raw.port);
  if (raw.user !== undefined && raw.user !== null) result.user = String(raw.user);
  if (raw.password !== undefined && raw.password !== null) result.password = String(raw.password);
  if (raw.database !== undefined && raw.database !== null && raw.database !== '') result.database = String(raw.database);
  if (raw.ssl !== undefined && raw.ssl !== null) result.ssl = normalizeSslMode(raw.ssl);
  if (raw.connectionTimeoutMs !== undefined && raw.connectionTimeoutMs !== null && raw.connectionTimeoutMs !== '') {
    result.connectionTimeoutMs = Number(raw.connectionTimeoutMs);
  }
  if (raw.schema !== undefined && raw.schema !== null && raw.schema !== '') result.schema = String(raw.schema);

  if (!result.host) result.host = '127.0.0.1';
  if (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535) {
    throw wireError('PG_CONFIG_INVALID', 'PostgreSQL 端口非法');
  }
  if (typeof result.user !== 'string' || result.user === '') {
    throw wireError('PG_CONFIG_INVALID', 'PostgreSQL 缺少 user');
  }
  if (!result.database) result.database = result.user;
  if (!Number.isFinite(result.connectionTimeoutMs) || result.connectionTimeoutMs <= 0) {
    result.connectionTimeoutMs = DEFAULT_CONNECTION_TIMEOUT_MS;
  }
  try {
    validateIdentifier(result.schema, 'schema');
  } catch {
    throw wireError('PG_CONFIG_INVALID', 'PostgreSQL schema 非法');
  }
  if (typeof result.password === 'string' && result.password.includes('\u0000')) {
    throw wireError('PG_CONFIG_INVALID', 'PostgreSQL 密码包含非法字符');
  }

  const frozen = { ...result };
  // JSON.stringify / 日志序列化时不带密码。
  Object.defineProperty(frozen, 'toJSON', {
    enumerable: false,
    value() {
      const { password, ...rest } = result;
      return rest;
    },
  });
  return Object.freeze(frozen);
}

// MD5 认证响应：md5(md5(password + user) + salt)。
export function md5Password(user, password, salt) {
  if (!Buffer.isBuffer(salt) || salt.length !== 4) {
    throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL MD5 盐值长度非法');
  }
  const inner = crypto.createHash('md5').update(`${password}${user}`, 'utf8').digest('hex');
  const outer = crypto.createHash('md5')
    .update(Buffer.concat([Buffer.from(inner, 'utf8'), salt]))
    .digest('hex');
  return `md5${outer}`;
}

function escapeScramName(value) {
  return String(value).replace(/=/g, '=3D').replace(/,/g, '=2C');
}

function parseScramAttributes(message) {
  const attributes = new Map();
  for (const part of String(message).split(',')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index);
    const value = part.slice(index + 1);
    if (key === 'm') throw wireError('PG_AUTH_FAILED', '不支持的 SCRAM 强制扩展');
    attributes.set(key, value);
  }
  return attributes;
}

function xorBuffers(left, right) {
  const length = Math.min(left.length, right.length);
  const output = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) output[index] = left[index] ^ right[index];
  return output;
}

export function createScramSession({ user = '', password = '', nonce } = {}) {
  const clientNonce = typeof nonce === 'string' && nonce.length > 0
    ? nonce
    : crypto.randomBytes(18).toString('base64');
  const clientFirstMessageBare = `n=${escapeScramName(user)},r=${clientNonce}`;
  let expectedServerSignature = null;

  return {
    mechanism: 'SCRAM-SHA-256',
    clientNonce,
    clientFirstMessage: `n,,${clientFirstMessageBare}`,
    clientFinalMessage(serverFirstMessage) {
      const attributes = parseScramAttributes(serverFirstMessage);
      const serverNonce = attributes.get('r');
      const saltText = attributes.get('s');
      const iterationsText = attributes.get('i');
      if (!serverNonce || !saltText || !iterationsText) {
        throw wireError('PG_AUTH_FAILED', 'SCRAM 服务端首条消息不完整');
      }
      if (!serverNonce.startsWith(clientNonce) || serverNonce.length <= clientNonce.length) {
        throw wireError('PG_AUTH_FAILED', 'SCRAM 服务端 nonce 非法');
      }
      const salt = Buffer.from(saltText, 'base64');
      if (salt.length === 0) throw wireError('PG_AUTH_FAILED', 'SCRAM 盐值非法');
      const iterations = Number(iterationsText);
      if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10000000) {
        throw wireError('PG_AUTH_FAILED', 'SCRAM 迭代次数非法');
      }
      const saltedPassword = crypto.pbkdf2Sync(String(password), salt, iterations, 32, 'sha256');
      const clientKey = crypto.createHmac('sha256', saltedPassword).update('Client Key').digest();
      const storedKey = crypto.createHash('sha256').update(clientKey).digest();
      const clientFinalMessageWithoutProof = `c=biws,r=${serverNonce}`;
      const authMessage = `${clientFirstMessageBare},${serverFirstMessage},${clientFinalMessageWithoutProof}`;
      const clientSignature = crypto.createHmac('sha256', storedKey).update(authMessage).digest();
      const proof = xorBuffers(clientKey, clientSignature);
      const serverKey = crypto.createHmac('sha256', saltedPassword).update('Server Key').digest();
      expectedServerSignature = crypto.createHmac('sha256', serverKey).update(authMessage).digest();
      return `${clientFinalMessageWithoutProof},p=${proof.toString('base64')}`;
    },
    verifyServerFinal(serverFinalMessage) {
      const attributes = parseScramAttributes(serverFinalMessage);
      if (attributes.has('e')) throw wireError('PG_AUTH_FAILED', 'SCRAM 认证失败');
      if (!expectedServerSignature) throw wireError('PG_AUTH_FAILED', 'SCRAM 会话顺序错误');
      const signatureText = attributes.get('v');
      const signature = signatureText ? Buffer.from(signatureText, 'base64') : Buffer.alloc(0);
      if (signature.length !== expectedServerSignature.length
        || !crypto.timingSafeEqual(signature, expectedServerSignature)) {
        throw wireError('PG_AUTH_FAILED', 'SCRAM 服务端签名校验失败');
      }
      return true;
    },
  };
}

class PayloadReader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  remaining() {
    return this.buffer.length - this.offset;
  }

  int16() {
    if (this.offset + 2 > this.buffer.length) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 消息截断');
    const value = this.buffer.readInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  int32() {
    if (this.offset + 4 > this.buffer.length) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 消息截断');
    const value = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  bytes(length) {
    if (length < 0 || this.offset + length > this.buffer.length) {
      throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 消息截断');
    }
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  cstring() {
    const end = this.buffer.indexOf(0, this.offset);
    if (end < 0) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 字符串未终止');
    const value = this.buffer.toString('utf8', this.offset, end);
    this.offset = end + 1;
    return value;
  }
}

function readNullTerminatedString(buffer, start = 0) {
  const end = buffer.indexOf(0, start);
  if (end < 0) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 字符串未终止');
  return { value: buffer.toString('utf8', start, end), next: end + 1 };
}

function parseRowDescription(payload) {
  const reader = new PayloadReader(payload);
  const count = reader.int16();
  const fields = [];
  for (let index = 0; index < count; index += 1) {
    const name = reader.cstring();
    reader.int32(); // table oid
    reader.int16(); // column attr
    const typeOid = reader.int32();
    reader.int16(); // type size
    reader.int32(); // type modifier
    reader.int16(); // format code
    fields.push({ name, typeOid });
  }
  return fields;
}

function convertPgValue(text, typeOid) {
  switch (typeOid) {
    case 16: // bool
      return text === 't';
    case 20: { // int8
      const numeric = Number(text);
      return Number.isSafeInteger(numeric) ? numeric : text;
    }
    case 21: // int2
    case 23: // int4
    case 26: { // oid
      const numeric = Number(text);
      return Number.isFinite(numeric) ? numeric : text;
    }
    case 700: // float4
    case 701: { // float8
      const numeric = Number(text);
      return Number.isFinite(numeric) ? numeric : text;
    }
    case 114: // json
    case 3802: { // jsonb
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    default:
      return text;
  }
}

function parseDataRow(payload, fields) {
  const reader = new PayloadReader(payload);
  const count = reader.int16();
  const row = {};
  for (let index = 0; index < count; index += 1) {
    const length = reader.int32();
    const field = fields[index] ?? { name: `column_${index + 1}`, typeOid: 25 };
    if (length === -1) {
      row[field.name] = null;
      continue;
    }
    const bytes = reader.bytes(length);
    row[field.name] = convertPgValue(bytes.toString('utf8'), field.typeOid);
  }
  return row;
}

function parseCommandTag(tag) {
  const parts = String(tag).trim().split(/\s+/);
  const command = parts[0] ?? '';
  let rowCount = 0;
  if (command === 'INSERT' && parts.length >= 3) rowCount = Number(parts[2]);
  else if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) rowCount = Number(parts[parts.length - 1]);
  if (!Number.isFinite(rowCount)) rowCount = 0;
  return { command, rowCount };
}

function parseErrorResponse(payload, fallbackCode) {
  const reader = new PayloadReader(payload);
  const fields = {};
  while (reader.remaining() > 0) {
    const type = reader.bytes(1)[0];
    if (type === 0) break;
    fields[String.fromCharCode(type)] = reader.cstring();
  }
  const sqlState = fields.C ?? null;
  const severity = fields.V ?? fields.S ?? 'ERROR';
  const message = fields.M ?? 'PostgreSQL 错误';
  const code = sqlState && sqlState.startsWith('28') ? 'PG_AUTH_FAILED' : fallbackCode;
  const error = wireError(code, `${severity}${sqlState ? ` ${sqlState}` : ''}: ${message}`);
  error.pgCode = sqlState;
  error.severity = severity;
  error.detail = fields.D ?? null;
  return error;
}

function parseSaslMechanisms(buffer) {
  const reader = new PayloadReader(buffer);
  const mechanisms = [];
  while (reader.remaining() > 0) {
    const name = reader.cstring();
    if (name === '') break;
    mechanisms.push(name);
  }
  return mechanisms;
}

function remainingMs(deadline) {
  return Math.max(1, deadline - Date.now());
}

function withTimeout(promise, timeoutMs, createError) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(createError()), Math.max(1, timeoutMs));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      sock.removeListener('connect', onConnect);
      sock.removeListener('error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.setNoDelay(true);
      resolve(sock);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      const cause = safeCauseCode(error);
      reject(wireError('PG_CONNECT_FAILED', `连接 PostgreSQL 失败（${host}:${port}${cause ? `，${cause}` : ''}）`, { cause: error }));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(wireError('PG_CONNECT_TIMEOUT', `连接 PostgreSQL 超时（${timeoutMs}ms，${host}:${port}）`));
    }, Math.max(1, timeoutMs));
    sock.once('connect', onConnect);
    sock.once('error', onError);
  });
}

function readOneByte(sock, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
    };
    const onData = (chunk) => {
      if (settled) return;
      settled = true;
      sock.pause();
      cleanup();
      if (!chunk || chunk.length === 0) {
        reject(wireError('PG_PROTOCOL_ERROR', 'PostgreSQL SSL 协商响应为空'));
        return;
      }
      resolve(chunk[0]);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const cause = safeCauseCode(error);
      reject(wireError('PG_CONNECT_FAILED', `PostgreSQL SSL 协商连接失败${cause ? `（${cause}）` : ''}`, { cause: error }));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(wireError('PG_CONNECTION_CLOSED', 'PostgreSQL 连接在 SSL 协商期间关闭'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(wireError('PG_CONNECT_TIMEOUT', 'PostgreSQL SSL 协商超时'));
    }, Math.max(1, timeoutMs));
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('close', onClose);
    sock.resume();
  });
}

function upgradeTls(sock, config, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const tlsSocket = tls.connect({
      socket: sock,
      rejectUnauthorized: config.ssl === 'verify-full',
      servername: net.isIP(config.host) ? undefined : config.host,
      minVersion: 'TLSv1.2',
    });
    const cleanup = () => {
      clearTimeout(timer);
      tlsSocket.removeListener('secureConnect', onConnect);
      tlsSocket.removeListener('error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSocket);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      const cause = safeCauseCode(error);
      reject(wireError('PG_SSL_FAILED', `PostgreSQL TLS 握手失败（${config.host}:${config.port}${cause ? `，${cause}` : ''}）`, { cause: error }));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      reject(wireError('PG_CONNECT_TIMEOUT', `PostgreSQL TLS 握手超时（${config.host}:${config.port}）`));
    }, Math.max(1, timeoutMs));
    tlsSocket.once('secureConnect', onConnect);
    tlsSocket.once('error', onError);
  });
}

async function negotiateSsl(sock, config, deadline) {
  if (config.ssl === 'disable') return sock;
  const request = Buffer.alloc(8);
  request.writeInt32BE(8, 0);
  request.writeInt32BE(SSL_REQUEST_CODE, 4);
  sock.pause();
  sock.write(request);
  const response = await readOneByte(sock, remainingMs(deadline));
  if (response === 0x4e) { // 'N'
    sock.destroy();
    throw wireError('PG_SSL_UNSUPPORTED', `PostgreSQL 服务器未启用 SSL（${config.host}:${config.port}）`);
  }
  if (response !== 0x53) { // 'S'
    sock.destroy();
    throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL SSL 协商响应非法');
  }
  return upgradeTls(sock, config, remainingMs(deadline));
}

export function createPgClient(inputConfig) {
  const config = parsePostgresConfig(inputConfig);
  let socket = null;
  let connected = false;
  let closed = false;
  let buffer = Buffer.alloc(0);
  let inbox = [];
  let waiters = [];
  let fatalError = null;
  let parameters = {};
  let backendPid = null;
  let backendSecret = null;
  let opChain = Promise.resolve();

  function deliver(message) {
    if (waiters.length > 0) {
      const waiter = waiters.shift();
      waiter.resolve(message);
    } else {
      inbox.push(message);
    }
  }

  function failAll(error) {
    if (error && !fatalError) fatalError = error;
    const pending = waiters;
    waiters = [];
    inbox = [];
    const reason = fatalError ?? wireError('PG_CONNECTION_CLOSED', 'PostgreSQL 连接已关闭');
    for (const waiter of pending) waiter.reject(reason);
  }

  function nextMessage() {
    if (inbox.length > 0) return Promise.resolve(inbox.shift());
    if (fatalError) return Promise.reject(fatalError);
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  }

  function resetConnectionState() {
    buffer = Buffer.alloc(0);
    inbox = [];
    fatalError = null;
    parameters = {};
    backendPid = null;
    backendSecret = null;
  }

  function destroyCurrentSocket() {
    const sock = socket;
    socket = null;
    connected = false;
    if (sock) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
  }

  function handleConnectionFailure(sock, error) {
    if (socket !== sock) return;
    socket = null;
    connected = false;
    buffer = Buffer.alloc(0);
    try {
      sock.destroy();
    } catch {
      // ignore
    }
    failAll(error);
  }

  function pumpFrames(sock) {
    while (buffer.length >= 5) {
      if (socket !== sock) return;
      const type = String.fromCharCode(buffer[0]);
      const length = buffer.readInt32BE(1);
      if (length < 4) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 消息长度非法');
      const total = length + 1;
      if (buffer.length < total) return;
      const payload = buffer.subarray(5, total);
      buffer = buffer.subarray(total);
      deliver({ type, payload });
    }
  }

  function attachFramedReader(sock) {
    sock.on('data', (chunk) => {
      if (socket !== sock) return;
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      try {
        pumpFrames(sock);
      } catch (error) {
        handleConnectionFailure(sock, error);
      }
    });
    sock.on('error', (error) => {
      if (socket !== sock) return;
      const cause = safeCauseCode(error);
      handleConnectionFailure(sock, wireError(
        'PG_CONNECTION_CLOSED',
        `PostgreSQL 连接错误（${config.host}:${config.port}${cause ? `，${cause}` : ''}）`,
        { cause: error },
      ));
    });
    sock.on('close', () => {
      if (socket !== sock) return;
      handleConnectionFailure(sock, wireError('PG_CONNECTION_CLOSED', 'PostgreSQL 连接已关闭'));
    });
  }

  function writePacket(sock, type, payload) {
    if (!sock || sock.destroyed || !sock.writable) {
      throw wireError('PG_NOT_CONNECTED', 'PostgreSQL 连接不可写');
    }
    const body = payload ?? Buffer.alloc(0);
    const header = Buffer.alloc(5);
    header[0] = type.charCodeAt(0);
    header.writeInt32BE(body.length + 4, 1);
    return sock.write(Buffer.concat([header, body]));
  }

  function sendStartup(sock) {
    const parts = [];
    for (const [key, value] of [['user', config.user], ['database', config.database]]) {
      parts.push(Buffer.from(`${key}\u0000${value}\u0000`, 'utf8'));
    }
    parts.push(Buffer.from([0]));
    const payload = Buffer.concat(parts);
    const packet = Buffer.alloc(8 + payload.length);
    packet.writeInt32BE(8 + payload.length, 0);
    packet.writeInt32BE(PROTOCOL_VERSION, 4);
    payload.copy(packet, 8);
    if (!sock || sock.destroyed || !sock.writable) {
      throw wireError('PG_NOT_CONNECTED', 'PostgreSQL 连接不可写');
    }
    sock.write(packet);
  }

  function readParameterStatus(payload) {
    const reader = new PayloadReader(payload);
    const name = reader.cstring();
    const value = reader.cstring();
    parameters = { ...parameters, [name]: value };
  }

  function readBackendKeyData(payload) {
    const reader = new PayloadReader(payload);
    backendPid = reader.int32();
    backendSecret = reader.int32();
  }

  function requirePassword() {
    if (typeof config.password !== 'string') {
      throw wireError('PG_AUTH_FAILED', 'PostgreSQL 要求密码认证但未提供密码');
    }
  }

  function sendPassword(sock, text) {
    writePacket(sock, 'p', Buffer.concat([Buffer.from(String(text), 'utf8'), Buffer.from([0])]));
  }

  async function sendStartupAndAuthenticate(sock, deadline) {
    sendStartup(sock);
    let scram = null;
    let authOk = false;
    for (;;) {
      const message = await withTimeout(
        nextMessage(),
        remainingMs(deadline),
        () => wireError('PG_CONNECT_TIMEOUT', `PostgreSQL 启动握手超时（${config.host}:${config.port}）`),
      );
      if (message.type === 'R') {
        if (message.payload.length < 4) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 认证消息长度不足');
        const code = message.payload.readInt32BE(0);
        const rest = message.payload.subarray(4);
        if (code === 0) {
          authOk = true;
          continue;
        }
        if (code === 3) {
          requirePassword();
          sendPassword(sock, config.password);
          continue;
        }
        if (code === 5) {
          if (rest.length < 4) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL MD5 盐值不足');
          requirePassword();
          sendPassword(sock, md5Password(config.user, config.password, rest.subarray(0, 4)));
          continue;
        }
        if (code === 10) {
          requirePassword();
          const mechanisms = parseSaslMechanisms(rest);
          if (!mechanisms.includes('SCRAM-SHA-256')) {
            throw wireError('PG_AUTH_FAILED', 'PostgreSQL 要求的 SASL 机制不受支持');
          }
          scram = createScramSession({ user: config.user, password: config.password });
          const initial = Buffer.from(scram.clientFirstMessage, 'utf8');
          const mechanism = Buffer.from('SCRAM-SHA-256\u0000', 'utf8');
          const length = Buffer.alloc(4);
          length.writeInt32BE(initial.length, 0);
          writePacket(sock, 'p', Buffer.concat([mechanism, length, initial]));
          continue;
        }
        if (code === 11) {
          if (!scram) throw wireError('PG_AUTH_FAILED', 'PostgreSQL SCRAM 会话状态异常');
          const finalMessage = scram.clientFinalMessage(rest.toString('utf8'));
          writePacket(sock, 'p', Buffer.from(finalMessage, 'utf8'));
          continue;
        }
        if (code === 12) {
          if (!scram) throw wireError('PG_AUTH_FAILED', 'PostgreSQL SCRAM 会话状态异常');
          scram.verifyServerFinal(rest.toString('utf8'));
          continue;
        }
        throw wireError('PG_AUTH_FAILED', `PostgreSQL 认证方式不受支持（${code}）`);
      }
      if (message.type === 'S') {
        readParameterStatus(message.payload);
        continue;
      }
      if (message.type === 'K') {
        readBackendKeyData(message.payload);
        continue;
      }
      if (message.type === 'N') continue;
      if (message.type === 'E') throw parseErrorResponse(message.payload, 'PG_AUTH_FAILED');
      if (message.type === 'Z') {
        if (!authOk) throw wireError('PG_PROTOCOL_ERROR', 'PostgreSQL 未完成认证即进入就绪状态');
        return;
      }
      // 启动阶段收到其它消息时忽略，保持协议同步。
    }
  }

  async function doConnect() {
    if (closed) throw wireError('PG_CLOSED', 'PostgreSQL 客户端已关闭');
    if (connected && socket) return;
    destroyCurrentSocket();
    resetConnectionState();
    const deadline = Date.now() + config.connectionTimeoutMs;
    let sock = null;
    try {
      sock = await connectTcp(config.host, config.port, remainingMs(deadline));
      sock = await negotiateSsl(sock, config, deadline);
    } catch (error) {
      try {
        sock?.destroy();
      } catch {
        // ignore
      }
      throw error;
    }
    socket = sock;
    attachFramedReader(sock);
    try {
      await sendStartupAndAuthenticate(sock, deadline);
    } catch (error) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      if (socket === sock) {
        socket = null;
        connected = false;
      }
      throw error;
    }
    connected = true;
  }

  async function doQuery(sql) {
    if (typeof sql !== 'string') throw wireError('PG_QUERY_FAILED', '查询语句必须是字符串');
    await doConnect();
    const sock = socket;
    writePacket(sock, 'Q', Buffer.concat([Buffer.from(sql, 'utf8'), Buffer.from([0])]));
    let fields = null;
    const rows = [];
    const commands = [];
    let queryError = null;
    for (;;) {
      const message = await nextMessage();
      if (message.type === 'T') {
        fields = parseRowDescription(message.payload);
        continue;
      }
      if (message.type === 'D') {
        if (fields) rows.push(parseDataRow(message.payload, fields));
        continue;
      }
      if (message.type === 'C') {
        const tag = readNullTerminatedString(message.payload).value;
        commands.push(parseCommandTag(tag));
        continue;
      }
      if (message.type === 'E') {
        queryError = parseErrorResponse(message.payload, 'PG_QUERY_FAILED');
        continue;
      }
      if (message.type === 'S') {
        readParameterStatus(message.payload);
        continue;
      }
      if (message.type === 'N' || message.type === 'A') continue;
      if (message.type === 'Z') break;
    }
    if (queryError) throw queryError;
    const last = commands[commands.length - 1] ?? { command: '', rowCount: 0 };
    return {
      rows,
      fields: fields ?? [],
      command: last.command,
      rowCount: last.rowCount,
      commands,
    };
  }

  function enqueue(task) {
    if (closed) return Promise.reject(wireError('PG_CLOSED', 'PostgreSQL 客户端已关闭'));
    const run = opChain.then(task, task);
    opChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function connect() {
    return enqueue(async () => {
      await doConnect();
    });
  }

  function query(sql) {
    return enqueue(async () => {
      if (closed) throw wireError('PG_CLOSED', 'PostgreSQL 客户端已关闭');
      return doQuery(sql);
    });
  }

  function closeSocketGracefully(sock) {
    return new Promise((resolve) => {
      if (!sock || sock.destroyed) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        finish();
      }, 200);
      sock.once('close', finish);
      try {
        sock.end();
      } catch {
        finish();
      }
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      await opChain;
    } catch {
      // 关闭时忽略在途操作异常
    }
    const sock = socket;
    socket = null;
    connected = false;
    if (sock) {
      try {
        if (!sock.destroyed) writePacket(sock, 'X', Buffer.alloc(0));
      } catch {
        // ignore
      }
      await closeSocketGracefully(sock);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    buffer = Buffer.alloc(0);
    inbox = [];
    failAll(wireError('PG_CLOSED', 'PostgreSQL 客户端已关闭'));
  }

  return {
    connect,
    query,
    close,
    isConnected() {
      return connected;
    },
    get parameters() {
      return { ...parameters };
    },
    get serverVersion() {
      return parameters.server_version ?? null;
    },
    get backendPid() {
      return backendPid;
    },
    get backendSecret() {
      return backendSecret;
    },
  };
}
