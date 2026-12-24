// 帮助中心「渠道绑定指南」的展示辅助。
//
// 数据仍来自 /api/console/channels，这里只做筛选与文案归一化；不复制渠道
// 步骤、字段或凭据信息，避免渠道页与指南出现两套维护源。
import { tabKeyOfGroup } from './channel-helpers.js';

const SEARCHABLE_FIELDS = ['label', 'loginHint', 'way', 'notes', 'warning', 'docs'];

function guideStepsOf(guide = {}) {
  return Array.isArray(guide?.steps) ? guide.steps : [];
}

function searchableText(channel = {}) {
  const steps = Array.isArray(channel.steps) ? channel.steps : [];
  const fields = Array.isArray(channel.fields) ? channel.fields : [];
  const guide = channel.guide && typeof channel.guide === 'object' ? channel.guide : {};
  const guideSteps = guideStepsOf(guide);
  const guideImages = guideSteps.flatMap(step =>
    Array.isArray(step?.images) ? step.images : []
  );
  return [
    channel.id,
    ...SEARCHABLE_FIELDS.map(key => channel[key]),
    ...steps,
    ...fields.flatMap(field => [field?.label, field?.help, field?.placeholder]),
    guide.title,
    guide.intro,
    ...guideSteps.flatMap(step => [
      step?.title,
      step?.text,
      ...(Array.isArray(step?.images) ? step.images.map(image => image?.alt) : []),
    ]),
    ...guideImages.map(image => image?.alt),
    ...(Array.isArray(guide.tips) ? guide.tips : []),
  ]
    .filter(value => value !== null && value !== undefined)
    .join('\n')
    .toLowerCase();
}

/**
 * 渠道指南筛选。
 * - 隐藏 webVisible=false 的 API 渠道；
 * - 分组沿用渠道页映射（catbus / cli 归协议）；
 * - 关键词覆盖渠道名、步骤、字段说明、风险与注意事项。
 */
export function filterGuideChannels(channels = [], { query = '', group = 'all' } = {}) {
  const needle = String(query ?? '').trim().toLowerCase();
  return (Array.isArray(channels) ? channels : []).filter(channel => {
    if (!channel || channel.webVisible === false) return false;
    if (group && group !== 'all' && tabKeyOfGroup(channel.group) !== group) {
      return false;
    }
    if (!needle) return true;
    return searchableText(channel).includes(needle);
  });
}

/** 回调说明：把目录里的 callback 元数据翻译成用户能看懂的提示。 */
export function callbackDescription(channel = {}) {
  const callback = channel?.callback;
  if (!callback || typeof callback !== 'object') return '回调要求未标注';
  const endpoint = [
    callback.port ? `${callback.port} 端口` : '',
    callback.path || '',
  ]
    .filter(Boolean)
    .join(' ');
  if (callback.publicRequired !== true) {
    return endpoint
      ? `无需公网回调（本地 ${endpoint}）`
      : '无需公网回调';
  }
  return endpoint
    ? `需要公网 HTTPS 回调（${endpoint}）`
    : '需要公网 HTTPS 回调';
}

/**
 * 图文指南归一化：只接受文本步骤或 { title, text, images } 对象；
 * 图片地址只放行根相对路径与 http(s) 外链，避免异常数据渲染成危险协议。
 */
export function guideOf(channel = {}) {
  const guide = channel?.guide;
  if (!guide || typeof guide !== 'object') return null;
  const steps = guideStepsOf(guide)
    .map(step => {
      if (typeof step === 'string') {
        const text = step.trim();
        return text ? { title: '', text, images: [] } : null;
      }
      if (!step || typeof step !== 'object') return null;
      const title = typeof step.title === 'string' ? step.title.trim() : '';
      const text = typeof step.text === 'string' ? step.text.trim() : '';
      const images = (Array.isArray(step.images) ? step.images : [])
        .filter(image => image && typeof image.src === 'string')
        .filter(image => /^(https?:\/\/|\/(?!\/))/.test(image.src.trim()))
        .map(image => ({
          src: image.src.trim(),
          alt: typeof image.alt === 'string' ? image.alt : '',
          caption: typeof image.caption === 'string' ? image.caption : '',
          maxWidth:
            Number.isFinite(image.maxWidth) && image.maxWidth > 0
              ? Math.min(Math.round(image.maxWidth), 2000)
              : 0,
        }));
      if (!title && !text && !images.length) return null;
      return { title, text, images };
    })
    .filter(Boolean);
  if (!steps.length) return null;
  return {
    title:
      typeof guide.title === 'string' && guide.title.trim()
        ? guide.title.trim()
        : '图文绑定指南',
    intro: typeof guide.intro === 'string' ? guide.intro.trim() : '',
    steps,
    tips: (Array.isArray(guide.tips) ? guide.tips : [])
      .filter(tip => typeof tip === 'string' && tip.trim())
      .map(tip => tip.trim()),
  };
}

/** 只允许 http(s) 外链，避免目录数据异常时把 javascript: 之类渲染成链接。 */
export function externalLinkOf(channel = {}) {
  const link = channel?.links;
  const candidate = Array.isArray(link) ? link[0] : link;
  const url = typeof candidate?.url === 'string' ? candidate.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) return null;
  return {
    label: candidate.label || '平台入口',
    url,
  };
}
