// 消息图片预览：KOOK 外链不带 Referer、HEIC 降级提示/原文件入口与重试预加载。
// 纯函数与假 Image 构造器直接在 node:test 中验证；组件接线/模板用源码断言与
// @vue/compiler-sfc 编译校验，不依赖真实服务或真实图片数据。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  imageDownloadNameOf,
  imageSourceOf,
  loadImageOnce,
  loadImageWithRetry,
  unsupportedImageKindOf,
} from '../ui/app/javascript/dashboard/components-next/message/helpers/imagePreview.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MESSAGE_DIR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/components-next/message'
);
const read = relative => readFileSync(path.join(MESSAGE_DIR, relative), 'utf8');

const IMAGE_HELPER = read('helpers/imagePreview.js');
const IMAGE_BUBBLE = read('bubbles/Image.vue');
const IMAGE_CHIP = read('chips/Image.vue');
const IG_STORY = read('bubbles/InstagramStory.vue');
const WA_REFERRAL = read('bubbles/Text/WhatsappReferral.vue');

const IGNORED_DIRS = new Set(['stories', 'fixtures', 'specs']);
const collectProductionFiles = (dir, predicate) => {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      files.push(
        ...collectProductionFiles(path.join(dir, entry.name), predicate)
      );
    } else if (predicate(entry.name, path.join(dir, entry.name))) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
};

// 可注入的假 Image：按创建顺序统计尝试次数；可记录 referrerPolicy/src 设置顺序。
const createFakeImage = ({ failUntil = 0, events = [] } = {}) => {
  let created = 0;
  return class FakeImage {
    constructor() {
      created += 1;
      this.attempt = created;
      this.onload = null;
      this.onerror = null;
      this._referrerPolicy = undefined;
    }

    set referrerPolicy(value) {
      this._referrerPolicy = value;
      events.push(`referrerPolicy:${value}`);
    }

    get referrerPolicy() {
      return this._referrerPolicy;
    }

    set src(value) {
      events.push(`src:${value}`);
      const shouldFail = this.attempt <= failUntil;
      queueMicrotask(() => {
        if (shouldFail) this.onerror?.();
        else this.onload?.();
      });
    }

    get src() {
      return '';
    }
  };
};

test('imageSourceOf：dataUrl 优先并保留旧外链字段回退', () => {
  assert.equal(
    imageSourceOf({ dataUrl: ' /a ', thumbUrl: '/b', fileUrl: '/c' }),
    '/a'
  );
  assert.equal(imageSourceOf({ thumbUrl: ' /b ' }), '/b');
  assert.equal(imageSourceOf({ fileUrl: '/c' }), '/c');
  assert.equal(
    imageSourceOf({ externalUrl: 'https://example.com/a.png' }),
    'https://example.com/a.png'
  );
  assert.equal(imageSourceOf({ dataUrl: 123, fileUrl: '/c' }), '/c');
  assert.equal(imageSourceOf({}), '');
  assert.equal(imageSourceOf(null), '');
  assert.equal(imageSourceOf(undefined), '');
});

