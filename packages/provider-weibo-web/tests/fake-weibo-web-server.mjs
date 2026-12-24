// 本地微博网页版 WebIM 桩：真实 HTTP，用于契约测试与 CLI E2E。
// 只实现本 provider 用到的端点；Cookie 必须包含 SUB=ok。
import { createServer } from 'node:http';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);

function readBody(request) {
  return new Promise((resolve) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => resolve(raw));
  });
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function startWeiboWebTestServer({
  cookie = 'SUB=ok',
  selfUid = '42',
  selfName = '我',
} = {}) {
  const requests = [];
  let contacts = [];
  const conversations = new Map();
  let sendFailedCode = null;
  let nextMessageId = 9000;
  let renewSetCookie = null;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const body = await readBody(request);
    requests.push({
      method: request.method,
      path: url.pathname,
      search: url.search,
      url: url.toString(),
      headers: request.headers,
      body,
    });

    if (url.pathname === '/renew') {
      if (renewSetCookie) {
        response.writeHead(200, { 'set-cookie': renewSetCookie, 'content-type': 'application/json' });
        response.end('{}');
      } else {
        sendJson(response, {});
      }
      return;
    }

    if (url.pathname === '/im/handshake') {
      sendJson(response, [{ clientId: 'cid-test', channel: '/meta/handshake' }]);
      return;
    }

    if (url.pathname === '/image.png') {
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length });
      response.end(PNG);
      return;
    }

    if (url.pathname === '/missing.png') {
      response.writeHead(404).end();
      return;
    }

    if (!String(request.headers.cookie ?? '').split(';').map((item) => item.trim()).includes(cookie)) {
      sendJson(response, { error_code: 21301, error: 'Auth failed, Cookie expires or invalid.' });
      return;
    }

    if (url.pathname === '/2/mss/msget') {
      const fid = url.searchParams.get('fid');
      if (!fid || fid.startsWith('missing')) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length });
      response.end(PNG);
      return;
    }

    if (url.pathname === '/webim/query_primary_info.json') {
      sendJson(response, { profile: { id: Number(selfUid), screen_name: selfName } });
      return;
    }

    if (url.pathname === '/webim/2/direct_messages/contacts.json') {
      sendJson(response, { totalNumber: contacts.length, contacts });
      return;
    }

    if (url.pathname === '/webim/2/direct_messages/conversation.json') {
      const uid = url.searchParams.get('uid');
      sendJson(response, { direct_messages: conversations.get(String(uid)) ?? [] });
      return;
    }

    if (url.pathname === '/webim/2/direct_messages/new.json') {
      if (sendFailedCode) {
        sendJson(response, { error_code: sendFailedCode, error: 'send failed' });
        return;
      }
      const params = new URLSearchParams(body);
      const id = String(nextMessageId);
      nextMessageId += 1;
      sendJson(response, {
        result: true,
        id,
        uid: params.get('uid'),
        text: params.get('text'),
        created_at: '2026-11-16 15:00:00',
      });
      return;
    }

    if (url.pathname === '/webim/uploadx.json') {
      sendJson(response, { fid: 'fid-1' });
      return;
    }

    sendJson(response, { error_code: 20099, error: `unknown path ${url.pathname}` }, 404);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const origin = `http://127.0.0.1:${port}`;
      resolve({
        origin,
        apiOrigin: origin,
        handshakeUrl: `${origin}/im/handshake`,
        renewUrl: `${origin}/renew`,
        requests,
        setContacts(list) { contacts = list; },
        setConversation(uid, messages) { conversations.set(String(uid), messages); },
        setSendFailure(code) { sendFailedCode = code; },
        setRenewCookie(value) { renewSetCookie = value; },
        close() {
          try { server.closeAllConnections?.(); } catch { /* 已关闭 */ }
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}
