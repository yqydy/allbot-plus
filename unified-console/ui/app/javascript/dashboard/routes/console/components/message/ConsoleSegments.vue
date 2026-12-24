<script setup>
// Renders rich AllBot message segments for the unified console.
//
// Data contract (already camelCased by `useCamelCase` before it reaches the
// bubble): `content_attributes.console_segments` and
// `content_attributes.console_quote`.
//
// Every value goes through text interpolation (never `v-html`) and every URL is
// validated with `new URL()` and restricted to http(s), so arbitrary payloads
// can not inject markup or `javascript:` links. Unknown segment types degrade
// to a grey "unsupported" bar instead of breaking the bubble.
import { computed } from 'vue';
import ConsoleSegmentFields from './ConsoleSegmentFields.vue';

const props = defineProps({
  segments: {
    type: Array,
    default: () => [],
  },
  quote: {
    type: Object,
    default: null,
  },
});

const MAX_TEXT_LENGTH = 600;
const MAX_FIELD_ROWS = 12;
const MAX_BUTTONS = 3;
const MAX_FLATTEN_DEPTH = 3;
const MAX_FLATTEN_KEYS = 24;
const QUOTE_SCHEMA_PATTERN = /\.quote\.v1$/i;
// Segment types that the bubble already renders elsewhere: `text` is the body,
// media types are handled by AttachmentChips / the gallery.
const INLINE_TYPES = new Set(['text', 'image', 'video', 'audio', 'file']);

const isObject = value =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const truncate = (value, maxLength) =>
  value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;

// Only accept primitives for labels/titles; objects would render as "[object
// Object]" and are useless inside a quote/headline.
const toLabel = (value, maxLength = MAX_TEXT_LENGTH) => {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return truncate(String(value), maxLength);
  }
  if (typeof value !== 'string') return '';
  return truncate(value.trim(), maxLength);
};

// Safe stringification for arbitrary payload values (custom segments, card
// fields). Never throws on cyclic objects.
const toDisplayValue = (value, maxLength = 200) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return truncate(value.trim(), maxLength);
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return '';
    return truncate(serialized, maxLength);
  } catch {
    return '';
  }
};

const httpUrl = value => {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
};

// Card images may point at a same-origin media proxy path (e.g.
// `/api/console/media/upload/...`) in addition to absolute http(s) URLs.
const mediaUrl = value => {
  const absolute = httpUrl(value);
  if (absolute) return absolute;
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  return /^\/(?!\/)/.test(raw) ? raw : '';
};

// Resolve an AMS media ref (`{ kind: 'url' | 'uploadId' | ... }`) the same way
// the adapter does. Only http(s) URLs and the adapter-guaranteed proxy paths
// are produced; `native` refs need a message uuid + segment index that a card
// block does not carry, so they degrade to no image.
const resolveMediaRef = media => {
  if (!isObject(media)) return '';
  const kind = typeof media.kind === 'string' ? media.kind : '';
  const url = httpUrl(media.url);
  if (url) return url;
  const uploadId =
    typeof media.uploadId === 'string' ? media.uploadId.trim() : '';
  if (uploadId && (kind === 'uploadId' || !kind)) {
    return `/api/console/media/upload/${encodeURIComponent(uploadId)}`;
  }
  return '';
};

const domainOf = url => {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
};

const toCoordinate = (value, min, max) => {
  const parsed =
    typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) return null;
  if (parsed < min || parsed > max) return null;
  return parsed;
};

const formatCoordinate = value => {
  const fixed = value.toFixed(6);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/0+$/, '').replace(/\.$/, '');
};

const isQuoteSchema = schema =>
  typeof schema === 'string' && QUOTE_SCHEMA_PATTERN.test(schema.trim());

const pickLabel = (sources, keys, maxLength) => {
  for (const source of sources) {
    if (!isObject(source)) continue;
    for (const key of keys) {
      const label = toLabel(source[key], maxLength);
      if (label) return label;
    }
  }
  return '';
};

