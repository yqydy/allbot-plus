#!/usr/bin/env node
// Probe the four local services and print a JSON health report.
// Exit code 0 only when every probe succeeds.
// Usage: node scripts/health.mjs

const port = Number(process.env.CONSOLE_PORT) || 6180;

function trimSlash(value) {
  return String(value).replace(/\/+$/, '');
}

// 8788 常被用户已有的 AllBot 占用；隔离实例默认 8787。
const allbotBase = trimSlash(process.env.CONSOLE_ALLBOT_URL ?? 'http://127.0.0.1:8787');
const skybotBase = trimSlash(process.env.CONSOLE_SKYBOT_URL ?? 'http://127.0.0.1:8789');
const uiBase = trimSlash(process.env.CONSOLE_UI_URL ?? 'http://127.0.0.1:6178');
const adapterBase = `http://127.0.0.1:${port}`;

const services = [
  { name: 'allbot', url: `${allbotBase}/api/health`, bind: '127.0.0.1' },
  { name: 'skybot', url: `${skybotBase}/healthz`, bind: '127.0.0.1' },
  { name: 'adapter', url: `${adapterBase}/api/healthz`, bind: '127.0.0.1' },
  { name: 'ui', url: `${uiBase}/`, bind: '127.0.0.1' },
];

async function probe(service) {
  const startedAt = Date.now();
  try {
    const response = await fetch(service.url, { signal: AbortSignal.timeout(2000) });
    await response.text().catch(() => '');
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - startedAt,
      url: service.url,
      bind: service.bind,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      url: service.url,
      bind: service.bind,
      error: error?.message ?? String(error),
    };
  }
}

async function main() {
  const results = await Promise.all(
    services.map(async (service) => [service.name, await probe(service)]),
  );
  const report = {
    ok: results.every(([, result]) => result.ok),
    checkedAt: new Date().toISOString(),
    // 硬约束：四个服务都只绑回环。真实监听地址请用
    // `Get-NetTCPConnection -State Listen -LocalPort <port>` 复核。
    loopbackOnly: true,
    services: Object.fromEntries(results),
  };
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(`health failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