test('unsupportedImageKindOf：按 MIME/文件名/URL 识别 HEIC/HEIF，其它图片不误判', () => {
  for (const mime of [
    'image/heic',
    'image/heif',
    'image/heic-sequence',
    'image/heif-sequence',
    'image/heic; charset=binary',
    'IMAGE/HEIC',
  ]) {
    assert.equal(
      unsupportedImageKindOf({ contentType: mime }),
      'heic',
      `MIME ${mime} 应识别为 HEIC`
    );
  }
  assert.equal(unsupportedImageKindOf({ content_type: 'image/heic' }), 'heic');
  assert.equal(unsupportedImageKindOf({ mime: 'image/heif' }), 'heic');

  // 正常/可解码图片保持可预览。
  for (const mime of [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/avif',
  ]) {
    assert.equal(unsupportedImageKindOf({ contentType: mime }), null);
  }

  // MIME 缺失/为 octet-stream 时才看文件名、扩展名与地址。
  assert.equal(unsupportedImageKindOf({ filename: '示例图片.HEIC' }), 'heic');
  assert.equal(unsupportedImageKindOf({ fileName: 'sample.heif' }), 'heic');
  assert.equal(unsupportedImageKindOf({ extension: 'heic' }), 'heic');
  assert.equal(
    unsupportedImageKindOf({
      filename: 'sample.heic',
      contentType: 'application/octet-stream',
    }),
    'heic'
  );
  assert.equal(
    unsupportedImageKindOf({ dataUrl: 'data:image/heic;base64,AAAA' }),
    'heic'
  );
  assert.equal(
    unsupportedImageKindOf({ dataUrl: 'data:image/heif;base64,AAAA' }),
    'heic'
  );
  assert.equal(
    unsupportedImageKindOf({ externalUrl: 'https://example.com/img/p.heic?x=1' }),
    'heic'
  );
  assert.equal(
    unsupportedImageKindOf({
      dataUrl: '/api/console/media/upload/upl_example',
      filename: 'sample.heic',
    }),
    'heic'
  );

  // 明确的非 HEIC MIME 优先，不凭文件名猜测。
  assert.equal(
    unsupportedImageKindOf({ contentType: 'image/jpeg', filename: 'x.heic' }),
    null
  );
  assert.equal(
    unsupportedImageKindOf({ contentType: 'application/pdf', filename: 'x.heic' }),
    null
  );
  assert.equal(unsupportedImageKindOf({}), null);
  assert.equal(unsupportedImageKindOf(null), null);
  assert.equal(unsupportedImageKindOf(undefined), null);
});

test('imageDownloadNameOf：优先文件名，缺省用 MIME/扩展名/URL 兜底', () => {
  assert.equal(imageDownloadNameOf({ filename: ' 示例.heic ' }), '示例.heic');
  assert.equal(imageDownloadNameOf({ fileName: 'sample.heif' }), 'sample.heif');
  assert.equal(
    imageDownloadNameOf({ contentType: 'image/heic' }),
    'image.heic'
  );
  assert.equal(
    imageDownloadNameOf({ contentType: 'image/heif' }),
    'image.heif'
  );
  assert.equal(imageDownloadNameOf({ extension: '.heic' }), 'image.heic');
  assert.equal(
    imageDownloadNameOf({ dataUrl: '/api/console/media/upload/upl_example' }),
    'upl_example'
  );
  assert.equal(
    imageDownloadNameOf({ dataUrl: 'https://example.com/a%20b.png?x=1' }),
    'a b.png'
  );
  assert.equal(imageDownloadNameOf({}), '');
  assert.equal(imageDownloadNameOf(null), '');
});

test('loadImageOnce：在设置 src 之前设置 referrerPolicy=no-referrer 并完成加载', async () => {
  const events = [];
  const FakeImage = createFakeImage({ events });
  const image = await loadImageOnce('https://img.example.test/a.png', {
    ImageCtor: FakeImage,
  });
  assert.equal(image.referrerPolicy, 'no-referrer');
  assert.deepEqual(events.slice(0, 2), [
    'referrerPolicy:no-referrer',
    'src:https://img.example.test/a.png',
  ]);
});

test('loadImageOnce：onerror 转为 IMAGE_LOAD_FAILED，不抛底层异常', async () => {
  const events = [];
  const FakeImage = createFakeImage({ events, failUntil: 1 });
  await assert.rejects(
    loadImageOnce('https://img.example.test/broken.png', {
      ImageCtor: FakeImage,
    }),
    /IMAGE_LOAD_FAILED/
  );
  assert.equal(events[0], 'referrerPolicy:no-referrer');
});

test('loadImageWithRetry：失败重试仍不带 Referer，延迟按 1s/2s 递增', async () => {
  const events = [];
  const delays = [];
  const FakeImage = createFakeImage({ events, failUntil: 1 });
  const image = await loadImageWithRetry('https://img.example.test/retry.png', {
    ImageCtor: FakeImage,
    sleep: async ms => {
      delays.push(ms);
    },
  });
  assert.ok(image);
  assert.deepEqual(delays, [1000]);
  assert.equal(events.filter(event => event === 'referrerPolicy:no-referrer').length, 2);
  // 每次尝试都先设 referrerPolicy 再设置 src。
  assert.deepEqual(events, [
    'referrerPolicy:no-referrer',
    'src:https://img.example.test/retry.png',
    'referrerPolicy:no-referrer',
    'src:https://img.example.test/retry.png',
  ]);
});

