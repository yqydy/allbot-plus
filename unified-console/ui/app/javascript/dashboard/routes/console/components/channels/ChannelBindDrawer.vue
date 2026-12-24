<script setup>
// 渠道绑定抽屉：右侧 480px，遮罩 + Esc 关闭。
//
// 按渠道 loginKind 渲染四种登录形态：
//   form     → FieldForm（字段来自 API），提交到 login 或 login/:flowId/submit
//   qr       → QrPanel + 每 2 秒轮询 GET login/:flowId
//   browser  → 步骤说明 + 「我已登录，检测」，轮询同一接口
//   external → 步骤说明 + 检测；渠道不支持登录流时给出说明与手动发起入口
//
// 所有失败都保留 HTTP 状态、上游 code、message 与后端 hint；轮询最长 5 分钟，
// 关闭抽屉或组件卸载时清理定时器，并尽力 DELETE 掉未完成的流程。
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import FieldForm from '../FieldForm.vue';
import QrPanel from '../QrPanel.vue';
import StatusPill from '../StatusPill.vue';
import {
  LOGIN_KIND_HINTS,
  LOGIN_KIND_LABELS,
  accountsOf,
  channelStatusOf,
  formatError,
  loginFieldsOf,
} from './channel-helpers';
import { api } from '../../console-api';

const POLL_INTERVAL_MS = 2000;
const FLOW_TIMEOUT_MS = 5 * 60 * 1000;

const props = defineProps({
  open: { type: Boolean, default: false },
  channel: { type: Object, default: null },
});

const emit = defineEmits(['close', 'refresh', 'toast']);

const route = useRoute();
const panelRef = ref(null);
const flow = ref(null);
const values = ref({});
const errorInfo = ref(null);
const checkHint = ref('');
const starting = ref(false);
const submitting = ref(false);
const checking = ref(false);
const pollingActive = ref(false);
const environment = ref(null);
const environmentLoading = ref(false);
const environmentPreparing = ref(false);
const environmentError = ref(null);

// 定时器与轮询状态不放进响应式：模板只需要 pollingActive 这一个布尔。
let pollTimer = null;
let deadlineAt = 0;
let pollInFlight = false;

const STATUS_TEXT = {
  pending: '等待登录',
  scanned: '已扫码，等待确认',
  success: '登录成功',
  failed: '登录失败',
  expired: '登录已过期',
  cancelled: '已取消',
};

const STATUS_PILL = {
  pending: 'pending',
  scanned: 'pending',
  success: 'online',
  failed: 'error',
  expired: 'offline',
  cancelled: 'offline',
};

// Tailwind 只认静态类名，失败提示的配色必须查表，不能拼字符串。
const FAILURE_TONE = {
  ruby: {
    box: 'border-n-ruby-9/40 bg-n-ruby-9/10',
    text: 'text-n-ruby-11',
  },
  amber: {
    box: 'border-n-amber-9/40 bg-n-amber-9/10',
    text: 'text-n-amber-11',
  },
};

