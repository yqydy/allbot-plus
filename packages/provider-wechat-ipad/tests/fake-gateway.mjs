// 假 iPad 网关：真本地 HTTP + WebSocket 服务，复刻 stay-windows-amd64.exe 的最小行为。
// 无凭据、不碰外网；WS 握手强制校验 Origin / User-Agent / Referer 三件套，
// 与真网关一致（缺头直接断开，对应真机的 1006）。
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

function readClientFrames(state, chunk, onFrame) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  while (state.buffer.length >= 2) {
    const first = state.buffer[0];
    const second = state.buffer[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (state.buffer.length < 4) return;
      length = state.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (state.buffer.length < 10) return;
      length = Number(state.buffer.readBigUInt64BE(2));
      offset = 10;
    }
    let mask = null;
    if (masked) {
      if (state.buffer.length < offset + 4) return;
      mask = state.buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (state.buffer.length < offset + length) return;
    let payload = state.buffer.subarray(offset, offset + length);
    if (mask) {
      payload = Buffer.from(payload);
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index % 4];
      }
    }
    state.buffer = state.buffer.subarray(offset + length);
    onFrame(fin, opcode, payload);
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk) => { text += String(chunk); });
    req.on('end', () => resolve(text));
  });
}

function sendResponseBody(mode) {
  switch (mode) {
    case 'alt':
      return {
        status: 200,
        body: {
          Code: 200,
          Data: [{ isSendSuccess: true, chat_send_ret_list: [{ ret: 0, newMsgId: 111222333 }] }],
          Text: 'ok',
        },
      };
    case 'ret-fail':
      return {
        status: 200,
        body: {
          Code: 200,
          Data: [{ isSendSuccess: true, resp: { chat_send_ret_list: [{ ret: 4294967294 }] } }],
          Text: 'fail',
        },
      };
    case 'unconfirmed':
      return {
        status: 200,
        body: { Code: 200, Data: [{ isSendSuccess: true }], Text: 'ok' },
      };
    case 'code-fail':
      return { status: 200, body: { Code: 500, Data: [], Text: 'err' } };
    case 'http-500':
      return { status: 500, body: { Code: 500, Data: [], Text: 'err' } };
    case 'big-int':
      // 19 位 newMsgId 用原始 JSON 文本返回，模拟真机上 JSON.parse 会丢精度的场景。
      return {
        status: 200,
        raw: '{"Code":200,"Data":[{"isSendSuccess":true,"resp":'
          + '{"chat_send_ret_list":[{"ret":0,"newMsgId":6750190682131145169}]}}],"Text":"ok"}',
      };
    case 'image-id':
      // 真实图片端点没有 chat_send_ret_list，只回 imageId。
      return {
        status: 200,
        body: {
          Code: 200,
          Data: [{ imageId: 'image-123', isSendSuccess: false, toUSerName: 'wxid_friend' }],
          Text: '',
        },
      };
    case 'ok':
    default:
      return {
        status: 200,
        body: {
          Code: 200,
          Data: [{
            isSendSuccess: true,
            resp: { chat_send_ret_list: [{ ret: 0, newMsgId: 987654321, clientMsgId: 'client-1' }] },
          }],
          Text: 'ok',
        },
      };
  }
}

