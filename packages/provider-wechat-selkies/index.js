// wechat_selkies provider 装配：把运行环境（Docker 容器）、只读导出 API、Pelorus 桌面 API
// 组合成 AllBot 的账号 / 入站 / 出站契约。
//
// 设计边界（docs/plans/2026-12-10-wechat-selkies-channel.md）：
// - 运行环境是外部 Docker 容器；provider 只通过注入的 runner / HTTP 客户端访问，不打包镜像。
// - 容器生命周期只走 accounts.launch 与 login.start 的快速启动；inbound.start 不启动容器。
// - 第一版只声明文本收发；出站结构化引用降级为文本引用块，入站引用、媒体、mention 一律显式拒绝。
// - 密码只用于 HTTP Basic 与写回账号配置，绝不进入 describe / status。
//
// 所有外部能力都可通过 deps 注入，测试不碰真实 Docker / 网络。
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { mediaBytes } from '../shared/outbound-media.js';
import {
  DEFAULT_CONTAINER,
  DEFAULT_PORTS,
  DEFAULT_USERNAME,
  normalizeRuntimeSpec,
} from './src/runtime-spec.js';
import { createDockerRunner, createRuntimeManager } from './src/runtime.js';
import { createExportClient } from './src/export-client.js';
import { createPelorusClient } from './src/pelorus.js';
import { createInboundPoller } from './src/inbound.js';
import { isDisplayableImage, isImageText, saveInboundImage } from './src/inbound-media.js';
import {
  createOutboundNotes,
  createUiInboundPoller,
  parseChatHeader,
  parseConversationItems,
  parseGroupMembers,
} from './src/ui-inbound.js';
import {
  buildChatMap,
  clickConversationItem,
  planOutbound,
  resolveTarget,
  sendText as sendTextViaUi,
} from './src/outbound.js';
import { captureWindow } from './src/screenshot.js';

const HELP_URL = 'https://github.com/nickrunning/wechat-selkies';
const SETUP_HINT = '在项目目录运行 npm run wechat-selkies-setup';
const ALLBOT_CONFIG_PATH = Object.freeze(['wechatSelkies', 'accounts']);
// prepare 写入 wechatSelkies.runtime 后，账号无需在 AllBot 里手动绑定即可使用。
const AUTO_ACCOUNT_ID = 'wechat-selkies-main';
const DEFAULT_POLL_INTERVAL_MS = 5000;
const STATUS_CLIENT_TIMEOUT_MS = 1500; // status 必须在框架 6 秒内快速失败
const POLL_CLIENT_TIMEOUT_MS = 3000; // login.poll 框架上限 10 秒
const LOGIN_CLIENT_TIMEOUT_MS = 3000; // login.start 内的窗口/导出查询上限
// 纯 UI 入站默认值：没有数据库密钥时轮询主窗口大纲；间隔比导出模式略短，UI 请求更轻。
const DEFAULT_UI_POLL_MS = 3000;
const DEFAULT_UI_MAX_CHATS = 10;
// docker 子进程默认 5 秒封顶；status/login.poll 用更小的预算，避免单条命令拖垮整个探测。
// Windows 冷启动时 docker 命令偶尔超过 1.5 秒，3 秒可避免把运行中的容器误报成未启动。
const STATUS_DOCKER_TIMEOUT_MS = 3000;
const POLL_DOCKER_TIMEOUT_MS = 2000;
// 二维码截图缓存：页面按 pollMs 轮询，但 ffmpeg 最多每 qrRefreshMs 执行一次。
// 登录小窗画面基本不变，4 秒刷新足以跟上二维码轮换，又能显著降低截图延迟。
const DEFAULT_QR_REFRESH_MS = 4000;
const LOGIN_POLL_MS = 2500;
const LOGIN_MARKERS = Object.freeze(['进入微信', '登录', '网络代理设置']);
const LOGIN_TITLE_PATTERN = /登录|login|进入微信|网络代理设置/i;
// 登录窗口是小窗（约 280px 宽）；主窗口明显更宽，用宽度辅助区分同名的「微信」标题。
const LOGIN_MAX_WIDTH = 500;
const LOGIN_DISPLAY = ':20';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 只有 prepare 已把密码写入 runtime 时才自动合成账号：
// 缺密码时 runtime 规范会临时生成一个与容器不一致的密码，自动绑定必然连不上。
function hasRuntimePassword(runtime) {
  return isObject(runtime) && typeof runtime.password === 'string' && runtime.password.length > 0;
}

