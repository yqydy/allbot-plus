// 市场安装总 deadline（P1-2）的 hermetic 测试。
//
// 不连真实 kit / 市场：用「永不返回」的 fake skybot 与 fake fetch 证明
// `installPackage` 一定在预算内返回 `INSTALL_TIMEOUT`（504），并清掉暂存包，
// 不会出现「UI 已失败、服务端还在装」。
//
// 运行：node --test --test-isolation=none tests/marketplace-install-timeout.test.mjs

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installUrl = pathToFileURL(path.join(repoRoot, 'adapter', 'src', 'skybot', 'install.mjs')).href;
const {
  INSTALL_TOTAL_TIMEOUT_MS,
  installPackage,
  waitForTask,
} = await import(installUrl);

const cleanupRoots = [];

after(async () => {
  for (const root of cleanupRoots) await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function runtimeDirFixture(prefix = 'unified-console-install-') {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupRoots.push(root);
  const tempDir = path.join(root, 'temp');
  await mkdir(tempDir, { recursive: true });
  return { root, tempDir };
}

function hangingSkybot() {
  return {
    call: () => new Promise(() => {}),
    upload: () => new Promise(() => {}),
    health: async () => ({ reachable: true }),
  };
}

function neverFetch() {
  return new Promise(() => {});
}

const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

/** 下载成功、上传永久挂起：用来验证「包已落盘」窗口也能被 deadline 兜住。 */
const okFetch = async () => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => ZIP_BYTES,
  text: async () => '',
});

test('installPackage：默认总预算 180s（与 UI 240s 对齐，服务端先超时）', () => {
  assert.equal(INSTALL_TOTAL_TIMEOUT_MS, 180_000);
});

test('installPackage：上游 call 永久挂起 → INSTALL_TIMEOUT + 清理残留临时包', async () => {
  const { root, tempDir } = await runtimeDirFixture();
  const stale = path.join(tempDir, 'author-name-1.0.0-deadbeef.lbpkg');
  await writeFile(stale, 'stale-package');

  const startedAt = Date.now();
  await assert.rejects(
    installPackage({
      skybot: hangingSkybot(),
      author: 'author',
      name: 'name',
      version: '1.0.0',
      runtimeDir: root,
      timeoutMs: 120,
    }),
    (error) => {
      assert.equal(error.code, 'INSTALL_TIMEOUT');
      assert.equal(error.status, 504);
      assert.match(error.message, /120ms|总时限/);
      return true;
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5_000, `必须在预算内返回，实际 ${elapsed}ms`);
  assert.equal(existsSync(stale), false, '超时后必须删除本插件残留的临时包');
});

test('installPackage：下载 fetch 永久挂起（不响应 abort）→ INSTALL_TIMEOUT', async () => {
  const { root, tempDir } = await runtimeDirFixture();
  const skybot = {
    // 查询已安装：404 → 视为未安装，进入下载分支。
    call: async () => ({ ok: false, status: 404, code: 'NOT_FOUND', msg: 'not found' }),
    upload: () => new Promise(() => {}),
    health: async () => ({ reachable: true }),
  };

  const startedAt = Date.now();
  await assert.rejects(
    installPackage({
      skybot,
      author: 'author',
      name: 'name',
      version: '1.0.0',
      runtimeDir: root,
      timeoutMs: 150,
      fetchImpl: neverFetch,
    }),
    (error) => {
      assert.equal(error.code, 'INSTALL_TIMEOUT');
      return true;
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5_000, `必须在预算内返回，实际 ${elapsed}ms`);
  assert.deepEqual(await readdir(tempDir), [], '下载失败时不应留下临时包');
});

test('installPackage：包已落盘但上传挂起 → INSTALL_TIMEOUT 且清掉 .lbpkg', async () => {
  const { root, tempDir } = await runtimeDirFixture();
  const skybot = {
    call: async () => ({ ok: false, status: 404, code: 'NOT_FOUND', msg: 'not found' }),
    upload: () => new Promise(() => {}),
    health: async () => ({ reachable: true }),
  };

  await assert.rejects(
    installPackage({
      skybot,
      author: 'author',
      name: 'name',
      version: '1.0.0',
      runtimeDir: root,
      timeoutMs: 150,
      fetchImpl: okFetch,
    }),
    (error) => {
      assert.equal(error.code, 'INSTALL_TIMEOUT');
      return true;
    },
  );

  const leftovers = (await readdir(tempDir)).filter((entry) => entry.endsWith('.lbpkg'));
  assert.deepEqual(leftovers, [], '超时后不能把已下载的 .lbpkg 留在 runtime/temp');
});

test('waitForTask：没有总 deadline 时（卸载任务）不会被误判为预算耗尽', async () => {
  const skybot = {
    call: async () => ({ ok: true, data: { runtime: { done: true } } }),
  };
  const task = await waitForTask(skybot, 'task-no-deadline', {
    timeoutMs: 5_000,
    intervalMs: 10,
  });
  assert.equal(task?.runtime?.done, true);
});
