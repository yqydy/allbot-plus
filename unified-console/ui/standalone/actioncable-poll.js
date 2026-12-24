// The unified console has no Rails ActionCable server. This module exposes the
// small slice of the @rails/actioncable consumer API the dashboard uses and
// feeds it from the adapter's long-polling event endpoint instead:
//
//   GET /api/console/events?after=<cursor>&wait=20
//
// The dashboard connector (shared/helpers/BaseActionCableConnector.js) only
// needs `createConsumer(url)`, `subscriptions.create(params, mixin)`,
// `connection.isOpen()` and `disconnect()`, plus `perform`/`unsubscribe` on
// each subscription.

const EVENTS_PATH = '/api/console/events';
const WAIT_SECONDS = 20;
const HIDDEN_IDLE_MS = 10000;
// A long poll is supposed to return after `wait` seconds; give the adapter a
// little slack before we abort and retry.
const REQUEST_TIMEOUT_SLACK_MS = 15000;
const BACKOFF_START_MS = 2000;
const BACKOFF_MAX_MS = 30000;

// Events that only describe the stream itself, never a dashboard update.
const IGNORED_EVENTS = new Set(['heartbeat', 'ping', 'ready']);

const delay = ms =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

const isDocumentHidden = () =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';

// Chatwoot expects `message.created` / `message.updated` / `message.deleted`
// to carry the message object and `conversation.updated` to carry the
// conversation object, so unwrap the adapter envelope when it nests them.
function normalizeEvent(eventName, payload) {
  const data = payload || {};
  if (
    eventName === 'message.created' ||
    eventName === 'message.updated' ||
    eventName === 'message.deleted'
  ) {
    return data.message || data;
  }
  if (eventName === 'conversation.updated') {
    return data.conversation || data;
  }
  return data;
}

function parseSseFrame(frame) {
  const event = { name: null, dataLines: [] };
  frame.split(/\r?\n/).forEach(rawLine => {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(':')) return;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1).trimStart();
    if (field === 'event') event.name = value;
    else if (field === 'data') event.dataLines.push(value);
    else if (field === 'id') event.id = value;
  });
  return event;
}

function eventsFromSseText(text) {
  return text
    .split(/\r?\n\r?\n/)
    .map(parseSseFrame)
    .map(frame => {
      if (!frame.dataLines.length) return null;
      const payloadText = frame.dataLines.join('\n');
      let payload;
      try {
        payload = JSON.parse(payloadText);
      } catch {
        payload = { text: payloadText };
      }
      const name = frame.name || payload.type || payload.event;
      if (!name) return null;
      return { type: name, data: payload.data ?? payload, eventId: payload.eventId ?? frame.id };
    })
    .filter(Boolean);
}

function eventsFromNdjsonText(text) {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('{') || line.startsWith('['))
    .flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function normalizeEnvelope(raw) {
  if (!raw || typeof raw !== 'object') return { cursor: undefined, events: [] };
  if (Array.isArray(raw)) return { cursor: undefined, events: raw };
  const events = Array.isArray(raw.events)
    ? raw.events
    : raw.type || raw.event
      ? [raw]
      : [];
  return { cursor: raw.cursor, events };
}

// The adapter may answer with SSE, a JSON envelope, a bare array or NDJSON.
// Accept all of them so a contract change on the adapter side does not break
// the dashboard.
async function readEvents(response) {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const text = await response.text();
  if (!text.trim()) return { cursor: undefined, events: [] };

  if (contentType.includes('text/event-stream') || /^\s*(event|data|id|:)/m.test(text)) {
    return { cursor: undefined, events: eventsFromSseText(text) };
  }

  try {
    const parsed = JSON.parse(text);
    return normalizeEnvelope(parsed);
  } catch {
    return { cursor: undefined, events: eventsFromNdjsonText(text) };
  }
}

