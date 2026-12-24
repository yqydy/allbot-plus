// 钉钉媒体规则：上传类型、格式/大小白名单、msgKey 与 msgParam。
// 官方能力：图片 sampleImageMsg、语音 sampleAudio、文件 sampleFile；视频出站需要封面，暂不支持。
const MB = 1024 * 1024;

const MEDIA_RULES = Object.freeze({
  image: Object.freeze({
    type: 'image',
    maxBytes: 20 * MB,
    extensions: Object.freeze(['jpg', 'jpeg', 'gif', 'png', 'bmp']),
  }),
  audio: Object.freeze({
    type: 'voice',
    maxBytes: 2 * MB,
    extensions: Object.freeze(['amr', 'mp3', 'wav']),
  }),
  file: Object.freeze({
    type: 'file',
    maxBytes: 20 * MB,
    extensions: Object.freeze([
      'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'pdf', 'rar',
    ]),
  }),
  video: Object.freeze({
    type: 'video',
    maxBytes: 20 * MB,
    extensions: Object.freeze(['mp4']),
  }),
});

const MIME_EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'audio/amr': 'amr',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/x-rar-compressed': 'rar',
  'application/vnd.rar': 'rar',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
});

export function extensionOf(filename, mime) {
  const name = typeof filename === 'string' ? filename : '';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toLowerCase();
  }
  const type = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
  return MIME_EXTENSIONS[type] ?? '';
}

export function planMediaUpload(kind, { filename, mime, size } = {}) {
  const rule = MEDIA_RULES[kind];
  if (!rule) {
    return {
      ok: false,
      error: `钉钉不支持该媒体类型：${kind}`,
      code: 'UNSUPPORTED_CAPABILITY',
      retryable: false,
    };
  }

  const ext = extensionOf(filename, mime);
  if (ext === '' || !rule.extensions.includes(ext)) {
    return {
      ok: false,
      error: `钉钉不支持该${kind}格式：${ext || mime || 'unknown'}`,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      retryable: false,
    };
  }

  if (Number.isFinite(size) && size > rule.maxBytes) {
    return {
      ok: false,
      error: `钉钉${kind}超过 ${Math.round(rule.maxBytes / MB)} MB 上限`,
      code: 'MEDIA_TOO_LARGE',
      retryable: false,
    };
  }

  const hasName = typeof filename === 'string' && extensionOf(filename, mime) !== '';
  return {
    ok: true,
    type: rule.type,
    ext,
    filename: hasName ? filename : `dingtalk-${kind}.${ext}`,
  };
}

export function activeMediaMessage(kind, { mediaId, picMediaId, ext, filename, durationMs } = {}) {
  if (kind === 'image') {
    return { msgKey: 'sampleImageMsg', msgParam: { photoURL: mediaId } };
  }
  if (kind === 'audio') {
    return {
      msgKey: 'sampleAudio',
      msgParam: {
        mediaId,
        ...(Number.isFinite(durationMs) && durationMs > 0 ? { duration: String(Math.round(durationMs)) } : {}),
      },
    };
  }
  if (kind === 'file') {
    return {
      msgKey: 'sampleFile',
      msgParam: { mediaId, fileName: filename, fileType: ext },
    };
  }
  if (kind === 'video') {
    if (!picMediaId) {
      return {
        error: '钉钉视频出站需要封面图（media.thumbnail）',
        code: 'MEDIA_UNRESOLVED',
        retryable: false,
      };
    }
    return {
      msgKey: 'sampleVideo',
      msgParam: {
        videoMediaId: mediaId,
        picMediaId,
        duration: String(Math.max(1, Math.round((durationMs ?? 1000) / 1000))),
        videoType: ext || 'mp4',
      },
    };
  }
  return {
    error: `钉钉不支持该媒体类型出站：${kind}`,
    code: 'UNSUPPORTED_CAPABILITY',
    retryable: false,
  };
}
