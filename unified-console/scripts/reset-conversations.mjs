#!/usr/bin/env node
// 清理联调会话数据（不可逆）。默认 dry-run，只读打开数据库并打印行数。
//
// 用法：
//   node scripts/reset-conversations.mjs          # 干跑：只列出将清理的表与行数
//   node scripts/reset-conversations.mjs --yes    # 真删：停服 → 备份 → 删数据 → VACUUM → 启动
//
// 安全边界：
// - 只清空「会话/消息/事件/出站」白名单表，逐表用 pragma table_info 校验列形状；
// - 永不删除 tenants / users / connections / sessions / email_tokens / login_attempts
//   （渠道与账号配置本身在 runtime/allbot.config.json，不在这些表里）；
// - 删除前必须成功备份 <runtime>/backups/allbot-<ts>.db，备份校验失败就中止；
// - 中途失败会尽力把服务重新拉起来，避免用户停在「全停」状态。
//
// runtime 目录与 start-all / stop-all 保持一致：优先 `CONSOLE_RUNTIME_DIR`，
// 缺省 `<repo>/runtime`。
//
// 依赖：Node 24 内置 node:sqlite，无第三方包。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
/** 与 start-all.mjs 的 resolveRuntimeDir 同口径。 */
function resolveRuntimeDir() {
  const configured = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  if (configured) return path.resolve(configured);
  return path.join(ROOT, 'runtime');
}
const RUNTIME_DIR = resolveRuntimeDir();
const RUNTIME_DIR_FROM_ENV = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim() !== '';
const DB_PATH = path.join(RUNTIME_DIR, 'allbot.db');
const BACKUP_DIR = path.join(RUNTIME_DIR, 'backups');
const PIDS_DIR = path.join(RUNTIME_DIR, 'pids');
const STOP_SCRIPT = path.join(HERE, 'stop-all.mjs');
const START_SCRIPT = path.join(HERE, 'start-all.mjs');

/**
 * 要清空数据的表（顺序即删除顺序：先删引用方，再删被引用方）。
 * 只保留表结构，不 DROP TABLE，重启后 AllBot 照常写入。
 */
const DATA_TABLES = [
  { name: 'message_aliases', label: '消息别名', columns: ['id', 'message_id'] },
  { name: 'messages', label: '消息', columns: ['id', 'conversation_id'] },
  { name: 'attempts', label: '出站尝试记录', columns: ['id', 'command_id'] },
  { name: 'outbox', label: '出站队列', columns: ['id', 'command_id'] },
  { name: 'commands', label: '出站命令', columns: ['id'] },
  { name: 'event_log', label: '事件日志', columns: ['cursor'] },
  { name: 'inbox_events', label: '入站事件去重记录', columns: ['id'] },
  { name: 'sync_cursors', label: '同步游标', columns: ['tenant_id', 'connection_id'] },
  { name: 'conversations', label: '会话', columns: ['id', 'connection_id'] },
];

/** 绝对不能清空的配置类/身份类表（存在时也只在输出里列出，不做任何写操作）。 */
const PROTECTED_TABLES = [
  'tenants',
  'users',
  'connections',
  'sessions',
  'email_tokens',
  'login_attempts',
];

const USAGE = `清理联调会话数据（不可逆）

用法：
  node scripts/reset-conversations.mjs          # 干跑：只读列出将清理的表与行数
  node scripts/reset-conversations.mjs --yes    # 真删：停服 → 备份 → 删数据 → VACUUM → 启动

说明：
  runtime 目录默认 <repo>/runtime，可用 CONSOLE_RUNTIME_DIR 覆盖（必须与 start-all 一致）。
  会清空：${DATA_TABLES.map((table) => table.name).join(', ')}
  会保留：${PROTECTED_TABLES.join(', ')}（以及所有表结构）
  渠道与账号配置在 <runtime>/allbot.config.json，不属于本脚本的清理范围。
  同步游标（sync_cursors）也会清空；上游可能因此重新同步最近历史消息。`;

function log(message = '') {
  console.log(message);
}

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exitCode = 1;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function tableNames(db) {
  return new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => String(row.name)),
  );
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all()
    .map((row) => String(row.name));
}

