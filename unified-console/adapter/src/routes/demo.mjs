// Console demo seed endpoint: create the example pipeline and bot once.

import { sendJson } from '../http.mjs';
import { seedDemo } from '../skybot/marketplace.mjs';
import { ensureLlmModel } from '../skybot/models.mjs';

export const name = 'demo';

const PREFIX = '/api/console/skybot/demo';

export function register({ route, config, skybot, log }) {
  if (!skybot || typeof skybot.call !== 'function') {
    throw new Error('demo route module requires the skybot client');
  }

  route('POST', `${PREFIX}/seed`, async (req, res) => {
    try {
      const data = await seedDemo({ skybot, config, log });
      sendJson(res, 200, { ok: true, data });
      return { status: 200 };
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 502;
      log?.warn?.(`demo seed ${status} ${error?.code ?? 'DEMO_SEED_FAILED'}: ${error?.message ?? error}`);
      sendJson(res, status, {
        ok: false,
        code: error?.code ?? 'DEMO_SEED_FAILED',
        message: error?.message ?? '示例资源创建失败',
        ...(error?.detail ? { detail: error.detail } : {}),
      });
      return { status };
    }
  });

  // Direct chat-model bootstrap (the demo seed also calls this). Returns a
  // readable MODEL_NOT_CONFIGURED instead of letting the Runner fail bare.
  route('POST', '/api/console/skybot/llm/bootstrap', async (req, res) => {
    try {
      const data = await ensureLlmModel({ skybot, config, log });
      if (data.configured !== true) {
        sendJson(res, 400, {
          ok: false,
          code: data.code ?? 'MODEL_NOT_CONFIGURED',
          message: data.message ?? '未配置对话模型',
        });
        return { status: 400 };
      }
      sendJson(res, 200, { ok: true, data });
      return { status: 200 };
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 502;
      log?.warn?.(`llm bootstrap ${status} ${error?.code ?? 'LLM_BOOTSTRAP_FAILED'}: ${error?.message ?? error}`);
      sendJson(res, status, {
        ok: false,
        code: error?.code ?? 'LLM_BOOTSTRAP_FAILED',
        message: error?.message ?? '对话模型初始化失败',
        ...(error?.detail ? { detail: error.detail } : {}),
      });
      return { status };
    }
  });
}
