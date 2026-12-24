// SkyBot six-feature proxy: /api/console/skybot/* -> kit /api/v1/*
//
// Routes only translate paths/queries and shape the envelope; the client owns
// transport, timeouts and code normalisation. List endpoints return an array
// in `data`, detail endpoints return an object, dashboard endpoints return the
// kit `data` object unchanged.
//
// Upload routes take JSON `{fileName, base64}` (documented UI path) or a raw
// multipart request; both are re-posted to the kit as multipart `file`.

import { sendError, sendJson } from '../http.mjs';
import {
  SKYBOT_UNREACHABLE,
  LIST_TIMEOUT_MS,
  LONG_TIMEOUT_MS,
  MUTATION_TIMEOUT_MS,
  PIPELINE_RUN_TIMEOUT_MS,
  UPSTREAM_TIMEOUT,
  detailData,
  forwardQuery,
  healthPayload,
  listData,
  render,
  retrievalBody,
  splitScheduleUpdate,
} from '../skybot/map.mjs';
import {
  isTruthy,
  readUpload,
  safeFileName,
  toFormData,
} from '../skybot/upload.mjs';
import { AgentCreateError, createAgent } from '../skybot/agents.mjs';
import {
  AgentPromptError,
  getAgentPrompt,
  updateAgentPrompt,
} from '../skybot/agent-prompts.mjs';
import {
  KnowledgeBindingError,
  listKnowledgeBaseAgents,
  setKnowledgeBaseAgents,
} from '../skybot/knowledge-bindings.mjs';

export const name = 'skybot';

const PREFIX = '/api/console/skybot';
const BOTS = '/api/v1/platform/bots';
const ADAPTERS = '/api/v1/platform/adapters';
const PIPELINES = '/api/v1/pipelines';
const EXECUTIONS = '/api/v1/monitoring/executions';
const KNOWLEDGE = '/api/v1/knowledge';
const SCHEDULES = '/api/v1/schedules';
const EXTENSIONS = '/api/v1/extensions';
const PLUGINS = '/api/v1/plugins';
const DOCUMENTS = '/api/v1/files/documents';

// A 10MB document is ~13.4MB once base64-encoded, so the JSON upload routes
// need a larger body cap than the adapter default (12MB).
const UPLOAD_JSON_LIMIT = 16 * 1024 * 1024;

const enc = (value) => encodeURIComponent(String(value ?? ''));

function objectBody(req) {
  const body = req?.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return body;
}