// `console_quote` is `{ user, text, fallback }`; a raw custom quote segment
// keeps the original AllBot payload (`{ quoteUser, quoteText }`).
const normalizeQuote = source => {
  if (!isObject(source)) return null;
  const payload = isObject(source.payload) ? source.payload : {};
  const user = pickLabel([source, payload], ['user', 'quoteUser', 'senderName'], 80);
  const text = pickLabel(
    [source, payload],
    ['text', 'quoteText', 'content'],
    MAX_TEXT_LENGTH
  );
  const fallback = pickLabel(
    [source, payload],
    ['fallback', 'fallbackText'],
    MAX_TEXT_LENGTH
  );
  const resolvedText = text || fallback;
  if (!resolvedText && !user) return null;
  return {
    user: user || '引用消息',
    text: resolvedText,
    // `fallback` already carries the full `[引用 x] ...` string in most
    // payloads; when we had to fall back to it the user name may repeat, which
    // is acceptable for degraded data.
    isFallback: !text && Boolean(fallback),
  };
};

const segmentList = computed(() =>
  Array.isArray(props.segments) ? props.segments.filter(isObject) : []
);

const quoteSegment = computed(() =>
  segmentList.value.find(
    segment =>
      String(segment.type || '').toLowerCase() === 'custom' &&
      isQuoteSchema(segment.schema)
  )
);

const quoteModel = computed(
  () => normalizeQuote(props.quote) || normalizeQuote(quoteSegment.value)
);

const normalizeFields = fields => {
  if (Array.isArray(fields)) {
    return fields
      .filter(isObject)
      .map(field => ({
        label: toLabel(field.label ?? field.name ?? field.key, 60),
        value: toDisplayValue(field.value ?? field.text ?? field.content),
      }))
      .filter(row => row.label || row.value)
      .slice(0, MAX_FIELD_ROWS);
  }
  if (isObject(fields)) {
    return Object.entries(fields)
      .slice(0, MAX_FIELD_ROWS)
      .map(([label, value]) => ({ label, value: toDisplayValue(value) }))
      .filter(row => row.label || row.value);
  }
  return [];
};

const flattenPayload = value => {
  const rows = [];
  const walk = (node, path, depth) => {
    if (rows.length >= MAX_FLATTEN_KEYS) return;
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      if (depth >= MAX_FLATTEN_DEPTH) {
        rows.push({ label: path || 'value', value: toDisplayValue(node) });
        return;
      }
      node.slice(0, 8).forEach((item, index) => {
        if (rows.length >= MAX_FLATTEN_KEYS) return;
        const childPath = `${path}[${index}]`;
        walk(item, childPath, depth + 1);
      });
      return;
    }
    if (isObject(node)) {
      if (depth >= MAX_FLATTEN_DEPTH) {
        rows.push({ label: path || 'value', value: toDisplayValue(node) });
        return;
      }
      Object.entries(node).forEach(([key, item]) => {
        if (rows.length >= MAX_FLATTEN_KEYS) return;
        const childPath = path ? `${path}.${key}` : key;
        walk(item, childPath, depth + 1);
      });
      return;
    }
    rows.push({ label: path || 'value', value: toDisplayValue(node) });
  };
  walk(value, '', 0);
  return rows.filter(row => row.label || row.value);
};

const normalizeButtons = card => {
  const buttons = [];
  const push = (label, url) => {
    const href = httpUrl(url);
    if (!href) return;
    const alreadyAdded = buttons.some(
      button => button.url === href && button.label === (toLabel(label, 30) || '打开链接')
    );
    if (alreadyAdded) return;
    buttons.push({ label: toLabel(label, 30) || '打开链接', url: href });
  };
  if (Array.isArray(card.buttons)) {
    card.buttons.forEach(button => {
      if (isObject(button)) push(button.label ?? button.title, button.url ?? button.href);
    });
  }
  if (Array.isArray(card.actions)) {
    card.actions.forEach(action => {
      if (isObject(action)) push(action.label ?? action.title, action.url ?? action.href);
    });
  }
  push(card.buttonLabel ?? card.actionLabel, card.url);
  return buttons.slice(0, MAX_BUTTONS);
};