const channelId = computed(() => props.channel?.id || '');
const kind = computed(() => {
  if (flow.value?.qr?.image) return 'qr';
  return flow.value?.kind || props.channel?.loginKind || 'external';
});
const status = computed(() => flow.value?.status || 'pending');
const flowId = computed(() => flow.value?.flowId || '');
const qrImage = computed(() => flow.value?.qr?.image || '');
const qrExpiresAt = computed(
  () => flow.value?.qr?.expiresAt ?? flow.value?.expiresAt ?? null
);
const instructions = computed(() => flow.value?.instructions || '');
const steps = computed(() => {
  const list = props.channel?.steps?.length
    ? props.channel.steps
    : flow.value?.steps;
  return Array.isArray(list) ? list : [];
});
const fields = computed(() => loginFieldsOf(props.channel, flow.value));
const hasAccounts = computed(() => accountsOf(props.channel).length > 0);
const environmentReady = computed(() => Boolean(environment.value?.ok));
const environmentMissing = computed(() =>
  Array.isArray(environment.value?.missing) ? environment.value.missing : []
);
const environmentAutoPreparable = computed(() =>
  Boolean(environment.value?.autoPreparable)
);
const environmentNotQrReason = computed(
  () => environment.value?.notQrReason || ''
);
const environmentEndpoint = computed(() =>
  channelId.value
    ? `/api/console/channels/${encodeURIComponent(channelId.value)}/environment`
    : ''
);
const environmentPrepareEndpoint = computed(() =>
  environmentEndpoint.value ? `${environmentEndpoint.value}/prepare` : ''
);
const guideLinks = computed(() => {
  const list = Array.isArray(props.channel?.links)
    ? props.channel.links.filter(link => link && link.url)
    : [];
  const links = list.map(link => ({
    label: link.label || '平台页面',
    url: link.url,
  }));
  const helpUrl = flow.value?.helpUrl;
  if (helpUrl && !links.some(link => link.url === helpUrl)) {
    links.push({ label: '平台页面', url: helpUrl });
  }
  return links;
});
const guideRoute = computed(() => {
  if (!props.channel?.guide || !channelId.value) return null;
  return {
    name: 'console_help_channels',
    params: { accountId: route.params.accountId || '1' },
    query: { channel: channelId.value, read: '1' },
  };
});
const isTerminal = computed(() =>
  ['failed', 'expired', 'cancelled'].includes(status.value)
);
// external 渠道（http / openim / 微信桌面版等）常常没有可发起的登录流：
// AllBot 声明 loginSupported=false 时不自动发起，改为展示步骤 + 手动入口，
// 避免一打开抽屉就是一条红色错误。qr / browser 属于可登录形态，直接发起。
const startBlocked = computed(
  () =>
    Boolean(props.channel) &&
    props.channel.loginKind === 'external' &&
    (props.channel.loginSupported === false || props.channel.canLogin === false)
);

const loginEndpoint = computed(() =>
  channelId.value
    ? `/api/console/channels/${encodeURIComponent(channelId.value)}/login`
    : ''
);
const loginStartBody = computed(() => {
  const accounts = accountsOf(props.channel);
  if (accounts.length === 1 && accounts[0]?.id) {
    return { accountId: accounts[0].id };
  }
  return {};
});
const flowEndpoint = computed(() =>
  flowId.value
    ? `${loginEndpoint.value}/${encodeURIComponent(flowId.value)}`
    : ''
);

const loginKindLabel = computed(
  () => LOGIN_KIND_LABELS[kind.value] || '未知'
);
const loginKindHint = computed(
  () => LOGIN_KIND_HINTS[kind.value] || props.channel?.loginHint || ''
);

const title = computed(() =>
  props.channel ? `绑定账号 · ${props.channel.label || props.channel.id}` : '绑定账号'
);

const channelState = computed(() =>
  props.channel
    ? channelStatusOf(props.channel)
    : { pill: 'pending', label: '未知', hint: '' }
);

const statusLabel = computed(
  () => STATUS_TEXT[status.value] || status.value || '未知'
);
const statusPill = computed(
  () => STATUS_PILL[status.value] || 'pending'
);

const formFields = computed(() => {
  const reuseSecret = hasAccounts.value;
  return fields.value.map(field => {
    if (!reuseSecret || !field.secret) return field;
    return {
      ...field,
      required: false,
      placeholder: field.placeholder || '留空表示沿用已保存的值',
      help: [field.help, '已完成绑定时可留空，沿用已保存的值']
        .filter(Boolean)
        .join('；'),
    };
  });
});

const flowFailure = computed(() => {
  if (!flow.value || !isTerminal.value) return null;
  const tone =
    status.value === 'failed' ? 'ruby' : 'amber';
  const fallback =
    status.value === 'expired'
      ? '登录流程已过期，请点「重新发起」生成新的二维码或登录流'
      : status.value === 'cancelled'
        ? '登录流程已取消'
        : '登录失败';
  return {
    tone,
    message: flow.value.message || fallback,
    hint: flow.value.hint || props.channel?.notes || '',
  };
});

