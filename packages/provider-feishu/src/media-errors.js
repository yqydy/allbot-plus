// 飞书媒体错误分类：保留 HTTP 状态与飞书 code/msg，向上区分权限不足/资源不存在/网络等。
// 错误码依据：飞书开放平台通用错误码与「获取消息中的资源文件」文档错误码表。
// 注意：这里只放可读元数据，绝不放入 appSecret / tenant_access_token / 媒体内容。

// 应用 scope 缺失或无权访问资源：
// 99991672 应用未申请 scope；99991679 user_access_token 缺少授权；230027 发送/回复缺少权限；
// 234002 Unauthorized；234004 应用不在消息所在会话；234009 外部群无权限；234019 scope 校验失败；
// 234038 保密消息/防泄密模式；234040 消息对操作者不可见。
const PERMISSION_DENIED_CODES = new Set([
  99991672, 99991679, 230027, 234002, 234004, 234009, 234019, 234038, 234040,
]);
// 访问凭据缺失/失效：99991661 缺少 Authorization；99991663 tenant token 失效；99991668 user token 失效。
const AUTH_FAILED_CODES = new Set([99991661, 99991663, 99991668]);
// 资源不存在或已失效：230110 消息已删除；234003 资源不属于该消息。
const NOT_FOUND_CODES = new Set([230110, 234003]);
// 请求参数/消息类型不支持：234001 参数错误；234043 不支持的资源类型。
const INVALID_REQUEST_CODES = new Set([234001, 234043]);
// 资源大小超过平台限制：234037 下载资源超过 100MB。
const TOO_LARGE_CODES = new Set([234037]);

export const MEDIA_REASON_CODES = Object.freeze({
  permission_denied: 'MEDIA_PERMISSION_DENIED',
  auth_failed: 'MEDIA_AUTH_FAILED',
  not_found: 'MEDIA_NOT_FOUND',
  invalid_request: 'MEDIA_INVALID_REQUEST',
  too_large: 'MEDIA_TOO_LARGE',
  network: 'MEDIA_NETWORK_ERROR',
  invalid_response: 'MEDIA_INVALID_RESPONSE',
  upstream: 'MEDIA_UPSTREAM_ERROR',
});

const REASON_LABELS = Object.freeze({
  permission_denied: '权限不足',
  auth_failed: '鉴权失败',
  not_found: '资源不存在或已失效',
  invalid_request: '请求参数错误',
  too_large: '媒体超过平台大小限制',
  network: '网络错误',
  invalid_response: '飞书响应异常',
  upstream: '飞书上游错误',
});

/**
 * 把 HTTP 状态与飞书错误码归为稳定类别；优先级：飞书错误码 > HTTP 状态。
 * @returns {'permission_denied'|'auth_failed'|'not_found'|'invalid_request'|'too_large'|'upstream'}
 */
export function classifyMediaFailure({ httpStatus, feishuCode } = {}) {
  const numericCode = feishuCode === undefined || feishuCode === null || feishuCode === ''
    ? undefined
    : Number(feishuCode);
  if (numericCode !== undefined && Number.isFinite(numericCode)) {
    if (PERMISSION_DENIED_CODES.has(numericCode)) return 'permission_denied';
    if (AUTH_FAILED_CODES.has(numericCode)) return 'auth_failed';
    if (NOT_FOUND_CODES.has(numericCode)) return 'not_found';
    if (INVALID_REQUEST_CODES.has(numericCode)) return 'invalid_request';
    if (TOO_LARGE_CODES.has(numericCode)) return 'too_large';
  }
  if (httpStatus === 401) return 'auth_failed';
  if (httpStatus === 403) return 'permission_denied';
  if (httpStatus === 404) return 'not_found';
  if (httpStatus === 413) return 'too_large';
  if (httpStatus === 400) return 'invalid_request';
  return 'upstream';
}

/** 媒体失败是否值得自动重试：网络、429、5xx 与飞书频控错误码。 */
export function retryableMediaFailure({ httpStatus, feishuCode, reason } = {}) {
  if (reason === 'network') return true;
  if (httpStatus === 429 || (typeof httpStatus === 'number' && httpStatus >= 500)) return true;
  const numericCode = Number(feishuCode);
  // 230020：触发频控；99991400：旧频率限制错误码。
  return numericCode === 230020 || numericCode === 99991400;
}

function summarize(detail, limit = 240) {
  const text = String(detail ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 生成可读错误文案：包含类别、HTTP 状态、飞书 code 与 msg（截断）。 */
export function mediaFailureMessage({
  operation = 'download', reason, httpStatus, feishuCode, feishuMsg, cause,
} = {}) {
  const action = operation === 'upload' ? '飞书媒体上传' : '飞书媒体下载';
  const label = REASON_LABELS[reason] ?? REASON_LABELS.upstream;
  const meta = [];
  if (httpStatus !== undefined && httpStatus !== null) meta.push(`HTTP ${httpStatus}`);
  if (feishuCode !== undefined && feishuCode !== null) meta.push(`飞书 code ${feishuCode}`);
  const detail = feishuMsg || cause?.message;
  return `${action}失败：${label}`
    + `${meta.length > 0 ? `（${meta.join('，')}）` : ''}`
    + `${detail ? `：${summarize(detail)}` : ''}`;
}

/** 携带上游状态与分类的媒体错误；下载路径直接抛出，上传路径经 toMediaResult 兼容旧返回。 */
export class FeishuMediaError extends Error {
  constructor({
    operation = 'download',
    reason = 'upstream',
    httpStatus,
    feishuCode,
    feishuMsg,
    message,
    cause,
    retryable,
  } = {}) {
    super(
      message ?? mediaFailureMessage({ operation, reason, httpStatus, feishuCode, feishuMsg, cause }),
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'FeishuMediaError';
    this.operation = operation;
    this.reason = reason;
    this.code = MEDIA_REASON_CODES[reason] ?? 'MEDIA_UNRESOLVED';
    this.retryable = Boolean(retryable);
    if (httpStatus !== undefined && httpStatus !== null) {
      this.httpStatus = Number(httpStatus);
      // 兼容习惯用 status 读取 HTTP 状态的调用方。
      this.status = this.httpStatus;
    }
    if (feishuCode !== undefined && feishuCode !== null) this.feishuCode = feishuCode;
    if (feishuMsg !== undefined && feishuMsg !== null && String(feishuMsg) !== '') {
      this.feishuMsg = summarize(feishuMsg, 500);
    }
  }

  /**
   * 兼容 outbound 旧 contract：ok=false、code=MEDIA_UNRESOLVED、error、retryable，
   * 并额外附带 reason / httpStatus / feishuCode / feishuMsg 供上层区分错误类别。
   */
  toMediaResult() {
    return {
      ok: false,
      code: 'MEDIA_UNRESOLVED',
      error: this.message,
      retryable: this.retryable,
      reason: this.reason,
      ...(this.httpStatus !== undefined ? { httpStatus: this.httpStatus } : {}),
      ...(this.httpStatus !== undefined ? { status: this.httpStatus } : {}),
      ...(this.feishuCode !== undefined ? { feishuCode: this.feishuCode } : {}),
      ...(this.feishuMsg !== undefined ? { feishuMsg: this.feishuMsg } : {}),
    };
  }
}
