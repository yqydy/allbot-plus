// 启动时补全会话显示名：只对没有入站昵称的历史会话调用 provider 的平台查询。
// 失败不阻塞启动，也不影响消息收发。

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('补全会话名超时')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function backfillConversationNames({
  store,
  providers,
  tenantId = 'default',
  limit = 200,
  timeoutMs = 6000,
  concurrency = 3,
  logger = null,
} = {}) {
  if (!store || typeof store.listConversationsMissingPeerName !== 'function') {
    return { total: 0, resolved: 0, unsupported: 0, failed: 0 };
  }
  const map = providers instanceof Map
    ? providers
    : new Map(Array.from(providers ?? []).map((provider) => [provider.id, provider]));
  const rows = store.listConversationsMissingPeerName({ tenantId, limit });
  let cursor = 0;
  let resolved = 0;
  let unsupported = 0;
  let failed = 0;

  async function worker() {
    while (cursor < rows.length) {
      const row = rows[cursor];
      cursor += 1;
      const provider = map.get(row.providerId);
      if (!provider || typeof provider.accounts?.resolvePeerName !== 'function') {
        unsupported += 1;
        continue;
      }
      try {
        const name = await withTimeout(
          Promise.resolve(provider.accounts.resolvePeerName(row.accountId, {
            kind: row.kind,
            nativeId: row.nativeId,
            lastMessageText: row.lastMessageText ?? null,
          })),
          timeoutMs,
        );
        if (typeof name === 'string' && name.trim() !== '') {
          store.setConversationPeerName({
            tenantId,
            conversationId: row.id,
            peerName: name,
          });
          resolved += 1;
        } else {
          failed += 1;
        }
      } catch (error) {
        failed += 1;
        logger?.error?.(`补全会话名失败 ${row.providerId}/${row.nativeId}`, error);
      }
    }
  }

  const workers = Math.max(1, Math.min(concurrency, rows.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return { total: rows.length, resolved, unsupported, failed };
}
