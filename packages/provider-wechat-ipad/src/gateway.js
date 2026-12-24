// 本机 iPad 协议网关的 HTTP 客户端：设备探活、资料、发送、Redis 缓存兜底拉取。
// 网关是独立进程（stay-windows-amd64.exe，默认 127.0.0.1:8099），本模块只发 HTTP，
// 不建立 WS（发送不需要 WS；建 WS 会踢掉正在收消息的连接）。
// 协议依据：用户自有实现 dsh-feature-tuoke-service/server/ipad-native-send.cjs 与
// docs/handover/iPad-消息通道接入说明.md（本仓库未复制第三方代码）。

const DEFAULT_GATEWAY_BASE = 'http://127.0.0.1:8099';
export const GATEWAY_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

export function gatewayBaseOf(account = {}) {
  const raw = String(account?.gatewayBase ?? '').trim() || DEFAULT_GATEWAY_BASE;
  return raw.replace(/\/+$/, '');
}

// 设备 key 是凭据：只展示前 4 位。
export function maskDeviceKey(key) {
  const text = String(key ?? '');
  if (text.length <= 4) return '****';
  return `${text.slice(0, 4)}****`;
}

function gatewayUrl(base, path, deviceKey) {
  return `${base}${path}?key=${encodeURIComponent(String(deviceKey ?? ''))}`;
}

// 微信的 msg_id / new_msg_id 是 19 位整数，超过 JS Number 安全范围；
// 直接 JSON.parse 会把末尾几位改成 0（真机实测 ...169 变成 ...000），
// 既影响 nativeId 也对齐不上平台 ID。先把这些键的大整数改成字符串再解析。
const BIG_INT_KEYS = /("(?:msg_id|new_msg_id|newMsgId)"\s*:\s*)(\d{16,})/g;

export function parseGatewayJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    return JSON.parse(text.replace(BIG_INT_KEYS, '$1"$2"'));
  } catch {
    return null;
  }
}

const RET_HINTS = new Map([
  [0, '成功'],
  [-2, '微信侧通用失败（对方不是好友、会话不存在、账号受限或内容被拦截）'],
  [4294967294, '微信侧通用失败（对方不是好友、会话不存在、账号受限或内容被拦截）'],
  [-1, '微信侧未知错误或入参问题'],
  [4294967295, '微信侧未知错误或入参问题'],
]);

function describeRet(ret) {
  return RET_HINTS.get(ret) ?? `发送失败（ret=${ret}）`;
}

// 网关发送回执判定：外层 Code=200 不代表成功，必须逐条 chat_send_ret_list[*].ret === 0。
// isSendSuccess 在成功和失败时都可能是 true，没有判别力，不作为成功依据。
function judgeSendResult(status, json, { kind = 'text' } = {}) {
  if (status !== 200) {
    return {
      ok: false,
      error: `网关 HTTP ${status}`,
      retryable: status >= 500,
      outcomeKnown: false,
      code: 'GATEWAY_HTTP',
    };
  }
  if (Number(json?.Code) !== 200) {
    return {
      ok: false,
      error: `网关返回 Code=${json?.Code ?? '?'}`,
      retryable: false,
      outcomeKnown: false,
      code: 'GATEWAY_CODE',
    };
  }

  // 网关回包形状不固定：Data 通常是数组，个别失败回包是单个对象。
  const items = Array.isArray(json.Data)
    ? json.Data
    : (json.Data && typeof json.Data === 'object' ? [json.Data] : []);
  const rows = [];
  for (const item of items) {
    let resp = item?.resp;
    if (typeof resp === 'string') {
      try {
        resp = JSON.parse(resp);
      } catch {
        resp = null;
      }
    }
    const list = resp?.chat_send_ret_list ?? item?.chat_send_ret_list ?? [];
    for (const row of Array.isArray(list) ? list : []) rows.push(row);
  }

  if (rows.length === 0) {
    // 图片端点没有 chat_send_ret_list，网关只回 imageId。
    // 有 imageId 说明图片已被网关接收；真实送达仍无法确认，标记 confirmed=false。
    if (kind === 'image') {
      const item = items[0] ?? null;
      const imageId = item?.imageId ?? item?.image_id;
      if (imageId !== undefined && imageId !== null && String(imageId) !== '') {
        return {
          ok: true,
          platformMessageId: String(imageId),
          confirmed: false,
          code: 'ACCEPTED_UNCONFIRMED',
        };
      }
    }
    return {
      ok: false,
      error: '网关未返回逐条发送回执，不能确认发送成功',
      retryable: false,
      outcomeKnown: false,
      code: 'UNCONFIRMED',
    };
  }

  const failed = rows.find((row) => Number(row?.ret) !== 0);
  if (failed) {
    const ret = Number(failed.ret);
    return {
      ok: false,
      error: describeRet(ret),
      ret: ret,
      retryable: false,
      code: 'PLATFORM_RET',
    };
  }

  const platformMessageId = rows
    .map((row) => row?.newMsgId ?? row?.new_msg_id)
    .find((value) => value !== undefined && value !== null && String(value) !== '');
  return {
    ok: true,
    ...(platformMessageId !== undefined ? { platformMessageId: String(platformMessageId) } : {}),
  };
}

