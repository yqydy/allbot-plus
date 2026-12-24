// AI takeover de-duplication and per-conversation rate limiting.
//
// Two guards protect the AllBot outbox:
// - `seen(identity)` avoids answering the same inbound message twice. The
//   identity is `{nativeId, messageUuid}`: the platform message id is the
//   stable key (a re-delivery can mint a new AMS uuid), the AMS uuid is the
//   fallback. Memory LRU + the persisted ai_events audit trail keep this
//   idempotent across restarts.
// - `canRun(conversationUuid, minIntervalMs)` throttles one conversation.
//
// `identity` may also be a plain string (legacy call sites / tests) and is then
// treated as the AMS message uuid.

const MEMORY_LIMIT = 500;
const AUDIT_SCAN_LIMIT = 2000;

/** Non-empty scalar → string key; objects/empty values → null. */
function scalarKey(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || trimmed === '[object Object]' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  return null;
}

/**
 * Normalize a string / `{nativeId,messageUuid}` identity into memory keys plus
 * the query the store understands.
 */
function describe(identity) {
  if (identity === null || identity === undefined) return { keys: [], query: {} };
  if (typeof identity === 'object') {
    const nativeId = scalarKey(identity.nativeId ?? identity.native_id);
    const messageUuid = scalarKey(
      identity.messageUuid
      ?? identity.message_uuid
      ?? identity.messageId
      ?? identity.message_id,
    );
    const keys = [];
    if (nativeId) keys.push(`n:${nativeId}`);
    if (messageUuid) keys.push(`m:${messageUuid}`);
    return { keys, query: { nativeId, messageUuid } };
  }
  const messageUuid = scalarKey(identity);
  return messageUuid
    ? { keys: [`m:${messageUuid}`], query: { messageUuid } }
    : { keys: [], query: {} };
}

/**
 * @param {{listAiEvents?: Function, findAiEvent?: Function}} store adapter store (task-board §0.1)
 */
export function createDedupe(store) {
  /** @type {Map<string, true>} insertion order doubles as the LRU order. */
  const memory = new Map();
  /** @type {Map<string, number>} conversationUuid → last run timestamp (ms). */
  const lastRun = new Map();
  let auditCache = null;

  function remember(key) {
    if (!key) return;
    if (memory.has(key)) memory.delete(key);
    memory.set(key, true);
    while (memory.size > MEMORY_LIMIT) {
      const oldest = memory.keys().next().value;
      memory.delete(oldest);
    }
  }

  function touchMemory(keys) {
    let hit = false;
    for (const key of keys) {
      if (!memory.has(key)) continue;
      memory.delete(key);
      memory.set(key, true);
      hit = true;
    }
    return hit;
  }

  function auditEvents() {
    if (auditCache) return auditCache;
    if (typeof store?.listAiEvents !== 'function') return [];
    try {
      // The foundation store caps the page at 500 rows; asking for 2000 keeps
      // the intent explicit without relying on a larger page.
      auditCache = store.listAiEvents({ limit: AUDIT_SCAN_LIMIT }) ?? [];
    } catch {
      auditCache = [];
    }
    return auditCache;
  }

  function findInAudit(query) {
    if (!query.nativeId && !query.messageUuid) return null;

    // Preferred: an indexed single-row lookup (native_id / message_uuid).
    if (typeof store?.findAiEvent === 'function') {
      try {
        const row = store.findAiEvent(query);
        if (row) return row;
      } catch {
        // Fall through to the legacy scan.
      }
    }

    const wanted = new Set([query.nativeId, query.messageUuid].filter(Boolean).map(String));
    return auditEvents().find((event) => {
      const values = [
        event?.nativeId,
        event?.native_id,
        event?.messageUuid,
        event?.message_uuid,
        event?.messageId,
      ];
      return values.some((value) => {
        const key = scalarKey(value);
        return key !== null && wanted.has(key);
      });
    }) ?? null;
  }

  return {
    /** True when this message was already handled (memory or audit trail). */
    seen(identity) {
      const { keys, query } = describe(identity);
      if (keys.length === 0) return false;
      if (touchMemory(keys)) return true;
      const event = findInAudit(query);
      if (!event) return false;
      for (const key of keys) remember(key);
      if (event.nativeId) remember(`n:${event.nativeId}`);
      if (event.messageId) remember(`m:${event.messageId}`);
      return true;
    },

    /** Record a message as handled in memory. */
    mark(identity) {
      const { keys } = describe(identity);
      for (const key of keys) remember(key);
      // Keep the audit cache honest for events written after it was built.
      auditCache = null;
    },

    /** The persisted audit row for this message, when one exists. */
    find(identity) {
      return findInAudit(describe(identity).query);
    },

    /** All message UUIDs present in the audit trail (for human-reply checks). */
    eventMessageIds() {
      const ids = new Set();
      for (const event of auditEvents()) {
        const value = event?.messageUuid ?? event?.messageId ?? event?.message_uuid;
        if (value !== undefined && value !== null) ids.add(String(value));
      }
      return ids;
    },

    /**
     * True when the conversation may run now. A successful check records the
     * timestamp, so back-to-back calls inside the window are rejected.
     */
    canRun(conversationUuid, minIntervalMs = 0) {
      if (!conversationUuid) return false;
      const interval = Number.isFinite(Number(minIntervalMs)) ? Math.max(0, Number(minIntervalMs)) : 0;
      const key = String(conversationUuid);
      const now = Date.now();
      const previous = lastRun.get(key);
      if (previous !== undefined && now - previous < interval) return false;
      lastRun.set(key, now);
      while (lastRun.size > MEMORY_LIMIT) {
        const oldest = lastRun.keys().next().value;
        lastRun.delete(oldest);
      }
      return true;
    },

    /** Drop the in-memory state (not the audit trail). */
    reset() {
      memory.clear();
      lastRun.clear();
      auditCache = null;
    },

    /** Debug view of the in-memory LRU. */
    size() {
      return memory.size;
    },
  };
}

export default createDedupe;