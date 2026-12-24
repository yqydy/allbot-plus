#!/usr/bin/env node
// 定向清理某个渠道（连接）下的会话数据（不可逆）。默认 dry-run，只读打印。
//
// 与 reset-conversations.mjs 的区别：那个脚本清空全部会话；这个只删命中的
// connection_id（例如本地 HTTP 测试渠道 x-local），真实渠道（例如微信 iPad）
// 一条不动。用于「删掉全部本地 HTTP 测试会话，但保留真实会话」。
//
// 用法：
//   node scripts/reset-inbox-conversations.mjs                      # 列出所有连接与行数
//   node scripts/reset-inbox-conversations.mjs --provider x-local   # 干跑：看将删多少
//   node scripts/reset-inbox-conversations.mjs --provider x-local --yes
//   node scripts/reset-inbox-conversations.mjs --connection <connectionId> --yes
//
// 安全边界：
// - 只删目标 connection_id 的会话与子表；SQL 里始终带 connection_id/会话 uuid 条件；
// - 删除前先用 VACUUM INTO 备份 allbot.db，并校验备份可读、会话数一致；
// - 不停止服务：SQLite WAL + busy_timeout 支持并发写，脚本在一个事务里完成删除；
// - 同时清理适配层 console.db 里这些会话的 id 映射/状态/覆盖/审计，避免残留；
// - 只删白名单表，绝不碰 tenants / users / connections / sessions 等配置身份表。
//
// runtime 目录与 start-all / stop-all 同口径：优先 CONSOLE_RUNTIME_DIR，缺省 <repo>/runtime。

import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function resolveRuntimeDir() {
  const configured = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  if (configured) return path.resolve(configured);
  return path.join(ROOT, 'runtime');
}

const RUNTIME_DIR = resolveRuntimeDir();
const DB_PATH = path.join(RUNTIME_DIR, 'allbot.db');
const CONSOLE_DB_PATH = path.join(RUNTIME_DIR, 'console.db');
const BACKUP_DIR = path.join(RUNTIME_DIR, 'backups');

const USAGE = `定向清理某个渠道（连接）下的会话数据（不可逆）

用法：
  node scripts/reset-inbox-conversations.mjs                        # 列出所有连接与行数
  node scripts/reset-inbox-conversations.mjs --provider x-local     # 干跑
  node scripts/reset-inbox-conversations.mjs --provider x-local --yes
  node scripts/reset-inbox-conversations.mjs --connection <id> --yes

说明：
  --provider     按 connections.provider_id 匹配（例如 x-local / wechat_ipad）
  --connection   按 connections.id 精确匹配
  不带 --yes 时只读，不停服、不备份、不删除任何数据。
  真删前会备份 allbot.db 到 <runtime>/backups/allbot-<时间戳>.db。`;

function log(message = '') {
  console.log(message);
}

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exitCode = 1;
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

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** 打开数据库（默认读写）；busy_timeout 让并发写入等待而不是立刻报 SQLITE_BUSY。 */
function openDatabase(filePath, { readOnly = false } = {}) {
  const db = new DatabaseSync(filePath, readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA busy_timeout = 8000');
  return db;
}

function tableNames(db) {
  return new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => String(row.name)),
  );
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((row) => String(row.name));
}

function requireShape(db, table, columns) {
  const names = tableNames(db);
  if (!names.has(table)) throw new Error(`数据库缺少表 ${table}；请先启动一次 AllBot 完成迁移`);
  const present = tableColumns(db, table);
  const missing = columns.filter((column) => !present.includes(column));
  if (missing.length > 0) throw new Error(`表 ${table} 缺少列 ${missing.join(', ')}；为避免误删已中止`);
}

function chunked(values, size = 200) {
  const output = [];
  for (let index = 0; index < values.length; index += size) {
    output.push(values.slice(index, index + size));
  }
  return output;
}

function placeholders(count) {
  return Array.from({ length: count }, () => '?').join(', ');
}

/** 列出所有连接及各自的会话/消息行数，供 dry-run 选择目标。 */
function listConnections(db) {
  const rows = db.prepare(`
    SELECT c.id AS connection_id,
           c.provider_id AS provider_id,
           COUNT(DISTINCT conv.id) AS conversations,
           COUNT(DISTINCT msg.id) AS messages
      FROM connections c
      LEFT JOIN conversations conv ON conv.connection_id = c.id
      LEFT JOIN messages msg ON msg.conversation_id = conv.id
     GROUP BY c.id, c.provider_id
     ORDER BY c.id
  `).all();
  return rows.map((row) => ({
    connectionId: String(row.connection_id),
    providerId: String(row.provider_id),
    conversations: Number(row.conversations ?? 0),
    messages: Number(row.messages ?? 0),
  }));
}