export function register({ route, config, store, skybot, log }) {
  if (!skybot || typeof skybot.call !== 'function') {
    throw new Error('skybot route module requires the skybot client (call/upload/health)');
  }

  const call = (method, path, options = {}) => skybot.call(method, path, options);

  function send(res, result, options = {}) {
    const { status, body } = render(result, options);
    if (!result?.ok && (status >= 500 || result?.code === SKYBOT_UNREACHABLE || result?.code === UPSTREAM_TIMEOUT)) {
      log?.warn?.(`skybot ${status} ${String(result?.code)}: ${result?.msg}`);
    }
    sendJson(res, status, body);
    return { status, body };
  }

  function sendAgentPromptError(res, error) {
    const status = error instanceof AgentPromptError ? error.status : 502;
    const code = error instanceof AgentPromptError ? error.code : 'AGENT_PROMPT_FAILED';
    const message = error?.message ?? '系统提示词操作失败';
    log?.warn?.(`agent prompt ${status} ${code}: ${message}`);
    sendError(res, status, code, message);
    return { status };
  }

  // ------------------------------------------------------------------ health
  route('GET', `${PREFIX}/health`, async (req, res) => {
    const health = typeof skybot.health === 'function'
      ? await skybot.health()
      : { ok: false, reachable: false, error: 'skybot client 缺少 health()' };
    sendJson(res, 200, {
      ok: true,
      code: 0,
      msg: 'ok',
      data: healthPayload(health, { baseUrl: config?.skybot?.baseUrl }),
    });
  });

  // --------------------------------------------------------------- dashboard
  const dashboardRoutes = [
    ['overview', '/api/v1/monitoring/overview'],
    ['basic', '/api/v1/stats/basic'],
    ['messages', '/api/v1/monitoring/messages'],
    ['executions', '/api/v1/monitoring/executions'],
    ['token-statistics', '/api/v1/monitoring/token-statistics'],
    ['sessions', '/api/v1/monitoring/sessions'],
  ];

  for (const [segment, upstream] of dashboardRoutes) {
    route('GET', `${PREFIX}/dashboard/${segment}`, async (req, res) => {
      const result = await call('GET', upstream, {
        query: forwardQuery(req.query),
        timeoutMs: LIST_TIMEOUT_MS,
      });
      // Dashboard payloads keep the kit `data` object (messages/executions/...).
      send(res, result);
    });
  }

  // -------------------------------------------------------------- adapters
  route('GET', `${PREFIX}/adapters`, async (req, res) => {
    const result = await call('GET', ADAPTERS, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'adapters') });
  });

  // ------------------------------------------------------------------- bots
  route('GET', `${PREFIX}/bots`, async (req, res) => {
    const result = await call('GET', BOTS, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'bots') });
  });

  route('POST', `${PREFIX}/bots`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '创建机器人需要 JSON 请求体（name/adapter/adapter_config）');
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'INVALID_BODY', '机器人 name 不能为空');
    }
    const result = await call('POST', BOTS, { body, timeoutMs: LONG_TIMEOUT_MS });
    send(res, result, {
      extra: result.ok ? { uuid: result.data?.uuid ?? null } : undefined,
    });
  });

  route('GET', `${PREFIX}/bots/:uuid`, async (req, res) => {
    const result = await call('GET', `${BOTS}/${enc(req.params.uuid)}`, {
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: detailData(result, 'bot') });
  });

  route('PUT', `${PREFIX}/bots/:uuid`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '更新机器人需要 JSON 请求体');
    const result = await call('PUT', `${BOTS}/${enc(req.params.uuid)}`, {
      body,
      timeoutMs: LONG_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { updated: true } });
  });

  route('DELETE', `${PREFIX}/bots/:uuid`, async (req, res) => {
    const result = await call('DELETE', `${BOTS}/${enc(req.params.uuid)}`, {
      timeoutMs: LONG_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { deleted: true } });
  });

  // The kernel has no start/stop route: enabling is the start operation.
  for (const [suffix, enable] of [['start', true], ['stop', false]]) {
    route('POST', `${PREFIX}/bots/:uuid/${suffix}`, async (req, res) => {
      const result = await call('PUT', `${BOTS}/${enc(req.params.uuid)}`, {
        body: { enable },
        timeoutMs: LONG_TIMEOUT_MS,
      });
      send(res, result, { data: result.data ?? { uuid: req.params.uuid, enable }, extra: { enable } });
    });
  }

  // -------------------------------------------------------------- pipelines
  route('GET', `${PREFIX}/pipelines`, async (req, res) => {
    const result = await call('GET', PIPELINES, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'pipelines') });
  });

  route('POST', `${PREFIX}/pipelines`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '创建处理器需要 JSON 请求体（name/config）');
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'INVALID_BODY', '处理器 name 不能为空');
    }
    const result = await call('POST', PIPELINES, { body, timeoutMs: LONG_TIMEOUT_MS });
    send(res, result, {
      extra: result.ok ? { uuid: result.data?.uuid ?? null } : undefined,
    });
  });

  route('GET', `${PREFIX}/pipelines/:uuid`, async (req, res) => {
    const result = await call('GET', `${PIPELINES}/${enc(req.params.uuid)}`, {
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: detailData(result, 'pipeline') });
  });

  route('PUT', `${PREFIX}/pipelines/:uuid`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '更新处理器需要 JSON 请求体');
    const result = await call('PUT', `${PIPELINES}/${enc(req.params.uuid)}`, {
      body,
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { updated: true } });
  });

  route('DELETE', `${PREFIX}/pipelines/:uuid`, async (req, res) => {
    const result = await call('DELETE', `${PIPELINES}/${enc(req.params.uuid)}`, {
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { deleted: true } });
  });

  // Editable per-robot system prompt. Reads/writes only the LocalAgent
  // runner's system message; every other pipeline field is preserved.
  route('GET', `${PREFIX}/pipelines/:uuid/prompt`, async (req, res) => {
    try {
      const data = await getAgentPrompt({ skybot, uuid: req.params.uuid });
      sendJson(res, 200, { ok: true, code: 0, msg: 'ok', data });
      return { status: 200 };
    } catch (error) {
      return sendAgentPromptError(res, error);
    }
  });

  route('PUT', `${PREFIX}/pipelines/:uuid/prompt`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '保存系统提示词需要 JSON 请求体');
    try {
      const data = await updateAgentPrompt({
        skybot,
        uuid: req.params.uuid,
        prompt: body.prompt,
      });
      sendJson(res, 200, { ok: true, code: 0, msg: 'ok', data });
      return { status: 200 };
    } catch (error) {
      return sendAgentPromptError(res, error);
    }
  });

  // Create one independent agent: a new SkyBot pipeline seeded from the
  // default assistant config (LocalAgent + its model/prompt). The console no
  // longer creates SkyBot platform bots for AllBot channels.
  route('POST', `${PREFIX}/agents`, async (req, res) => {
    const body = objectBody(req);
    if (!body) {
      return sendError(res, 400, 'INVALID_BODY', '创建机器人需要 JSON 请求体（name/description）');
    }
    try {
      const agent = await createAgent({
        skybot,
        name: body.name,
        description: body.description,
        log,
      });
      sendJson(res, 200, { ok: true, code: 0, msg: 'ok', data: agent });
      return { status: 200 };
    } catch (error) {
      const status = error instanceof AgentCreateError ? error.status : 502;
      const code = error instanceof AgentCreateError ? error.code : 'AGENT_CREATE_FAILED';
      const message = error?.message ?? '创建机器人失败';
      log?.warn?.(`create agent ${status} ${code}: ${message}`);
      sendError(res, status, code, message);
      return { status };
    }
  });

  // Debug run: the kernel answers with the execution summary, which is what
  // `data`/`execution` carry. HTTP stays 200 so the UI can show a failed run.
  route('POST', `${PREFIX}/pipelines/:uuid/run`, async (req, res) => {
    const body = objectBody(req);
    const message = typeof body?.message === 'string' ? body.message : '';
    if (!message.trim()) {
      return sendError(res, 400, 'INVALID_MESSAGE', '请提供要发送给处理器的 message 文本');
    }
    const result = await call('POST', `${PIPELINES}/${enc(req.params.uuid)}/run`, {
      body: { message },
      timeoutMs: PIPELINE_RUN_TIMEOUT_MS,
    });
    if (!result.ok) return send(res, result);
    const execution = result.data ?? null;
    sendJson(res, 200, {
      ok: true,
      code: 0,
      msg: 'ok',
      data: execution,
      taskId: execution?.task_id ?? execution?.taskId ?? null,
      execution,
    });
    return { status: 200 };
  });

  route('GET', `${PREFIX}/executions/:uuid`, async (req, res) => {
    const result = await call('GET', `${EXECUTIONS}/pipeline/${enc(req.params.uuid)}`, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result);
  });

  // --------------------------------------------------------------- knowledge
  route('GET', `${PREFIX}/knowledge/bases`, async (req, res) => {
    const result = await call('GET', `${KNOWLEDGE}/bases`, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'bases') });
  });

  route('POST', `${PREFIX}/knowledge/bases`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '创建知识库需要 JSON 请求体（name/engine 配置）');
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'INVALID_BODY', '知识库 name 不能为空');
    }
    const result = await call('POST', `${KNOWLEDGE}/bases`, { body, timeoutMs: LONG_TIMEOUT_MS });
    send(res, result, {
      extra: result.ok ? { uuid: result.data?.uuid ?? null } : undefined,
    });
  });

  route('GET', `${PREFIX}/knowledge/bases/:uuid`, async (req, res) => {
    const result = await call('GET', `${KNOWLEDGE}/bases/${enc(req.params.uuid)}`, {
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: detailData(result, 'base') });
  });

  route('PUT', `${PREFIX}/knowledge/bases/:uuid`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '更新知识库需要 JSON 请求体');
    const result = await call('PUT', `${KNOWLEDGE}/bases/${enc(req.params.uuid)}`, {
      body,
      timeoutMs: LONG_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { updated: true } });
  });

  route('DELETE', `${PREFIX}/knowledge/bases/:uuid`, async (req, res) => {
    const result = await call('DELETE', `${KNOWLEDGE}/bases/${enc(req.params.uuid)}`, {
      timeoutMs: LONG_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { deleted: true } });
  });

  route('GET', `${PREFIX}/knowledge/bases/:uuid/files`, async (req, res) => {
    const result = await call('GET', `${KNOWLEDGE}/bases/${enc(req.params.uuid)}/files`, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    const files = listData(result, 'files');
    const names = typeof store?.getKbFileNames === 'function'
      ? store.getKbFileNames(req.params.uuid)
      : {};
    const decorated = Array.isArray(files)
      ? files.map((file) => {
          if (!file || typeof file !== 'object' || file.display_name) return file;
          const display = names?.[file.file_name];
          return display ? { ...file, display_name: display } : file;
        })
      : files;
    send(res, result, { data: decorated });
  });

  route('GET', `${PREFIX}/knowledge/bases/:uuid/files/:fileUuid/chunks`, async (req, res) => {
    const result = await call(
      'GET',
      `${KNOWLEDGE}/bases/${enc(req.params.uuid)}/files/${enc(req.params.fileUuid)}/chunks`,
      { query: forwardQuery(req.query), timeoutMs: MUTATION_TIMEOUT_MS },
    );
    send(res, result);
  });

  // Two-step upstream flow (kit kb.py): upload the bytes to /api/v1/files/
  // documents (multipart field `file`) -> {file_id}, then ingest the file_id
  // against the base. A bare `{file_id}` request skips step one.
  route(
    'POST',
    `${PREFIX}/knowledge/bases/:uuid/files`,
    async (req, res) => {
      const kbUuid = req.params.uuid;
      let upload;
      try {
        upload = await readUpload(req);
      } catch (error) {
        return sendError(
          res,
          Number.isInteger(error?.status) ? error.status : 400,
          error?.code ?? 'INVALID_UPLOAD',
          error?.message ?? '无法读取上传内容',
        );
      }
      if (!upload) {
        return sendError(
          res,
          400,
          'INVALID_UPLOAD',
          '请用 JSON {fileName, base64} 或 multipart（字段 file/files）上传文件',
        );
      }

      const parserPluginId = req.query?.parser_plugin_id
        ?? req.query?.parserPluginId
        ?? upload.fields?.parser_plugin_id
        ?? null;

      let fileId = upload.existingFileId ?? null;
      let uploadRecord = null;

      if (!fileId) {
        const fileName = safeFileName(upload.fileName, 'document.bin');
        const formData = toFormData(upload.bytes, fileName, upload.mimeType);
        const uploaded = await skybot.upload(DOCUMENTS, formData, { timeoutMs: LONG_TIMEOUT_MS });
        if (!uploaded.ok) return send(res, uploaded);
        uploadRecord = uploaded.data ?? null;
        fileId = uploadRecord?.file_id ?? null;
        if (!fileId) {
          return sendError(res, 502, 'UPSTREAM_BAD_PAYLOAD', 'kit 上传接口未返回 file_id');
        }
        upload.fileName = fileName;
      }

      const artifactId = typeof uploadRecord?.artifact_id === 'string' ? uploadRecord.artifact_id : '';
      let stored;
      if (artifactId) {
        // Prefer the artifact flow: the KB file keeps its original display
        // name (artifact.name) instead of the opaque legacy storage path, so
        // ingestion can prefix chunks with the human-readable document name.
        const artifactBody = { artifact_id: artifactId };
        if (parserPluginId) artifactBody.parser_plugin_id = String(parserPluginId);
        stored = await call('POST', `${KNOWLEDGE}/bases/${enc(kbUuid)}/files/artifact`, {
          body: artifactBody,
          timeoutMs: LONG_TIMEOUT_MS,
        });
      } else {
        const storeBody = { file_id: fileId };
        if (parserPluginId) storeBody.parser_plugin_id = String(parserPluginId);
        stored = await call('POST', `${KNOWLEDGE}/bases/${enc(kbUuid)}/files`, {
          body: storeBody,
          timeoutMs: LONG_TIMEOUT_MS,
        });
      }

      if (!stored.ok) {
        const { status, body } = render(stored);
        // Keep the upload key so the client can retry ingestion without
        // re-uploading the bytes.
        body.data = { file_id: fileId, upload: uploadRecord };
        return sendJson(res, status, body);
      }

      const displayName = upload.fileName ? String(upload.fileName) : '';
      if (displayName && typeof store?.rememberKbFileName === 'function') {
        try {
          store.rememberKbFileName(kbUuid, fileId, displayName);
        } catch (error) {
          log?.warn?.(`remember kb file name failed: ${error?.message ?? error}`);
        }
      }

      const data = {
        file_id: fileId,
        artifact_id: artifactId || null,
        task_id: stored.data?.task_id ?? null,
        file_name: upload.fileName ?? null,
        display_name: displayName || null,
        upload: uploadRecord,
        ingestion: stored.data ?? null,
      };
      sendJson(res, 200, { ok: true, code: 0, msg: 'ok', data });
      return { status: 200 };
    },
    { maxBodyBytes: UPLOAD_JSON_LIMIT },
  );

  route('DELETE', `${PREFIX}/knowledge/bases/:uuid/files/:fileUuid`, async (req, res) => {
    const result = await call(
      'DELETE',
      `${KNOWLEDGE}/bases/${enc(req.params.uuid)}/files/${enc(req.params.fileUuid)}`,
      { timeoutMs: LONG_TIMEOUT_MS },
    );
    send(res, result, { data: result.data ?? { deleted: true } });
  });

  route('POST', `${PREFIX}/knowledge/bases/:uuid/retrieve`, async (req, res) => {
    const body = objectBody(req);
    const parsed = retrievalBody(body);
    if (parsed.error) return sendError(res, 400, 'INVALID_BODY', parsed.error);
    if (!parsed.query) return sendError(res, 400, 'INVALID_QUERY', '检索需要非空的 query 文本');
    const result = await call('POST', `${KNOWLEDGE}/bases/${enc(req.params.uuid)}/retrieve`, {
      body: { query: parsed.query, retrieval_settings: parsed.settings },
      timeoutMs: PIPELINE_RUN_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'results') });
  });

  // Knowledge bases bind to robots (SkyBot pipelines), not to channels. One
  // KB may be listed by several robots; the source of truth is the robot's
  // LocalAgent runner config (`knowledge-bases`).
  const sendKnowledgeBindingError = (res, error, fallbackMessage) => {
    const status = error instanceof KnowledgeBindingError ? error.status : 502;
    const code = error instanceof KnowledgeBindingError ? error.code : 'KB_BINDING_FAILED';
    const message = error?.message ?? fallbackMessage;
    log?.warn?.(`knowledge binding ${status} ${code}: ${message}`);
    sendError(res, status, code, message);
    return { status };
  };

  route('GET', `${PREFIX}/knowledge/bases/:uuid/agents`, async (req, res) => {
    try {
      const data = await listKnowledgeBaseAgents({
        skybot,
        kbId: req.params.uuid,
      });
      sendJson(res, 200, { ok: true, code: 0, msg: 'ok', data });
      return { status: 200 };
    } catch (error) {
      return sendKnowledgeBindingError(res, error, '读取知识库绑定失败');
    }
  });

  route('PUT', `${PREFIX}/knowledge/bases/:uuid/agents`, async (req, res) => {
    const body = objectBody(req);
    if (!body || !Array.isArray(body.agent_uuids)) {
      return sendError(res, 400, 'INVALID_AGENT_LIST', '需要 JSON 请求体 {agent_uuids: [...]}');
    }
    try {
      const data = await setKnowledgeBaseAgents({
        skybot,
        kbId: req.params.uuid,
        agentUuids: body.agent_uuids,
      });
      sendJson(res, 200, { ok: true, code: 0, msg: 'ok', data });
      return { status: 200 };
    } catch (error) {
      return sendKnowledgeBindingError(res, error, '保存知识库绑定失败');
    }
  });

  route('GET', `${PREFIX}/knowledge/engines`, async (req, res) => {
    const result = await call('GET', `${KNOWLEDGE}/engines`, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'engines') });
  });

  route('GET', `${PREFIX}/knowledge/parsers`, async (req, res) => {
    const result = await call('GET', `${KNOWLEDGE}/parsers`, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'parsers') });
  });

  // --------------------------------------------------------------- schedules
  route('GET', `${PREFIX}/schedules`, async (req, res) => {
    const result = await call('GET', SCHEDULES, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'schedules') });
  });

  // Static route must win over `/schedules/:uuid` (router ranks static segments
  // higher regardless of registration order).
  route('POST', `${PREFIX}/schedules/preview`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '预览需要 JSON 请求体（schedule_type/cron_expression）');
    const result = await call('POST', `${SCHEDULES}/preview`, {
      body,
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result);
  });

  route('POST', `${PREFIX}/schedules`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '创建定时任务需要 JSON 请求体（name/schedule_type/action_spec）');
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'INVALID_BODY', '定时任务 name 不能为空');
    }
    const result = await call('POST', SCHEDULES, { body, timeoutMs: MUTATION_TIMEOUT_MS });
    send(res, result, {
      extra: result.ok ? { uuid: result.data?.uuid ?? null } : undefined,
    });
  });

  route('GET', `${PREFIX}/schedules/:uuid`, async (req, res) => {
    const result = await call('GET', `${SCHEDULES}/${enc(req.params.uuid)}`, {
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: detailData(result, 'schedule') });
  });

  route('PUT', `${PREFIX}/schedules/:uuid`, async (req, res) => {
    const body = objectBody(req);
    if (!body) return sendError(res, 400, 'INVALID_BODY', '更新定时任务需要 JSON 请求体');
    const { action, patch } = splitScheduleUpdate(body);
    const scheduleUuid = enc(req.params.uuid);

    if (action) {
      const postBody = patch.run_at !== undefined ? { run_at: patch.run_at } : undefined;
      const result = await call('POST', `${SCHEDULES}/${scheduleUuid}/${action}`, {
        body: postBody,
        timeoutMs: MUTATION_TIMEOUT_MS,
      });
      return send(res, result, { extra: { action } });
    }

    const result = await call('PUT', `${SCHEDULES}/${scheduleUuid}`, {
      body: patch,
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { updated: true } });
  });

  route('DELETE', `${PREFIX}/schedules/:uuid`, async (req, res) => {
    const result = await call('DELETE', `${SCHEDULES}/${enc(req.params.uuid)}`, {
      timeoutMs: MUTATION_TIMEOUT_MS,
    });
    send(res, result, { data: result.data ?? { deleted: true } });
  });

  route('POST', `${PREFIX}/schedules/:uuid/trigger`, async (req, res) => {
    const result = await call('POST', `${SCHEDULES}/${enc(req.params.uuid)}/trigger`, {
      timeoutMs: LONG_TIMEOUT_MS,
    });
    send(res, result);
  });

  route('GET', `${PREFIX}/schedules/:uuid/runs`, async (req, res) => {
    const result = await call('GET', `${SCHEDULES}/${enc(req.params.uuid)}/runs`, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'runs') });
  });

  // -------------------------------------------------------------- extensions
  route('GET', `${PREFIX}/extensions`, async (req, res) => {
    const result = await call('GET', EXTENSIONS, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'extensions') });
  });

  route('GET', `${PREFIX}/plugins`, async (req, res) => {
    const result = await call('GET', PLUGINS, {
      query: forwardQuery(req.query),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    send(res, result, { data: listData(result, 'plugins') });
  });

  route(
    'POST',
    `${PREFIX}/plugins/install`,
    async (req, res) => {
      let upload;
      try {
        upload = await readUpload(req);
      } catch (error) {
        return sendError(
          res,
          Number.isInteger(error?.status) ? error.status : 400,
          error?.code ?? 'INVALID_UPLOAD',
          error?.message ?? '无法读取上传内容',
        );
      }
      if (!upload?.bytes) {
        return sendError(
          res,
          400,
          'INVALID_UPLOAD',
          '请用 JSON {fileName, base64} 或 multipart（字段 file/files）上传 .lbpkg 包',
        );
      }

      const fileName = safeFileName(upload.fileName, 'plugin.lbpkg');
      const formData = toFormData(upload.bytes, fileName, upload.mimeType ?? 'application/zip', {
        allow_incompatible: isTruthy(req.query?.allow_incompatible ?? upload.fields?.allow_incompatible) ? 'true' : 'false',
        administrator_force: isTruthy(req.query?.administrator_force ?? upload.fields?.administrator_force) ? 'true' : 'false',
      });
      const result = await skybot.upload(`${PLUGINS}/install/local`, formData, {
        timeoutMs: LONG_TIMEOUT_MS,
      });
      send(res, result, {
        extra: result.ok ? { taskId: result.data?.task_id ?? null, fileName } : undefined,
      });
    },
    { maxBodyBytes: UPLOAD_JSON_LIMIT },
  );

  route('GET', `${PREFIX}/plugins/:author/:name/permissions`, async (req, res) => {
    const result = await call(
      'GET',
      `${PLUGINS}/${enc(req.params.author)}/${enc(req.params.name)}/permissions`,
      { timeoutMs: MUTATION_TIMEOUT_MS },
    );
    send(res, result);
  });

  // Confirm declared permissions (the only upstream path that sets
  // enabled=true). An empty body means "grant everything declared".
  route('PUT', `${PREFIX}/plugins/:author/:name/permissions`, async (req, res) => {
    const author = enc(req.params.author);
    const pluginName = enc(req.params.name);
    const body = objectBody(req) ?? {};
    const hasGrants = Array.isArray(body.capabilities) || Array.isArray(body.workspace_operations);

    let payload;
    if (hasGrants) {
      payload = {
        capabilities: body.capabilities ?? [],
        workspace_operations: body.workspace_operations ?? [],
        confirm: body.confirm !== false,
      };
    } else {
      const current = await call('GET', `${PLUGINS}/${author}/${pluginName}/permissions`, {
        timeoutMs: MUTATION_TIMEOUT_MS,
      });
      if (!current.ok) return send(res, current);
      const declared = Array.isArray(current.data?.permissions) ? current.data.permissions : [];
      const compatibility = Boolean(current.data?.compatibility_mode);
      const capabilities = declared
        .filter((item) => (item?.category ?? 'capabilities') === 'capabilities')
        .map((item) => item?.id)
        .filter(Boolean);
      const workspaceOperations = compatibility
        ? []
        : declared
          .filter((item) => item?.category === 'workspace_operations')
          .map((item) => item?.id)
          .filter(Boolean);
      payload = { capabilities, workspace_operations: workspaceOperations, confirm: true };
    }

    const result = await call('PUT', `${PLUGINS}/${author}/${pluginName}/permissions`, {
      body: payload,
      timeoutMs: LONG_TIMEOUT_MS,
    });
    send(res, result);
  });

  route('DELETE', `${PREFIX}/plugins/:author/:name`, async (req, res) => {
    const deleteData = req.query?.delete_data === undefined
      ? true
      : isTruthy(req.query.delete_data);
    const result = await call(
      'DELETE',
      `${PLUGINS}/${enc(req.params.author)}/${enc(req.params.name)}`,
      { query: { delete_data: deleteData ? 'true' : 'false' }, timeoutMs: LONG_TIMEOUT_MS },
    );
    send(res, result, { extra: result.ok ? { taskId: result.data?.task_id ?? null } : undefined });
  });
}
