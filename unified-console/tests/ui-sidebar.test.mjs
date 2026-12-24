// 侧边栏结构：AI 配置只保留智能体/知识库/AI 托管；设置只保留通用/系统设置；
// 帮助中心只保留渠道绑定指南。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIDEBAR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/components-next/sidebar/Sidebar.vue',
);
const SRC = readFileSync(SIDEBAR, 'utf8');

function groupBlock(name) {
  const needle = `name: '${name}'`;
  const start = SRC.indexOf(needle);
  assert.ok(start > -1, `找不到分组 ${name}`);
  const rest = SRC.slice(start + needle.length);
  const next = rest.search(/\r?\n    \{\r?\n      name: '/);
  return next === -1 ? SRC.slice(start) : SRC.slice(start, start + needle.length + next);
}

test('AI 配置分组只包含智能体、知识库与 AI 托管', () => {
  const block = groupBlock('AiConfig');
  assert.match(block, /label: 'AI 配置'/);
  for (const route of [
    'console_agents',
    'console_knowledge',
    'console_ai',
  ]) {
    assert.match(block, new RegExp(route), `AI 配置缺少 ${route}`);
  }
  assert.doesNotMatch(block, /console_settings/, '系统设置已从 AI 配置移出');
});

test('设置分组只保留通用与系统设置', () => {
  const start = SRC.indexOf("label: t('SIDEBAR.SETTINGS')");
  assert.ok(start > -1, '找不到设置分组标签');
  const block = SRC.slice(start, start + 2000);
  for (const route of ['settings_appearance_index', 'console_settings']) {
    assert.match(block, new RegExp(route), `设置分组缺少 ${route}`);
  }
  for (const route of ['settings_data_imports', 'security_settings_index']) {
    assert.doesNotMatch(block, new RegExp(route), `设置分组仍包含 ${route}`);
  }
  assert.match(block, /label: '通用'/);
  assert.match(block, /label: '系统设置'/);
  assert.doesNotMatch(block, /console_conversation/, '独立对话入口已合并到通用');
  assert.doesNotMatch(block, /label: '外观'/, '外观入口已合并为通用');
  assert.doesNotMatch(block, /label: '对话'/, '对话入口已合并为通用');
});

test('帮助中心分组只保留渠道绑定指南', () => {
  const block = groupBlock('Portals');
  assert.match(block, /label: t\('SIDEBAR\.HELP_CENTER\.TITLE'\)/);
  assert.match(block, /console_help_channels/);
  for (const removed of [
    /name: 'Articles'/,
    /name: 'Categories'/,
    /name: 'Locales'/,
    /portals_index/,
    /portals_articles_index/,
    /portals_categories_index/,
    /portals_locales_index/,
    /portals_settings_index/,
    /SIDEBAR\.HELP_CENTER\.ARTICLES/,
    /SIDEBAR\.HELP_CENTER\.CATEGORIES/,
    /SIDEBAR\.HELP_CENTER\.LOCALES/,
    /SIDEBAR\.HELP_CENTER\.SETTINGS/,
  ]) {
    assert.doesNotMatch(block, removed, `帮助中心仍包含 ${removed}`);
  }
});

test('统一控制台分组不再包含这四项', () => {
  const block = groupBlock('Console');
  for (const route of [
    'console_agents',
    'console_knowledge',
    'console_ai',
    'console_settings',
  ]) {
    assert.doesNotMatch(block, new RegExp(route), `统一控制台仍包含 ${route}`);
  }
  for (const route of [
    'console_dashboard',
    'console_channels',
    'console_schedules',
    'console_extensions',
  ]) {
    assert.match(block, new RegExp(route), `统一控制台缺少 ${route}`);
  }
});

test('会话分组已移除提及与参与者，保留未处理入口', () => {
  for (const removed of [
    /name: 'Mentions'/,
    /name: 'Participating'/,
    /MENTIONED_CONVERSATIONS/,
    /PARTICIPATING_CONVERSATIONS/,
    /conversation_mentions/,
    /conversation_participating/,
  ]) {
    assert.doesNotMatch(SRC, removed, `侧边栏仍包含 ${removed}`);
  }
  assert.match(SRC, /name: 'Unattended'/);
  assert.match(SRC, /UNATTENDED_CONVERSATIONS/);
});

test('报告分组已移除团队/客户满意度/SLA/机器人入口，保留概览与会话等既有入口', () => {
  for (const removed of [
    /name: 'Reports Team'/,
    /REPORTS_TEAM/,
    /team_reports_index/,
    /name: 'Reports CSAT'/,
    /SIDEBAR\.CSAT/,
    /csat_reports/,
    /name: 'Reports SLA'/,
    /SIDEBAR\.REPORTS_SLA/,
    /sla_reports/,
    /name: 'Reports Bot'/,
    /SIDEBAR\.REPORTS_BOT/,
    /bot_reports/,
  ]) {
    assert.doesNotMatch(SRC, removed, `侧边栏仍包含 ${removed}`);
  }
  assert.match(SRC, /REPORTS_OVERVIEW/);
  assert.match(SRC, /REPORTS_CONVERSATION/);
  assert.match(SRC, /REPORTS_AGENT/);
});