const normalizeBlocks = card => {
  if (!Array.isArray(card.blocks)) return [];
  return card.blocks
    .slice(0, 20)
    .map((block, index) => {
      if (!isObject(block)) return null;
      const type = String(block.type || '').toLowerCase();

      if (type === 'text') {
        const text = toLabel(block.text, 600);
        return text ? { key: `text-${index}`, type: 'text', text } : null;
      }
      if (type === 'fields') {
        const fields = normalizeFields(block.fields);
        return fields.length
          ? { key: `fields-${index}`, type: 'fields', fields }
          : null;
      }
      if (type === 'image') {
        const url =
          resolveMediaRef(block.media) || mediaUrl(block.url);
        return url ? { key: `image-${index}`, type: 'image', url } : null;
      }
      if (type === 'divider') {
        return { key: `divider-${index}`, type: 'divider' };
      }
      if (type === 'link') {
        const url = httpUrl(block.url);
        if (!url) return null;
        return {
          key: `link-${index}`,
          type: 'link',
          url,
          label: toLabel(block.label ?? block.title, 30) || '打开链接',
        };
      }
      // Unknown block types are surfaced instead of being silently dropped.
      return {
        key: `unsupported-${index}`,
        type: 'unsupported',
        summary: toLabel(block.type, 40) || 'block',
      };
    })
    .filter(Boolean);
};

const renderSegments = computed(() =>
  segmentList.value.reduce((items, segment, index) => {
    const type = String(segment.type || '').toLowerCase();
    const key = `${type || 'unknown'}-${index}`;

    if (!type || INLINE_TYPES.has(type)) return items;
    // A custom quote is rendered by the dedicated quote block, never twice.
    if (type === 'custom' && isQuoteSchema(segment.schema)) return items;

    if (type === 'link') {
      const url = httpUrl(segment.url);
      const title =
        toLabel(segment.title, 160) || toLabel(segment.description, 160) || url;
      const description = toLabel(segment.description, 300);
      items.push({
        key,
        type: 'link',
        url,
        title: title || '链接',
        description: description && description !== title ? description : '',
        domain: url ? domainOf(url) : '',
        linkAttrs: url
          ? {
              href: url,
              target: '_blank',
              rel: 'noopener noreferrer nofollow',
            }
          : {},
      });
      return items;
    }

    if (type === 'location') {
      const latitude = toCoordinate(segment.latitude ?? segment.lat, -90, 90);
      const longitude = toCoordinate(segment.longitude ?? segment.lng ?? segment.lon, -180, 180);
      const hasCoordinates = latitude !== null && longitude !== null;
      items.push({
        key,
        type: 'location',
        title:
          toLabel(segment.title, 160) ||
          toLabel(segment.name, 160) ||
          '位置',
        coordsText: hasCoordinates
          ? `${formatCoordinate(latitude)}, ${formatCoordinate(longitude)}`
          : '',
        mapUrl: hasCoordinates
          ? `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}`
          : '',
      });
      return items;
    }

    if (type === 'card') {
      const fields = normalizeFields(segment.fields);
      const text = toLabel(segment.text ?? segment.description, 600);
      const title = toLabel(segment.title, 160);
      const buttons = normalizeButtons(segment);
      const blocks = normalizeBlocks(segment);
      const imageUrl =
        mediaUrl(
          segment.imageUrl ??
            segment.image ??
            segment.thumbUrl ??
            segment.mediaUrl
        ) ||
        mediaUrl(segment.dataUrl) ||
        resolveMediaRef(segment.media);
      if (
        !title &&
        !text &&
        !fields.length &&
        !blocks.length &&
        !imageUrl &&
        !buttons.length
      ) {
        items.push({ key, type: 'unsupported', summary: '卡片内容为空' });
        return items;
      }
      items.push({
        key,
        type: 'card',
        title,
        text,
        imageUrl,
        fields,
        blocks,
        buttons,
      });
      return items;
    }

    if (type === 'emoji') {
      const alt = toLabel(
        segment.alt ?? segment.text ?? segment.emoji,
        16
      );
      if (alt) items.push({ key, type: 'emoji', alt });
      return items;
    }

    if (type === 'mention' || type === 'mention_all') {
      const raw = toLabel(
        segment.name ?? segment.text ?? segment.userName ?? segment.nickname,
        40
      );
      const fallback = type === 'mention_all' ? '所有人' : '成员';
      const name = raw || fallback;
      items.push({
        key,
        type: 'mention',
        label: name.startsWith('@') ? name : `@${name}`,
      });
      return items;
    }

    if (type === 'custom') {
      const payloadRows = flattenPayload(segment.payload);
      const fallback = toLabel(
        segment.fallbackText ?? segment.fallback,
        600
      );
      const description =
        toLabel(segment.description, 160) ||
        toLabel(segment.schema, 120) ||
        '自定义消息';
      if (!payloadRows.length && !fallback) {
        items.push({ key, type: 'unsupported', summary: description });
        return items;
      }
      items.push({
        key,
        type: 'custom',
        title: description,
        fields: payloadRows,
        fallback,
      });
      return items;
    }

    // `unsupported` and any unknown future type.
    const summary =
      toLabel(segment.summary, 200) ||
      toLabel(segment.description, 200) ||
      toLabel(segment.nativeType, 80) ||
      type ||
      '该消息类型';
    items.push({ key, type: 'unsupported', summary });
    return items;
  }, [])
);