export async function createFakeGateway(options = {}) {
  const state = {
    deviceKey: options.deviceKey ?? 'test-device-key',
    selfWxid: options.selfWxid ?? 'wxid_self',
    loginState: options.loginState ?? 'online',
    adminKey: options.adminKey ?? 'test-admin',
    sendResponse: options.sendResponse ?? 'ok',
    imageResponse: options.imageResponse ?? options.sendResponse ?? 'ok',
    appResponse: options.appResponse ?? 'ok',
    bigImageResponse: options.bigImageResponse ?? 'ok',
    cdnResponse: options.cdnResponse ?? 'ok',
    memberResponse: options.memberResponse ?? {
      Code: 200,
      Data: {
        chatroom_member_list: [
          { UserName: 'wxid_friend', NickName: '好友' },
        ],
      },
      Text: 'ok',
    },
    memberRequests: [],
    qrRequests: [],
    requests: [],
    wsRequests: [],
    textSends: [],
    imageSends: [],
    appSends: [],
    bigImageRequests: [],
    cdnRequests: [],
    pullMessages: [],
    clients: new Set(),
    connectionCount: 0,
    pongs: 0,
    clientMessages: [],
  };

  function handleUpgradeFrame(client, fin, opcode, payload) {
    if (opcode === 0x8) {
      try {
        client.socket.write(encodeServerFrame(0x8, Buffer.alloc(0)));
        client.socket.end();
      } catch {
        // 已关闭
      }
      return;
    }
    if (opcode === 0x9) {
      try {
        client.socket.write(encodeServerFrame(0x0a, payload));
      } catch {
        // 已关闭
      }
      return;
    }
    if (opcode === 0x0a) {
      state.pongs += 1;
      return;
    }
    if (opcode === 0x1) state.clientMessages.push(payload.toString('utf8'));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const bodyText = await readBody(req);
    state.requests.push({
      method: req.method,
      path: url.pathname,
      key: url.searchParams.get('key'),
      body: bodyText,
    });
    const send = (status, payload) => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };

    if (url.pathname === '/docs') return send(200, 'ok');
    if (url.pathname === '/login/CheckLoginStatus') {
      const online = state.loginState === 'online';
      return send(200, {
        Code: 200,
        Data: { loginState: state.loginState, state: online ? 2 : 0 },
        Text: online ? '账号已登录' : '离线',
      });
    }
    if (url.pathname === '/admin/GenAuthKey3') {
      if (url.searchParams.get('key') !== state.adminKey) {
        return send(200, { Code: 401, Data: [], Text: 'adminKey 不正确' });
      }
      return send(200, { Code: 200, Data: ['generated-test-key'], Text: 'ok' });
    }
    if (url.pathname === '/login/GetLoginQrCodeNew') {
      state.qrRequests.push({ key: url.searchParams.get('key'), body: bodyText });
      return send(200, {
        Code: 200,
        Data: { QrCode: 'A'.repeat(220), baseResp: {} },
        Text: '获取二维码成功',
      });
    }
    if (url.pathname === '/user/GetProfile') {
      return send(200, {
        Code: 200,
        Data: {
          userInfo: {
            userName: { str: state.selfWxid },
            nickName: { str: '本机' },
          },
        },
        Text: 'ok',
      });
    }
    if (url.pathname === '/group/GetChatroomMemberDetail') {
      const body = bodyText === '' ? {} : JSON.parse(bodyText);
      state.memberRequests.push(body);
      return send(200, state.memberResponse);
    }
    if (url.pathname === '/message/SendTextMessage') {
      const body = bodyText === '' ? {} : JSON.parse(bodyText);
      state.textSends.push(body);
      const reply = sendResponseBody(state.sendResponse);
      return send(reply.status, reply.raw ?? reply.body);
    }
    if (url.pathname === '/message/SendImageMessage') {
      const body = bodyText === '' ? {} : JSON.parse(bodyText);
      state.imageSends.push(body);
      const reply = sendResponseBody(state.imageResponse);
      return send(reply.status, reply.raw ?? reply.body);
    }
    if (url.pathname === '/message/SendAppMessage') {
      const body = bodyText === '' ? {} : JSON.parse(bodyText);
      state.appSends.push(body);
      if (state.appResponse === 'fail') {
        return send(200, {
          Code: 200,
          Data: [{ isSendSuccess: false, retCode: -2, resp: { BaseResponse: { ret: -2 } } }],
          Text: '',
        });
      }
      return send(200, {
        Code: 200,
        Data: [{ isSendSuccess: true, retCode: 0, resp: { BaseResponse: { ret: 0 }, NewMsgId: 424242 } }],
        Text: '',
      });
    }
    if (url.pathname === '/message/SendCdnDownload') {
      const body = bodyText === '' ? {} : JSON.parse(bodyText);
      state.cdnRequests.push(body);
      if (state.cdnResponse === 'fail') {
        return send(200, { Code: 200, Data: { RetCode: 4289863859 }, Text: '下载失败' });
      }
      const buffer = Buffer.from('fake-cdn-image');
      return send(200, {
        Code: 200,
        Data: {
          RetCode: 0,
          TotalSize: buffer.length,
          FileData: buffer.toString('base64'),
        },
        Text: '',
      });
    }
    if (url.pathname === '/message/GetMsgBigImg') {
      const body = bodyText === '' ? {} : JSON.parse(bodyText);
      state.bigImageRequests.push(body);
      if (state.bigImageResponse === 'fail') {
        return send(200, {
          Code: 200,
          Data: { BaseResponse: { ret: -104, errMsg: { str: 'no image' } }, Data: { iLen: 0 } },
          Text: '',
        });
      }
      const buffer = Buffer.from('fake-image-bytes');
      return send(200, {
        Code: 200,
        Data: {
          BaseResponse: { ret: 0 },
          MsgId: body.MsgId,
          FromUserName: body.FromUserName,
          ToUserName: body.ToUserName,
          TotalLen: buffer.length,
          StartPos: 0,
          DataLen: buffer.length,
          Data: { iLen: buffer.length, Buffer: buffer.toString('base64') },
          NewMsgId: 0,
        },
        Text: '',
      });
    }
    if (url.pathname === '/other/GetRedisSyncMsg') {
      return send(200, { Code: 200, Data: { AddMsgs: state.pullMessages }, Text: 'ok' });
    }
    return send(404, { Code: 404, Text: 'not found' });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.wsRequests.push({ path: url.pathname, key: url.searchParams.get('key'), headers: req.headers });

    if (url.pathname !== '/ws/GetSyncMsg'
      || url.searchParams.get('key') !== state.deviceKey
      || !req.headers.origin
      || !req.headers['user-agent']
      || !req.headers.referer
      || !req.headers['sec-websocket-key']) {
      socket.destroy();
      return;
    }

    const accept = createHash('sha1')
      .update(String(req.headers['sec-websocket-key']) + WS_GUID)
      .digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));

    const client = { socket, frameState: { buffer: Buffer.alloc(0) } };
    state.connectionCount += 1;
    state.clients.add(client);
    socket.on('data', (chunk) => {
      readClientFrames(client.frameState, chunk, (fin, opcode, payload) => {
        handleUpgradeFrame(client, fin, opcode, payload);
      });
    });
    socket.on('close', () => state.clients.delete(client));
    socket.on('error', () => state.clients.delete(client));
    if (head?.length) {
      readClientFrames(client.frameState, head, (fin, opcode, payload) => {
        handleUpgradeFrame(client, fin, opcode, payload);
      });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    state,
    origin: `http://127.0.0.1:${port}`,
    get port() {
      return port;
    },
    waitForClients(count = 1, { timeout = 3000 } = {}) {
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
          if (state.clients.size >= count) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() - started > timeout) {
            clearInterval(timer);
            reject(new Error(`等待 WS 客户端超时（${count}）`));
          }
        }, 10);
        timer.unref?.();
      });
    },
    waitForConnections(count, { timeout = 3000 } = {}) {
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
          if (state.connectionCount >= count) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() - started > timeout) {
            clearInterval(timer);
            reject(new Error(`等待 WS 连接次数超时（${count}）`));
          }
        }, 10);
        timer.unref?.();
      });
    },
    push(frame) {
      let pushed = 0;
      for (const client of state.clients) {
        try {
          client.socket.write(encodeServerFrame(0x1, JSON.stringify(frame)));
          pushed += 1;
        } catch {
          // 已关闭
        }
      }
      return pushed;
    },
    pushText(text) {
      for (const client of state.clients) {
        try {
          client.socket.write(encodeServerFrame(0x1, String(text)));
        } catch {
          // 已关闭
        }
      }
    },
    pingClients() {
      for (const client of state.clients) {
        try {
          client.socket.write(encodeServerFrame(0x9, Buffer.alloc(0)));
        } catch {
          // 已关闭
        }
      }
    },
    disconnectClients() {
      for (const client of state.clients) {
        client.socket.destroy();
      }
      state.clients.clear();
    },
    setPullMessages(messages) {
      state.pullMessages = Array.isArray(messages) ? messages : [];
    },
    async close() {
      this.disconnectClients();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
