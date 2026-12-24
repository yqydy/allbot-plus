<script setup>
// 定时发送渠道消息：列表 / 新建与编辑 / 立即发送 / 暂停恢复 / 删除。
//
// 任务与发送计划由适配层管理（/api/console/scheduled-messages），到点通过
// AllBot 发送固定文本消息到所选渠道会话；不再调用 SkyBot 的通用调度任务。
import { computed, ref } from 'vue';

import ConfirmButton from '../components/ConfirmButton.vue';
import ConsolePage from '../components/ConsolePage.vue';
import DataTable from '../components/DataTable.vue';
import EmptyState from '../components/EmptyState.vue';
import SectionCard from '../components/SectionCard.vue';
import StatusPill from '../components/StatusPill.vue';
import SkybotNotice from '../components/skybot/SkybotNotice.vue';
import SkybotToast from '../components/skybot/SkybotToast.vue';
import { useToast } from '../components/skybot/use-toast';
import { errorText } from '../components/skybot/skybot-helpers';
import ScheduledMessageDrawer from '../components/scheduled-messages/ScheduledMessageDrawer.vue';
import { api, describeError, formatTime, truncate, usePolling } from '../console-api';

const COLUMNS = [
  { key: 'content', label: '消息内容' },
  { key: 'target', label: '渠道 / 会话' },
  { key: 'schedule', label: '发送时间' },
  { key: 'status', label: '状态' },
  { key: 'lastRun', label: '最近发送' },
];

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const { items: toasts, push: pushToast, dismiss: dismissToast } = useToast();

const {
  data: listData,
  error: pollError,
  loading,
  refresh,
} = usePolling(async () => {
  const payload = await api.get('/api/console/scheduled-messages');
  return { tasks: Array.isArray(payload?.tasks) ? payload.tasks : [] };
}, 5000);

const tasks = computed(() => listData.value?.tasks ?? []);
const pageError = computed(() => {
  if (pollError.value && !listData.value) return describeError(pollError.value);
  return '';
});
const refreshError = computed(() =>
  pollError.value && listData.value ? describeError(pollError.value) : ''
);

const scheduleText = task => {
  const type = String(task?.scheduleType || '');
  if (type === 'once') return `单次 · ${formatTime(task.runAt)}`;
  if (type === 'daily') return `每天 ${task.timeOfDay || '—'}`;
  if (type === 'weekly') {
    return `每${WEEKDAY_LABELS[Number(task.weekday)] || '周一'} ${task.timeOfDay || '—'}`;
  }
  return '—';
};

const nextRunText = task => {
  if (!task?.enabled) return '';
  return Number.isFinite(Number(task.nextRunAt))
    ? `下次：${formatTime(task.nextRunAt)}`
    : '';
};

const statusOf = task => {
  if (task.enabled) return { status: 'online', label: '生效中' };
  if (task.scheduleType === 'once' && !task.nextRunAt && task.lastRunAt) {
    return task.lastStatus === 'failed'
      ? { status: 'error', label: '发送失败' }
      : { status: 'offline', label: '已发送' };
  }
  return { status: 'pending', label: '已暂停' };
};

const lastRunText = task => {
  if (!task.lastRunAt) return '—';
  const time = formatTime(task.lastRunAt);
  if (task.lastStatus === 'failed') return `${time} · 失败`;
  return `${time} · 成功`;
};

const busy = ref('');
const busyAction = ref('');

const runNow = async task => {
  busy.value = task.id;
  busyAction.value = 'run';
  try {
    await api.post(`/api/console/scheduled-messages/${encodeURIComponent(task.id)}/run`);
    pushToast('已发送，结果见“最近发送”', 'success');
    refresh();
  } catch (error) {
    pushToast(errorText(error), 'error');
    refresh();
  } finally {
    busy.value = '';
    busyAction.value = '';
  }
};

const togglePause = async task => {
  const paused = statusOf(task).label === '已暂停';
  busy.value = task.id;
  busyAction.value = paused ? 'resume' : 'pause';
  try {
    await api.post(
      `/api/console/scheduled-messages/${encodeURIComponent(task.id)}/${paused ? 'resume' : 'pause'}`
    );
    pushToast(paused ? '任务已恢复' : '任务已暂停', 'success');
    refresh();
  } catch (error) {
    pushToast(errorText(error), 'error');
  } finally {
    busy.value = '';
    busyAction.value = '';
  }
};

const deletingId = ref('');
const deleteTask = async task => {
  deletingId.value = task.id;
  try {
    await api.del(`/api/console/scheduled-messages/${encodeURIComponent(task.id)}`);
    pushToast('定时发送任务已删除', 'success');
    refresh();
  } catch (error) {
    pushToast(errorText(error), 'error');
  } finally {
    deletingId.value = '';
  }
};

// ------------------------------------------------------------------ 新建 / 编辑
const drawerOpen = ref(false);
const editingTask = ref(null);

const openCreate = () => {
  editingTask.value = null;
  drawerOpen.value = true;
};

const openEdit = task => {
  editingTask.value = task;
  drawerOpen.value = true;
};

const onSaved = () => {
  drawerOpen.value = false;
  pushToast(editingTask.value ? '定时发送已更新' : '定时发送已创建', 'success');
  editingTask.value = null;
  refresh();
};
</script>

