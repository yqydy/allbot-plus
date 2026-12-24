// 报告页智能体口径的界面文案与入口约定。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD = 'ui/app/javascript/dashboard';
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');

test('报告概览：删除团队对话统计，客服相关文案改为智能体', () => {
  const live = read(`${DASHBOARD}/routes/dashboard/settings/reports/LiveReports.vue`);
  assert.match(live, /StatsLiveReportsContainer/);
  assert.match(live, /AgentLiveReportContainer/);
  assert.doesNotMatch(live, /TeamLiveReportContainer|团队对话统计/);

  const report = JSON.parse(read(`${DASHBOARD}/i18n/locale/zh_CN/report.json`));
  assert.equal(report.AGENT_REPORTS.HEADER, '智能体概览');
  assert.equal(report.AGENT_REPORTS.FILTER_DROPDOWN_LABEL, '选择智能体');
  assert.equal(report.AGENT_REPORTS.DOWNLOAD_AGENT_REPORTS, '下载智能体报表');
  assert.match(report.AGENT_REPORTS.DESCRIPTION, /智能体/);
  assert.doesNotMatch(report.AGENT_REPORTS.DESCRIPTION, /客服/);

  const overview = report.OVERVIEW_REPORTS;
  assert.equal(overview.ACCOUNT_CONVERSATIONS.UNASSIGNED, '未分配');
  assert.equal(overview.AGENT_CONVERSATIONS.HEADER, '按智能体划分的会话');
  assert.equal(overview.AGENT_CONVERSATIONS.TABLE_HEADER.AGENT, '智能体');
  assert.equal(overview.AGENT_CONVERSATIONS.LOADING_MESSAGE, '正在加载智能体指标...');
  assert.equal(overview.AGENT_CONVERSATIONS.NO_AGENTS, '没有智能体的会话');
  assert.equal(overview.AGENT_STATUS.HEADER, '智能体状态');
  assert.equal(report.SUMMARY_REPORTS.AGENT, '智能体');

  const settings = JSON.parse(read(`${DASHBOARD}/i18n/locale/zh_CN/settings.json`));
  assert.equal(settings.SIDEBAR.REPORTS_AGENT, '智能体');
});

test('标签概览菜单与路由已移除', () => {
  const sidebar = read(`${DASHBOARD}/components-next/sidebar/Sidebar.vue`);
  assert.doesNotMatch(sidebar, /Reports Label|label_reports_index|REPORTS_LABEL/);
  const routes = read(`${DASHBOARD}/routes/dashboard/settings/reports/reports.routes.js`);
  assert.doesNotMatch(routes, /label_reports|labels_overview|labels\/:id|LabelReports/);
});

test('智能体状态由智能体列表的 availability_status 聚合', () => {
  const agentsStore = read(`${DASHBOARD}/store/modules/agents.js`);
  assert.match(agentsStore, /availability_status === 'online'/);
  const routes = read('adapter/src/chatwoot/routes.mjs');
  assert.match(routes, /availability_status: 'online'/);
  assert.match(routes, /loadReportAgents/);
  assert.match(routes, /loadReportAgentContext/);
});
