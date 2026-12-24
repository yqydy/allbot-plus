<script setup>
// Small key/value list shared by card fields, card `fields` blocks and custom
// segment payloads. Values are already stringified by ConsoleSegments.
defineProps({
  fields: {
    type: Array,
    default: () => [],
  },
  // Custom payloads use long dotted keys (`battery.level`); stack them above the
  // value so the key stays readable instead of breaking mid-word.
  stacked: {
    type: Boolean,
    default: false,
  },
});
</script>

<template>
  <dl v-if="fields.length" class="mb-0 space-y-1">
    <div
      v-for="(field, index) in fields"
      :key="index"
      class="text-xs"
      :class="stacked ? 'flex flex-col gap-0.5' : 'flex gap-2'"
    >
      <dt
        class="font-normal break-words text-n-slate-10"
        :class="stacked ? '' : 'max-w-[45%] shrink-0'"
      >
        {{ field.label }}
      </dt>
      <dd class="min-w-0 m-0 break-words text-n-slate-12">
        {{ field.value }}
      </dd>
    </div>
  </dl>
</template>