<template>
  <ConsolePage
    title="定时发送"
    description="按设定时间向渠道会话发送固定消息；时间、渠道账号和消息内容都可以修改。"
    :loading="!listData && loading"
    :error="pageError"
    @retry="refresh"
  >
    <template #actions>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="refresh"
      >
        <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
        刷新
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="openCreate"
      >
        <span class="i-lucide-plus size-4" aria-hidden="true" />
        新建定时发送
      </button>
    </template>

    <div class="space-y-4">
      <SkybotNotice
        v-if="refreshError"
        tone="warn"
        title="任务列表刷新失败"
        :message="refreshError"
      />

      <SectionCard
        title="发送列表"
        description="到点由本地适配层通过 AllBot 发送固定文本消息；任务保存在本机，重启后仍有效。"
      >
        <template #actions>
          <button
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="openCreate"
          >
            <span class="i-lucide-plus size-3.5" aria-hidden="true" />
            新建定时发送
          </button>
        </template>

        <div v-if="!listData && loading" class="space-y-2" aria-busy="true">
          <div v-for="index in 3" :key="index" class="h-9 rounded-lg bg-n-alpha-2 animate-pulse" />
          <span class="sr-only">正在加载定时发送…</span>
        </div>

        <DataTable
          v-else-if="tasks.length"
          :columns="COLUMNS"
          :rows="tasks"
          row-key="id"
          empty-text="还没有定时发送任务"
        >
          <template #cell-content="{ row }">
            <div class="min-w-0 max-w-sm">
              <p
                class="text-sm break-words whitespace-pre-wrap text-n-slate-12"
                :title="row.content"
              >
                {{ truncate(row.content, 80) }}
              </p>
              <p class="mt-0.5 font-mono text-[11px] break-all text-n-slate-10">
                {{ truncate(row.id, 18) }}
              </p>
            </div>
          </template>

          <template #cell-target="{ row }">
            <div class="min-w-0 max-w-xs text-xs">
              <p class="break-words text-n-slate-11">
                {{ row.channelName || '未记录渠道' }}
              </p>
              <p class="mt-0.5 break-words text-n-slate-10">
                会话：{{ row.targetName || truncate(row.conversationId, 24) }}
              </p>
            </div>
          </template>

          <template #cell-schedule="{ row }">
            <div class="min-w-0 text-xs">
              <p class="whitespace-nowrap text-n-slate-11">
                {{ scheduleText(row) }}
              </p>
              <p
                v-if="nextRunText(row)"
                class="mt-0.5 whitespace-nowrap text-n-slate-10"
              >
                {{ nextRunText(row) }}
              </p>
            </div>
          </template>

          <template #cell-status="{ row }">
            <StatusPill :status="statusOf(row).status" :label="statusOf(row).label" />
          </template>

          <template #cell-lastRun="{ row }">
            <div class="min-w-0 max-w-xs text-xs">
              <p
                class="whitespace-nowrap"
                :class="
                  row.lastStatus === 'failed'
                    ? 'text-n-ruby-11'
                    : 'text-n-slate-11'
                "
              >
                {{ lastRunText(row) }}
              </p>
              <p
                v-if="row.lastStatus === 'failed' && row.lastError"
                class="mt-0.5 break-words text-[11px] text-n-ruby-11"
                :title="row.lastError"
              >
                {{ truncate(row.lastError, 60) }}
              </p>
            </div>
          </template>

          <template #actions="{ row }">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="busy === row.id"
              @click="openEdit(row)"
            >
              <span class="i-lucide-pencil size-3.5" aria-hidden="true" />
              编辑
            </button>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="busy === row.id"
              @click="runNow(row)"
            >
              <span class="i-lucide-send size-3.5" aria-hidden="true" />
              {{ busy === row.id && busyAction === 'run' ? '发送中…' : '立即发送' }}
            </button>
            <button
              v-if="statusOf(row).label === '已暂停'"
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="busy === row.id"
              @click="togglePause(row)"
            >
              <span class="i-lucide-circle-play size-3.5" aria-hidden="true" />
              {{ busy === row.id && busyAction === 'resume' ? '恢复中…' : '恢复' }}
            </button>
            <button
              v-else-if="row.enabled"
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="busy === row.id"
              @click="togglePause(row)"
            >
              <span class="i-lucide-pause size-3.5" aria-hidden="true" />
              {{ busy === row.id && busyAction === 'pause' ? '暂停中…' : '暂停' }}
            </button>
            <ConfirmButton
              danger
              title="删除定时发送"
              :message="`删除这条定时发送后不再自动发送，确定删除吗？`"
              :disabled="deletingId === row.id"
              :confirm-label="deletingId === row.id ? '删除中…' : '删除'"
              @confirm="deleteTask(row)"
            >
              删除
            </ConfirmButton>
          </template>
        </DataTable>

        <EmptyState
          v-else
          icon="i-lucide-clock"
          title="还没有定时发送"
          description="新建后选择渠道账号与会话，填写固定消息和发送时间，到点自动发送。"
        >
          <template #actions>
            <button
              type="button"
              class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openCreate"
            >
              <span class="i-lucide-plus size-4" aria-hidden="true" />
              新建定时发送
            </button>
          </template>
        </EmptyState>
      </SectionCard>

      <p class="text-xs leading-relaxed text-n-slate-10">
        单次任务发送后自动停用；每天 / 每周任务发送后按计划继续。暂停的任务不会触发。「立即发送」成功后同样消耗当前这一次计划：单次任务随即完成，每天 / 每周任务顺延到下一次计划时间，因此不会重复发送；发送失败时保留原计划。
      </p>
    </div>

    <ScheduledMessageDrawer
      :open="drawerOpen"
      :task="editingTask"
      @close="drawerOpen = false"
      @saved="onSaved"
    />

    <SkybotToast :items="toasts" @dismiss="dismissToast" />
  </ConsolePage>
</template>
