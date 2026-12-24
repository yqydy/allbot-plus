// Stable UUID <-> Chatwoot numeric id mapping.
// chatwootId = parseInt(sha1(uuid).slice(0, 13), 16)  (max 2^52 - 1, safe integer)

import { createHash } from 'node:crypto';

const HEX_LENGTH = 13;

/**
 * Deterministically derive a Chatwoot-compatible positive integer id from a UUID.
 * @param {string} uuid
 * @returns {number}
 */
export function toCid(uuid) {
  if (typeof uuid !== 'string' || uuid.length === 0) {
    throw new TypeError('toCid(uuid): uuid must be a non-empty string');
  }
  const digest = createHash('sha1').update(uuid, 'utf8').digest('hex');
  return Number.parseInt(digest.slice(0, HEX_LENGTH), 16);
}

/**
 * Return the numeric id for (kind, uuid), persisting the mapping via the store.
 * @param {{idMap: (kind: string, uuid: string) => number}} store
 * @param {string} kind
 * @param {string} uuid
 */
export function cidFor(store, kind, uuid) {
  if (!store || typeof store.idMap !== 'function') {
    throw new TypeError('cidFor(store, kind, uuid): store.idMap() is required');
  }
  return store.idMap(kind, uuid);
}

/**
 * Return the UUID for (kind, cid) using the persisted id_map, or null.
 * @param {{uuidOf: (kind: string, cid: number) => string|null}} store
 * @param {string} kind
 * @param {number} cid
 */
export function uuidFor(store, kind, cid) {
  if (!store || typeof store.uuidOf !== 'function') {
    throw new TypeError('uuidFor(store, kind, cid): store.uuidOf() is required');
  }
  return store.uuidOf(kind, cid);
}

/**
 * Alias kept for callers that expect toUuid(store, kind, cid).
 */
export function toUuid(store, kind, cid) {
  return uuidFor(store, kind, cid);
}

export const ID_HEX_LENGTH = HEX_LENGTH;