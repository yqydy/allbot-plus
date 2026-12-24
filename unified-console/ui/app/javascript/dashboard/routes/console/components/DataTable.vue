<script setup>
// Lightweight table with an optional trailing actions column.
//
// Column cells can be overridden with a `cell-<key>` scoped slot
// (`{ row, value, index }`), and row actions go into the `actions` slot
// (`{ row, index }`). The wrapper scrolls horizontally on narrow screens.
import { computed, useSlots } from 'vue';
import EmptyState from './EmptyState.vue';

const props = defineProps({
  columns: { type: Array, default: () => [] },
  rows: { type: Array, default: () => [] },
  rowKey: { type: [String, Function], default: 'id' },
  emptyText: { type: String, default: '暂无数据' },
});

const slots = useSlots();
const hasActions = computed(() => Boolean(slots.actions));
const hasRows = computed(() => Array.isArray(props.rows) && props.rows.length > 0);

const rowKeyOf = (row, index) => {
  if (typeof props.rowKey === 'function') return props.rowKey(row, index);
  const value = row?.[props.rowKey];
  return value === undefined || value === null ? index : value;
};

const cellText = value => {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};
</script>

<template>
  <div v-if="hasRows" class="w-full overflow-x-auto">
    <table class="w-full text-sm border-collapse min-w-[36rem]">
      <thead>
        <tr class="text-xs tracking-wide uppercase text-n-slate-10">
          <th
            v-for="column in columns"
            :key="column.key"
            scope="col"
            class="px-3 py-2 font-medium text-start whitespace-nowrap"
          >
            {{ column.label }}
          </th>
          <th
            v-if="hasActions"
            scope="col"
            class="px-3 py-2 font-medium text-end whitespace-nowrap"
          >
            操作
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="(row, index) in rows"
          :key="rowKeyOf(row, index)"
          class="border-t border-n-weak hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2"
        >
          <td
            v-for="column in columns"
            :key="column.key"
            class="px-3 py-2.5 text-n-slate-11 align-middle"
          >
            <slot
              :name="`cell-${column.key}`"
              :row="row"
              :value="row?.[column.key]"
              :index="index"
            >
              <span class="break-words">{{ cellText(row?.[column.key]) }}</span>
            </slot>
          </td>
          <td v-if="hasActions" class="px-3 py-2.5 text-end">
            <div class="flex items-center justify-end gap-2">
              <slot name="actions" :row="row" :index="index" />
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
  <EmptyState
    v-else
    icon="i-lucide-table-2"
    :title="emptyText"
    description="数据由本地适配层提供，产生数据后会自动出现。"
  />
</template>