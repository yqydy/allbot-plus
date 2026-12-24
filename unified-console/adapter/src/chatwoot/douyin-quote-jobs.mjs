// 抖音原生引用的「任务侧信道」：适配层在发送引用消息前写入目标消息与正文，
// 无头 Edge/Chrome RPA（scripts/douyin-edge-rpa.mjs）在发送时认领任务并点击「回复」。
// 任务文件只存在本地 runtime 目录，含聊天内容，禁止提交到仓库。

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_TTL_MS = 5 * 60 * 1000;

function resolveJobsDir(dir) {
  const value = dir || process.env.CONSOLE_QUOTE_JOBS_DIR || path.join(ROOT, 'runtime', 'douyin-quote-jobs');
  return path.resolve(String(value));
}

/** 去掉抖音昵称末尾的星号并忽略大小写，用于适配层与 RPA 的会话名对齐。 */
export function quotePeerKey(value) {
  return String(value ?? '').trim().replace(/\*+$/u, '').trim().toLowerCase();
}

/**
 * @param {{channel?: string, conversationUuid?: string, peerName?: string, bodyText: string,
 *   target: {messageId?: string, nativeId?: string, text: string, isSelf?: boolean|null,
 *   senderName?: string|null}, createdAt?: number}} input
 * @param {{dir?: string, now?: number}} [options]
 */
export function writeDouyinQuoteJob(input, { dir, now = Date.now() } = {}) {
  const bodyText = String(input?.bodyText ?? '').trim();
  const target = input?.target;
  if (bodyText === '') throw new Error('writeDouyinQuoteJob: bodyText 不能为空');
  if (!target || typeof target.text !== 'string' || target.text.trim() === '') {
    throw new Error('writeDouyinQuoteJob: target.text 不能为空');
  }
  const peerName = String(input?.peerName ?? '').trim();
  const createdAt = Number.isFinite(input?.createdAt) ? input.createdAt : now;
  const job = {
    version: 1,
    id: randomUUID(),
    channel: String(input?.channel ?? 'douyin'),
    createdAt: new Date(createdAt).toISOString(),
    conversationUuid: input?.conversationUuid ?? null,
    peerName,
    peerNameKey: quotePeerKey(peerName),
    bodyText,
    ...(input?.echoId ? { echoId: String(input.echoId) } : {}),
    target: {
      messageId: target.messageId ?? null,
      nativeId: target.nativeId ?? null,
      text: target.text.trim(),
      isSelf: target.isSelf === true ? true : target.isSelf === false ? false : null,
      senderName: target.senderName ?? null,
    },
  };
  const jobsDir = resolveJobsDir(dir);
  mkdirSync(jobsDir, { recursive: true });
  const fileName = `${createdAt}-${job.id}.json`;
  writeFileSync(path.join(jobsDir, fileName), `${JSON.stringify(job, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return job;
}

function readJobFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') return null;
    if (parsed.channel && parsed.channel !== 'douyin') return null;
    if (typeof parsed.bodyText !== 'string' || parsed.bodyText.trim() === '') return null;
    if (!parsed.target || typeof parsed.target.text !== 'string' || parsed.target.text.trim() === '') return null;
    const createdAtMs = Date.parse(String(parsed.createdAt ?? ''));
    if (!Number.isFinite(createdAtMs)) return null;
    return { job: parsed, createdAtMs, fileName: path.basename(filePath) };
  } catch {
    return null;
  }
}

/** 列出未过期的任务，按创建时间升序（旧的先被认领）。 */
export function listDouyinQuoteJobs({ dir, now = Date.now(), maxAgeMs = DEFAULT_TTL_MS } = {}) {
  const jobsDir = resolveJobsDir(dir);
  if (!existsSync(jobsDir)) return [];
  const rows = [];
  for (const fileName of readdirSync(jobsDir)) {
    if (!fileName.endsWith('.json')) continue;
    const parsed = readJobFile(path.join(jobsDir, fileName));
    if (!parsed) continue;
    if (now - parsed.createdAtMs > maxAgeMs) continue;
    rows.push(parsed);
  }
  rows.sort((a, b) => a.createdAtMs - b.createdAtMs || a.fileName.localeCompare(b.fileName));
  return rows.map(row => row.job);
}

/** 清理过期/损坏的任务文件，返回删除数量。 */
export function pruneDouyinQuoteJobs({ dir, now = Date.now(), maxAgeMs = DEFAULT_TTL_MS } = {}) {
  const jobsDir = resolveJobsDir(dir);
  if (!existsSync(jobsDir)) return 0;
  let removed = 0;
  for (const fileName of readdirSync(jobsDir)) {
    if (!fileName.endsWith('.json')) continue;
    const filePath = path.join(jobsDir, fileName);
    const parsed = readJobFile(filePath);
    if (parsed && now - parsed.createdAtMs <= maxAgeMs) continue;
    try {
      rmSync(filePath, { force: true });
      removed += 1;
    } catch {
      // 文件可能已被其它进程删除
    }
  }
  return removed;
}

/**
 * 按 RPA 收到的 peerName + outbound text 匹配任务。
 * text 由 AllBot 生成（引用段文本 + 正文），所以正文必须作为后缀出现。
 */
export function findDouyinQuoteJob({ peerName = '', text = '', dir, now = Date.now(), maxAgeMs = DEFAULT_TTL_MS } = {}) {
  const jobs = listDouyinQuoteJobs({ dir, now, maxAgeMs });
  const peerKey = quotePeerKey(peerName);
  const outboundText = String(text ?? '');
  if (!outboundText.startsWith('「引用')) return null;
  for (const job of jobs) {
    if (peerKey && job.peerNameKey && peerKey !== job.peerNameKey) continue;
    if (!job.bodyText) continue;
    if (outboundText.length <= job.bodyText.length) continue;
    if (!outboundText.endsWith(job.bodyText)) continue;
    return job;
  }
  return null;
}

/**
 * 同一 echo_id 重试时复用已有引用任务，避免重复写任务/重复触发 RPA。
 * 任务在成功发送后由 RPA 删除；失败/超时未删除时，重试仍指向同一目标与正文。
 */
export function findDouyinQuoteJobByEcho({
  echoId = '',
  conversationUuid = null,
  bodyText = null,
  dir,
  now = Date.now(),
  maxAgeMs = DEFAULT_TTL_MS,
} = {}) {
  const key = String(echoId ?? '');
  if (key === '') return null;
  const wantedBody = bodyText === null || bodyText === undefined ? null : String(bodyText).trim();
  for (const job of listDouyinQuoteJobs({ dir, now, maxAgeMs })) {
    if (job.echoId !== key) continue;
    if (conversationUuid && job.conversationUuid && job.conversationUuid !== conversationUuid) continue;
    if (wantedBody !== null && job.bodyText !== wantedBody) continue;
    return job;
  }
  return null;
}

export function removeDouyinQuoteJob(id, { dir } = {}) {
  if (!id) return false;
  const jobsDir = resolveJobsDir(dir);
  if (!existsSync(jobsDir)) return false;
  const suffix = `-${id}.json`;
  for (const fileName of readdirSync(jobsDir)) {
    if (!fileName.endsWith(suffix)) continue;
    try {
      rmSync(path.join(jobsDir, fileName), { force: true });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export const DOUYIN_QUOTE_JOB_TTL_MS = DEFAULT_TTL_MS;
export { resolveJobsDir as resolveDouyinQuoteJobsDir };
