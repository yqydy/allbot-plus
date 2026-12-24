import { projectAmsMessage } from './ams-wire.js';

// SSE 事件流：轮询 event_log，按 tenant/user 过滤，支持游标回放。
export function createSseHub({
  store,
  tenantId = 'default',
  pollMs = 750,
  heartbeatMs = 25000,
  maxBufferedBytes = 1024 * 1024,
  logger = null,
} = {}) {
  if (!store) throw new Error('createSseHub 需要 store');
  const clients = new Set();

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      try {
        client.res.write(': ping\n\n');
      } catch {
        drop(client);
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  function drop(client) {
    if (client.closed) return;
    client.closed = true;
    if (client.timer) clearTimeout(client.timer);
    clients.delete(client);
    try {
      client.res.end();
    } catch {
      // 客户端可能已断开
    }
  }

  function pump(client) {
    if (client.closed) return;
    try {
      const events = store.listEvents({
        tenantId,
        userId: client.userId,
        afterCursor: client.cursor,
        limit: 100,
      });
      for (const event of events) {
        client.cursor = event.cursor;
        const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
        client.res.write([
          `id: ${event.cursor}`,
          'event: event',
          `data: ${JSON.stringify({
            protocolVersion: payload?.protocolVersion ?? '1.0',
            eventId: event.eventId,
            eventType: event.eventType,
            source: {
              channelId: payload?.source?.channelId ?? null,
              connectionId: event.connectionId,
            },
            ...(payload?.occurredAt ? { occurredAt: payload.occurredAt } : {}),
            receivedAt: new Date(event.receivedAt).toISOString(),
            cursor: event.cursor,
            conversationId: event.conversationId,
            messageId: event.messageId,
            data: event.eventType === 'message.created' && payload?.data?.messageId
              ? projectAmsMessage(payload.data)
              : (payload?.data ?? {}),
          })}`,
          '',
          '',
        ].join('\n'));
      }
      if (client.res.writableLength > maxBufferedBytes) {
        drop(client);
        return;
      }
    } catch (error) {
      logger?.error?.('SSE 推送失败', error);
      drop(client);
      return;
    }

    client.timer = setTimeout(() => pump(client), pollMs);
    client.timer.unref?.();
  }

  function attach(req, res, { userId, afterCursor } = {}) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();

    const cursor = Number.isInteger(afterCursor) && afterCursor >= 0
      ? afterCursor
      : store.latestEventCursor({ tenantId, userId });

    const client = { res, userId, cursor, timer: null, closed: false };
    clients.add(client);

    res.write('retry: 3000\n\n');
    res.write(`event: ready\ndata: ${JSON.stringify({ cursor })}\n\n`);

    req.on('close', () => drop(client));
    res.on('error', () => drop(client));

    client.timer = setTimeout(() => pump(client), pollMs);
    client.timer.unref?.();
    return client;
  }

  function closeAll() {
    clearInterval(heartbeat);
    for (const client of [...clients]) drop(client);
  }

  return { attach, closeAll, clientCount: () => clients.size };
}
