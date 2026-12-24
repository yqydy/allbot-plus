// Pelorus 桌面自动化 API 客户端：wechat-selkies 容器内 Selkies/Pelorus 暴露的本地 HTTP 接口。
// 只通过 HTTP 调用，不修改、不复制 Selkies/Pelorus 源码（MPL-2.0，复用方式见 docs/reuse-registry.md）。
// 接口形状来自 docs/plans/2026-12-10-wechat-selkies-channel.md §1、§7.2：
//   GET  /api/pelorus/desktop                列出可操作窗口
//   GET  /api/pelorus/window/{id}/tree       读取窗口控件树
//   GET  /api/pelorus/window/{id}/outline    读取纯文本控件大纲（一行一个控件，带 @x,y）
//   POST /api/pelorus/tool                   执行 look / click / type / key
// Pelorus 没有推送、SSE 或长轮询，节点只有临时 [e…] 引用；调用方每次界面变化后必须重新 look。
// 注意：真实容器里 look 只返回 {text}，不返回控件树；出站定位改用 outline 文本 + 坐标点击。

const STATUS_CODES = new Map([
  [401, 'AUTH_FAILED'],
  [403, 'FORBIDDEN'],
  [409, 'UI_WINDOW_NOT_FOUND'],
  [503, 'SERVICE_UNAVAILABLE'],
]);

export class PelorusError extends Error {
  constructor(message, { code = 'PELORUS_ERROR', status = null, body = null } = {}) {
    super(message);
    this.name = 'PelorusError';
    this.code = code;
    this.status = status;
    if (body !== null) this.body = body;
  }
}

function basicAuthHeader(username, password) {
  const raw = `${username ?? ''}:${password ?? ''}`;
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
}

// failed 可能是数组、字符串、对象或布尔；只有「非空」才算工具执行失败。
function isFailedEmpty(failed) {
  if (failed === undefined || failed === null || failed === false) return true;
  if (typeof failed === 'string') return failed.trim() === '';
  if (Array.isArray(failed)) return failed.length === 0;
  if (typeof failed === 'object') return Object.keys(failed).length === 0;
  return false;
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.cause?.name === 'AbortError';
}

export function createPelorusClient({
  baseUrl,
  username,
  password,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  const authorization = basicAuthHeader(username, password);

  // 统一执行请求并返回原始文本；状态码映射与超时对所有端点一致。
  async function execute(method, path, { body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();

    let response;
    let text;
    try {
      const headers = { authorization };
      if (body !== undefined) headers['content-type'] = 'application/json';
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (isAbortError(error)) {
        throw new PelorusError(`Pelorus 请求超时（${timeoutMs}ms）`, { code: 'TIMEOUT' });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const code = STATUS_CODES.get(response.status) ?? 'HTTP_ERROR';
      throw new PelorusError(`Pelorus 请求失败：HTTP ${response.status}`, {
        code,
        status: response.status,
        body: text,
      });
    }

    return { status: response.status, text: typeof text === 'string' ? text : '' };
  }

  async function request(method, path, options) {
    const { status, text } = await execute(method, path, options);
    if (text.trim() === '') return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new PelorusError('Pelorus 返回了非 JSON 响应', {
        code: 'INVALID_RESPONSE',
        status,
        body: text,
      });
    }
  }

  // outline 端点是纯文本，不能走 JSON 解析；空响应返回空字符串。
  async function requestText(method, path, options) {
    const { text } = await execute(method, path, options);
    return text;
  }

  // Pelorus 的工具调用即使 HTTP 200 也可能带 failed 字段；必须显式检查，否则会把失败当成功。
  async function invokeTool(name, args) {
    const json = await request('POST', '/api/pelorus/tool', {
      body: { name, arguments: args ?? {} },
    });
    if (json && !isFailedEmpty(json.failed)) {
      const detail = typeof json.text === 'string' && json.text !== ''
        ? json.text
        : `failed=${typeof json.failed === 'string' ? json.failed : JSON.stringify(json.failed)}`;
      const error = new PelorusError(`Pelorus 工具 ${name} 执行失败：${detail}`, {
        code: 'UI_ACTION_FAILED',
        status: 200,
        body: json,
      });
      error.failed = json.failed;
      error.text = json.text;
      throw error;
    }
    return json;
  }

  return {
    listWindows() {
      return request('GET', '/api/pelorus/desktop');
    },
    readTree(windowId) {
      return request('GET', `/api/pelorus/window/${encodeURIComponent(String(windowId))}/tree`);
    },
    // 纯文本控件大纲：每行一个控件，含 @x,y 坐标，供出站坐标点击使用。
    outline(windowId) {
      return requestText('GET', `/api/pelorus/window/${encodeURIComponent(String(windowId))}/outline`);
    },
    invokeTool,
    look(windowId) {
      return invokeTool('look', { window: windowId });
    },
    click(ref) {
      return invokeTool('click', { ref });
    },
    type(text) {
      return invokeTool('type', { text });
    },
    key(keys) {
      return invokeTool('key', { keys });
    },
  };
}
