// 只解析企业微信回调里已知的几个标签，不引入 XML 依赖。
export function readTag(xml, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cdata = new RegExp(`<${escaped}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${escaped}>`);
  const plain = new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`);
  const match = xml.match(cdata) ?? xml.match(plain);
  return match ? match[1].trim() : '';
}
