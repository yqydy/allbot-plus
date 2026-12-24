// 飞书长连接帧 pbbp2.Frame 的最小 protobuf 编解码。
// 协议来自飞书官方 SDK（larksuite/oapi-sdk-python 的 pbbp2.proto，Apache-2.0），
// 这里只实现用到的字段，避免引入 protobuf 运行时依赖。
//
// message Header { required string key = 1; required string value = 2; }
// message Frame {
//   required uint64 SeqID = 1; required uint64 LogID = 2;
//   required int32 service = 3; required int32 method = 4;
//   repeated Header headers = 5;
//   optional string payload_encoding = 6;
//   optional string payload_type = 7;
//   optional bytes payload = 8;
//   optional string LogIDNew = 9;
// }

const WIRE_VARINT = 0;
const WIRE_LENGTH = 2;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeVarint(value) {
  let current = Math.max(0, Math.trunc(Number(value) || 0));
  const bytes = [];
  while (current > 0x7f) {
    bytes.push((current % 128) | 0x80);
    current = Math.floor(current / 128);
  }
  bytes.push(current);
  return bytes;
}

function tagBytes(field, wire) {
  return encodeVarint(field * 8 + wire);
}

function lengthDelimited(field, bytes) {
  return Uint8Array.from([...tagBytes(field, WIRE_LENGTH), ...encodeVarint(bytes.length), ...bytes]);
}

function stringField(field, value) {
  return lengthDelimited(field, encoder.encode(String(value ?? '')));
}

function encodeHeader(header) {
  return Uint8Array.from([
    ...stringField(1, header?.key),
    ...stringField(2, header?.value),
  ]);
}

export function encodeFrame({
  seqID = 0,
  logID = 0,
  service = 0,
  method = 0,
  headers = [],
  payloadEncoding,
  payloadType,
  payload,
  logIDNew,
} = {}) {
  const parts = [
    Uint8Array.from([...tagBytes(1, WIRE_VARINT), ...encodeVarint(seqID)]),
    Uint8Array.from([...tagBytes(2, WIRE_VARINT), ...encodeVarint(logID)]),
    Uint8Array.from([...tagBytes(3, WIRE_VARINT), ...encodeVarint(service)]),
    Uint8Array.from([...tagBytes(4, WIRE_VARINT), ...encodeVarint(method)]),
  ];

  for (const header of headers) parts.push(lengthDelimited(5, encodeHeader(header)));
  if (payloadEncoding !== undefined) parts.push(stringField(6, payloadEncoding));
  if (payloadType !== undefined) parts.push(stringField(7, payloadType));
  if (payload !== undefined) {
    const bytes = payload instanceof Uint8Array ? payload : encoder.encode(String(payload));
    parts.push(lengthDelimited(8, bytes));
  }
  if (logIDNew !== undefined) parts.push(stringField(9, logIDNew));

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function readVarint(bytes, start) {
  let value = 0;
  let multiplier = 1;
  let offset = start;
  for (let index = 0; index < 10; index += 1) {
    if (offset >= bytes.length) throw new Error('protobuf varint 截断');
    const byte = bytes[offset];
    offset += 1;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, offset };
    multiplier *= 128;
  }
  throw new Error('protobuf varint 过长');
}

function decodeSegments(bytes, start, end) {
  const segments = [];
  let offset = start;
  while (offset < end) {
    const tag = readVarint(bytes, offset);
    offset = tag.offset;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;

    if (wire === WIRE_VARINT) {
      const value = readVarint(bytes, offset);
      offset = value.offset;
      segments.push({ field, wire, value: value.value });
    } else if (wire === WIRE_LENGTH) {
      const length = readVarint(bytes, offset);
      offset = length.offset;
      const next = offset + length.value;
      if (next > end) throw new Error('protobuf 字段长度越界');
      segments.push({ field, wire, bytes: bytes.subarray(offset, next) });
      offset = next;
    } else if (wire === 1) {
      offset += 8;
      segments.push({ field, wire });
    } else if (wire === 5) {
      offset += 4;
      segments.push({ field, wire });
    } else {
      throw new Error(`不支持的 protobuf wire 类型：${wire}`);
    }
  }
  if (offset !== end) throw new Error('protobuf 字段越界');
  return segments;
}

function decodeHeader(bytes) {
  const header = {};
  for (const segment of decodeSegments(bytes, 0, bytes.length)) {
    if (segment.wire !== WIRE_LENGTH) continue;
    if (segment.field === 1) header.key = decoder.decode(segment.bytes);
    if (segment.field === 2) header.value = decoder.decode(segment.bytes);
  }
  return header;
}

export function decodeFrame(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const frame = {
    seqID: 0,
    logID: 0,
    service: 0,
    method: 0,
    headers: [],
    payload: new Uint8Array(),
  };

  for (const segment of decodeSegments(bytes, 0, bytes.length)) {
    if (segment.wire === WIRE_VARINT) {
      if (segment.field === 1) frame.seqID = segment.value;
      if (segment.field === 2) frame.logID = segment.value;
      if (segment.field === 3) frame.service = segment.value;
      if (segment.field === 4) frame.method = segment.value;
      continue;
    }
    if (segment.wire !== WIRE_LENGTH) continue;
    if (segment.field === 5) frame.headers.push(decodeHeader(segment.bytes));
    if (segment.field === 6) frame.payloadEncoding = decoder.decode(segment.bytes);
    if (segment.field === 7) frame.payloadType = decoder.decode(segment.bytes);
    if (segment.field === 8) frame.payload = segment.bytes;
    if (segment.field === 9) frame.logIDNew = decoder.decode(segment.bytes);
  }

  return frame;
}
