// 渠道账号状态共享轮询（T11 追加 #2）：侧边栏的所有渠道条目共用一份响应式
// 快照、一个定时器和一份在途请求，避免每个 ChannelLeaf 各发一次请求。
//
// - 数据：GET /api/console/channels/accounts/status（复用渠道页的 getAccountStatus）
// - 每 20s 轮询；document.visibilityState === 'hidden' 暂停，恢复可见立即刷新
// - 请求失败保留上一次成功快照，不清空、不抛到 UI
// - statusOf(inbox) 按 inbox.additional_attributes.channelId/accountId 匹配
import { ref } from 'vue';
import { getAccountStatus } from '../routes/console/console-api.js';
import {
  ACCOUNT_STATE_TEXT,
  ACCOUNT_STATE_TONE,
  accountStateOf,
  findAccountStatus,
} from '../routes/console/components/channels/channel-helpers.js';

export const ACCOUNT_STATUS_POLL_INTERVAL_MS = 20000;

// 单例快照：所有 ChannelLeaf 通过 statusOf() 读取同一个 ref。
export const accountStatusSnapshot = ref(null);

// 便于脚本/测试注入快照（组件运行时只由轮询写入）。
export function setAccountStatusSnapshot(payload) {
  accountStatusSnapshot.value =
    payload && typeof payload === 'object' ? payload : null;
}

// 按 inbox.additional_attributes.channelId / accountId 匹配当前账号状态。
// 缺 additional_attributes 或匹配不到时返回 null（调用方安静隐藏，不报错）。
// 返回 { state, detail, statusSupported }。
export function statusOf(inbox, source = accountStatusSnapshot.value) {
  const attributes =
    inbox?.additional_attributes || inbox?.additionalAttributes || {};
  const channelId = attributes.channelId ?? attributes.channel_id ?? '';
  const accountId = attributes.accountId ?? attributes.account_id ?? '';
  if (
    !channelId ||
    accountId === undefined ||
    accountId === null ||
    accountId === ''
  ) {
    return null;
  }
  const matched = findAccountStatus(source, channelId, accountId);
  if (!matched) return null;
  return {
    state: accountStateOf(matched),
    detail: typeof matched.detail === 'string' ? matched.detail : '',
    statusSupported: matched.statusSupported !== false,
  };
}

// AllBot 四态标签：online 在线 / offline 离线 / expired 登录失效 / unknown 未检测。
export function statusLabelOf(status) {
  if (!status) return '';
  return ACCOUNT_STATE_TEXT[status.state] || ACCOUNT_STATE_TEXT.unknown;
}

// 圆点/文字色调：online 绿 / offline 灰 / expired 红 / unknown 琥珀。
export function statusToneOf(status) {
  if (!status) return 'amber';
  return ACCOUNT_STATE_TONE[status.state] || 'amber';
}

// 侧边栏可见文案：online 只显示绿点；expired 显示「需重新登录」；
// offline / unknown 显示 AllBot 标签；不支持检测的渠道不显示。
export function sidebarStatusHintOf(status) {
  if (!status || status.statusSupported === false) return '';
  if (status.state === 'online') return '';
  if (status.state === 'expired') return '需重新登录';
  if (status.state === 'offline') return '离线';
  return '未检测';
}

// tooltip（title）= AllBot 标签 + detail。
export function statusTitleOf(status) {
  if (!status) return '';
  const label = statusLabelOf(status);
  return status.detail ? `${label} · ${status.detail}` : label;
}

let timer = null;
let consumers = 0;
let visibilityListenerAttached = false;
let inFlight = false;
let generation = 0;

export async function refreshAccountStatus() {
  if (inFlight) return;
  inFlight = true;
  const currentGeneration = generation;
  try {
    const payload = await getAccountStatus();
    if (currentGeneration !== generation) return;
    if (payload && typeof payload === 'object') {
      accountStatusSnapshot.value = payload;
    }
  } catch (error) {
    // 请求失败（503/网络）保留上一次成功快照，不清空、不打断侧边栏。
  } finally {
    inFlight = false;
  }
}

function clearTimer() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function startTimer() {
  if (timer) return;
  // 标签页隐藏时暂停轮询，恢复可见由 visibilitychange 立即补一次。
  if (
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden'
  ) {
    return;
  }
  timer = setInterval(() => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    refreshAccountStatus();
  }, ACCOUNT_STATUS_POLL_INTERVAL_MS);
}

function handleVisibilityChange() {
  if (typeof document === 'undefined') return;
  if (document.visibilityState === 'hidden') {
    clearTimer();
    return;
  }
  refreshAccountStatus();
  startTimer();
}

// 幂等启动：只有第一个消费者真正挂监听/开定时器，后续调用只是引用计数 +1，
// 保证全局只有一个定时器、同一时刻最多一份请求。
export function ensureAccountStatusStarted() {
  consumers += 1;
  if (consumers > 1) return;
  if (typeof document !== 'undefined' && !visibilityListenerAttached) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    visibilityListenerAttached = true;
  }
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
    refreshAccountStatus();
  }
  startTimer();
}

// 最后一个消费者卸载时清理定时器与 visibility 监听。
export function releaseAccountStatus() {
  if (consumers === 0) return;
  consumers -= 1;
  if (consumers > 0) return;
  generation += 1;
  clearTimer();
  if (typeof document !== 'undefined' && visibilityListenerAttached) {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    visibilityListenerAttached = false;
  }
}
