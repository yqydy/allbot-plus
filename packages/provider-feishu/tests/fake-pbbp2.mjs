// 测试用 pbbp2.Frame 编解码：与 src/protobuf.js 独立实现，避免自证。
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function varint(value) {
  let current = Math.max(0, Math.trunc(Number(value) || 0));
  const bytes = [];
  while (current > 0x7f) {
    bytes.push((current % 128) | 0x80);
    current = Math.floor(current / 128);
  }
  bytes.push(current);
  return bytes;
}

function tag(field, wire) {
  return varint(field * 8 + wire);
}

function lengthDelimited(field, bytes) {
  return Uint8Array.from([...tag(field, 2), ...varint(bytes.length), ...bytes]);
}

function stringField(field, value) {
  return lengthDelimited(field, textEncoder.encode(String(value ?? '')));
}

function headerBytes(header) {
  return Uint8Array.from([
    ...stringField(1, header.key),
    ...stringField(2, header.value),
  ]);
}

export function encodeFrame({
  seqID = 0,
  logID = 0,
  service = 0,
  method = 0,
  headers = [],
  payload,
} = {}) {
  const parts = [
    Uint8Array.from([...tag(1, 0), ...varint(seqID)]),
    Uint8Array.from([...tag(2, 0), ...varint(logID)]),
    Uint8Array.from([...tag(3, 0), ...varint(service)]),
    Uint8Array.from([...tag(4, 0), ...varint(method)]),
    ...headers.map((header) => lengthDelimited(5, headerBytes(header))),
  ];
  if (payload !== undefined) {
    const bytes = payload instanceof Uint8Array ? payload : textEncoder.encode(String(payload));
    parts.push(lengthDelimited(8, bytes));
  }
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
  let scale = 1;
  let offset = start;
  while (offset < bytes.length) {
    const byte = bytes[offset];
    offset += 1;
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return { value, offset };
    scale *= 128;
  }
  throw new Error('测试解码：varint 截断');
}

export function decodeFrame(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const frame = { seqID: 0, logID: 0, service: 0, method: 0, headers: [], payload: new Uint8Array() };
  let offset = 0;

  while (offset < bytes.length) {
    const tagValue = readVarint(bytes, offset);
    offset = tagValue.offset;
    const field = Math.floor(tagValue.value / 8);
    const wire = tagValue.value % 8;

    if (wire === 0) {
      const value = readVarint(bytes, offset);
      offset = value.offset;
      if (field === 1) frame.seqID = value.value;
      if (field === 2) frame.logID = value.value;
      if (field === 3) frame.service = value.value;
      if (field === 4) frame.method = value.value;
      continue;
    }
    if (wire !== 2) throw new Error(`测试解码：不支持的 wire ${wire}`);

    const length = readVarint(bytes, offset);
    offset = length.offset;
    const next = offset + length.value;
    const body = bytes.subarray(offset, next);
    offset = next;

    if (field === 5) {
      const header = {};
      let headerOffset = 0;
      while (headerOffset < body.length) {
        const headerTag = readVarint(body, headerOffset);
        headerOffset = headerTag.offset;
        const headerField = Math.floor(headerTag.value / 8);
        const headerWire = headerTag.value % 8;
        if (headerWire !== 2) throw new Error('测试解码：Header 只应有字符串字段');
        const headerLength = readVarint(body, headerOffset);
        headerOffset = headerLength.offset;
        const headerNext = headerOffset + headerLength.value;
        const value = textDecoder.decode(body.subarray(headerOffset, headerNext));
        headerOffset = headerNext;
        if (headerField === 1) header.key = value;
        if (headerField === 2) header.value = value;
      }
      frame.headers.push(header);
    } else if (field === 8) {
      frame.payload = body;
    }
  }

  return frame;
}