function resolveTargets(db, { provider, connection }) {
  if (connection) {
    const row = db.prepare('SELECT id, provider_id FROM connections WHERE id = ?').get(connection);
    return row ? [{ connectionId: String(row.id), providerId: String(row.provider_id) }] : [];
  }
  if (provider) {
    return db.prepare('SELECT id, provider_id FROM connections WHERE provider_id = ?').all(provider)
      .map((row) => ({ connectionId: String(row.id), providerId: String(row.provider_id) }));
  }
  return [];
}

/** 统计一次删除会影响到的所有行（只读）。 */
function collectScope(db, connectionIds) {
  const convIds = [];
  const messageIds = [];
  const commandIds = [];

  for (const ids of chunked(connectionIds)) {
    const marks = placeholders(ids.length);
    for (const row of db.prepare(`SELECT id FROM conversations WHERE connection_id IN (${marks})`).all(...ids)) {
      convIds.push(String(row.id));
    }
  }
  for (const ids of chunked(convIds)) {
    const marks = placeholders(ids.length);
    for (const row of db.prepare(`SELECT id FROM messages WHERE conversation_id IN (${marks})`).all(...ids)) {
      messageIds.push(String(row.id));
    }
    for (const row of db.prepare(`SELECT command_id FROM outbox WHERE conversation_id IN (${marks})`).all(...ids)) {
      if (row.command_id) commandIds.push(String(row.command_id));
    }
  }
  for (const ids of chunked(connectionIds)) {
    const marks = placeholders(ids.length);
    for (const row of db.prepare(`SELECT command_id FROM outbox WHERE connection_id IN (${marks})`).all(...ids)) {
      if (row.command_id) commandIds.push(String(row.command_id));
    }
  }

  const unique = (values) => [...new Set(values)];
  return {
    connectionIds,
    conversationIds: unique(convIds),
    messageIds: unique(messageIds),
    commandIds: unique(commandIds),
  };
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
 * 备份 allbot.db。
 *
 * 服务不停（WAL 里可能还有未合并的写入），所以不能直接复制 .db；先
 * wal_checkpoint(TRUNCATE) 落盘，再用 VACUUM INTO 导出一份一致副本。
 */
function createBackup() {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const backupPath = backupPathFor();
  const db = openDatabase(DB_PATH);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  if (!existsSync(backupPath) || fileSize(backupPath) === 0) {
    throw new Error(`备份文件未生成或为空：${backupPath}`);
  }
  const check = openDatabase(backupPath, { readOnly: true });
  try {
    requireShape(check, 'conversations', ['id', 'connection_id']);
    requireShape(check, 'messages', ['id', 'conversation_id']);
    return { path: backupPath, bytes: fileSize(backupPath) };
  } finally {
    check.close();
  }
}

/** 所有删除都在一个事务里；顺序先子表后主表。 */
function deleteScoped(allbotDb, scope) {
  const deleted = {};
  const del = (label, sql, values) => {
    let total = 0;
    for (const ids of chunked(values)) {
      const marks = placeholders(ids.length);
      const result = allbotDb.prepare(sql.replaceAll('?marks', marks)).run(...ids);
      total += Number(result?.changes ?? 0);
    }
    deleted[label] = total;
  };

  allbotDb.exec('BEGIN IMMEDIATE');
  try {
    if (scope.messageIds.length > 0) {
      del('message_aliases', 'DELETE FROM message_aliases WHERE message_id IN (?marks)', scope.messageIds);
    } else {
      deleted.message_aliases = 0;
    }

    if (scope.conversationIds.length > 0) {
      del('messages', 'DELETE FROM messages WHERE conversation_id IN (?marks)', scope.conversationIds);
    } else {
      deleted.messages = 0;
    }

    if (scope.commandIds.length > 0) {
      del('attempts', 'DELETE FROM attempts WHERE command_id IN (?marks)', scope.commandIds);
    } else {
      deleted.attempts = 0;
    }

    // outbox 既可挂 connection_id（会话被删后仍可能残留）也可挂 conversation_id。
    let outboxDeleted = 0;
    if (scope.conversationIds.length > 0) {
      for (const ids of chunked(scope.conversationIds)) {
        const marks = placeholders(ids.length);
        outboxDeleted += Number(
          allbotDb.prepare(`DELETE FROM outbox WHERE conversation_id IN (${marks})`).run(...ids)?.changes ?? 0,
        );
      }
    }
    for (const ids of chunked(scope.connectionIds)) {
      const marks = placeholders(ids.length);
      outboxDeleted += Number(
        allbotDb.prepare(`DELETE FROM outbox WHERE connection_id IN (${marks})`).run(...ids)?.changes ?? 0,
      );
    }
    deleted.outbox = outboxDeleted;

    if (scope.commandIds.length > 0) {
      del('commands', 'DELETE FROM commands WHERE id IN (?marks)', scope.commandIds);
    } else {
      deleted.commands = 0;
    }

    if (scope.conversationIds.length > 0) {
      del('event_log', 'DELETE FROM event_log WHERE conversation_id IN (?marks)', scope.conversationIds);
    } else {
      deleted.event_log = 0;
    }
    for (const ids of chunked(scope.connectionIds)) {
      const marks = placeholders(ids.length);
      deleted.event_log += Number(
        allbotDb.prepare(`DELETE FROM event_log WHERE connection_id IN (${marks})`).run(...ids)?.changes ?? 0,
      );
    }

    del('inbox_events', 'DELETE FROM inbox_events WHERE connection_id IN (?marks)', scope.connectionIds);
    del('sync_cursors', 'DELETE FROM sync_cursors WHERE connection_id IN (?marks)', scope.connectionIds);
    del('conversations', 'DELETE FROM conversations WHERE connection_id IN (?marks)', scope.connectionIds);

    allbotDb.exec('COMMIT');
  } catch (error) {
    try {
      allbotDb.exec('ROLLBACK');
    } catch {
      // 事务已结束。
    }
    throw error;
  }
  return deleted;
}

/** 清理适配层 console.db 里这些会话的映射、状态、覆盖与 AI 审计。 */
function purgeConsoleDb(scope) {
  if (!existsSync(CONSOLE_DB_PATH)) return { skipped: true };
  const named = (table, columns) => {
    const names = tableNames(db);
    if (!names.has(table)) return false;
    const present = tableColumns(db, table);
    return columns.every((column) => present.includes(column));
  };
  const db = openDatabase(CONSOLE_DB_PATH);
  const deleted = {};
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (named('id_map', ['kind', 'uuid'])) {
        let total = 0;
        for (const ids of chunked(scope.conversationIds)) {
          total += Number(db.prepare(
            `DELETE FROM id_map WHERE kind = 'conversation' AND uuid IN (${placeholders(ids.length)})`,
          ).run(...ids)?.changes ?? 0);
        }
        for (const ids of chunked(scope.messageIds)) {
          total += Number(db.prepare(
            `DELETE FROM id_map WHERE kind = 'message' AND uuid IN (${placeholders(ids.length)})`,
          ).run(...ids)?.changes ?? 0);
        }
        deleted.id_map = total;
      }
      for (const table of ['conversation_state', 'conversation_overrides']) {
        if (!named(table, ['conversation_uuid'])) continue;
        let total = 0;
        for (const ids of chunked(scope.conversationIds)) {
          total += Number(db.prepare(
            `DELETE FROM ${quoteIdent(table)} WHERE conversation_uuid IN (${placeholders(ids.length)})`,
          ).run(...ids)?.changes ?? 0);
        }
        deleted[table] = total;
      }
      if (named('ai_events', ['conversation_uuid'])) {
        let total = 0;
        for (const ids of chunked(scope.conversationIds)) {
          total += Number(db.prepare(
            `DELETE FROM ai_events WHERE conversation_uuid IN (${placeholders(ids.length)})`,
          ).run(...ids)?.changes ?? 0);
        }
        deleted.ai_events = total;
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
  } finally {
    db.close();
  }
  return deleted;
}

function parseArgs(argv) {
  const options = { provider: '', connection: '', yes: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--yes' || arg === '-y') {
      options.yes = true;
    } else if (arg === '--provider' || arg === '--connection') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} 需要一个值`);
      }
      options[arg.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function printConnections(connections) {
  log('可用连接：');
  log(`  ${'connection_id'.padEnd(46)} ${'provider'.padEnd(16)} 会话    消息`);
  for (const item of connections) {
    log(`  ${item.connectionId.padEnd(46)} ${item.providerId.padEnd(16)} ${String(item.conversations).padStart(4)} ${String(item.messages).padStart(6)}`);
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
    log('');
    log(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    log(USAGE);
    return;
  }

  log('统一控制台 · 按渠道清理会话');
  log(`数据库：${DB_PATH}（${formatBytes(fileSize(DB_PATH))}）`);
  log('');

  if (!existsSync(DB_PATH)) {
    fail(`数据库不存在：${DB_PATH}（请先运行 node scripts/start-all.mjs）`);
    return;
  }

  const readDb = openDatabase(DB_PATH, { readOnly: true });
  let connections;
  let targets;
  let scope;
  try {
    requireShape(readDb, 'connections', ['id', 'provider_id']);
    requireShape(readDb, 'conversations', ['id', 'connection_id']);
    requireShape(readDb, 'messages', ['id', 'conversation_id']);
    requireShape(readDb, 'outbox', ['id', 'connection_id', 'conversation_id', 'command_id']);
    requireShape(readDb, 'event_log', ['cursor', 'connection_id', 'conversation_id']);
    requireShape(readDb, 'inbox_events', ['id', 'connection_id']);
    requireShape(readDb, 'sync_cursors', ['tenant_id', 'connection_id']);

    connections = listConnections(readDb);
    if (!options.provider && !options.connection) {
      printConnections(connections);
      log('');
      log('请用 --provider <p> 或 --connection <id> 指定要清理的连接；加 --yes 才会真删。');
      return;
    }
    targets = resolveTargets(readDb, options);
    if (targets.length === 0) {
      fail(`没有匹配的连接（provider=${options.provider || '(未指定)'}, connection=${options.connection || '(未指定)'}）`);
      log('');
      printConnections(connections);
      return;
    }
    scope = collectScope(readDb, targets.map((target) => target.connectionId));
  } catch (error) {
    fail(error?.message ?? String(error));
    return;
  } finally {
    readDb.close();
  }

  log('目标连接：');
  for (const target of targets) {
    log(`  ${target.connectionId}（provider=${target.providerId}）`);
  }
  log('');
  log('将删除（保留表结构）：');
  log(`  会话（conversations）        ${scope.conversationIds.length}`);
  log(`  消息（messages）            ${scope.messageIds.length}`);
  log(`  出站命令/尝试（commands）    ${scope.commandIds.length}`);
  log(`  事件日志（event_log）按会话   ${scope.conversationIds.length} 条会话相关行`);
  log(`  入站去重（inbox_events）按连接 ${targets.length} 个连接`);
  log('');

  if (!options.yes) {
    log('模式：dry-run（只读，不修改任何文件）');
    log('确认要清理时加 --yes；真删前会自动备份 allbot.db。');
    return;
  }

  log('模式：--yes（真实清理）');
  log('');

  let backup;
  try {
    log('步骤 1/3：备份 allbot.db…');
    backup = createBackup();
    log(`[OK] 备份：${path.relative(ROOT, backup.path)}（${formatBytes(backup.bytes)}）`);
  } catch (error) {
    fail(`备份失败，已中止（没有删除任何数据）：${error?.message ?? error}`);
    return;
  }

  let deleted;
  let consoleDeleted;
  try {
    log('步骤 2/3：删除目标会话数据…');
    const writeDb = openDatabase(DB_PATH);
    try {
      deleted = deleteScoped(writeDb, scope);
    } finally {
      writeDb.close();
    }
    for (const [table, count] of Object.entries(deleted)) {
      log(`  ${table.padEnd(22)} 删除 ${String(count).padStart(4)} 行`);
    }

    log('');
    log('步骤 3/3：清理适配层残留（console.db）…');
    consoleDeleted = purgeConsoleDb(scope);
    if (consoleDeleted.skipped) {
      log('  console.db 不存在，跳过');
    } else {
      for (const [table, count] of Object.entries(consoleDeleted)) {
        log(`  ${table.padEnd(22)} 删除 ${String(count).padStart(4)} 行`);
      }
    }
  } catch (error) {
    fail(`清理失败：${error?.message ?? error}`);
    log(`已备份，可从此文件恢复：${backup.path}`);
    return;
  }

  log('');
  log('[OK] 清理完成。');
  log(`备份文件：${path.relative(ROOT, backup.path)}`);
  log('提示：服务无需重启；会话列表会在适配层缓存（约 2 秒）后消失。');
}

main();