const hasContent = computed(
  () => Boolean(quoteModel.value) || renderSegments.value.length > 0
);
</script>

<template>
  <div
    v-if="hasContent"
    class="flex flex-col gap-2"
    :class="renderSegments.length ? 'min-w-[16rem]' : 'min-w-0'"
  >
    <figure
      v-if="quoteModel"
      data-console-quote="true"
      class="py-1.5 pl-2.5 pr-2 m-0 border-l-2 rounded-r-lg border-n-weak bg-n-alpha-1"
    >
      <figcaption class="text-xs font-medium truncate text-n-slate-11">
        {{ quoteModel.user }}
      </figcaption>
      <blockquote
        class="p-0 mt-0.5 text-sm break-words whitespace-pre-wrap text-n-slate-12 line-clamp-3"
      >
        {{ quoteModel.text }}
      </blockquote>
    </figure>

    <template v-for="item in renderSegments" :key="item.key">
      <!-- Link preview -->
      <component
        :is="item.url ? 'a' : 'div'"
        v-if="item.type === 'link'"
        v-bind="item.linkAttrs"
        data-console-segment="link"
        class="block w-full min-w-0 px-3 py-2 border rounded-xl border-n-weak bg-n-alpha-1"
        :class="item.url ? 'hover:bg-n-alpha-2 transition-colors' : ''"
      >
        <div class="flex items-start min-w-0 gap-2">
          <span
            class="mt-0.5 i-lucide-link size-4 shrink-0 text-n-slate-10"
            aria-hidden="true"
          />
          <div class="min-w-0">
            <div
              class="text-sm font-medium break-words text-n-slate-12 line-clamp-2"
            >
              {{ item.title }}
            </div>
            <p
              v-if="item.description"
              class="p-0 mt-0.5 mb-0 text-xs break-words text-n-slate-11 line-clamp-2"
            >
              {{ item.description }}
            </p>
            <div class="flex items-center gap-1 mt-1 text-xs text-n-slate-11">
              <span v-if="item.domain" class="truncate">{{ item.domain }}</span>
              <span v-else class="text-n-slate-10">链接不可用</span>
              <span
                v-if="item.url"
                class="i-lucide-arrow-up-right size-3 shrink-0"
                aria-hidden="true"
              />
            </div>
          </div>
        </div>
      </component>

      <!-- Location -->
      <div
        v-else-if="item.type === 'location'"
        data-console-segment="location"
        class="w-full min-w-0 px-3 py-2 border rounded-xl border-n-weak bg-n-alpha-1"
      >
        <div class="flex items-start min-w-0 gap-2">
          <span
            class="mt-0.5 i-lucide-map-pin size-4 shrink-0 text-n-slate-10"
            aria-hidden="true"
          />
          <div class="min-w-0">
            <div
              class="text-sm font-medium break-words text-n-slate-12 line-clamp-2"
            >
              {{ item.title }}
            </div>
            <div
              v-if="item.coordsText"
              class="mt-0.5 font-mono text-xs tabular-nums text-n-slate-11"
            >
              {{ item.coordsText }}
            </div>
            <a
              v-if="item.mapUrl"
              :href="item.mapUrl"
              target="_blank"
              rel="noopener noreferrer nofollow"
              class="inline-flex items-center gap-1 mt-1 text-xs underline text-n-slate-11 underline-offset-2 hover:text-n-slate-12"
            >
              在 OpenStreetMap 中打开
              <span
                class="i-lucide-arrow-up-right size-3 shrink-0"
                aria-hidden="true"
              />
            </a>
            <div v-else class="mt-1 text-xs text-n-slate-10">坐标无效</div>
          </div>
        </div>
      </div>

      <!-- Rich card -->
      <div
        v-else-if="item.type === 'card'"
        data-console-segment="card"
        class="w-full min-w-0 overflow-hidden border rounded-xl border-n-weak bg-n-alpha-1"
      >
        <img
          v-if="item.imageUrl"
          :src="item.imageUrl"
          alt=""
          loading="lazy"
          referrerpolicy="no-referrer"
          class="object-cover w-full h-36"
        />
        <div class="px-3 py-2">
          <div
            v-if="item.title"
            class="text-sm font-medium break-words text-n-slate-12"
          >
            {{ item.title }}
          </div>
          <p
            v-if="item.text"
            class="p-0 mt-1 mb-0 text-sm break-words whitespace-pre-wrap text-n-slate-11 line-clamp-6"
          >
            {{ item.text }}
          </p>
          <ConsoleSegmentFields
            v-if="item.fields.length"
            :fields="item.fields"
            class="mt-2"
          />
          <template v-if="item.blocks.length">
            <template v-for="block in item.blocks" :key="block.key">
              <p
                v-if="block.type === 'text'"
                class="p-0 mt-2 mb-0 text-sm break-words whitespace-pre-wrap text-n-slate-11"
              >
                {{ block.text }}
              </p>
              <ConsoleSegmentFields
                v-else-if="block.type === 'fields'"
                :fields="block.fields"
                class="mt-2"
              />
              <img
                v-else-if="block.type === 'image'"
                :src="block.url"
                alt=""
                loading="lazy"
                referrerpolicy="no-referrer"
                class="object-cover w-full mt-2 rounded-lg h-36"
              />
              <hr
                v-else-if="block.type === 'divider'"
                class="my-2 border-n-weak"
              />
              <a
                v-else-if="block.type === 'link'"
                :href="block.url"
                target="_blank"
                rel="noopener noreferrer nofollow"
                class="block w-full px-3 py-1.5 mt-2 text-xs text-center border rounded-lg border-n-weak bg-n-alpha-2 text-n-slate-12 hover:bg-n-alpha-3"
              >
                {{ block.label }}
              </a>
              <div v-else class="mt-2 text-xs text-n-slate-10">
                暂不支持：{{ block.summary }}
              </div>
            </template>
          </template>
          <div v-if="item.buttons.length" class="flex flex-col gap-1.5 mt-2">
            <a
              v-for="(button, buttonIndex) in item.buttons"
              :key="buttonIndex"
              :href="button.url"
              target="_blank"
              rel="noopener noreferrer nofollow"
              class="block w-full px-3 py-1.5 text-xs text-center border rounded-lg border-n-weak bg-n-alpha-2 text-n-slate-12 hover:bg-n-alpha-3"
            >
              {{ button.label }}
            </a>
          </div>
        </div>
      </div>

      <!-- Emoji -->
      <div
        v-else-if="item.type === 'emoji'"
        data-console-segment="emoji"
        role="img"
        :aria-label="item.alt"
        class="self-start text-4xl leading-none"
      >
        {{ item.alt }}
      </div>

      <!-- Mention -->
      <span
        v-else-if="item.type === 'mention'"
        data-console-segment="mention"
        class="self-start inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-full bg-n-alpha-3 text-n-slate-12"
      >
        {{ item.label }}
      </span>

      <!-- Custom (non-quote) segment -->
      <div
        v-else-if="item.type === 'custom'"
        data-console-segment="custom"
        class="w-full min-w-0 px-3 py-2 border rounded-xl border-n-weak bg-n-alpha-1"
      >
        <div class="flex items-start min-w-0 gap-2">
          <span
            class="mt-0.5 i-lucide-puzzle size-3.5 shrink-0 text-n-slate-10"
            aria-hidden="true"
          />
          <div class="min-w-0">
            <div class="text-xs font-medium break-words text-n-slate-11">
              {{ item.title }}
            </div>
            <ConsoleSegmentFields
              v-if="item.fields.length"
              :fields="item.fields"
              stacked
              class="mt-1.5"
            />
            <p
              v-if="item.fallback"
              class="p-0 mt-1.5 mb-0 text-sm break-words whitespace-pre-wrap text-n-slate-11 line-clamp-4"
            >
              {{ item.fallback }}
            </p>
          </div>
        </div>
      </div>

      <!-- Unsupported / unknown -->
      <div
        v-else
        data-console-segment="unsupported"
        class="w-full min-w-0 px-3 py-1.5 text-xs break-words rounded-lg bg-n-alpha-2 text-n-slate-11"
      >
        暂不支持：{{ item.summary }}
      </div>
    </template>
  </div>
</template>
