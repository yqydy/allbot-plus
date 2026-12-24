// 京东咚咚（jd）在 catbus 上的差异适配。
//
// 上游（开源，MIT）：https://github.com/cv-cat/catbus
// 上游京东移植基线：https://github.com/cv-cat/JdApis（catbus 的 jd 目录记录该 commit）
// 只作为外部可执行文件调用，不复制上游代码。升级 catbus 后先复核：
// - 输出契约：https://github.com/cv-cat/catbus/blob/master/AGENTS.md
// - 平台说明：https://github.com/cv-cat/catbus/blob/master/docs/platforms/jd.md
// - 消息命令：https://github.com/cv-cat/catbus/blob/master/src/platforms/jd/web/commands.ts
// - 消息归一化：https://github.com/cv-cat/catbus/blob/master/src/platforms/jd/web/normalize.ts
//
// 契约要点（catbus Message）：
//   { id, conversation_id, from: UserRef, type, text, media: Media[], created_at }
// - 这是买家侧咚咚：登录账号是买家，conversation_id 是商家 venderId（京东自营为 1），不是买家 pin。
// - `msg send` 只支持文本；`--conversation <venderId>`、`--item <SKU>`、`--order <订单号>` 三选一，
//   不支持 `--to`。本适配器入站回复固定回填 conversation_id，因此走 `--conversation`。
// - `type=other` 是系统消息/撤回/会话建立与结束，不是用户消息；统一层标记为 system，不触发自动回复。
// - 咚咚可能把登录账号自己发出的消息也下行；catbus 不带 is_self，需要账号配置 `selfId`（pin）才能识别。
export const JD_SOURCE = 'catbus / MIT · https://github.com/cv-cat/catbus';

export const jdPlatformMeta = {
  label: '京东咚咚',
  chatTypes: ['dm'],
  // 出站只有文本；入站图片/卡片可落 AMS 段，视频没有可访问 URL 时降级 unsupported。
  media: { inbound: ['image'], outbound: [] },
  segments: {
    receive: ['text', 'image', 'custom', 'unsupported'],
    send: ['text'],
  },
};

export function isJdSystemMessage(item) {
  return item?.type === 'other';
}

export function isJdSelfMessage(item, { senderId, account } = {}) {
  if (item?.is_self === true || item?.isSelf === true) return true;
  const selfId = account?.selfId ?? account?.pin;
  return Boolean(selfId && senderId && String(selfId) === String(senderId));
}

// 京东没有“按用户 id 发起私信”的能力；空会话目标必然失败，提前返回比 spawn 后拿退出码 2 更清楚。
export function jdSendTargetError(conversationId) {
  if (conversationId !== undefined && conversationId !== null && String(conversationId) !== '') return null;
  return {
    ok: false,
    error: '京东咚咚需要商家 venderId 作为会话目标（不支持 --to）',
    retryable: false,
    code: 'INVALID_TARGET',
  };
}
