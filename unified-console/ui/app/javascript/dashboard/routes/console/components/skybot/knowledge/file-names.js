// 知识库文件显示名。
//
// SkyBot 内核的 knowledge_base_files.file_name 是内部对象存储路径
// （v1/.../upload_document/.../<hash>.docx）。统一控制台在适配层的上传路由里
// 记录用户选择的原始文件名并在列表里回填 display_name；这里只负责展示：优先原
// 始名，旧数据若只有内部路径则回退为「文档 <uuid 前 8 位>.<ext>」。

export function isInternalStorageKey(value) {
  return typeof value === 'string' && (value.includes('/') || value.includes('\\'));
}

export function fileDisplayName(file) {
  const row = file && typeof file === 'object' ? file : {};
  const display = typeof row.display_name === 'string' ? row.display_name.trim() : '';
  if (display) return display;

  const raw = typeof row.file_name === 'string' ? row.file_name.trim() : '';
  if (raw && !isInternalStorageKey(raw)) return raw;

  const extension = row.extension ? `.${row.extension}` : '';
  const short = String(row.uuid || '').slice(0, 8);
  if (short) return `文档 ${short}${extension}`;
  return raw || '未命名文件';
}
