// 媒体代理路由（只喂给本机统一控制台，不做开放代理）：
//   GET/HEAD /api/console/media/upload/:uploadId
//   GET/HEAD /api/console/media/message/:messageUuid/:index
//
// 上游是 AllBot 的 /api/media/:uploadId 与 /api/messages/:uuid/media/:index；
// 附件里的 data_url 就是这两个路径。错误一律 `{ok:false,code,message}`。

import { sendJson } from '../http.mjs';
import { AllBotError } from '../allbot/client.mjs';
import {
  allowedOriginsOf,
  isLocalRequest,
  pipeUpstreamMedia,
  toMediaProxyError,
  toMediaProxyErrorFromClient,
  upstreamMessageMediaPath,
  upstreamUploadPath,
  validateMessageMediaRef,
  validateUploadId,
} from '../allbot/media.mjs';

export const name = 'media';

const NO_STORE = { 'cache-control': 'no-store' };

function fail(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 502;
  const body = { ok: false, code: error?.code ?? 'MEDIA_PROXY_FAILED', message: error?.message ?? '读取媒体失败' };
  if (error?.upstreamCode) body.upstream_code = error.upstreamCode;
  return sendJson(res, status, body, NO_STORE);
}

async function proxy(req, res, ctx, { upstreamPath, label }) {
  try {
    const upstream = await ctx.allbot.getRaw(upstreamPath);
    if (upstream.status >= 200 && upstream.status < 300) {
      await pipeUpstreamMedia(req, res, upstream, {
        // 非白名单 MIME 会走 attachment 下载；文件名用已校验的参数拼，避免头注入。
        filename: `${label.replace(/[^A-Za-z0-9._-]+/g, '-')}.bin`,
      });
      return;
    }
    throw toMediaProxyError(upstream.status, upstream.body);
  } catch (error) {
    const mapped = error instanceof AllBotError ? toMediaProxyErrorFromClient(error) : error;
    if (!res.headersSent) {
      ctx.log?.warn?.(`media: ${label} 失败（${mapped?.code ?? 'UNKNOWN'}）：${mapped?.message ?? mapped}`);
      fail(res, mapped);
      return;
    }
    // 已经开始写响应（流中断）：只能销毁连接，不能再发 JSON。
    if (!res.writableEnded) res.destroy(mapped);
  }
}

export function register({ route, config, allbot, log }) {
  if (!allbot || typeof allbot.getRaw !== 'function') {
    throw new Error('media 路由模块需要 allbot 客户端提供 getRaw()');
  }
  const allowedOrigins = allowedOriginsOf(config);

  function guard(req, res) {
    if (!isLocalRequest(req, { allowedOrigins })) {
      log?.warn?.(`media: 拒绝非本机请求 ${req.method} ${req.path ?? req.url}（origin=${req.headers?.origin ?? 'none'}）`);
      sendJson(res, 403, {
        ok: false,
        code: 'MEDIA_FORBIDDEN',
        message: '媒体代理只接受本机同源请求',
      }, NO_STORE);
      return false;
    }
    return true;
  }

  const ctx = { allbot, log };

  route('GET', '/api/console/media/upload/:uploadId', async (req, res) => {
    if (!guard(req, res)) return;
    let uploadId;
    try {
      uploadId = validateUploadId(req.params?.uploadId);
    } catch (error) {
      fail(res, error);
      return;
    }
    await proxy(req, res, ctx, {
      upstreamPath: upstreamUploadPath(uploadId),
      label: `upload/${uploadId}`,
    });
  });

  route('GET', '/api/console/media/message/:messageUuid/:index', async (req, res) => {
    if (!guard(req, res)) return;
    let ref;
    try {
      ref = validateMessageMediaRef(req.params?.messageUuid, req.params?.index);
    } catch (error) {
      fail(res, error);
      return;
    }
    await proxy(req, res, ctx, {
      upstreamPath: upstreamMessageMediaPath(ref.messageUuid, ref.index),
      label: `message/${ref.messageUuid}/${ref.index}`,
    });
  });
}