export function createConsumer() {
  const subscriptions = new Set();
  let cursor = '';
  let numericCursor = 0;
  let stopped = false;
  let polling = false;
  let backoff = BACKOFF_START_MS;
  let retryTimer = null;
  let activeAbort = null;

  const updateCursor = next => {
    if (next === undefined || next === null || next === '') return;
    cursor = String(next);
    const asNumber = Number(next);
    if (Number.isFinite(asNumber)) numericCursor = asNumber;
  };

  const dispatch = event => {
    if (!event || !event.type) return;
    const name = event.type;
    if (IGNORED_EVENTS.has(name)) return;
    const data = normalizeEvent(name, event.data);
    subscriptions.forEach(subscription => {
      if (typeof subscription.received === 'function') {
        try {
          subscription.received({ event: name, data });
        } catch (error) {
          // A broken subscriber must not kill the stream for the others.
          // eslint-disable-next-line no-console
          console.error('[actioncable-poll] subscriber failed', error);
        }
      }
    });
  };

  const clearRetry = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const buildUrl = () => {
    const wait = isDocumentHidden() ? 0 : WAIT_SECONDS;
    const after = cursor || numericCursor || '';
    return `${EVENTS_PATH}?after=${encodeURIComponent(after)}&wait=${wait}`;
  };

  const scheduleRetry = () => {
    clearRetry();
    if (stopped || subscriptions.size === 0) return;
    const waitMs = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      poll();
    }, waitMs);
  };

  async function poll() {
    if (stopped || polling || subscriptions.size === 0) return;
    polling = true;
    const controller = new AbortController();
    activeAbort = controller;
    const timeout = setTimeout(
      () => controller.abort(),
      WAIT_SECONDS * 1000 + REQUEST_TIMEOUT_SLACK_MS
    );

    try {
      const response = await fetch(buildUrl(), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`events endpoint returned ${response.status}`);
      }
      const { cursor: nextCursor, events } = await readEvents(response);
      updateCursor(nextCursor);
      events.forEach(event => {
        dispatch(event);
        // SSE responses carry the cursor per event instead of an envelope.
        if (event.eventId !== undefined && Number.isFinite(Number(event.eventId))) {
          updateCursor(Math.max(numericCursor, Number(event.eventId)));
        }
      });
      backoff = BACKOFF_START_MS;
      polling = false;
      clearTimeout(timeout);
      if (stopped || subscriptions.size === 0) return;
      // Hidden tabs poll slowly instead of holding a long poll open.
      const idleMs = isDocumentHidden() ? HIDDEN_IDLE_MS : 0;
      if (idleMs) setTimeout(() => poll(), idleMs);
      else poll();
    } catch (error) {
      polling = false;
      clearTimeout(timeout);
      if (stopped) return;
      // eslint-disable-next-line no-console
      console.warn('[actioncable-poll] event stream unavailable, retrying', error?.message || error);
      scheduleRetry();
    } finally {
      // A successful poll starts the next one before unwinding, so only clear
      // the handle when it still points at this request.
      if (activeAbort === controller) activeAbort = null;
    }
  }

  const stop = () => {
    stopped = true;
    clearRetry();
    if (activeAbort) activeAbort.abort();
    activeAbort = null;
    subscriptions.clear();
  };

  const consumer = {
    subscriptions: {
      create(_channelParams, mixin = {}) {
        const subscription = {
          received: null,
          connected: null,
          disconnected: null,
          // No server-side channel actions exist; keep the API surface.
          perform() {},
          send() {},
          updatePresence() {},
          ...mixin,
          unsubscribe() {
            subscriptions.delete(subscription);
            if (!subscriptions.size) {
              clearRetry();
              if (activeAbort) activeAbort.abort();
            }
          },
        };
        subscriptions.add(subscription);
        stopped = false;
        if (!polling) poll();
        if (typeof subscription.connected === 'function') subscription.connected();
        return subscription;
      },
    },
    connection: {
      isOpen: () => !stopped,
      isStale: () => false,
    },
    disconnect: stop,
  };

  return consumer;
}

export default { createConsumer };