function errorString(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return String(error.message ?? error);
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

// 导出 API 的布尔字段可能是 true / 1 / '1' / 'true'，统一收敛后再判断。
function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function windowsOf(listed) {
  if (Array.isArray(listed)) return listed;
  return Array.isArray(listed?.windows) ? listed.windows : [];
}

function titleOf(window) {
  return String(window?.title ?? window?.name ?? '');
}

// Pelorus 返回的窗口矩形是 [x, y, w, h]；缺失或非法时返回 null。
function windowRect(window) {
  const raw = window?.rect ?? window?.bounds ?? window?.geometry;
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const rect = raw.slice(0, 4).map((value) => Number(value));
  return rect.every(Number.isFinite) ? rect : null;
}

function isSmallWindow(window) {
  const rect = windowRect(window);
  if (!rect) return false;
  const width = rect[2];
  return Number.isFinite(width) && width > 0 && width <= LOGIN_MAX_WIDTH;
}

// 登录窗口：标题含登录标记，或标题是微信/WeChat 且窗口很小。
function isLoginWindow(window) {
  const title = titleOf(window);
  if (LOGIN_TITLE_PATTERN.test(title)) return true;
  return /微信|wechat/i.test(title) && isSmallWindow(window);
}

// 主窗口：标题是微信/WeChat，且不是登录标题、也不是登录小窗。
function isMainWindow(window) {
  const title = titleOf(window);
  if (!/微信|wechat/i.test(title)) return false;
  if (LOGIN_TITLE_PATTERN.test(title)) return false;
  return !isSmallWindow(window);
}

// 运行配置里显式给了 containerName / container 就原样使用；
// 否则按账号追加后缀，避免多账号共用一个容器名。
function hasExplicitContainerName(raw) {
  return (typeof raw?.containerName === 'string' && raw.containerName.trim() !== '')
    || (typeof raw?.container === 'string' && raw.container.trim() !== '');
}

function pickRuntimeSpec(spec) {
  return {
    image: spec.image,
    dataDir: spec.dataDir,
    containerName: spec.containerName,
    httpPort: spec.httpPort,
    httpsPort: spec.httpsPort,
    exportPort: spec.exportPort,
    enableExport: spec.enableExport,
    username: spec.username,
    password: spec.password,
    shmSize: spec.shmSize,
    restartPolicy: spec.restartPolicy,
  };
}

function httpBase(explicit, port) {
  const value = typeof explicit === 'string' ? explicit.trim() : '';
  return value !== '' ? value.replace(/\/+$/, '') : `http://127.0.0.1:${port}`;
}

export function createWechatSelkiesProviders(config = {}, deps = {}) {
  const section = isObject(config) ? config : {};
  const configuredAccounts = (Array.isArray(section.accounts) ? section.accounts : [])
    .filter((account) => account && typeof account.id === 'string' && account.id.trim() !== '');
  const runtimeDefault = isObject(section.runtime) ? section.runtime : null;
  const accounts = [...configuredAccounts];

  // 正常路径：prepare 写入 wechatSelkies.runtime 后，只要容器在运行且已登录，
  // 就直接以已经绑定的账号出现并自动轮询；不再要求在 AllBot 里点登录/扫码。
  // 登录/二维码流程保留为容器未登录或换号后的恢复手段。
  if (accounts.length === 0 && section.autoBind !== false && hasRuntimePassword(runtimeDefault)) {
    accounts.push({
      id: AUTO_ACCOUNT_ID,
      runtime: runtimeDefault,
      baseUrl: `http://127.0.0.1:${runtimeDefault.httpPort ?? DEFAULT_PORTS.http}`,
      exportUrl: `http://127.0.0.1:${runtimeDefault.exportPort ?? DEFAULT_PORTS.export}`,
      username: runtimeDefault.username ?? DEFAULT_USERNAME,
      password: runtimeDefault.password,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      includeSelf: false,
      initialLookbackMs: 0,
      chatNameOverrides: {},
    });
  }

  const runner = deps.runner ?? createDockerRunner();
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  // 测试注入 fetchImpl 时默认不抢跑 health，保留原有 runtime manager 断言；
  // 生产环境用真实 fetch 走快速 health 路径。需要时可用 deps.quickHealth 覆盖。
  const healthProbe = deps.quickHealth
    ?? (deps.fetchImpl ? async () => ({ ok: false }) : null);
  const logger = deps.logger ?? { warn() {}, error() {} };
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const randomBytes = deps.randomBytes ?? nodeRandomBytes;

  const factoryRuntimeManager = deps.createRuntimeManager ?? createRuntimeManager;
  const factoryExportClient = deps.createExportClient ?? createExportClient;
  const factoryPelorusClient = deps.createPelorusClient ?? createPelorusClient;

  const loginFlows = new Map();
  const sendQueues = new Map(); // accountId -> Promise（出站串行链）
  const chatCaches = new Map(); // accountId -> Map(chatId -> displayName)
  // 每个账号已消费的微信 ImageTemp 解密图片路径，避免同一张图绑定到下一条图片消息。
  const consumedImageTemps = new Map(); // accountId -> Set(path)
  let loginCounter = 0;

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function normalizeRuntime(raw, accountId) {
    const withName = hasExplicitContainerName(raw)
      ? raw
      : { ...raw, containerName: `${DEFAULT_CONTAINER}-${accountId}` };
    return normalizeRuntimeSpec({ ...withName, accountId }, { randomBytes });
  }

  // 把账号（或登录流程）解析成一份连接信息：运行 spec + 两个 HTTP 端点 + 凭据。
  function connectionFromRaw(raw, accountId, account = null) {
    const spec = normalizeRuntime(raw, accountId);
    return {
      spec,
      baseUrl: httpBase(account?.baseUrl, spec.httpPort ?? DEFAULT_PORTS.http),
      exportUrl: httpBase(account?.exportUrl, spec.exportPort ?? DEFAULT_PORTS.export),
      username: account?.username ?? spec.username ?? DEFAULT_USERNAME,
      password: account?.password ?? spec.password ?? '',
    };
  }

  function connectionForAccount(account, accountId) {
    const raw = isObject(account?.runtime) ? account.runtime : runtimeDefault;
    if (!raw) return null;
    return connectionFromRaw(raw, accountId, account);
  }

  function runtimeManagerFor(connection, dockerTimeoutMs) {
    return factoryRuntimeManager({
      spec: connection.spec,
      runner,
      fetchImpl,
      logger,
      now,
      sleep,
      ...(dockerTimeoutMs ? { dockerTimeoutMs } : {}),
    });
  }

  function exportClientFor(connection, timeoutMs) {
    return factoryExportClient({
      baseUrl: connection.exportUrl,
      username: connection.username,
      password: connection.password,
      fetchImpl,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  function pelorusClientFor(connection, timeoutMs) {
    return factoryPelorusClient({
      baseUrl: connection.baseUrl,
      username: connection.username,
      password: connection.password,
      fetchImpl,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  // 图片发送：把图片复制进容器，用 xclip 写入 X11 剪贴板；出站流程再按 Ctrl+V 粘贴。
  async function prepareImageClipboard(connection, part) {
    const media = part?.media;
    if (!media) return { ok: false, code: 'MEDIA_UNRESOLVED', error: '图片段缺少 media' };
    const resolved = await mediaBytes(media, { fetchImpl });
    if (!resolved.ok) return resolved;
    const mime = String(resolved.mime ?? 'image/png');
    if (!mime.startsWith('image/')) {
      return { ok: false, code: 'UNSUPPORTED_SEGMENT', error: `不支持发送 ${mime}` };
    }
    const container = connection?.spec?.containerName;
    if (!container) {
      return { ok: false, code: 'NO_RUNTIME', error: '缺少容器名，无法发送图片' };
    }
    const ext = mime === 'image/jpeg'
      ? 'jpg'
      : (mime.split('/')[1] ?? 'png').replace(/[^a-z0-9]/gi, '');
    const name = `allbot-${Date.now()}-${nodeRandomBytes(4).toString('hex')}.${ext}`;
    const hostPath = join(tmpdir(), name);
    const containerDir = '/config/.allbot-media';
    const containerPath = `${containerDir}/${name}`;
    try {
      writeFileSync(hostPath, resolved.bytes);
      let result = await runner.run(['exec', container, 'sh', '-c', `mkdir -p ${containerDir}`]);
      if (result.code !== 0) {
        return { ok: false, code: 'MEDIA_UPLOAD_FAILED', error: result.stderr || '创建媒体目录失败' };
      }
      result = await runner.run(['cp', hostPath, `${container}:${containerPath}`]);
      if (result.code !== 0) {
        return { ok: false, code: 'MEDIA_UPLOAD_FAILED', error: result.stderr || '复制图片到容器失败' };
      }
      result = await runner.run(['exec', container, 'sh', '-c',
        `chmod 644 ${containerPath} && DISPLAY=:20 xclip -selection clipboard -t ${mime} -i ${containerPath}`]);
      if (result.code !== 0) {
        return { ok: false, code: 'MEDIA_CLIPBOARD_FAILED', error: result.stderr || '写入图片剪贴板失败' };
      }
      return { ok: true, containerPath };
    } catch (error) {
      return { ok: false, code: 'MEDIA_CLIPBOARD_FAILED', error: error?.message ?? '图片准备失败' };
    } finally {
      try {
        unlinkSync(hostPath);
      } catch {
        // 临时文件清理失败不影响发送。
      }
    }
  }

  function exportUnavailableDetail(connection) {
    return connection.spec?.enableExport === false
      ? '导出 API 未启用，无法收消息'
      : '导出 API 不可用';
  }

  // 入站模式：账号显式配置优先；未显式配置时，导出 API 被禁用就只能走纯 UI 轮询。
  // export = 现有只读导出 API（需要数据库密钥）；ui = 轮询 Pelorus 大纲，不需要密钥。
  function inboundModeFor(account, connection) {
    if (account?.inboundMode === 'ui' || account?.inboundMode === 'export') {
      return account.inboundMode;
    }
    return connection?.spec?.enableExport === false ? 'ui' : 'export';
  }

  // 出站目标：UI 入站模式直接按显示名发送；显式 targetMode:'ui' 可单独打开。
  function usesUiTarget(account, connection) {
    return account?.targetMode === 'ui' || inboundModeFor(account, connection) === 'ui';
  }

  function groupNamesOf(account) {
    return Array.isArray(account?.groupNames)
      ? account.groupNames.filter((name) => typeof name === 'string' && name.trim() !== '')
      : [];
  }

  // 每个账号一份「最近出站文字」：出站写入，UI 入站读到相同正文时跳过，避免把自己的回显当新消息。
  const outboundNoteMaps = new Map(); // accountId -> createOutboundNotes 返回值

  function outboundNotesFor(accountId) {
    let notes = outboundNoteMaps.get(accountId);
    if (!notes) {
      notes = createOutboundNotes({ now });
      outboundNoteMaps.set(accountId, notes);
    }
    return notes;
  }

  // UI 入站读到的「显示名 -> 是否群聊」缓存：同名会话靠它决定出站点哪一个。
  const uiChatKinds = new Map(); // accountId -> Map<name, boolean>

  function uiChatKindsFor(accountId) {
    let kinds = uiChatKinds.get(accountId);
    if (!kinds) {
      kinds = new Map();
      uiChatKinds.set(accountId, kinds);
    }
    return kinds;
  }

  // 入站轮询与出站发送都操作同一个微信窗口：必须串行，否则轮询会在发送中途切走会话。
  const uiLocks = new Map(); // accountId -> { acquire, release }
  // pollOnce 的只读请求也会和发送交错；出站期间直接暂停轮询。
  const uiBusy = new Set(); // accountId

  function uiLockFor(accountId) {
    let lock = uiLocks.get(accountId);
    if (!lock) {
      let held = false;
      const waiters = [];
      lock = {
        async acquire() {
          if (!held) {
            held = true;
            return;
          }
          await new Promise((resolve) => waiters.push(resolve));
        },
        release() {
          const next = waiters.shift();
          if (next) next();
          else held = false;
        },
      };
      uiLocks.set(accountId, lock);
    }
    return lock;
  }

  // 桌面 HTTP 健康检查比 Docker CLI 快得多；只要端口响应，容器就是运行的。
  // 避免 Windows 上 docker inspect 冷启动把在线账号误判为“容器未启动”。
  async function quickHealth(connection, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
    try {
      const response = await fetchImpl(`${connection.baseUrl}/api/health`, {
        signal: controller.signal,
      });
      return { ok: Boolean(response?.ok) };
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }

  // 桌面 /api/health 是否已健康；健康时无需再走 Docker。
  // 测试注入 fetchImpl 且未覆盖 quickHealth 时 healthProbe 固定返回 false，保留原 runtime 断言。
  async function desktopHealthy(connection, timeoutMs) {
    return healthProbe ? await healthProbe(connection) : await quickHealth(connection, timeoutMs);
  }

  // 检查容器/桌面健康 + 导出状态 + 微信窗口；status 与 login.poll 共用。
  // 只关心容器与健康，不需要镜像是否存在，跳过 inspectImage 以加快冷启动。
  async function probeConnection(connection, clientTimeoutMs, dockerTimeoutMs) {
    const health = await desktopHealthy(connection);
    const runtimeStatus = health.ok
      ? {
        docker: { ok: true, daemonRunning: true },
        container: { exists: true, running: true },
        health: { ok: true },
        ready: true,
      }
      : await runtimeManagerFor(connection, dockerTimeoutMs).status({ skipImage: true });
    const docker = runtimeStatus?.docker;
    if (!docker?.ok) {
      return {
        kind: docker?.code === 'DOCKER_TIMEOUT' ? 'docker_timeout' : 'docker_missing',
        runtimeStatus,
      };
    }
    if (!docker.daemonRunning) {
      return {
        kind: docker?.code === 'DOCKER_TIMEOUT' ? 'docker_timeout' : 'daemon_down',
        runtimeStatus,
      };
    }
    if (!runtimeStatus?.container?.running) return { kind: 'container_stopped', runtimeStatus };
    if (!runtimeStatus?.health?.ok) return { kind: 'unhealthy', runtimeStatus };

    const pelorus = pelorusClientFor(connection, clientTimeoutMs);
    let windows = [];
    let pelorusError = null;
    try {
      windows = windowsOf(await pelorus.listWindows());
    } catch (error) {
      pelorusError = error;
    }

    let exportState = null;
    let exportError = null;
    if (connection.spec?.enableExport !== false) {
      try {
        exportState = await exportClientFor(connection, clientTimeoutMs).status();
      } catch (error) {
        exportError = error;
      }
    }
    return { kind: 'running', runtimeStatus, pelorus, windows, pelorusError, exportState, exportError };
  }

  // 登录窗口的控件树里会带这些标记；没有主窗口时用它兜底判断「还没登录」。
  async function anyTreeLoginMarkers(pelorus, windows) {
    for (const window of Array.isArray(windows) ? windows : []) {
      const id = window?.id ?? window?.windowId ?? window?.window;
      if (id === undefined || id === null) continue;
      try {
        const tree = await pelorus.readTree(id);
        if (!tree) continue;
        const text = JSON.stringify(tree);
        if (LOGIN_MARKERS.some((marker) => text.includes(marker))) return true;
      } catch {
        // 读树失败不影响其它判断
      }
    }
    return false;
  }

  async function status(accountId) {
    try {
      const account = resolveAccount(accountId);
      const connection = connectionForAccount(account, accountId);
      if (!connection) {
        return { state: 'offline', detail: '未配置运行环境，请先运行 npm run wechat-selkies-setup' };
      }

      const probe = await probeConnection(connection, STATUS_CLIENT_TIMEOUT_MS, STATUS_DOCKER_TIMEOUT_MS);
      if (probe.kind === 'docker_timeout') return { state: 'offline', detail: 'Docker 响应超时' };
      if (probe.kind === 'docker_missing') return { state: 'offline', detail: '未找到 docker 命令' };
      if (probe.kind === 'daemon_down') return { state: 'offline', detail: 'Docker daemon 未运行' };
      if (probe.kind === 'container_stopped') return { state: 'offline', detail: '容器未启动' };
      if (probe.kind === 'unhealthy') return { state: 'offline', detail: '桌面服务未就绪' };

      // 主窗口在就代表微信已登录；密钥未就绪只是消息尚未同步，不应判成 expired。
      const mainWindow = probe.windows.find(isMainWindow);
      if (mainWindow) return { state: 'online' };

      // 没有列出主窗口，但导出服务明确报告微信在运行且有密钥，也视为已登录。
      if (
        !probe.exportError
        && probe.exportState
        && truthy(probe.exportState?.wechat_running)
        && truthy(probe.exportState?.key_state?.keys_ready)
      ) {
        return { state: 'online' };
      }

      if (probe.windows.some(isLoginWindow)) {
        return { state: 'expired', detail: '微信未登录，请扫码' };
      }

      if (await anyTreeLoginMarkers(probe.pelorus, probe.windows)) {
        return { state: 'expired', detail: '微信未登录，请扫码' };
      }
      if (probe.exportError || !probe.exportState) {
        return { state: 'offline', detail: exportUnavailableDetail(connection) };
      }
      return { state: 'unknown', detail: '无法确认微信登录状态' };
    } catch (error) {
      // status 永远不抛：页面需要稳定的 state，而不是 500。
      return { state: 'unknown', detail: errorString(error) || '状态检测失败' };
    }
  }

  async function launch(accountId) {
    try {
      const account = resolveAccount(accountId);
      const connection = connectionForAccount(account, accountId);
      if (!connection) {
        return { ok: false, code: 'NO_RUNTIME', error: '未配置运行环境，请先运行 npm run wechat-selkies-setup' };
      }
      const result = await runtimeManagerFor(connection).start();
      if (!result?.ok) {
        return {
          ok: false,
          code: result?.code ?? 'CONTAINER_START_FAILED',
          error: errorString(result?.error) || '容器启动失败',
        };
      }
      return {
        ok: true,
        ...(result.alreadyRunning ? { alreadyRunning: true } : {}),
        message: result.alreadyRunning ? '容器已在运行' : '容器已启动',
      };
    } catch (error) {
      return { ok: false, code: 'CONTAINER_START_FAILED', error: errorString(error) || '容器启动失败' };
    }
  }

  function nextAccountId() {
    // 只统计用户显式配置的账号：自动合成账号不算新账号，恢复登录仍应指向 main。
    if (configuredAccounts.length === 0) return AUTO_ACCOUNT_ID;
    const used = new Set(configuredAccounts.map((account) => account.id));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = `wechat-selkies-${randomBytes(4).toString('hex')}`;
      if (!used.has(id)) return id;
    }
    return `wechat-selkies-${randomBytes(8).toString('hex')}`;
  }

  function nextFlowId() {
    loginCounter += 1;
    return `wechat-selkies-flow-${loginCounter}-${randomBytes(4).toString('hex')}`;
  }

  function externalFlow(flowId, { title, instructions, message } = {}) {
    return {
      flowId,
      kind: 'external',
      state: 'pending',
      title: title ?? '先准备微信运行环境',
      instructions: instructions ?? `${SETUP_HINT}；完成后点「检测」。`,
      helpUrl: HELP_URL,
      ...(message ? { message } : {}),
      pollMs: 3000,
    };
  }

  // 浏览器桌面兜底：二维码抓取失败时仍可打开容器桌面手动扫码。
  function browserFlow(flowId, connection, { title, instructions, message } = {}) {
    return {
      flowId,
      kind: 'browser',
      state: 'pending',
      title: title ?? '扫码登录微信',
      instructions: instructions ?? '点击「打开登录页面」，在容器桌面里用手机微信扫码。',
      url: `https://127.0.0.1:${connection.spec.httpsPort}`,
      ...(message ? { message } : {}),
      pollMs: 3000,
    };
  }

  // 抓到二维码后统一返回，poll 与 start 共用。
  function qrFlow(flowId, { image, message } = {}) {
    return {
      flowId,
      kind: 'qr',
      state: 'pending',
      title: '扫码登录微信',
      instructions: '用手机微信扫描二维码；二维码会自动刷新。',
      ...(image ? { qr: { image } } : {}),
      ...(message ? { message } : {}),
      pollMs: LOGIN_POLL_MS,
    };
  }

  // 容器刚起、微信还没出窗口：显示等待提示，poll 会持续刷新。
  function qrWaitingFlow(flowId, message = '等待微信登录窗口…') {
    return {
      flowId,
      kind: 'qr',
      state: 'pending',
      title: '扫码登录微信',
      instructions: '等待微信登录窗口…',
      message,
      pollMs: LOGIN_POLL_MS,
    };
  }

  async function captureLoginWindow(connection, window) {
    return captureWindow({
      runner,
      containerName: connection.spec.containerName,
      rect: window ? windowRect(window) : null,
      display: LOGIN_DISPLAY,
    });
  }

  // 每个登录流程缓存最近一帧二维码：qrRefreshMs 内直接复用，避免每次 poll 都跑 ffmpeg。
  async function captureQrForFlow(flow, connection, window) {
    const nowMs = now();
    const refreshMs = flow.qrRefreshMs ?? DEFAULT_QR_REFRESH_MS;
    if (
      flow.lastQrImage
      && Number.isFinite(flow.lastQrAt)
      && nowMs - flow.lastQrAt < refreshMs
    ) {
      return { ok: true, dataUrl: flow.lastQrImage, cached: true };
    }
    const capture = await captureLoginWindow(connection, window);
    if (capture.ok) {
      flow.lastQrAt = nowMs;
      flow.lastQrImage = capture.dataUrl;
    }
    return capture;
  }

  // login.poll 的二维码结果：缓存命中时不执行 ffmpeg；失败保持 pending 以便重试。
  async function qrPollResult(flow, connection, window) {
    const capture = await captureQrForFlow(flow, connection, window);
    if (capture.ok) {
      return {
        ...qrFlow(flow.flowId, { image: capture.dataUrl, message: '等待扫码登录…' }),
        state: 'pending',
      };
    }
    return {
      ...qrFlow(flow.flowId, { message: `二维码抓取失败，重试中；也可直接在浏览器桌面扫码（${capture.error}）` }),
      state: 'pending',
      pollMs: 3000,
    };
  }

  // 登录流程：目标账号、运行 spec、端点、凭据与默认写入配置的字段都记在 flow 里。
  async function loginStart({ accountId = null } = {}) {
    const existing = accountId ? resolveAccount(accountId) : null;
    const targetId = existing?.id ?? nextAccountId();
    const raw = isObject(existing?.runtime) ? existing.runtime : runtimeDefault;
    const flowId = nextFlowId();
    const flow = {
      flowId,
      accountId: existing?.id ?? null,
      targetId,
      startedAt: now(),
      pollIntervalMs: positiveNumber(existing?.pollIntervalMs) ?? DEFAULT_POLL_INTERVAL_MS,
      qrRefreshMs: positiveNumber(existing?.qrRefreshMs) ?? DEFAULT_QR_REFRESH_MS,
      includeSelf: existing?.includeSelf === true,
      chatNameOverrides: isObject(existing?.chatNameOverrides) ? existing.chatNameOverrides : {},
      connection: null,
    };
    loginFlows.set(flowId, flow);

    if (!raw) {
      return externalFlow(flowId);
    }

    const connection = connectionFromRaw(raw, targetId, existing);
    flow.connection = connection;

    // 桌面已健康时直接跳过 Docker start / inspect，让二维码弹窗尽快出现。
    // manager.start() 只做 docker start / run，绝不 docker pull；登录流程受 15 秒限制。
    const health = await desktopHealthy(connection, LOGIN_CLIENT_TIMEOUT_MS);
    if (!health.ok) {
      const started = await runtimeManagerFor(connection).start();
      if (!started?.ok) {
        const code = started?.code ?? 'CONTAINER_START_FAILED';
        // Docker 未安装 / daemon 未起 / 镜像缺失属于环境未就绪，引导用户准备环境。
        if (code === 'DOCKER_NOT_FOUND' || code === 'DOCKER_DAEMON_DOWN' || code === 'DOCKER_TIMEOUT' || code === 'IMAGE_MISSING') {
          return externalFlow(flowId, {
            title: code === 'IMAGE_MISSING' ? '微信运行镜像未就绪' : '微信运行环境未就绪',
            instructions: `${SETUP_HINT} 准备运行环境（${code}）；完成后点「检测」。`,
            message: errorString(started?.error) || code,
          });
        }
        // 容器存在但启动失败：直接失败，避免页面一直空转轮询。
        loginFlows.delete(flowId);
        return {
          flowId,
          kind: 'external',
          state: 'failed',
          title: '微信运行环境启动失败',
          instructions: `${SETUP_HINT}；错误（${code}）：${errorString(started?.error) || code}`,
          message: errorString(started?.error) || code,
        };
      }
    }

    // 窗口探测：容器刚起时微信可能还没出窗口，不在这里长时间等待，交给 poll 刷新。
    let windows = [];
    try {
      windows = windowsOf(await pelorusClientFor(connection, LOGIN_CLIENT_TIMEOUT_MS).listWindows());
    } catch (error) {
      return qrWaitingFlow(flowId, `等待微信登录窗口…（桌面暂未就绪：${errorString(error) || '未知错误'}）`);
    }

    // 主窗口优先：只要微信已登录就直接绑定账号，不读导出密钥、不启动抓取。
    const mainWindow = windows.find(isMainWindow);
    if (mainWindow) {
      return {
        flowId,
        kind: 'qr',
        state: 'success',
        title: '微信已登录',
        message: '微信已登录',
        result: { config: { path: [...ALLBOT_CONFIG_PATH], account: accountFromFlow(flow) } },
      };
    }

    // 登录窗口：抓取二维码直接显示在 AllBot 页面。
    const loginWindow = windows.find(isLoginWindow);
    if (loginWindow) {
      const capture = await captureQrForFlow(flow, connection, loginWindow);
      if (capture.ok) return qrFlow(flowId, { image: capture.dataUrl });
      return browserFlow(flowId, connection, {
        title: '扫码登录微信',
        instructions: `二维码抓取失败（${capture.error}），请打开浏览器桌面用手机微信扫码。`,
        message: `二维码抓取失败：${capture.error}`,
      });
    }

    return qrWaitingFlow(flowId);
  }

  function accountFromFlow(flow) {
    const connection = flow.connection;
    return {
      id: flow.accountId ?? flow.targetId,
      runtime: pickRuntimeSpec(connection.spec),
      baseUrl: connection.baseUrl,
      exportUrl: connection.exportUrl,
      username: connection.username,
      password: connection.password,
      pollIntervalMs: flow.pollIntervalMs,
      // 只保留显式覆盖，避免把默认 4000 写进每一份账号配置。
      ...(flow.qrRefreshMs !== DEFAULT_QR_REFRESH_MS ? { qrRefreshMs: flow.qrRefreshMs } : {}),
      includeSelf: flow.includeSelf,
      chatNameOverrides: flow.chatNameOverrides,
    };
  }

  async function loginPoll(flowId) {
    const flow = loginFlows.get(flowId);
    if (!flow) return { state: 'failed', message: '登录流程不存在或已过期' };
    if (!flow.connection) {
      return {
        state: 'pending',
        kind: 'external',
        message: `${SETUP_HINT}，完成后重新开始登录`,
        pollMs: 3000,
      };
    }

    const connection = flow.connection;

    // 先看窗口：登录窗口还在时只需刷新二维码，不跑 Docker status / 导出 API 探测。
    // 这能让每 2.5 秒一次的轮询保持轻量；只有没有登录窗口、或主窗口已出现时才做完整探测。
    let windows = null;
    try {
      windows = windowsOf(await pelorusClientFor(connection, POLL_CLIENT_TIMEOUT_MS).listWindows());
    } catch {
      // 桌面还没起来：交给下面的完整探测给出可读状态。
      windows = null;
    }
    if (windows) {
      const mainWindow = windows.find(isMainWindow);
      const loginWindow = windows.find(isLoginWindow);
      if (loginWindow && !mainWindow) {
        return qrPollResult(flow, connection, loginWindow);
      }
    }

    let probe;
    try {
      probe = await probeConnection(connection, POLL_CLIENT_TIMEOUT_MS, POLL_DOCKER_TIMEOUT_MS);
    } catch (error) {
      return { state: 'pending', message: `等待运行环境：${errorString(error) || '状态检测失败'}`, pollMs: 3000 };
    }

    if (probe.kind === 'docker_timeout') {
      return { state: 'pending', message: 'Docker 响应超时，等待…', pollMs: 3000 };
    }
    if (probe.kind === 'docker_missing' || probe.kind === 'daemon_down') {
      return { state: 'pending', message: 'Docker 尚未就绪，等待…', pollMs: 3000 };
    }
    if (probe.kind === 'container_stopped') {
      return { state: 'pending', message: '容器未启动，等待…', pollMs: 3000 };
    }
    if (probe.kind === 'unhealthy') {
      return { state: 'pending', message: '桌面服务未就绪，等待…', pollMs: 3000 };
    }

    // 主窗口优先：只要微信已登录就直接绑定账号，不读导出密钥、不启动抓取。
    const mainWindow = probe.windows.find(isMainWindow);
    if (mainWindow) {
      loginFlows.delete(flowId);
      return {
        state: 'success',
        result: { config: { path: [...ALLBOT_CONFIG_PATH], account: accountFromFlow(flow) } },
      };
    }

    // 没有列出主窗口，但导出服务报告微信在运行且已有密钥：客户端窗口可能只是尚未列出，同样算登录成功。
    if (
      !probe.exportError
      && probe.exportState
      && truthy(probe.exportState?.wechat_running)
      && truthy(probe.exportState?.key_state?.keys_ready)
    ) {
      loginFlows.delete(flowId);
      return {
        state: 'success',
        result: { config: { path: [...ALLBOT_CONFIG_PATH], account: accountFromFlow(flow) } },
      };
    }

    const loginWindow = probe.windows.find(isLoginWindow);
    if (loginWindow) {
      // 缓存未过期时复用上一帧；过期才重新抓取（微信二维码会自动轮换）。
      return qrPollResult(flow, connection, loginWindow);
    }

    // 有登录标记但拿不到窗口矩形：退化为整屏截图，仍由前端显示二维码。
    if (await anyTreeLoginMarkers(probe.pelorus, probe.windows)) {
      return qrPollResult(flow, connection, null);
    }

    // 无窗口时仍可能从导出状态拿到失败信号；错误信息不暴露「密钥」这类实现细节。
    const keyState = probe.exportState?.key_state ?? {};
    const stateText = String(keyState.state ?? probe.exportState?.state ?? '').toLowerCase();
    // 有些导出 API 把原因放在 error 字符串里，而不是布尔字段/state。
    const errorText = String(keyState.error ?? probe.exportState?.error ?? '').toLowerCase();
    if (
      truthy(keyState.key_derivation_failed)
      || stateText === 'key_derivation_failed'
      || errorText.includes('key_derivation_failed')
    ) {
      loginFlows.delete(flowId);
      return { state: 'failed', message: '消息同步失败，请查看容器日志（docker logs <容器名>）' };
    }
    if (
      truthy(keyState.passphrase_missing)
      || stateText === 'passphrase_missing'
      || errorText.includes('passphrase_missing')
    ) {
      return { state: 'pending', message: '正在同步消息…', pollMs: 3000 };
    }
    return { state: 'pending', kind: 'qr', message: '等待微信主窗口出现…', pollMs: 3000 };
  }

  function loginCancel(flowId) {
    // 只丢弃流程状态；容器与数据保留，由用户决定是否停止/删除。
    loginFlows.delete(flowId);
  }

  // ImageTemp 不一定存在（例如图片还没自动下载/解密）。此时从无障碍树里找最新的
  // 图片气泡 bounds，用容器内 ffmpeg 截取该区域作为图片。
  async function captureImageBubble(accountId, connection, draft) {
    const container = connection?.spec?.containerName;
    if (!container) return null;
    const pelorus = pelorusClientFor(connection);
    const lock = uiLockFor(accountId);
    await lock.acquire();
    try {
      const listed = await pelorus.listWindows();
      const windows = Array.isArray(listed) ? listed : (listed?.windows ?? []);
      const window = windows.find((item) => /微信|wechat/i.test(String(item?.title ?? item?.name ?? ''))
        && Number(item?.rect?.[2] ?? item?.bounds?.[2] ?? 0) > 500);
      if (!window) return null;
      const windowId = window.id ?? window.windowId ?? window.window;
      await dismissProfileCard(pelorus, windowId, window);

      let tree;
      try {
        tree = await pelorus.readTree(windowId);
      } catch {
        return null;
      }
      const data = typeof tree === 'string' ? JSON.parse(tree) : tree;
      const boundsList = [];
      const walk = (node) => {
        if (!node) return;
        const name = String(node.name ?? '').trim();
        if (node.role === 'list item'
          && /^(?:\[图片\]|图片)$/u.test(name)
          && node.bounds
          && Number(node.bounds.w) > 50
          && Number(node.bounds.h) > 50) {
          boundsList.push(node.bounds);
        }
        for (const child of node.children ?? []) walk(child);
      };
      walk(data?.tree);
      const bounds = boundsList.at(-1);
      if (!bounds) return null;

      const shot = await captureWindow({
        runner,
        containerName: container,
        rect: [
          Math.round(bounds.x + 6),
          Math.round(bounds.y + 6),
          Math.round(bounds.w - 12),
          Math.round(bounds.h - 12),
        ],
      });
      if (!shot?.ok) return null;
      const base64 = String(shot.dataUrl ?? '').replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
      if (base64 === '') return null;
      return saveInboundImage({ bytes: Buffer.from(base64, 'base64'), messageId: draft?.messageId });
    } catch {
      return null;
    } finally {
      lock.release();
    }
  }

  // 右键点到头像/昵称会弹出联系人资料卡，挡住整个聊天；点标题栏空白处关闭。
  async function dismissProfileCard(pelorus, windowId, window) {
    try {
      const outline = await pelorus.outline(windowId);
      if (typeof outline !== 'string' || !/微信号|发消息/.test(outline)) return;
    } catch {
      return;
    }
    const raw = window?.rect ?? window?.bounds ?? window?.geometry;
    if (!Array.isArray(raw) || raw.length < 4) return;
    const at = [
      Math.round(Number(raw[0]) + Number(raw[2]) * 0.5),
      Math.round(Number(raw[1]) + 50),
    ];
    try {
      await pelorus.invokeTool('click', { at });
    } catch {
      // 关闭失败交给后续兜底。
    }
  }

  // 取原图：右键图片气泡 → 菜单第一项「复制」→ 微信把原图放进 X11 剪贴板，
  // 再用容器内 xclip 读回 PNG。这条路径拿到的是原图，不是屏幕截图。
  async function copyImageFromBubble(accountId, connection, draft) {
    const container = connection?.spec?.containerName;
    if (!container) return null;

    // 全程持有 UI 锁：入站轮询每 3 秒会滚动消息列表，坐标读完后被滚走会点空。
    const lock = uiLockFor(accountId);
    await lock.acquire();
    const pelorus = pelorusClientFor(connection);
    const hostPath = join(
      tmpdir(),
      `allbot-wxclip-${Date.now()}-${Math.random().toString(36).slice(2)}.img`,
    );
    const containerPath = '/tmp/allbot-inbound-image.png';
    try {
      const listed = await pelorus.listWindows();
      const windows = Array.isArray(listed) ? listed : (listed?.windows ?? []);
      const window = windows.find((item) => /微信|wechat/i.test(String(item?.title ?? item?.name ?? ''))
        && Number(item?.rect?.[2] ?? item?.bounds?.[2] ?? 0) > 500);
      if (!window) return null;
      const windowId = window.id ?? window.windowId ?? window.window;

      const tree = await pelorus.readTree(windowId);
      const data = typeof tree === 'string' ? JSON.parse(tree) : tree;
      const boundsList = [];
      const walk = (node) => {
        if (!node) return;
        if (node.role === 'list item'
          && /^(?:\[图片\]|图片)$/u.test(String(node.name ?? '').trim())
          && node.bounds
          && Number(node.bounds.w) > 50
          && Number(node.bounds.h) > 50) {
          boundsList.push(node.bounds);
        }
        for (const child of node.children ?? []) walk(child);
      };
      walk(data?.tree);
      const bounds = boundsList.at(-1);
      if (!bounds) return null;
      // 行边界包含头像/昵称，图片本体的横向位置随收发方向不同（收到的偏左、
      // 自己发的偏右）；单点可能落在空白处，依次尝试几个横向偏移。
      const clickY = Math.round(bounds.y + Math.min(140, Math.max(40, bounds.h * 0.65)));
      const offsets = [120, 200, 280, Math.round(bounds.w / 2)];
      let uriLine = '';
      for (const offset of offsets) {
        const at = [
          Math.round(bounds.x + Math.min(offset, Math.max(1, bounds.w - 30))),
          clickY,
        ];
        await pelorus.look(windowId);
        await pelorus.invokeTool('click', { at, button: 'right' });
        await defaultSleep(400);
        await pelorus.key('Down');
        await defaultSleep(120);
        await pelorus.key('Return');
        await defaultSleep(500);

        // 「复制」会同时提供原图文件路径（file:///config/.../RWTemp/*.png），
        // 优先复制该文件，拿到的是微信解密后的原图而不是屏幕截图。
        const uriResult = await runner.run([
          'exec', container, 'sh', '-c',
          'DISPLAY=:20 xclip -selection clipboard -t text/uri-list -o 2>/dev/null',
        ]);
        uriLine = String(uriResult?.stdout ?? '').trim().split(/\r?\n/)[0] ?? '';
        if (uriLine.startsWith('file://')) break;
        // 点到头像/昵称时可能弹出了资料卡：先关掉再试下一个点。
        await dismissProfileCard(pelorus, windowId, window);
      }
      if (uriLine.startsWith('file://')) {
        const source = decodeURIComponent(uriLine.slice('file://'.length));
        const copied = await runner.run(['cp', `${container}:${source}`, hostPath]);
        if (!copied?.error && copied?.code === 0) {
          const bytes = await displayableImageBytes(container, source, readFileSync(hostPath));
          const media = bytes
            ? saveInboundImage({ bytes, messageId: draft?.messageId })
            : null;
          if (media) return media;
        }
      }

      await dismissProfileCard(pelorus, windowId, window);

      const script = `DISPLAY=:20 xclip -selection clipboard -t image/png -o > ${containerPath}`;
      const read = await runner.run(['exec', container, 'sh', '-c', script]);
      if (read?.error || read?.code !== 0) return null;
      const copied = await runner.run(['cp', `${container}:${containerPath}`, hostPath]);
      if (copied?.error || copied?.code !== 0) return null;
      return saveInboundImage({ bytes: readFileSync(hostPath), messageId: draft?.messageId });
    } catch {
      return null;
    } finally {
      try {
        unlinkSync(hostPath);
      } catch {
        // 临时文件可能没生成；忽略。
      }
      try {
        await runner.run(['exec', container, 'rm', '-f', containerPath]);
      } catch {
        // 清理失败不影响结果。
      }
      lock.release();
    }
  }

  // 微信 ImageTemp 的 `_mid_temp_convert` 常是 wxgf（HEVC）容器，浏览器不能显示。
  // 用容器里的 ffmpeg 转成 PNG；已经是 JPEG/PNG/GIF/WebP 的字节原样返回。
  async function displayableImageBytes(container, containerPath, bytes) {
    if (isDisplayableImage(bytes)) return bytes;
    const output = `/tmp/allbot-wxgf-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
    try {
      const converted = await runner.run(['exec', container, 'sh', '-c',
        `ffmpeg -loglevel error -y -i '${containerPath}' -frames:v 1 '${output}'`]);
      if (converted?.error || converted?.code !== 0) return null;
      const hostPath = join(
        tmpdir(),
        `allbot-wxgf-${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
      );
      try {
        const copied = await runner.run(['cp', `${container}:${output}`, hostPath]);
        if (copied?.error || copied?.code !== 0) return null;
        const convertedBytes = readFileSync(hostPath);
        return isDisplayableImage(convertedBytes) ? convertedBytes : null;
      } finally {
        try {
          unlinkSync(hostPath);
        } catch {
          // 临时文件可能没生成；忽略。
        }
      }
    } catch {
      return null;
    } finally {
      try {
        await runner.run(['exec', container, 'rm', '-f', output]);
      } catch {
        // 清理失败不影响结果。
      }
    }
  }

  // 批量读取本轮新生成的图片解密副本：连续图片按 mtime 从旧到新消费，
  // 数量就是这一批真正到达的图片数（消息列表里连续「图片」无法区分张数）。
  async function captureInboundImages(accountId, connection, { max = 10 } = {}) {
    const container = connection?.spec?.containerName;
    if (!container) return [];
    const seen = consumedImageTemps.get(accountId) ?? new Set();
    consumedImageTemps.set(accountId, seen);
    const script = "find /config/xwechat_files -path '*/cache/*/Message/*/ImageTemp/*_mid_temp_convert'"
      + " -type f -mmin -3 -printf '%T@ %p\\n' 2>/dev/null | sort -n | head -40";

    const media = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await defaultSleep(300);
      const listed = await runner.run(['exec', container, 'sh', '-c', script]);
      if (listed?.error || listed?.code !== 0) break;
      const candidates = String(listed.stdout ?? '').trim().split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const space = line.indexOf(' ');
          return space > 0 ? line.slice(space + 1).trim() : '';
        })
        .filter((path) => path !== '' && !seen.has(path));
      if (candidates.length === 0) continue;

      for (const candidate of candidates) {
        if (media.length >= max) break;
        const hostPath = join(
          tmpdir(),
          `allbot-wxselkies-${Date.now()}-${Math.random().toString(36).slice(2)}.img`,
        );
        try {
          const copied = await runner.run(['cp', `${container}:${candidate}`, hostPath]);
          if (copied?.error || copied?.code !== 0) continue;
          const bytes = await displayableImageBytes(container, candidate, readFileSync(hostPath));
          if (!bytes) continue;
          const saved = saveInboundImage({
            bytes,
            messageId: `inbound-${Date.now()}-${media.length}`,
          });
          if (saved) {
            seen.add(candidate);
            if (seen.size > 200) seen.delete(seen.values().next().value);
            media.push(saved);
          }
        } catch {
          // 单张失败不阻塞其余图片。
        } finally {
          try {
            unlinkSync(hostPath);
          } catch {
            // 临时文件可能没生成；忽略。
          }
        }
      }
      if (media.length > 0) break;
    }
    return media;
  }

  // UI 模式没有媒体字节：微信客户端渲染图片气泡时会把解密后的副本写到
  // cache/*/Message/*/ImageTemp/*_mid_temp_convert。
  // 先读副本：不操作界面，速度快，也不会在同屏多张图片时点到同一张；
  // 连续图片按 mtime 从旧到新依次消费，与入站顺序一致。
  // 副本缺失时才回退到右键「复制」拿原图，最后截取气泡区域。
  async function resolveInboundImage(accountId, connection, draft) {
    const container = connection?.spec?.containerName;
    if (!container) return null;
    const seen = consumedImageTemps.get(accountId) ?? new Set();
    consumedImageTemps.set(accountId, seen);

    const script = "find /config/xwechat_files -path '*/cache/*/Message/*/ImageTemp/*_mid_temp_convert'"
      + " -type f -mmin -3 -printf '%T@ %p\\n' 2>/dev/null | sort -n | head -20";
    // 图片气泡刚滚入可视区时微信可能还没写出解码副本，短暂重试。
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await defaultSleep(300);
      const listed = await runner.run(['exec', container, 'sh', '-c', script]);
      if (listed?.error || listed?.code !== 0) break;

      const candidate = String(listed.stdout ?? '').trim().split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const space = line.indexOf(' ');
          return space > 0 ? line.slice(space + 1).trim() : '';
        })
        .find((path) => path !== '' && !seen.has(path));
      if (!candidate) continue;

      const hostPath = join(
        tmpdir(),
        `allbot-wxselkies-${Date.now()}-${Math.random().toString(36).slice(2)}.img`,
      );
      try {
        const copied = await runner.run(['cp', `${container}:${candidate}`, hostPath]);
        if (copied?.error || copied?.code !== 0) continue;
        const bytes = await displayableImageBytes(container, candidate, readFileSync(hostPath));
        if (!bytes) continue;
        const media = saveInboundImage({ bytes, messageId: draft?.messageId });
        if (media) {
          seen.add(candidate);
          if (seen.size > 200) seen.delete(seen.values().next().value);
          return media;
        }
      } catch {
        // 继续重试。
      } finally {
        try {
          unlinkSync(hostPath);
        } catch {
          // 临时文件可能没生成；忽略。
        }
      }
    }
    // 副本缺失：右键「复制」拿原图；再失败则截取气泡区域。
    const copied = await copyImageFromBubble(accountId, connection, draft);
    if (copied) return copied;
    return captureImageBubble(accountId, connection, draft);
  }

  // 入站：不启动容器。
  // - export 模式：轮询只读导出 API（需要数据库密钥），导出失败由 poller 退避。
  // - ui 模式：轮询 Pelorus 主窗口大纲，不需要密钥；不调用任何导出接口。
  async function inboundStart(accountId, emit, signal) {
    if (signal?.aborted) return;
    const account = resolveAccount(accountId);
    const connection = connectionForAccount(account, accountId);
    if (!connection) {
      throw new Error(`账号 ${accountId} 未配置运行环境，请先运行 npm run wechat-selkies-setup`);
    }

    if (inboundModeFor(account, connection) === 'ui') {
      // 图片消息先解析本地解密副本，再交给 core 入库；串行保持消息顺序。
      let emitChain = Promise.resolve();
      const emitWithMedia = (draft) => {
        emitChain = emitChain.then(async () => {
          try {
            if (isImageText(draft?.raw?.text) && draft?.raw?.imageHandled !== true) {
              const media = await resolveInboundImage(accountId, connection, draft);
              if (media) {
                draft.segments = [{ type: 'image', media }];
                draft.segmentsFormat = 'ams';
              }
            }
          } catch {
            // 取不到图片字节时保持文字降级，不阻塞后续消息。
          }
          return emit(draft);
        }).catch(() => {});
      };
      const poller = createUiInboundPoller({
        pelorus: pelorusClientFor(connection),
        emit: emitWithMedia,
        signal,
        intervalMs: positiveNumber(account.uiPollMs) ?? DEFAULT_UI_POLL_MS,
        maxChats: positiveNumber(account.uiMaxChats) ?? DEFAULT_UI_MAX_CHATS,
        groupNames: groupNamesOf(account),
        logger,
        now,
        noteOutbound: outboundNotesFor(accountId),
        noteChatKind: (name, isGroup) => {
          uiChatKindsFor(accountId).set(name, isGroup === true);
        },
        uiLock: uiLockFor(accountId),
        shouldPause: () => uiBusy.has(accountId),
        resolveImages: () => captureInboundImages(accountId, connection),
      });
      await poller.start();
      return;
    }

    const poller = createInboundPoller({
      client: exportClientFor(connection),
      emit,
      signal,
      intervalMs: positiveNumber(account.pollIntervalMs) ?? DEFAULT_POLL_INTERVAL_MS,
      perChatLimit: positiveNumber(account.perChatLimit),
      maxPages: positiveNumber(account.maxPages),
      includeSelf: account.includeSelf === true,
      initialLookbackMs: Number(account.initialLookbackMs ?? 0),
      logger,
      now,
    });
    await poller.start();
  }

  function chatCacheFor(accountId) {
    let cache = chatCaches.get(accountId);
    if (!cache) {
      cache = new Map();
      chatCaches.set(accountId, cache);
    }
    return cache;
  }

  function rememberChats(accountId, chats) {
    const cache = chatCacheFor(accountId);
    for (const chat of Array.isArray(chats) ? chats : []) {
      const id = String(chat?.chat_id ?? chat?.chatId ?? chat?.id ?? '').trim();
      if (id === '') continue;
      const name = chat?.name ?? chat?.nickname ?? chat?.chat_name ?? chat?.title;
      if (typeof name === 'string' && name.trim() !== '') cache.set(id, name.trim());
    }
  }

  async function resolvePeerName(accountId, { nativeId } = {}) {
    try {
      const id = String(nativeId ?? '').trim();
      if (id === '') return null;
      const cache = chatCacheFor(accountId);
      if (cache.has(id)) return cache.get(id);
      const account = resolveAccount(accountId);
      const connection = connectionForAccount(account, accountId);
      if (!connection) return null;
      const result = await exportClientFor(connection, STATUS_CLIENT_TIMEOUT_MS).chats();
      rememberChats(accountId, Array.isArray(result) ? result : (result?.chats ?? []));
      return cache.has(id) ? cache.get(id) : null;
    } catch {
      return null;
    }
  }

  // 群成员目录：打开群聊信息面板，读取「聊天成员」列表。
  // UI 大纲没有成员 ID，用显示名同时作为 id/name；页面据此发 mention{name}。
  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group') return { users: [], roles: [], special: [] };
    const targetName = String(peer?.name ?? peer?.id ?? '').trim();
    if (targetName === '') return { users: [], roles: [], special: [] };
    const account = resolveAccount(accountId);
    const connection = connectionForAccount(account, accountId);
    if (!connection) {
      return { users: [], roles: [], special: [], error: 'NO_RUNTIME', message: '该账号未配置运行环境' };
    }
    const lock = uiLockFor(accountId);
    await lock.acquire();
    let pelorus = null;
    let windowId = null;
    let panelPoint = null;
    let openedPanel = false;
    try {
      pelorus = pelorusClientFor(connection);
      const listed = await pelorus.listWindows();
      const windows = Array.isArray(listed) ? listed : (listed?.windows ?? []);
      const main = windows.find((window) => {
        const title = String(window?.title ?? window?.name ?? '');
        return /微信|wechat/i.test(title) && !/登录|login/i.test(title);
      });
      if (!main) throw new Error('找不到微信主窗口');
      windowId = main.id ?? main.windowId ?? main.window;
      const rect = windowRect(main);
      if (!rect) throw new Error('微信窗口缺少位置信息');

      let outline = await pelorus.outline(windowId);
      let header = parseChatHeader(outline);
      if (header?.name !== targetName) {
        const item = parseConversationItems(outline).find((entry) => entry.name === targetName);
        if (!item) throw new Error(`当前界面没有群聊“${targetName}”`);
        const clicked = await clickConversationItem(pelorus, windowId, item);
        if (!clicked.ok) throw new Error(clicked.error ?? '打开群聊失败');
        await sleep(600);
        outline = await pelorus.outline(windowId);
        header = parseChatHeader(outline);
        if (header?.name !== targetName) throw new Error('打开群聊后标题不匹配');
      }

      let members = parseGroupMembers(outline);
      if (members.length === 0) {
        panelPoint = [rect[0] + rect[2] - 33, rect[1] + 59];
        await pelorus.invokeTool('click', { at: panelPoint });
        await sleep(600);
        outline = await pelorus.outline(windowId);
        members = parseGroupMembers(outline);
        openedPanel = members.length > 0;
      }
      if (members.length === 0) throw new Error('群成员列表不可读');
      return {
        users: members.map((name) => ({ id: name, name })),
        roles: [],
        special: [],
      };
    } catch (error) {
      return {
        users: [],
        roles: [],
        special: [],
        error: 'DIRECTORY_UNAVAILABLE',
        message: error?.message ?? '读取群成员失败',
      };
    } finally {
      if (openedPanel && pelorus && windowId !== null && panelPoint) {
        try {
          await pelorus.invokeTool('click', { at: panelPoint });
        } catch {
          // 关闭面板失败不影响目录结果。
        }
      }
      lock.release();
    }
  }

  async function logout(accountId) {
    // 解绑只清 provider 内存缓存；不停止、不删除容器与数据。
    chatCaches.delete(accountId);
    outboundNoteMaps.delete(accountId);
    uiChatKinds.delete(accountId);
    const pending = sendQueues.get(accountId);
    if (pending) {
      // 等当前出站链跑完再清空，避免 logout 与进行中的 UI 发送交错。
      try {
        await pending;
      } catch {
        // 链本身已吞错，这里只负责等待收尾。
      }
    }
    // 只有队列没有被 logout 期间的新发送替换时才删除。
    if (sendQueues.get(accountId) === pending) sendQueues.delete(accountId);
  }

  // 同一账号出站串行：前一条失败也不能影响后续发送。
  function enqueueSend(accountId, task) {
    const previous = sendQueues.get(accountId) ?? Promise.resolve();
    const run = previous.then(task, task);
    sendQueues.set(accountId, run.then(() => undefined, () => undefined));
    return run;
  }

  async function performSend(accountId, peer, outgoing, signal) {
    let account;
    try {
      account = resolveAccount(accountId);
    } catch (error) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: errorString(error), retryable: false };
    }

    const planned = planOutbound(outgoing);
    if (!planned.ok) {
      return { ok: false, code: planned.code, error: planned.error, retryable: false };
    }

    const connection = connectionForAccount(account, accountId);
    if (!connection) {
      return { ok: false, code: 'NO_RUNTIME', error: '该账号未配置运行环境', retryable: false };
    }

    // 纯 UI 模式：没有导出 chat_id，直接用显示名作发送目标，不查 /chats。
    if (usesUiTarget(account, connection)) {
      const name = typeof peer === 'string'
        ? peer.trim()
        : String(peer?.name ?? peer?.id ?? '').trim();
      if (name === '') {
        return { ok: false, code: 'TARGET_NOT_FOUND', error: '发送目标缺少显示名', retryable: false };
      }
      // 会话表里的真实类型优先：同名 DM/群聊共用一个显示名，缓存可能被兄弟会话覆盖。
      const peerKind = peer?.messageType === 'group'
        ? true
        : (peer?.messageType === 'dm' ? false : undefined);
      const cachedKind = uiChatKindsFor(accountId).get(name);
      const isGroup = peerKind ?? cachedKind ?? groupNamesOf(account).includes(name);
      // 按下回车后会话预览会立即变化，而入站轮询可能比 sendText 的结果确认更早看到回显；
      // 因此发送前先登记，明确失败（界面没留下消息）时再撤回。
      // 图片消息的 planned.text 为空（displayTextOfParts 不含图片），必须单独登记「图片」，
      // 否则轮询会把自己的出站图片当成对方发的入站图片。
      const notes = outboundNotesFor(accountId);
      const hasImagePart = Array.isArray(planned.parts)
        && planned.parts.some((part) => part.kind === 'image');
      const noteText = planned.text || (hasImagePart ? '图片' : '');
      notes(name, noteText);
      let result;
      const imagePaths = [];
      const pasteImage = async (part) => {
        const prepared = await prepareImageClipboard(connection, part);
        if (prepared.ok) imagePaths.push(prepared.containerPath);
        return prepared;
      };
      const lock = uiLockFor(accountId);
      uiBusy.add(accountId);
      await lock.acquire();
      try {
        result = await sendTextViaUi({
          pelorus: pelorusClientFor(connection),
          target: { id: name, name, isGroup },
          text: planned.text,
          parts: planned.parts,
          quote: planned.quote ?? null,
          pasteImage,
          signal,
        });
      } catch (error) {
        result = {
          ok: false,
          code: 'UI_ACTION_FAILED',
          error: errorString(error) || 'UI 发送失败',
          retryable: false,
          outcomeKnown: false,
        };
      } finally {
        const container = connection.spec?.containerName;
        if (container) {
          for (const path of imagePaths) {
            try {
              await runner.run(['exec', container, 'rm', '-f', path]);
            } catch {
              // 清理容器临时图片失败不影响发送结果。
            }
          }
        }
        uiBusy.delete(accountId);
        lock.release();
      }
      // 明确没发出去（不是结果未知）时撤回预记，避免误跳过对方发来的相同正文。
      if (result?.ok !== true && result?.outcomeKnown !== false) {
        notes.discard?.(name, noteText);
      }
      return result;
    }

    let chats;
    try {
      const result = await exportClientFor(connection).chats();
      chats = Array.isArray(result) ? result : (result?.chats ?? []);
    } catch (error) {
      return { ok: false, code: 'EXPORT_UNAVAILABLE', error: errorString(error) || '导出 API 不可用', retryable: true };
    }
    rememberChats(accountId, chats);

    const peerId = typeof peer === 'string' ? peer : (peer?.id ?? peer?.nativeId ?? '');
    const resolved = resolveTarget({
      chatId: String(peerId ?? ''),
      chatMap: buildChatMap(chats),
      overrides: account.chatNameOverrides,
    });
    if (!resolved.ok) {
      return { ok: false, code: resolved.code, error: resolved.error, retryable: false };
    }

    const imagePaths = [];
    const pasteImage = async (part) => {
      const prepared = await prepareImageClipboard(connection, part);
      if (prepared.ok) imagePaths.push(prepared.containerPath);
      return prepared;
    };
    uiBusy.add(accountId);
    try {
      return await sendTextViaUi({
        pelorus: pelorusClientFor(connection),
        target: resolved.target,
        text: planned.text,
        parts: planned.parts,
        quote: planned.quote ?? null,
        pasteImage,
        signal,
      });
    } catch (error) {
      return { ok: false, code: 'UI_ACTION_FAILED', error: errorString(error) || 'UI 发送失败', retryable: false, outcomeKnown: false };
    } finally {
      const container = connection.spec?.containerName;
      if (container) {
        for (const path of imagePaths) {
          try {
            await runner.run(['exec', container, 'rm', '-f', path]);
          } catch {
            // 清理容器临时图片失败不影响发送结果。
          }
        }
      }
      uiBusy.delete(accountId);
    }
  }

  function send(accountId, peer, outgoing, signal) {
    return enqueueSend(accountId, () => performSend(accountId, peer, outgoing, signal));
  }

  return [defineProvider({
    id: 'wechat_selkies',
    label: '微信桌面版（Selkies）',
    platform: '微信',
    way: WAY.automation,
    access: {
      type: 'http',
      capabilities: ['http', 'rpa'],
      // 默认走导出 API（http）；账号 inboundMode=ui 或连接 spec.enableExport=false 时走 RPA。
      resolve(context) {
        try {
          const accountId = context?.accountId;
          const account = resolveAccount(accountId);
          const connection = connectionForAccount(account, accountId);
          return inboundModeFor(account, connection) === 'ui' ? 'rpa' : 'http';
        } catch {
          return 'http';
        }
      },
      note: '默认 export 模式为 http；inboundMode=ui 或 enableExport=false 时为 rpa（不新建独立 RPA 渠道）',
    },
    status: STATUS.implemented,
    risk: RISK.high,
    login: {
      kind: 'external',
      hint: '运行 npm run wechat-selkies-setup 后账号会自动出现，无需在 AllBot 绑定；仅在容器未登录或换号时用扫码恢复。',
    },
    source: 'wechat-selkies（MIT）/ Selkies·Pelorus（MPL-2.0）外部 Docker 容器；未复制源码',
    note: '外部 Docker 容器 + Pelorus 桌面自动化；支持文本、原生引用、群聊 @、出站图片（剪贴板粘贴）与入站图片（读取微信 ImageTemp 解密副本；取不到时降级为 [图片] 文本）。',
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: { inbound: ['image'], outbound: ['image'] },
      segments: {
        receive: ['text', 'unsupported'],
        send: ['text', 'custom', 'mention', 'image'],
      },
      custom: ['wechat-selkies.quote.v1'],
      // 群聊 @ 支持按成员显示名点选（UI 没有 userId/nativeId），单聊显式拒绝。
      // @所有人 需要群主/管理员且未真机验证，先不声明。
      mentions: { users: true, all: false, requiresGroup: true },
      reply: { quote: true, thread: false, passive: false },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: (accountId) => {
        const account = resolveAccount(accountId);
        const connection = connectionForAccount(account, accountId);
        return {
          id: account.id,
          label: String(account.label ?? account.id),
          detail: connection
            ? `${connection.baseUrl} · ${connection.spec.containerName}`
            : '未配置运行环境',
        };
      },
      status,
      launch,
      configPath: () => [...ALLBOT_CONFIG_PATH],
      resolvePeerName,
      logout,
      login: {
        start: loginStart,
        poll: loginPoll,
        cancel: loginCancel,
      },
    },
    inbound: {
      start: inboundStart,
    },
    outbound: {
      send,
      sendText(accountId, peer, message, signal) {
        return send(accountId, peer, {
          segments: [{ type: 'text', text: message?.text ?? '' }],
        }, signal);
      },
    },
  })];
}
