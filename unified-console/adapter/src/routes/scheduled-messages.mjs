// 定时发送渠道消息 API。
//
//   GET    /api/console/scheduled-messages              任务列表
//   GET    /api/console/scheduled-messages/targets      可选渠道账号与会话
//   POST   /api/console/scheduled-messages              新建（单次/每天/每周）
//   PUT    /api/console/scheduled-messages/:id          编辑（重新启用并计算下次时间）
//   DELETE /api/console/scheduled-messages/:id          删除
//   POST   /api/console/scheduled-messages/:id/run      立即发送
//   POST   /api/console/scheduled-messages/:id/pause    暂停
//   POST   /api/console/scheduled-messages/:id/resume   恢复

import { sendError, sendJson } from '../http.mjs';
import {
  ScheduledMessageError,
  createScheduledMessage,
  createScheduledMessageScheduler,
  deleteScheduledMessage,
  listScheduledMessages,
  loadScheduledMessageTargets,
  pauseScheduledMessage,
  resumeScheduledMessage,
  runScheduledMessage,
  updateScheduledMessage,
} from '../scheduled-messages.mjs';

export const name = 'scheduled-messages';

const PREFIX = '/api/console/scheduled-messages';

function sendFailure(res, error) {
  const status = error instanceof ScheduledMessageError
    ? error.status
    : (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500);
  const payload = {
    ok: false,
    code: error?.code || 'INTERNAL_ERROR',
    message: error?.message || '操作失败',
  };
  if (error?.task) payload.task = error.task;
  sendJson(res, status, payload);
}

export function register({ route, store, allbot, log, onShutdown }) {
  if (!store) throw new Error('scheduled-messages route requires store');

  const intervalMs = Number(process.env.CONSOLE_SCHEDULED_MESSAGE_TICK_MS) || 5000;
  const scheduler = createScheduledMessageScheduler({ store, allbot, log, intervalMs });

  route('GET', `${PREFIX}/targets`, async (req, res) => {
    try {
      const targets = await loadScheduledMessageTargets({ allbot });
      sendJson(res, 200, { ok: true, ...targets });
    } catch (error) {
      log?.warn?.(`scheduled-messages targets failed: ${error?.message ?? error}`);
      sendError(res, 502, 'TARGETS_FAILED', `读取渠道会话失败：${error?.message ?? error}`);
    }
  });

  route('GET', PREFIX, (req, res) => {
    try {
      sendJson(res, 200, { ok: true, tasks: listScheduledMessages({ store }) });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  route('POST', PREFIX, (req, res) => {
    try {
      const task = createScheduledMessage({ store, input: req.body });
      sendJson(res, 200, { ok: true, task });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  route('PUT', `${PREFIX}/:id`, (req, res) => {
    try {
      const task = updateScheduledMessage({ store, id: req.params.id, input: req.body });
      sendJson(res, 200, { ok: true, task });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  route('DELETE', `${PREFIX}/:id`, (req, res) => {
    try {
      const task = deleteScheduledMessage({ store, id: req.params.id });
      sendJson(res, 200, { ok: true, deleted: task.id });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  route('POST', `${PREFIX}/:id/run`, async (req, res) => {
    try {
      const task = await runScheduledMessage({
        store,
        allbot,
        log,
        id: req.params.id,
        trigger: 'manual',
      });
      sendJson(res, 200, { ok: true, task });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  route('POST', `${PREFIX}/:id/pause`, (req, res) => {
    try {
      const task = pauseScheduledMessage({ store, id: req.params.id });
      sendJson(res, 200, { ok: true, task });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  route('POST', `${PREFIX}/:id/resume`, (req, res) => {
    try {
      const task = resumeScheduledMessage({ store, id: req.params.id });
      sendJson(res, 200, { ok: true, task });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  scheduler.start();
  if (typeof onShutdown === 'function') {
    onShutdown(() => scheduler.stop());
  }

  return { scheduler };
}