function countRows(db, table) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get();
  return Number(row?.n ?? 0);
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function fileSize(filePath) {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** 列出 runtime/pids 里仍在运行的服务，避免用户不知道 --yes 会停掉什么。 */
function runningServices() {
  if (!existsSync(PIDS_DIR)) return [];
  const services = [];
  for (const file of readdirSync(PIDS_DIR).filter((name) => name.endsWith('.json'))) {
    try {
      const data = JSON.parse(readFileSync(path.join(PIDS_DIR, file), 'utf8'));
      if (isPidAlive(Number(data.pid))) services.push(`${data.name}(pid ${data.pid})`);
    } catch {
      // pid 文件损坏时忽略：stop-all 会处理。
    }
  }
  return services;
}

/**
 * 只读检查：数据库是否存在、目标表是否齐全、关键列是否匹配。
 * 抛错即中止（--yes 模式下此时还没停服务）。
 */
function inspectTargets() {
  if (!existsSync(DB_PATH)) {
    throw new Error(`数据库不存在：${DB_PATH}（请先运行 node scripts/start-all.mjs）`);
  }
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const names = tableNames(db);
    const missing = DATA_TABLES.filter((table) => !names.has(table.name)).map((table) => table.name);
    if (missing.length > 0) {
      throw new Error(`数据库缺少预期表：${missing.join(', ')}；版本不匹配时请先启动一次 AllBot 完成迁移`);
    }
    for (const table of DATA_TABLES) {
      const columns = tableColumns(db, table.name);
      const absent = table.columns.filter((column) => !columns.includes(column));
      if (absent.length > 0) {
        throw new Error(`表 ${table.name} 缺少列：${absent.join(', ')}；为避免误删已中止`);
      }
      if (!columns.length) {
        throw new Error(`表 ${table.name} 不存在或不可读；为避免误删已中止`);
      }
    }
    const protectedPresent = PROTECTED_TABLES.filter((name) => names.has(name));
    const counts = DATA_TABLES.map((table) => ({
      ...table,
      rows: countRows(db, table.name),
    }));
    return { counts, protectedPresent, names: [...names] };
  } finally {
    db.close();
  }
}

function printPlan(snapshot) {
  log('将清理（保留表结构，只删数据）：');
  log(`  ${'表'.padEnd(20)} ${'说明'.padEnd(18)} 行数`);
  for (const table of snapshot.counts) {
    log(`  ${table.name.padEnd(22)} ${table.label.padEnd(20)} ${String(table.rows).padStart(5)}`);
  }
  const total = snapshot.counts.reduce((sum, table) => sum + table.rows, 0);
  log(`  合计 ${total} 行`);
  log('');
  log(`保留配置/身份类表：${snapshot.protectedPresent.join(', ') || '（无）'}`);
}

function backupPathFor(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let candidate = path.join(BACKUP_DIR, `allbot-${stamp}.db`);
  let suffix = 2;
  while (existsSync(candidate)) {
    candidate = path.join(BACKUP_DIR, `allbot-${stamp}-${suffix}.db`);
    suffix += 1;
  }
  return candidate;
}

/**
 * 备份数据库。
 *
 * stop-all 用 taskkill /F，SQLite 来不及把 WAL 合并回主库；直接复制 .db 会丢最新
 * 写入。这里先用 wal_checkpoint(TRUNCATE) 把 WAL 落盘，再用 VACUUM INTO 导出一份
 * 一致的独立副本，最后只读打开副本校验表结构与行数。
 */
function createBackup(expectedConversations) {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const backupPath = backupPathFor();
  const db = new DatabaseSync(DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }

  if (!existsSync(backupPath) || fileSize(backupPath) === 0) {
    throw new Error(`备份文件未生成或为空：${backupPath}`);
  }
  const check = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const names = tableNames(check);
    for (const table of DATA_TABLES) {
      if (!names.has(table.name)) throw new Error(`备份缺少表 ${table.name}：${backupPath}`);
    }
    const conversations = countRows(check, 'conversations');
    if (conversations !== expectedConversations) {
      throw new Error(`备份校验失败：conversations ${conversations} != 备份前 ${expectedConversations}`);
    }
    return { path: backupPath, bytes: fileSize(backupPath), conversations };
  } finally {
    check.close();
  }
}

/** 在一个事务里清空白名单表，然后 VACUUM 回收文件体积。 */
function purgeData() {
  const db = new DatabaseSync(DB_PATH);
  const deleted = {};
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of DATA_TABLES) {
        const result = db.prepare(`DELETE FROM ${quoteIdent(table.name)}`).run();
        deleted[table.name] = Number(result?.changes ?? 0);
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 事务已结束。
      }
      throw error;
    }
    db.exec('VACUUM');
    return deleted;
  } finally {
    db.close();
  }
}

