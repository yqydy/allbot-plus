// 品牌映射：插件包 id（`author/name`）是技术身份，升级、权限、组件注册都依赖它，
// 不能真的改名；界面上一律显示我们自己的名字。
//
// 这里集中放「显示名」，新增插件时按需补一行即可。

export const BRAND = {
  product: 'shukeyun',
  assistant: 'shukeyun助手',
  knowledgeBase: 'shukeyun知识库',
  knowledgeEngine: 'shukeyun知识引擎',
  runner: 'shukeyun智能体',
};

const PLUGIN_DISPLAY_NAMES = {
  'langbot-team/LangRAG': BRAND.knowledgeEngine,
  'langbot-team/LocalAgent': BRAND.runner,
};

/** 是否是已有品牌映射的内置插件 id。 */
export function isBrandedPlugin(pluginId) {
  return Boolean(PLUGIN_DISPLAY_NAMES[String(pluginId ?? '').trim()]);
}

/** `langbot-team/LangRAG` → `shukeyun知识引擎`；未知插件原样返回。 */
export function pluginDisplayName(pluginId, fallback = '') {
  const key = String(pluginId ?? '').trim();
  if (!key) return fallback || '—';
  const mapped = PLUGIN_DISPLAY_NAMES[key];
  if (mapped) return mapped;
  return fallback || key;
}

/** 插件对象（含 author/name 或 plugin_key）的显示名。 */
export function pluginDisplayNameOf(plugin, fallback = '—') {
  if (!plugin) return fallback;
  const key = plugin.plugin_key
    ?? plugin.owner
    ?? (plugin.author && plugin.name ? `${plugin.author}/${plugin.name}` : '');
  if (!key) return plugin.name || fallback;
  return PLUGIN_DISPLAY_NAMES[key] ?? plugin.name ?? key;
}

// 上游 API 会带回 `SkyBot RAG 引擎…` 这类描述，展示前统一换成我们的品牌字。
const TEXT_REPLACEMENTS = [
  [/space\.skybot\.app/gi, '插件市场'],
  [/langbot-team\//gi, ''],
  [/SKYBOT(?=_)/g, 'SERVICE'],
  [/\bSkyBot\b/gi, BRAND.product],
  [/LangRAG/gi, BRAND.knowledgeEngine],
  [/LocalAgent/gi, BRAND.runner],
];

/** 把一段上游文案里的 SkyBot/LangRAG/LocalAgent 换成 shukeyun 品牌字。 */
export function brandText(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  for (const [pattern, replacement] of TEXT_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

export default BRAND;
