// Console embedding-model endpoints: /api/console/skybot/embedding/*

import { sendJson } from '../http.mjs';
import {
  ensureEmbeddingModel,
  listEmbeddingModels,
  serializeEmbeddingModel,
} from '../skybot/models.mjs';

export const name = 'embedding';

const PREFIX = '/api/console/skybot/embedding';

function sendFailure(res, log, error) {
  const status = Number.isInteger(error?.status) ? error.status : 502;
  const body = {
    ok: false,
    code: error?.code ?? 'EMBEDDING_ERROR',
    message: error?.message ?? '嵌入模型请求失败',
  };
  if (error?.detail !== undefined && error.detail !== null) body.detail = error.detail;
  if (status >= 500) log?.warn?.(`embedding ${status} ${body.code}: ${body.message}`);
  sendJson(res, status, body);
  return { status, body };
}

export function register({ route, config, skybot, log }) {
  if (!skybot || typeof skybot.call !== 'function') {
    throw new Error('embedding route module requires the skybot client');
  }

  route('GET', `${PREFIX}/models`, async (req, res) => {
    try {
      const models = await listEmbeddingModels(skybot);
      sendJson(res, 200, { ok: true, data: models.map(serializeEmbeddingModel) });
      return { status: 200 };
    } catch (error) {
      return sendFailure(res, log, error);
    }
  });

  route('POST', `${PREFIX}/bootstrap`, async (req, res) => {
    try {
      const result = await ensureEmbeddingModel({ skybot, log, config });
      if (result.configured === false) {
        sendJson(res, 400, {
          ok: false,
          code: result.code ?? 'EMBEDDING_NOT_CONFIGURED',
          message: result.message ?? '未配置词向量模型',
        });
        return { status: 400 };
      }
      sendJson(res, 200, {
        ok: true,
        data: {
          provider_uuid: result.provider_uuid,
          model_uuid: result.model_uuid,
          name: result.name,
          source: result.source ?? null,
          configured: true,
        },
      });
      return { status: 200 };
    } catch (error) {
      return sendFailure(res, log, error);
    }
  });
}