function runNodeScript(scriptPath, label) {
  log(`[RUN] node ${path.relative(ROOT, scriptPath)}（${label}）`);
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw new Error(`${label}失败：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${label}失败：退出码 ${result.status ?? 'n/a'}`);
  }
}

function runYes(snapshot) {
  // 停服前先确认备份目录可写、目标表形状正常（inspectTargets 已做只读校验）。
  mkdirSync(BACKUP_DIR, { recursive: true });

  const running = runningServices();
  log('');
  log('=== 真实清理（--yes） ===');
  log('这是不可逆操作：会话、消息、事件与出站记录会被永久删除；');
  log('删除前会先把 allbot.db 备份到 <runtime>/backups/。');
  log(running.length > 0
    ? `当前将先停止服务：${running.join('，')}`
    : '当前没有记录在运行的服务（可能已停止）。');
  log('');

  let restartAttempted = false;
  let stopped = false;
  const ensureStarted = (reason) => {
    if (restartAttempted) return;
    restartAttempted = true;
    log('');
    log(`步骤 5/5：${reason}`);
    runNodeScript(START_SCRIPT, '启动服务');
  };

  try {
    log('步骤 1/5：停止服务…');
    stopped = true;
    runNodeScript(STOP_SCRIPT, '停止服务');

    log('');
    log('步骤 2/5：备份数据库…');
    const backup = createBackup(snapshot.counts.find((table) => table.name === 'conversations')?.rows ?? 0);
    log(`[OK] 备份完成：${path.relative(ROOT, backup.path)}（${formatBytes(backup.bytes)}，conversations=${backup.conversations}）`);

    log('');
    log('步骤 3/5：删除会话相关数据…');
    const deleted = purgeData();
    for (const table of DATA_TABLES) {
      log(`  ${table.name.padEnd(22)} 删除 ${String(deleted[table.name] ?? 0).padStart(5)} 行`);
    }

    log('');
    log('步骤 4/5：VACUUM 完成（文件体积：' + formatBytes(fileSize(DB_PATH)) + '）');
    log('[OK] 会话数据已清理。');

    ensureStarted('重新启动服务…');
  } catch (error) {
    fail(error?.message ?? String(error));
    if (stopped) {
      log('');
      log('清理流程失败：尝试恢复服务，避免停在「全停」状态…');
      try {
        restartAttempted = true;
        runNodeScript(START_SCRIPT, '恢复启动');
      } catch (restartError) {
        console.error(`[FAIL] 恢复启动也失败了：${restartError?.message ?? restartError}`);
        console.error('请手动运行：node scripts/start-all.mjs，并检查 logs/ 下的服务日志。');
      }
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    log(USAGE);
    return;
  }
  const unknown = args.filter((arg) => arg !== '--yes' && arg !== '-y');
  if (unknown.length > 0) {
    console.error(`未知参数：${unknown.join(' ')}`);
    log('');
    log(USAGE);
    process.exitCode = 2;
    return;
  }
  const confirmed = args.includes('--yes') || args.includes('-y');

  log('统一控制台 · 会话数据清理');
  log(`数据库：${DB_PATH}（${formatBytes(fileSize(DB_PATH))}${RUNTIME_DIR_FROM_ENV ? '，来自 CONSOLE_RUNTIME_DIR' : ''}）`);
  if (existsSync(`${DB_PATH}-wal`)) {
    log(`WAL：${formatBytes(fileSize(`${DB_PATH}-wal`))}`);
  }
  log('');

  let snapshot;
  try {
    snapshot = inspectTargets();
  } catch (error) {
    fail(error?.message ?? String(error));
    return;
  }

  log(confirmed ? '模式：--yes（真实清理）' : '模式：dry-run（只读，不修改任何文件）');
  log('');
  printPlan(snapshot);
  log('');

  if (!confirmed) {
    const running = runningServices();
    if (running.length > 0) log(`当前运行中的服务：${running.join('，')}`);
    log('本模式下不会停服、不会备份、不会删除任何数据。');
    log('确认要清理时执行：node scripts/reset-conversations.mjs --yes');
    log('注意：--yes 不可逆，会先停服并自动备份到 <runtime>/backups/。');
    return;
  }

  runYes(snapshot);
}

main();