// SendAppMessage 的回执在每条 item 的 retCode / resp.BaseResponse.ret，不是 chat_send_ret_list。
function judgeAppSendResult(status, json) {
  if (status !== 200) {
    return {
      ok: false,
      error: `网关 HTTP ${status}`,
      retryable: status >= 500,
      outcomeKnown: false,
      code: 'GATEWAY_HTTP',
    };
  }
  if (Number(json?.Code) !== 200) {
    return {
      ok: false,
      error: `网关返回 Code=${json?.Code ?? '?'}`,
      retryable: false,
      outcomeKnown: false,
      code: 'GATEWAY_CODE',
    };
  }
  const items = Array.isArray(json.Data)
    ? json.Data
    : (json.Data && typeof json.Data === 'object' ? [json.Data] : []);
  if (items.length === 0) {
    return {
      ok: false,
      error: '网关未返回发送回执，不能确认发送成功',
      retryable: false,
      outcomeKnown: false,
      code: 'UNCONFIRMED',
    };
  }
  for (const item of items) {
    const ret = Number(item?.retCode ?? item?.resp?.BaseResponse?.ret ?? item?.resp?.baseResponse?.ret ?? NaN);
    if (Number.isFinite(ret) && ret !== 0) {
      return {
        ok: false,
        error: describeRet(ret),
        ret,
        retryable: false,
        code: 'PLATFORM_RET',
      };
    }
    if (item?.isSendSuccess === false) {
      return {
        ok: false,
        error: '网关返回发送失败',
        retryable: false,
        outcomeKnown: false,
        code: 'PLATFORM_RET',
      };
    }
  }
  const platformMessageId = items
    .map((item) => item?.resp?.NewMsgId ?? item?.resp?.newMsgId ?? item?.resp?.MsgId ?? item?.resp?.msgId)
    .find((value) => value !== undefined && value !== null && String(value) !== '' && String(value) !== '0');
  return {
    ok: true,
    ...(platformMessageId !== undefined ? { platformMessageId: String(platformMessageId) } : {}),
  };
}

