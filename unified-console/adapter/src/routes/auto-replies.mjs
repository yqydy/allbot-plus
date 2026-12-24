// 关键词自动回复规则 CRUD。
//
//   GET    /api/console/auto-replies
//   POST   /api/console/auto-replies
//   PUT    /api/console/auto-replies/:id
//   DELETE /api/console/auto-replies/:id

import { sendError, sendJson } from '../http.mjs';
import {
  normalizeAutoReplyCreate,
  normalizeAutoReplyPatch,
} from '../auto-replies.mjs';

export const name = 'auto-replies';

function storeUnavailable(res) {
  return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
}

export function register({ route, store }) {
  route('GET', '/api/console/auto-replies', async (req, res) => {
    if (!store) return storeUnavailable(res);
    const rules = typeof store.listAutoReplyRules === 'function'
      ? store.listAutoReplyRules()
      : [];
    return sendJson(res, 200, { ok: true, rules });
  });

  route('POST', '/api/console/auto-replies', async (req, res) => {
    if (!store) return storeUnavailable(res);
    const { value, error } = normalizeAutoReplyCreate(req.body);
    if (error) return sendError(res, 400, 'INVALID_AUTO_REPLY', error);
    try {
      const rule = store.createAutoReplyRule(value);
      return sendJson(res, 200, { ok: true, rule });
    } catch (createError) {
      return sendError(
        res,
        400,
        createError?.code ?? 'AUTO_REPLY_WRITE_FAILED',
        createError?.message ?? '写入自动回复规则失败',
      );
    }
  });

  route('PUT', '/api/console/auto-replies/:id', async (req, res) => {
    if (!store) return storeUnavailable(res);
    const id = req.params?.id;
    if (!id) return sendError(res, 400, 'INVALID_INPUT', '缺少规则 id');
    const existing = typeof store.getAutoReplyRule === 'function'
      ? store.getAutoReplyRule(id)
      : null;
    if (!existing) return sendError(res, 404, 'AUTO_REPLY_NOT_FOUND', '自动回复规则不存在');

    const { patch, error } = normalizeAutoReplyPatch(req.body);
    if (error) return sendError(res, 400, 'INVALID_AUTO_REPLY', error);
    try {
      const rule = store.updateAutoReplyRule(id, patch);
      if (!rule) return sendError(res, 404, 'AUTO_REPLY_NOT_FOUND', '自动回复规则不存在');
      return sendJson(res, 200, { ok: true, rule });
    } catch (updateError) {
      return sendError(
        res,
        400,
        updateError?.code ?? 'AUTO_REPLY_WRITE_FAILED',
        updateError?.message ?? '更新自动回复规则失败',
      );
    }
  });

  route('DELETE', '/api/console/auto-replies/:id', async (req, res) => {
    if (!store) return storeUnavailable(res);
    const id = req.params?.id;
    if (!id) return sendError(res, 400, 'INVALID_INPUT', '缺少规则 id');
    const deleted = typeof store.deleteAutoReplyRule === 'function'
      ? store.deleteAutoReplyRule(id)
      : false;
    return sendJson(res, 200, { ok: true, deleted });
  });
}

export default register;