const footerHint = computed(() => {
  if (environmentLoading.value) return '正在检测运行环境';
  if (environmentPreparing.value) return '正在准备运行环境…';
  if (environment.value && environment.value.ok === false) return '运行环境未就绪';
  if (kind.value === 'form') return '';
  if (isTerminal.value) return statusLabel.value;
  if (pollingActive.value) return `${statusLabel.value} · 每 2 秒自动检测，最长 5 分钟`;
  if (flowId.value) return statusLabel.value;
  return '尚未发起登录流程';
});

function setError(error) {
  errorInfo.value = formatError(error);
}

async function loadEnvironment() {
  if (!channelId.value) {
    environment.value = null;
    return null;
  }
  environmentLoading.value = true;
  environmentError.value = null;
  try {
    const payload = await api.get(environmentEndpoint.value);
    environment.value = payload?.environment || null;
  } catch (error) {
    environment.value = null;
    environmentError.value = formatError(error);
  } finally {
    environmentLoading.value = false;
  }
  return environment.value;
}

async function prepareEnvironment() {
  if (!channelId.value || environmentPreparing.value) return false;
  environmentPreparing.value = true;
  environmentError.value = null;
  try {
    await api.post(environmentPrepareEndpoint.value, {
      body: {},
      timeoutMs: 600000,
    });
  } catch (error) {
    environmentError.value = formatError(error);
  } finally {
    environmentPreparing.value = false;
  }
  const next = await loadEnvironment();
  // 环境准备完成后刷新渠道/账号状态，并通过父级同步刷新侧边栏 inboxes。
  if (next?.ok) emit('refresh');
  return Boolean(next?.ok);
}

function applyFlow(payload) {
  if (!payload || typeof payload !== 'object') {
    stopPolling();
    errorInfo.value = {
      status: 0,
      code: 'LOGIN_FLOW_INVALID',
      message: 'AllBot 未返回登录流程状态',
      hint: props.channel?.notes || '',
      steps: [],
    };
    return;
  }

  flow.value = payload;
  const current = payload.status || 'pending';

  if (current === 'success') {
    complete();
    return;
  }
  if (['failed', 'expired', 'cancelled'].includes(current)) {
    stopPolling();
    return;
  }
  // pending / scanned：只有「按钮触发的流程」才轮询，避免表单打开就空转。
  if (pollingActive.value) schedulePoll();
}

function schedulePoll() {
  if (!pollingActive.value || !props.open) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(pollTick, POLL_INTERVAL_MS);
}

function stopPolling() {
  pollingActive.value = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollInFlight = false;
}

async function pollTick() {
  pollTimer = null;
  if (!pollingActive.value || !props.open || !flowId.value) return;

  if (Date.now() > deadlineAt) {
    stopPolling();
    flow.value = {
      ...(flow.value || {}),
      status: 'expired',
      message: '登录流程超过 5 分钟未完成，已停止自动检测；请重新发起',
    };
    return;
  }

  if (pollInFlight) {
    schedulePoll();
    return;
  }

  pollInFlight = true;
  try {
    const payload = await api.get(flowEndpoint.value);
    pollInFlight = false;
    applyFlow(payload);
  } catch (error) {
    pollInFlight = false;
    stopPolling();
    setError(error);
  }
}

function complete() {
  stopPolling();
  const label = props.channel?.label || channelId.value;
  const accountLabel = flow.value?.account?.label
    ? ` · ${flow.value.account.label}`
    : '';
  emit('toast', {
    type: 'success',
    text: `绑定成功：${label}${accountLabel}`,
  });
  emit('refresh');
  emit('close');
}

async function startFlow() {
  if (!props.channel || starting.value) return;
  starting.value = true;
  errorInfo.value = null;
  checkHint.value = '';
  flow.value = null;
  stopPolling();

  try {
    const payload = await api.post(loginEndpoint.value, {
      body: loginStartBody.value,
      timeoutMs: 600000,
    });
    pollingActive.value = true;
    deadlineAt = Date.now() + FLOW_TIMEOUT_MS;
    applyFlow(payload);
  } catch (error) {
    pollingActive.value = false;
    setError(error);
  } finally {
    starting.value = false;
  }
}

async function cancelFlow() {
  const id = flowId.value;
  const endpoint = flowEndpoint.value;
  stopPolling();
  if (!id) return;
  try {
    await api.del(endpoint);
  } catch {
    // 取消失败不阻塞关闭：流程会在 AllBot 侧自然过期。
  }
}