function pickMemberList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of [
    'chatroom_member_list', 'chatroomMemberList', 'memberList', 'member_list',
    'chatroom_member_data', 'member_data', 'members',
  ]) {
    const value = data[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      const nested = pickMemberList(value);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return String(value.str ?? value.string ?? value.value ?? '');
  return String(value);
}

function normalizeMember(member) {
  if (typeof member === 'string') return { id: member, name: member };
  if (!member || typeof member !== 'object') return null;
  const id = textOf(
    member.UserName ?? member.userName ?? member.user_name ?? member.wxid ?? member.Wxid
    ?? member.MemberName ?? member.memberName ?? member.MemberId ?? member.member_id,
  );
  if (id === '') return null;
  const name = textOf(
    member.NickName ?? member.nickName ?? member.nickname ?? member.Nickname
    ?? member.Remark ?? member.remark ?? member.ChatroomNickname ?? member.NicknameInChatroom
    ?? member.DisplayName ?? member.memberName ?? id,
  ) || id;
  return { id, name };
}

export function createGatewayClient({
  account = {},
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = 8000,
} = {}) {
  const base = gatewayBaseOf(account);
  const deviceKey = String(account?.deviceKey ?? '').trim();

  async function call(method, path, { body, signal, timeoutMs = requestTimeoutMs, key = deviceKey } = {}) {
    const useKey = String(key ?? '').trim();
    if (useKey === '') {
      throw new Error('缺少设备 key（wechatIpad.accounts[].deviceKey）');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
    const combined = signal
      ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, controller.signal]) : controller.signal)
      : controller.signal;
    try {
      const response = await fetchImpl(gatewayUrl(base, path, useKey), {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: combined,
      });
      const text = await response.text();
      return { status: response.status, ok: response.ok, json: parseGatewayJson(text), text };
    } finally {
      clearTimeout(timer);
    }
  }

  // 只探测网关 HTTP 层是否在（不需要设备 key）；/docs 301/200 都算可达。
  async function reachable({ timeoutMs = 2500 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
    try {
      await fetchImpl(`${base}/docs`, { redirect: 'manual', signal: controller.signal });
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkLoginStatusFor(key, { signal, timeoutMs } = {}) {
    try {
      const result = await call('GET', '/login/CheckLoginStatus', { signal, timeoutMs, key });
      if (result.status !== 200) {
        return { state: 'offline', detail: `网关 HTTP ${result.status}` };
      }
      const loginState = String(result.json?.Data?.loginState ?? '');
      if (loginState === 'online') {
        return { state: 'online', detail: String(result.json?.Text ?? '账号已登录') };
      }
      return {
        state: 'offline',
        detail: String(result.json?.Text ?? '') || (loginState !== '' ? `loginState=${loginState}` : '设备未登录'),
      };
    } catch (error) {
      return { state: 'unknown', detail: `网关不可达：${error.message}` };
    }
  }

  async function checkLoginStatus(options = {}) {
    return checkLoginStatusFor(deviceKey, options);
  }

  async function getProfileFor(key, { signal, timeoutMs } = {}) {
    const result = await call('GET', '/user/GetProfile', { signal, timeoutMs, key });
    if (!result.ok || Number(result.json?.Code) !== 200) {
      throw new Error(`获取设备资料失败：HTTP ${result.status}`);
    }
    const userInfo = result.json?.Data?.userInfo ?? {};
    return {
      wxid: String(userInfo?.userName?.str ?? userInfo?.userName ?? ''),
      nickName: String(userInfo?.nickName?.str ?? userInfo?.nickName ?? ''),
      raw: result.json,
    };
  }

  async function getProfile(options = {}) {
    return getProfileFor(deviceKey, options);
  }

  // 网关管理口令换新的终端设备 key（GenAuthKey3）。
  async function genAuthKey(adminKey, { signal, timeoutMs = 8000 } = {}) {
    const result = await call('POST', '/admin/GenAuthKey3', {
      body: { Count: 1, Type: 365 },
      signal,
      timeoutMs,
      key: adminKey,
    });
    if (result.status !== 200 || Number(result.json?.Code) !== 200) {
      throw new Error(`生成设备 key 失败：HTTP ${result.status}`);
    }
    const data = result.json?.Data;
    const value = Array.isArray(data) ? data[0] : (typeof data === 'string' ? data : (data?.key ?? data?.Key));
    if (value === undefined || value === null || String(value).trim() === '') {
      throw new Error('生成设备 key 失败：网关未返回 key');
    }
    return String(value).trim();
  }

  function imageFromBase64(raw) {
    const text = String(raw).replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
    return `data:image/png;base64,${text}`;
  }

  // 取登录二维码；返回可直接给页面 <img> 用的 data URL。
  async function getLoginQr(key, { signal, timeoutMs = 8000 } = {}) {
    const result = await call('POST', '/login/GetLoginQrCodeNew', {
      body: { Check: false },
      signal,
      timeoutMs,
      key,
    });
    if (result.status !== 200 || Number(result.json?.Code) !== 200) {
      throw new Error('获取二维码失败：网关未返回成功');
    }
    const data = result.json?.Data;
    let image = null;
    if (typeof data === 'string' && data.length > 100) image = imageFromBase64(data);
    if (!image) {
      const base64 = data?.QrCode ?? data?.QRCode ?? data?.qrcode;
      if (typeof base64 === 'string' && base64.length > 100) image = imageFromBase64(base64);
    }
    if (!image && typeof data?.QrCodeUrl === 'string' && data.QrCodeUrl !== '') {
      const url = data.QrCodeUrl.startsWith('http')
        ? data.QrCodeUrl
        : `${base}${data.QrCodeUrl.startsWith('/') ? '' : '/'}${data.QrCodeUrl}`;
      const response = await fetchImpl(url, { signal });
      if (!response.ok) throw new Error(`获取二维码图片失败：HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const mime = String(response.headers?.get?.('content-type') ?? 'image/png').split(';')[0];
      image = `data:${mime};base64,${buffer.toString('base64')}`;
    }
    if (!image) throw new Error('获取二维码失败：响应里没有二维码图片');
    if (image.length > 600000) throw new Error('二维码图片过大');
    return image;
  }

  async function sendText({ to, text, atUserList = [], signal, timeoutMs = 15000 }) {
    const atList = Array.isArray(atUserList)
      ? atUserList.map((id) => String(id)).filter(Boolean)
      : [];
    try {
      const result = await call('POST', '/message/SendTextMessage', {
        body: {
          MsgItem: [{
            TextContent: String(text),
            ToUserName: String(to),
            ...(atList.length > 0 ? { AtUserList: atList.join(',') } : {}),
          }],
        },
        signal,
        timeoutMs,
      });
      return judgeSendResult(result.status, result.json);
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        retryable: true,
        outcomeKnown: false,
        code: 'NETWORK',
      };
    }
  }

  // 网关二进制包含 GetChatroomMemberDetail；POST /group/GetChatroomMemberDetail 是唯一命中的路由。
  async function getChatroomMemberDetail({ chatroomId, signal, timeoutMs = 8000 } = {}) {
    const id = String(chatroomId ?? '').trim();
    if (id === '') throw new Error('缺少群 ID');
    const result = await call('POST', '/group/GetChatroomMemberDetail', {
      body: { ChatRoomId: id, ChatroomUserName: id, chatroomUserName: id },
      signal,
      timeoutMs,
    });
    if (!result.ok || Number(result.json?.Code) !== 200) {
      const message = result.json?.Text ?? result.json?.Message ?? `HTTP ${result.status}`;
      throw new Error(`读取群成员失败：${message}`);
    }
    const members = pickMemberList(result.json?.Data).map(normalizeMember).filter(Boolean);
    return { members, raw: result.json };
  }

  async function sendImage({ to, base64, signal, timeoutMs = 30000 }) {
    try {
      const result = await call('POST', '/message/SendImageMessage', {
        body: { MsgItem: [{ ImageContent: String(base64), MsgType: 2, ToUserName: String(to) }] },
        signal,
        timeoutMs,
      });
      return judgeSendResult(result.status, result.json, { kind: 'image' });
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        retryable: true,
        outcomeKnown: false,
        code: 'NETWORK',
      };
    }
  }

  // 原生 appmsg（引用回复）：AppList[{ToUserName, ContentXML, ContentType}]，ContentType 对应 <type>。
  async function sendAppMessage({ to, xml, contentType = 57, signal, timeoutMs = 20000 }) {
    try {
      const result = await call('POST', '/message/SendAppMessage', {
        body: {
          AppList: [{
            ToUserName: String(to),
            ContentXML: String(xml),
            ContentType: Number(contentType) || 57,
          }],
        },
        signal,
        timeoutMs,
      });
      return judgeAppSendResult(result.status, result.json);
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        retryable: true,
        outcomeKnown: false,
        code: 'NETWORK',
      };
    }
  }

  // 入站图片直连 CDN：图片 XML 自带 aeskey + cdn url，SendCdnDownload 一次返回完整 FileData。
  async function downloadImageByCdn({ aesKey, url, fileType = 2, signal, timeoutMs = 30000 } = {}) {
    if (!String(aesKey ?? '').trim() || !String(url ?? '').trim()) {
      throw new Error('缺少 aeskey 或 CDN URL');
    }
    const result = await call('POST', '/message/SendCdnDownload', {
      body: {
        AesKey: String(aesKey),
        FileURL: String(url),
        FileType: Number(fileType) || 2,
      },
      signal,
      timeoutMs,
    });
    if (!result.ok || Number(result.json?.Code) !== 200) {
      throw new Error(`CDN 下载失败：HTTP ${result.status}`);
    }
    const data = result.json?.Data ?? {};
    const ret = Number(data?.RetCode ?? 0);
    if (ret !== 0) throw new Error(`CDN 下载失败：RetCode=${ret}`);
    const base64 = data?.FileData;
    if (typeof base64 !== 'string' || base64 === '') throw new Error('CDN 下载失败：没有图片数据');
    return base64;
  }

  // 入站图片：WS/Redis 帧里的 img_buf 只有 len，没有字节；按 msg_id 从网关图库分段取回。
  // 帧可能比图片入库更早到达，网关会先回 ret=-2「Args error」；短重试即可等到缓存就绪。
  async function getMsgBigImage({
    msgId,
    fromUserName = '',
    toUserName = '',
    signal,
    timeoutMs = 30000,
    attempts = 30,
    retryDelayMs = 1000,
  } = {}) {
    const id = Number(msgId);
    if (!Number.isFinite(id) || id <= 0) throw new Error('缺少图片 msg_id');
    const maxAttempts = Math.max(1, Number(attempts) || 1);
    const chunks = [];
    let startPos = 0;
    let totalLen = null;
    for (let page = 0; page < 64; page += 1) {
      const body = {
        MsgId: id,
        // TotalLen=0 让网关按缓存实际长度返回；填具体值会因加密前后长度不一致被拒。
        TotalLen: 0,
        Section: { StartPos: startPos, DataLen: 61440 },
        ToUserName: String(toUserName),
        FromUserName: String(fromUserName),
        CompressType: 0,
      };
      let data = null;
      let lastError = '';
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const result = await call('POST', '/message/GetMsgBigImg', { body, signal, timeoutMs });
        if (!result.ok || Number(result.json?.Code) !== 200) {
          lastError = `HTTP ${result.status}`;
        } else {
          const candidate = result.json?.Data ?? {};
          if (Number(candidate?.BaseResponse?.ret ?? 0) === 0) {
            data = candidate;
            break;
          }
          lastError = candidate?.BaseResponse?.errMsg?.str
            ?? candidate?.BaseResponse?.errMsg
            ?? `ret=${candidate?.BaseResponse?.ret}`;
        }
        if (signal?.aborted) throw new Error('读取图片已取消');
        if (attempt < maxAttempts - 1 && retryDelayMs > 0) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, retryDelayMs);
            timer.unref?.();
          });
        }
      }
      if (data === null) throw new Error(`读取图片失败：${lastError}`);
      const buffer = data?.Data?.Buffer;
      if (typeof buffer !== 'string' || buffer === '') throw new Error('读取图片失败：网关未返回图片数据');
      const bytes = Buffer.from(buffer, 'base64');
      chunks.push(bytes);
      totalLen = Number(data?.TotalLen) || (totalLen ?? 0);
      const dataLen = Number(data?.DataLen) || bytes.length;
      startPos += dataLen;
      // 网关给不出总长度时只取一页，避免无界续取。
      if (dataLen <= 0 || totalLen <= 0 || startPos >= totalLen) break;
    }
    if (chunks.length === 0) throw new Error('读取图片失败：没有数据');
    return Buffer.concat(chunks).toString('base64');
  }

  // WS 假活（连着但 0 帧）时的兜底拉取：返回与 WS 帧同构的消息数组。
  async function pullMessages({ signal, timeoutMs = 8000 } = {}) {
    const result = await call('POST', '/other/GetRedisSyncMsg', { body: {}, signal, timeoutMs });
    if (!result.ok || Number(result.json?.Code) !== 200) {
      throw new Error(`拉取兜底失败：HTTP ${result.status}`);
    }
    const list = result.json?.Data?.AddMsgs ?? result.json?.Data?.addMsgs;
    return Array.isArray(list) ? list : [];
  }

  return {
    base,
    reachable,
    checkLoginStatus,
    checkLoginStatusFor,
    getProfile,
    getProfileFor,
    genAuthKey,
    getLoginQr,
    sendText,
    sendImage,
    sendAppMessage,
    downloadImageByCdn,
    getMsgBigImage,
    getChatroomMemberDetail,
    pullMessages,
  };
}
