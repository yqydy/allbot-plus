<script setup>
// Card container used by every console section.
defineProps({
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  // 允许调用方折叠内容区；标题与操作区仍保留。
  bodyVisible: { type: Boolean, default: true },
});
</script>

<template>
  <section
    class="border rounded-xl border-n-weak bg-n-card shadow-sm dark:bg-n-solid-1"
  >
    <header
      v-if="title || description || $slots.actions"
      class="flex flex-wrap items-start justify-between gap-3 px-4 pt-4 sm:px-6"
      :class="bodyVisible ? '' : 'pb-4'"
    >
      <div class="min-w-0">
        <h2 v-if="title" class="text-base font-medium text-n-slate-12">
          {{ title }}
        </h2>
        <p v-if="description" class="mt-1 text-xs text-n-slate-11">
          {{ description }}
        </p>
      </div>
      <div v-if="$slots.actions" class="flex flex-wrap items-center gap-2">
        <slot name="actions" />
      </div>
    </header>
    <div v-if="bodyVisible" class="px-4 py-4 sm:px-6">
      <slot />
    </div>
  </section>
</template>
