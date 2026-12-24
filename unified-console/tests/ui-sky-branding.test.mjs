// Sky智能客服品牌落地 + 控制台界面不再出现 Lang 上游品牌。
// 只约束用户可见内容与品牌入口；内部插件 id、接口路径保持不变。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = path.join(ROOT, 'ui/app/javascript/dashboard/routes/console');
const readConsole = relative => readFileSync(path.join(CONSOLE, relative), 'utf8');
const readRoot = relative => readFileSync(path.join(ROOT, relative), 'utf8');
const stripComments = source =>
  source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// 只检查可能展示给用户的文案：模板中的文本与带中文的字符串。
// 内部的插件 id / 接口路径（如 langbot-team/localagent、api.skybot）不算可见文案。
const visibleLines = source =>
  stripComments(source)
    .split(/\r?\n/)
    .filter(line => /[\u4e00-\u9fff]/.test(line) || /<(?:title|p|span|div|dd|dt|li)\b/.test(line))
    .join('\n');

test('浏览器标签与侧栏标题为 Sky智能客服，并使用新 Logo', () => {
  const html = readRoot('ui/standalone/index.html');
  assert.match(html, /<title>Sky智能客服<\/title>/);
  assert.match(html, /INSTALLATION_NAME:\s*'Sky智能客服'/);
  assert.match(html, /BRAND_NAME:\s*'Sky智能客服'/);
  assert.match(html, /LOGO_THUMBNAIL:\s*'\/sky-logo\.png'/);

  const routes = readRoot('adapter/src/chatwoot/routes.mjs');
  assert.match(routes, /const ACCOUNT_NAME = 'Sky智能客服';/);

  const manifest = JSON.parse(readRoot('ui/public/manifest.json'));
  assert.equal(manifest.name, 'Sky智能客服');
  assert.equal(manifest.short_name, 'Sky智能客服');
});

test('品牌 Logo 与 favicon 资源存在且非空', () => {
  const names = [
    'sky-logo.png',
    'favicon-16x16.png',
    'favicon-32x32.png',
    'favicon-96x96.png',
    'favicon-badge-16x16.png',
    'favicon-badge-32x32.png',
    'favicon-badge-96x96.png',
    'apple-touch-icon.png',
  ];
  names.forEach(name => {
    const file = path.join(ROOT, 'ui/public', name);
    assert.ok(existsSync(file), `缺少图标 ${name}`);
    assert.ok(statSync(file).size > 0, `图标为空 ${name}`);
  });
});

test('智能体、知识库等页面与抽屉不再出现 Lang 上游品牌', () => {
  const files = [
    'pages/AgentsPage.vue',
    'pages/KnowledgePage.vue',
    'components/skybot/AgentCreateDrawer.vue',
    'components/skybot/agents/AgentPromptDrawer.vue',
    'components/skybot/BindAgentsDrawer.vue',
    'components/ai/RuleDrawer.vue',
    'components/skybot/agents/RunnerStatusCard.vue',
    'components/skybot/knowledge/KnowledgeEngineHint.vue',
  ];

  files.forEach(relative => {
    const visible = visibleLines(readConsole(relative));
    assert.doesNotMatch(
      visible,
      /SkyBot|LangRAG|LocalAgent|langbot-team/,
      `${relative} 仍包含 Lang 上游品牌文案`
    );
  });
});

test('侧栏控制台分组标题改为「渠道配置」', () => {
  const sidebar = readRoot(
    'ui/app/javascript/dashboard/components-next/sidebar/Sidebar.vue'
  );
  const start = sidebar.indexOf("name: 'Console'");
  assert.ok(start > -1, '找不到 Console 分组');
  const block = sidebar.slice(start, start + 2600);
  assert.match(block, /label: '渠道配置'/);
  assert.doesNotMatch(block, /label: '统一控制台'/);

  const overview = stripComments(readConsole('pages/OverviewPage.vue'));
  assert.doesNotMatch(overview, /统一控制台/);
});
