#!/usr/bin/env node
// 读取 docs/channel-environments.md 的 channel-env 清单，自动检测并安装渠道运行环境。
//
// Usage:
//   node scripts/ensure-channel-envs.mjs            # 检测并自动安装可自动安装的缺失项
//   node scripts/ensure-channel-envs.mjs --check    # 只检测，不安装
//   node scripts/ensure-channel-envs.mjs --json     # 输出 JSON
//   node scripts/ensure-channel-envs.mjs --channel onebot
//
// start-all.mjs 导入 ensureChannelEnvsForStartup()，启动服务前幂等执行。

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createChannelEnvironmentService } from '../adapter/src/channels/environments.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function envPaths() {
  const configuredRuntime = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  const configuredAllbot = String(process.env.CONSOLE_ALLBOT_ROOT ?? '').trim();
  return {
    runtimeDir: configuredRuntime ? path.resolve(configuredRuntime) : path.join(ROOT, 'runtime'),
    allbotRoot: configuredAllbot ? path.resolve(configuredAllbot) : path.resolve(ROOT, '..'),
  };
}

/**
 * @param {{rootDir?: string, runtimeDir?: string, allbotRoot?: string,
 *   autoInstall?: boolean, channelIds?: string[], log?: Function}} options
 */
export async function ensureChannelEnvsForStartup(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? ROOT);
  const defaults = envPaths();
  const runtimeDir = path.resolve(options.runtimeDir ?? defaults.runtimeDir);
  const allbotRoot = path.resolve(options.allbotRoot ?? defaults.allbotRoot);
  const autoInstall = options.autoInstall !== false;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const service = createChannelEnvironmentService({
    rootDir,
    runtimeDir,
    allbotRoot,
    log: message => log(message),
  });
  if (service.manifestError) {
    log(`环境清单未加载（不阻塞启动）：${service.manifestError}`);
  }
  const ids = Array.isArray(options.channelIds) && options.channelIds.length
    ? options.channelIds
    : service.entries();
  const reports = [];
  for (const id of ids) {
    const result = await service.ensure(id, { autoInstall });
    reports.push(result);
    for (const step of result.steps) {
      if (step.ok) log(`${id}：已自动安装 ${step.label}`);
      else log(`${id}：自动安装 ${step.label} 失败：${step.message}`);
    }
    const missing = result.inspection?.missing ?? [];
    if (!result.inspection?.known) continue;
    if (missing.length === 0) {
      if (result.steps.some(step => step.ok)) log(`${id}：环境已就绪`);
      continue;
    }
    for (const item of missing) {
      log(
        `${id}：缺少 ${item.label}（${item.reason}${item.url ? ` · ${item.url}` : ''}${
          item.installable ? '；可自动安装' : ''
        }）`
      );
    }
  }
  return {
    service,
    reports,
    extraDirs: await service.extraPathDirs(),
    manifestError: service.manifestError,
  };
}

function parseArgs(argv) {
  const out = { check: false, json: false, channel: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check' || arg === '--no-install') out.check = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--channel') {
      out.channel = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--channel=')) out.channel = arg.slice('--channel='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('用法：node scripts/ensure-channel-envs.mjs [--check] [--json] [--channel <id>]');
    return 0;
  }
  const { runtimeDir, allbotRoot } = envPaths();
  const service = createChannelEnvironmentService({
    rootDir: ROOT,
    runtimeDir,
    allbotRoot,
  });
  if (service.manifestError) {
    console.error(`环境清单未加载：${service.manifestError}`);
    if (args.json) console.log(JSON.stringify({ ok: false, manifestError: service.manifestError }));
    return 1;
  }
  const ids = args.channel ? [args.channel] : service.entries();
  const results = [];
  for (const id of ids) {
    if (!service.entries().includes(id)) {
      console.error(`未知渠道：${id}`);
      return 1;
    }
    let result;
    if (args.check) {
      const inspection = await service.inspect(id);
      result = { ok: inspection.ok, inspection, steps: [] };
    } else {
      result = await service.ensure(id, { autoInstall: true });
    }
    results.push({ channelId: id, ...result });
  }
  if (args.json) {
    console.log(JSON.stringify({ ok: results.every(item => item.ok), channels: results }, null, 2));
    return 0;
  }
  for (const result of results) {
    const report = result.inspection;
    if (!report.known) {
      console.log(`[未知] ${result.channelId}：不在渠道环境清单中`);
      continue;
    }
    if (result.ok) {
      console.log(`[OK] ${result.channelId}（${report.login ?? '—'}）环境就绪`);
      continue;
    }
    console.log(`[缺失] ${result.channelId}（${report.login ?? '—'}）`);
    for (const item of report.missing) {
      console.log(`  - ${item.label}：${item.reason}${item.url ? `（${item.url}）` : ''}`);
    }
    for (const step of result.steps ?? []) {
      console.log(`  ${step.ok ? '已安装' : '安装失败'} ${step.label}${step.ok ? '' : `：${step.message}`}`);
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(`渠道环境检查失败：${error?.message ?? error}`);
    process.exitCode = 1;
  });
}

export { main as runEnsureChannelEnvsCli };