async function restart() {
  await cancelFlow();
  flow.value = null;
  errorInfo.value = null;
  checkHint.value = '';
  if (kind.value === 'form') return; // 表单重新发起由下次提交完成
  await startFlow();
}

// 表单提交：没有 flow 时先 POST login 拿 flowId，再 submit。
async function submitForm(submitted) {
  if (!props.channel || submitting.value) return;
  submitting.value = true;
  errorInfo.value = null;
  checkHint.value = '';

  try {
    let id = flowId.value;

    if (!id) {
      const started = await api.post(loginEndpoint.value, {
        body: loginStartBody.value,
        timeoutMs: 600000,
      });
      if (!started || typeof started !== 'object') {
        errorInfo.value = {
          status: 0,
          code: 'LOGIN_START_FAILED',
          message: 'AllBot 未返回登录流程',
          hint: props.channel.notes || '',
          steps: [],
        };
        return;
      }
      flow.value = started;
      if (started.status === 'success') {
        complete();
        return;
      }
      // 登录流一开始就失败/过期时不要再 submit，直接展示上游原因。
      if (['failed', 'expired', 'cancelled'].includes(started.status)) {
        pollingActive.value = false;
        stopPolling();
        return;
      }
      id = started.flowId;
      if (!id) {
        errorInfo.value = {
          status: 0,
          code: 'LOGIN_START_FAILED',
          message: started.message || 'AllBot 未返回 flowId，无法提交字段',
          hint: props.channel.notes || '',
          steps: [],
        };
        return;
      }
    }

    const payload = await api.post(
      `${loginEndpoint.value}/${encodeURIComponent(id)}/submit`,
      { body: { values: buildValues(submitted) } }
    );
    pollingActive.value = true;
    deadlineAt = Date.now() + FLOW_TIMEOUT_MS;
    applyFlow(payload);
  } catch (error) {
    setError(error);
  } finally {
    submitting.value = false;
  }
}

// 密钥留空 = 沿用已保存值；其余空值不提交，避免覆盖成空串。
function buildValues(input) {
  const next = {};
  const source = input && typeof input === 'object' ? input : {};
  const payload = fields.value.length
    ? fields.value.map(field => field.key)
    : Object.keys(source);

  payload.forEach(key => {
    const raw = source[key];
    if (raw === undefined || raw === null) return;
    const value = String(raw).trim();
    if (value === '') return;
    next[key] = value;
  });

  return next;
}

function updateValues(next) {
  values.value = next && typeof next === 'object' ? next : {};
}

// 「我已登录，检测」：立即取一次状态，并继续 2 秒轮询。
async function checkNow() {
  if (!props.channel || checking.value) return;
  if (environment.value && environment.value.ok === false) {
    await loadEnvironment();
    if (!environment.value?.ok) return;
  }
  if (!flowId.value) {
    await startFlow();
    return;
  }

  checking.value = true;
  errorInfo.value = null;
  checkHint.value = '';

  try {
    const payload = await api.get(flowEndpoint.value);
    applyFlow(payload);
    if (payload?.status === 'pending') {
      checkHint.value =
        '尚未检测到登录状态，页面会继续每 2 秒检测一次；请确认平台侧已完成登录。';
    }
  } catch (error) {
    setError(error);
  } finally {
    checking.value = false;
  }
}

function closeDrawer() {
  cancelFlow();
  emit('close');
}

async function begin() {
  flow.value = null;
  values.value = {};
  errorInfo.value = null;
  checkHint.value = '';
  environment.value = null;
  environmentError.value = null;
  environmentLoading.value = false;
  environmentPreparing.value = false;
  stopPolling();

  if (!props.channel) return;
  await loadEnvironment();
  if (!props.open) return;
  // 环境缺失但可自动准备：先按清单准备再继续；人工缺失则停在环境卡片，
  // 避免 AllBot 返回的手动 fallback 表单被误当成登录流。
  if (environment.value && environment.value.ok === false) {
    if (environmentAutoPreparable.value) {
      const ready = await prepareEnvironment();
      if (!ready || !props.open) return;
    } else {
      return;
    }
  }
  // 表单先渲染字段，提交流程在用户点击「提交绑定」时发起。
  if (props.channel.loginKind === 'form') return;
  if (startBlocked.value) return;
  await startFlow();
}

