// 淘宝在 catbus 上的差异适配。
//
// 上游（开源，MIT）：https://github.com/cv-cat/catbus
// 只作为外部可执行文件调用，不复制上游代码。升级 catbus 后先复核：
// - 输出契约：https://github.com/cv-cat/catbus/blob/master/AGENTS.md
// - 平台说明：https://github.com/cv-cat/catbus/blob/master/docs/platforms/taobao.md
// - 消息命令：https://github.com/cv-cat/catbus/blob/master/src/platforms/taobao/web/commands.ts
// - 消息归一化：https://github.com/cv-cat/catbus/blob/master/src/platforms/taobao/web/normalize.ts
//
// 契约要点（catbus Message）：
//   { id, conversation_id, from: UserRef, type, text, media: Media[], created_at }
// - 淘宝没有面向个人账号的官方私信 API；catbus 用浏览器 Cookie 登录，只支持私聊。
// - conversation_id 形如 `<我的 id>.1-<对方 id>.1#11001`，可能带 @cntaobao 后缀。
// - `msg send` 只支持文字 + `--image`；收件人二选一：`--conversation <id>` 或 `--item <商品>`。
// - 不支持 `--to`（没有按用户发起会话的接口）与 `--video`。
import { isQuoteSchema } from '../../shared/quote.js';

export const TAOBAO_SOURCE = 'catbus / MIT · https://github.com/cv-cat/catbus + 自研 IMPaaS 唤醒';

export const taobaoPlatformMeta = {
  label: '淘宝千牛',
  chatTypes: ['dm'],
  media: { inbound: ['image'], outbound: ['image'] },
  segments: {
    receive: ['text', 'image', 'custom', 'unsupported'],
    send: ['text', 'image'],
  },
  loginHint: '淘宝只支持 Cookie 登录：浏览器登录后导入 catbus taobao auth login --cookie @文件（需含 unb、_m_h5_tk、cookie2）；AllBot 自动监听 IMPaaS 唤醒并拉历史，保持单一登录会话',
};

const CONVERSATION_ID = /^\d+\.\d+-\d+\.\d+#\d+(@cntaobao)?$/i;

export function isTaobaoConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID.test(value.trim());
}

// 淘宝没有按用户发起会话的能力：纯数字按商品 ID，淘宝/天猫/tb.cn 链接按商品链接。
export function isTaobaoItemRef(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text === '' || isTaobaoConversationId(text)) return false;
  if (/^\d+$/.test(text)) return true;
  try {
    const url = new URL(text);
    return ['taobao.com', 'tmall.com', 'tb.cn'].some(
      (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

// 出站目标：商品 ID/链接走 --item，其余走 --conversation。
export function taobaoSendTarget(conversationId) {
  if (isTaobaoItemRef(conversationId)) return { item: String(conversationId).trim() };
  return { conversation: conversationId == null ? '' : String(conversationId) };
}

// 空目标与不支持的段在 provider 层提前拒绝，避免 spawn 后只拿到 catbus 的退出码 2。
export function taobaoSendError(conversationId, segments = []) {
  const target = conversationId == null ? '' : String(conversationId).trim();
  if (target === '') {
    return {
      ok: false,
      error: '淘宝需要会话 ID 或商品（ID/链接）作为发送目标（不支持 --to）',
      retryable: false,
      code: 'INVALID_TARGET',
    };
  }
  for (const segment of segments) {
    // 引用段由 provider 转成引用块文本（与 sendSegmentError 的白名单一致）。
    if (segment?.type === 'custom' && isQuoteSchema(segment.schema)) continue;
    if (segment?.type !== 'text' && segment?.type !== 'image') {
      return {
        ok: false,
        error: `淘宝私信不支持发送 ${segment?.type ?? '未知'}，只支持文字和图片`,
        retryable: false,
        code: 'UNSUPPORTED_SEGMENT',
      };
    }
  }
  return null;
}
