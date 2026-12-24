// 淘宝 / 闲鱼唤醒帧共用的 payload 解码：明文 JSON 或 base64 JSON。
export function decodeEntry(data) {
  if (typeof data !== 'string') return null;
  try {
    return JSON.parse(data);
  } catch {
    // base64 JSON（sessionArouse 走这条）
  }
  try {
    return JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}