test('loadImageWithRetry：连续失败达到默认 3 次后报错，仍每次不带 Referer', async () => {
  const events = [];
  const delays = [];
  const FakeImage = createFakeImage({ events, failUntil: 3 });
  await assert.rejects(
    loadImageWithRetry('https://img.example.test/fail.png', {
      ImageCtor: FakeImage,
      sleep: async ms => {
        delays.push(ms);
      },
    }),
    /IMAGE_LOAD_FAILED/
  );
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(events.filter(event => event === 'referrerPolicy:no-referrer').length, 3);
  assert.equal(events.filter(event => event.startsWith('src:')).length, 3);
});

test('消息生产组件所有 <img> 都带 referrerpolicy="no-referrer"，且无裸 new Image()', () => {
  const vueFiles = collectProductionFiles(MESSAGE_DIR, name =>
    name.endsWith('.vue')
  );
  assert.ok(vueFiles.length >= 4);
  let imageTags = 0;
  for (const file of vueFiles) {
    const source = readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    const tags = source.match(/<img\b[^>]*>/g) || [];
    for (const tag of tags) {
      imageTags += 1;
      assert.match(
        tag,
        /referrerpolicy="no-referrer"/,
        `${relative} 的 <img> 缺少 referrerpolicy="no-referrer"`
      );
    }
    // 组件内若要预加载，必须走带 no-referrer 的 helpers/imagePreview.js。
    assert.doesNotMatch(
      source,
      /new Image\s*\(/,
      `${relative} 不应直接 new Image()（预加载请走 imagePreview.js）`
    );
  }
  assert.ok(imageTags >= 4, '应至少扫描到 4 个消息图片 <img>');
  assert.match(IMAGE_HELPER, /image\.referrerPolicy = 'no-referrer'/);
  assert.match(IMAGE_HELPER, /const Ctor = ImageCtor \?\? globalThis\.Image/);
  assert.match(IMAGE_HELPER, /new Ctor\(\)/);
  assert.doesNotMatch(IMAGE_HELPER, /new Image\s*\(/);
});

test('bubbles/Image.vue：KOOK 外链预加载不带 Referer；HEIC 给提示与原文件入口', () => {
  assert.match(IMAGE_BUBBLE, /from '\.\.\/helpers\/imagePreview\.js'/);
  assert.match(IMAGE_BUBBLE, /imageSourceOf/);
  assert.match(IMAGE_BUBBLE, /loadImageWithRetry/);
  assert.match(IMAGE_BUBBLE, /unsupportedImageKindOf/);
  // 不再走无法设置 Referer 的通用 composable。
  assert.doesNotMatch(IMAGE_BUBBLE, /useLoadWithRetry/);
  assert.match(IMAGE_BUBBLE, /referrerpolicy="no-referrer"/);
  assert.match(IMAGE_BUBBLE, /:src="imageSrc"/);
  assert.match(IMAGE_BUBBLE, /loadImageWithRetry\(url\)/);
  assert.match(IMAGE_BUBBLE, /if \(isHeicImage\.value\) return;/);

  // HEIC 分支在加载失败/已加载分支之前，且文案/入口可读。
  const heicIndex = IMAGE_BUBBLE.indexOf('v-if="isHeicImage"');
  const errorIndex = IMAGE_BUBBLE.indexOf('v-else-if="hasError"');
  const loadedIndex = IMAGE_BUBBLE.indexOf('v-else-if="isLoaded"');
  assert.ok(heicIndex > -1, '缺少 HEIC 降级分支');
  assert.ok(errorIndex > heicIndex, 'HEIC 分支应优先于普通加载失败');
  assert.ok(loadedIndex > errorIndex, '加载失败分支应优先于正常图片');
  assert.match(IMAGE_BUBBLE, /data-image-fallback="heic"/);
  assert.match(IMAGE_BUBBLE, /HEIC 图片暂不支持预览/);
  assert.match(IMAGE_BUBBLE, /可下载原文件后用系统相册查看/);
  assert.match(IMAGE_BUBBLE, /label="下载原文件"/);
  assert.match(IMAGE_BUBBLE, /@click\.stop="downloadAttachment"/);
  assert.match(IMAGE_BUBBLE, /打开原文件/);
  assert.match(IMAGE_BUBBLE, /:href="imageSrc"/);
  assert.match(IMAGE_BUBBLE, /@click="openGallery"/);
  assert.match(IMAGE_BUBBLE, /canOpenGallery\.value/);
  // 普通解码失败仍保留既有文案，同时提供下载/打开原文件入口。
  assert.match(IMAGE_BUBBLE, /COMPONENTS\.MEDIA\.IMAGE_UNAVAILABLE/);
  assert.match(IMAGE_BUBBLE, /data-image-fallback="error"/);
  // 下载仍复用 downloadFile，不改变 uploadId/data URL 的地址来源。
  assert.match(IMAGE_BUBBLE, /downloadFile\(\{ url: imageSrc\.value, type: fileType, extension \}\)/);
});

test('chips/Image.vue：HEIC 缩略块可读且提供下载入口，正常图片保持原行为', () => {
  assert.match(IMAGE_CHIP, /unsupportedImageKindOf/);
  assert.match(IMAGE_CHIP, /isHeicImage/);
  assert.match(IMAGE_CHIP, /referrerpolicy="no-referrer"/);
  assert.match(IMAGE_CHIP, /:src="imageSrc"/);
  assert.match(IMAGE_CHIP, /@error="handleError"/);
  assert.match(IMAGE_CHIP, /!unsupportedImageKind\.value/);
  assert.match(IMAGE_CHIP, /HEIC 暂不支持预览/);
  assert.match(IMAGE_CHIP, /HEIC 图片暂不支持预览，点击下载原文件/);
  assert.match(IMAGE_CHIP, /下载原图/);
  assert.match(IMAGE_CHIP, /:href="imageSrc \|\| undefined"/);
  assert.match(IMAGE_CHIP, /:download="downloadName \|\| undefined"/);
  assert.match(IMAGE_CHIP, /@click\.stop/);
  // 非 HEIC 的加载失败/无地址/正常图片分支保留原有文案与 img。
  assert.match(IMAGE_CHIP, /COMPONENTS\.MEDIA\.LOADING_FAILED/);
  assert.match(IMAGE_CHIP, /图片不可用/);
});

test('其它消息图片元素：InstagramStory / WhatsappReferral 也带 referrerpolicy=no-referrer', () => {
  assert.match(IG_STORY, /<img[\s\S]*?referrerpolicy="no-referrer"[\s\S]*?\/>/);
  assert.match(IG_STORY, /@error="onImageLoadError"/);
  assert.match(WA_REFERRAL, /<img[\s\S]*?referrerpolicy="no-referrer"[\s\S]*?\/>/);
  assert.match(WA_REFERRAL, /@error="handleMediaError"/);
});

test('改动的图片 SFC 可被 @vue/compiler-sfc 编译', () => {
  const require = createRequire(import.meta.url);
  const compiler = require(
    '../ui/node_modules/@vue/compiler-sfc/dist/compiler-sfc.cjs.js'
  );
  for (const relative of [
    'bubbles/Image.vue',
    'chips/Image.vue',
    'bubbles/InstagramStory.vue',
    'bubbles/Text/WhatsappReferral.vue',
  ]) {
    const filename = path.join(MESSAGE_DIR, relative);
    const source = readFileSync(filename, 'utf8');
    const { descriptor, errors } = compiler.parse(source, { filename });
    assert.equal(errors.length, 0, `${relative} parse errors: ${errors.join(', ')}`);
    const script = compiler.compileScript(descriptor, { id: filename });
    assert.ok(script.content.length > 0, `${relative} compileScript 为空`);
    const template = compiler.compileTemplate({
      source: descriptor.template.content,
      filename,
      id: filename,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.equal(
      template.errors.length,
      0,
      `${relative} template errors: ${template.errors.join(', ')}`
    );
  }
});