function onKeydown(event) {
  if (event.key !== 'Escape' || !props.open) return;
  event.stopPropagation();
  closeDrawer();
}

function addKeydown() {
  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', onKeydown);
  }
}

function removeKeydown() {
  if (typeof document !== 'undefined') {
    document.removeEventListener('keydown', onKeydown);
  }
}

watch(
  () => props.open,
  isOpen => {
    if (isOpen) {
      addKeydown();
      begin();
      nextTick(() => panelRef.value?.focus());
    } else {
      removeKeydown();
      stopPolling();
    }
  }
);

watch(
  () => props.channel?.id,
  () => {
    if (props.open) begin();
  }
);

onBeforeUnmount(() => {
  removeKeydown();
  stopPolling();
});

defineExpose({ closeDrawer });
</script>

<template>
  <div v-if="open && channel" class="fixed inset-0 z-50">
    <div
      class="absolute inset-0 bg-n-alpha-black1"
      role="presentation"
      @click="closeDrawer"
    />

    <aside
      ref="panelRef"
      role="dialog"
      aria-modal="true"
      tabindex="-1"
      :aria-label="title"
      class="absolute inset-y-0 flex flex-col w-[480px] max-w-full shadow-lg end-0 bg-n-solid-1 outline outline-1 outline-n-container dark:bg-n-solid-2 focus:outline-none"
    >
      <header
        class="flex items-start justify-between gap-3 px-5 py-4 border-b border-n-weak"
      >
        <div class="min-w-0">
          <h2 class="text-base font-medium text-n-slate-12">
            {{ title }}
          </h2>
          <p class="mt-1 text-xs text-n-slate-11">
            {{ channel.platform || '—' }} · 登录方式：{{ loginKindLabel }}
            <span v-if="channel.id" class="font-mono">· {{ channel.id }}</span>
          </p>
        </div>
        <button
          type="button"
          class="p-1 rounded-lg text-n-slate-10 hover:bg-n-alpha-2 hover:text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          aria-label="关闭绑定抽屉"
          @click="closeDrawer"
        >
          <span class="i-lucide-x size-4" aria-hidden="true" />
        </button>
      </header>

      <div class="flex-1 min-h-0 px-5 py-4 space-y-4 overflow-y-auto">
        <div class="flex flex-wrap items-center gap-2">
          <StatusPill :status="channelState.pill" :label="channelState.label" />
          <span class="text-xs text-n-slate-10">{{ loginKindHint }}</span>
        </div>

        <p
          v-if="channel.warning"
          class="px-3 py-2 text-xs leading-relaxed border rounded-lg border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11"
        >
          {{ channel.warning }}
        </p>

        <div
          v-if="environment || environmentLoading || environmentError"
          class="px-3 py-2 space-y-1.5 text-xs border rounded-lg"
          :class="
            environmentReady
              ? 'border-n-teal-9/40 bg-n-teal-9/10'
              : 'border-n-amber-9/40 bg-n-amber-9/10'
          "
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="font-medium text-n-slate-12">运行环境</p>
            <StatusPill
              v-if="environmentLoading || environmentPreparing"
              status="pending"
              :label="environmentPreparing ? '正在准备环境…' : '检测中…'"
            />
            <StatusPill
              v-else-if="environment"
              :status="environmentReady ? 'online' : 'pending'"
              :label="environmentReady ? '已就绪' : '未就绪'"
            />
            <StatusPill v-else status="error" label="检测失败" />
          </div>
          <p v-if="environment?.summary" class="leading-relaxed text-n-slate-11">
            {{ environment.summary }}
          </p>
          <ul v-if="environmentMissing.length" class="space-y-1">
            <li
              v-for="item in environmentMissing"
              :key="item.id"
              class="leading-relaxed text-n-amber-11"
            >
              <span class="font-medium">{{ item.label }}</span>：{{ item.reason }}
              <a
                v-if="item.url"
                :href="item.url"
                target="_blank"
                rel="noopener noreferrer"
                class="underline break-all"
              >
                打开安装页
              </a>
            </li>
          </ul>
          <p v-if="environmentError" class="leading-relaxed text-n-ruby-11">
            {{ environmentError.message }}
            <span v-if="environmentError.hint">（{{ environmentError.hint }}）</span>
          </p>
          <div
            v-if="environment && !environmentReady && environmentAutoPreparable"
            class="flex flex-wrap items-center gap-2"
          >
            <button
              type="button"
              class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="environmentPreparing || environmentLoading"
              @click="prepareEnvironment"
            >
              <span
                v-if="environmentPreparing"
                class="rounded-full border-2 size-3 animate-spin border-white/40 border-t-white"
                aria-hidden="true"
              />
              <span v-else class="i-lucide-plug size-3.5" aria-hidden="true" />
              {{ environmentPreparing ? '正在准备环境…' : '一键准备环境' }}
            </button>
            <span class="text-n-slate-10">
              按清单自动安装缺失依赖，完成后自动发起登录
            </span>
          </div>
          <p
            v-if="environment && !environmentReady && !environmentAutoPreparable"
            class="leading-relaxed text-n-slate-11"
          >
            请先完成上面的缺失项，再点「重新检测环境」；需要人工处理的依赖不会自动安装。
          </p>
          <button
            v-if="environment && !environmentReady && !environmentAutoPreparable"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="environmentLoading"
            @click="loadEnvironment"
          >
            <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
            重新检测环境
          </button>
          <p
            v-if="environmentNotQrReason"
            class="leading-relaxed text-n-amber-11"
          >
            {{ environmentNotQrReason }}
          </p>
        </div>

        <div
          v-if="steps.length || guideLinks.length || (kind === 'form' && instructions)"
          class="space-y-1.5"
        >
          <p class="text-xs font-medium text-n-slate-12">操作步骤</p>
          <ol
            v-if="steps.length"
            class="px-3 py-2 space-y-1.5 text-xs leading-relaxed border rounded-lg list-decimal list-inside border-n-weak bg-n-alpha-1 text-n-slate-11"
          >
            <li v-for="(step, index) in steps" :key="index">{{ step }}</li>
          </ol>
          <p
            v-if="kind === 'form' && instructions"
            class="text-xs leading-relaxed text-n-slate-11"
          >
            {{ instructions }}
          </p>
          <div v-if="guideLinks.length || guideRoute" class="flex flex-wrap gap-2">
            <a
              v-for="link in guideLinks"
              :key="link.url"
              :href="link.url"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            >
              <span class="i-lucide-external-link size-3.5" aria-hidden="true" />
              打开 {{ link.label }}
            </a>
            <RouterLink
              v-if="guideRoute"
              :to="guideRoute"
              class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            >
              <span class="i-lucide-book-open size-3.5" aria-hidden="true" />
              读取图文绑定指南
            </RouterLink>
          </div>
        </div>

        <div
          v-if="errorInfo"
          role="alert"
          class="px-3 py-2 space-y-1 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10"
        >
          <p class="font-mono text-[11px] text-n-ruby-11">
            {{ errorInfo.status ? `HTTP ${errorInfo.status}` : '网络错误' }}
            <span v-if="errorInfo.code"> · {{ errorInfo.code }}</span>
          </p>
          <p class="leading-relaxed break-words text-n-ruby-11">
            {{ errorInfo.message }}
          </p>
          <p
            v-if="errorInfo.hint"
            class="leading-relaxed break-words text-n-slate-11"
          >
            建议：{{ errorInfo.hint }}
          </p>
          <ol
            v-if="errorInfo.steps && errorInfo.steps.length"
            class="pt-1 space-y-1 list-decimal list-inside text-n-slate-11"
          >
            <li v-for="(step, index) in errorInfo.steps" :key="index">
              {{ step }}
            </li>
          </ol>
        </div>

        <!-- form：字段来自 API，secret 掩码 -->
        <template v-if="kind === 'form'">
          <FieldForm
            v-if="formFields.length"
            :key="channel.id"
            :fields="formFields"
            :model-value="values"
            submit-label="提交绑定"
            :loading="submitting"
            :disabled="starting || pollingActive"
            @update:model-value="updateValues"
            @submit="submitForm"
          >
            <template #actions>
              <button
                type="button"
                class="px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
                @click="closeDrawer"
              >
                取消
              </button>
            </template>
          </FieldForm>

          <div v-else class="space-y-3">
            <p class="text-xs leading-relaxed text-n-slate-11">
              适配层未返回该渠道的字段定义（AllBot 目录为空）。可以先发起登录流，按后端返回的字段再填写。
            </p>
            <button
              type="button"
              class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="starting"
              @click="startFlow"
            >
              <span class="i-lucide-plug size-4" aria-hidden="true" />
              {{ starting ? '发起中…' : '发起登录流' }}
            </button>
          </div>
        </template>

        <!-- qr：二维码 + 2 秒轮询 -->
        <template v-else-if="kind === 'qr'">
          <QrPanel
            :image="qrImage"
            :status="status"
            :expires-at="qrExpiresAt"
            :instructions="instructions"
            :loading="starting"
            @refresh="restart"
          />
        </template>

        <!-- browser / external：步骤说明 + 检测 -->
        <template v-else>
          <p
            v-if="instructions"
            class="text-xs leading-relaxed text-n-slate-11"
          >
            {{ instructions }}
          </p>
          <a
            v-if="flow && flow.url"
            :href="flow.url"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1.5 px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          >
            <span class="i-lucide-external-link size-4" aria-hidden="true" />
            打开登录页
          </a>
          <p
            v-if="startBlocked && !flowId"
            class="px-3 py-2 text-xs leading-relaxed border rounded-lg border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11"
          >
            该渠道在 AllBot 侧未声明支持控制台登录流（loginSupported=false）。请按上面的步骤在平台侧完成登录，成功后账号会出现在渠道列表里；也可以点「发起登录流」探测一次。
          </p>
        </template>

        <div
          v-if="flowFailure"
          role="alert"
          class="px-3 py-2 space-y-1 text-xs border rounded-lg"
          :class="FAILURE_TONE[flowFailure.tone].box"
        >
          <p class="font-mono text-[11px]" :class="FAILURE_TONE[flowFailure.tone].text">
            {{ statusLabel }}
          </p>
          <p
            class="leading-relaxed break-words"
            :class="FAILURE_TONE[flowFailure.tone].text"
          >
            {{ flowFailure.message }}
          </p>
          <p
            v-if="flowFailure.hint"
            class="leading-relaxed break-words text-n-slate-11"
          >
            建议：{{ flowFailure.hint }}
          </p>
          <button
            type="button"
            class="mt-1 inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="restart"
          >
            <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
            重新发起
          </button>
        </div>

        <p v-if="checkHint" class="text-xs leading-relaxed text-n-amber-11">
          {{ checkHint }}
        </p>
      </div>

      <footer
        v-if="kind !== 'form'"
        class="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-n-weak"
      >
        <span class="text-xs text-n-slate-10">{{ footerHint }}</span>
        <div class="flex items-center gap-2">
          <button
            v-if="startBlocked && !flowId && kind === 'external'"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            :disabled="starting"
            @click="startFlow"
          >
            <span class="i-lucide-plug size-3.5" aria-hidden="true" />
            发起登录流
          </button>

          <button
            v-if="kind === 'browser' || kind === 'external'"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="checking || starting"
            @click="checkNow"
          >
            <span
              v-if="checking"
              class="rounded-full border-2 size-3 animate-spin border-white/40 border-t-white"
              aria-hidden="true"
            />
            <span v-else class="i-lucide-scan-line size-3.5" aria-hidden="true" />
            {{ checking ? '检测中…' : '我已登录，检测' }}
          </button>

          <button
            v-if="isTerminal"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            :disabled="starting"
            @click="restart"
          >
            <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
            重新发起
          </button>

          <button
            v-if="errorInfo && !isTerminal"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            :disabled="starting"
            @click="restart"
          >
            <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
            重新发起
          </button>

          <button
            type="button"
            class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="closeDrawer"
          >
            取消
          </button>
        </div>
      </footer>
    </aside>
  </div>
</template>
