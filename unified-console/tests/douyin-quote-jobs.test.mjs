import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  findDouyinQuoteJob,
  listDouyinQuoteJobs,
  pruneDouyinQuoteJobs,
  removeDouyinQuoteJob,
  writeDouyinQuoteJob,
} from '../adapter/src/chatwoot/douyin-quote-jobs.mjs';

function withTemp(fn) {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'douyin-quote-jobs-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('writeDouyinQuoteJob + findDouyinQuoteJob：按 peerName 与正文后缀匹配', withTemp(async dir => {
  const now = 1_800_000_000_000;
  const job = writeDouyinQuoteJob({
    channel: 'douyin',
    conversationUuid: 'conv-1',
    peerName: '示例用户*',
    bodyText: '回复正文',
    target: { messageId: 'm-target', nativeId: 'native-1', text: '原消息', isSelf: false },
  }, { dir, now });
  assert.ok(job.id);
  assert.equal(listDouyinQuoteJobs({ dir, now }).length, 1);

  const hit = findDouyinQuoteJob({
    peerName: '示例用户',
    text: '「引用 示例用户」原消息回复正文',
    dir,
    now: now + 1000,
  });
  assert.equal(hit?.id, job.id);
  assert.equal(hit?.bodyText, '回复正文');
  assert.equal(hit?.target?.messageId, 'm-target');

  assert.equal(findDouyinQuoteJob({
    peerName: '另一个用户',
    text: '「引用 示例用户」原消息回复正文',
    dir,
    now: now + 1000,
  }), null);
  assert.equal(findDouyinQuoteJob({
    peerName: '示例用户',
    text: '普通消息回复正文',
    dir,
    now: now + 1000,
  }), null);

  removeDouyinQuoteJob(job.id, { dir });
  assert.equal(listDouyinQuoteJobs({ dir, now: now + 1000 }).length, 0);
}));

test('pruneDouyinQuoteJobs：过期任务会被清理', withTemp(async dir => {
  const now = 1_800_000_000_000;
  const oldJob = writeDouyinQuoteJob({
    peerName: '示例用户',
    bodyText: '旧正文',
    target: { text: '旧目标', isSelf: false },
  }, { dir, now });
  const newJob = writeDouyinQuoteJob({
    peerName: '示例用户',
    bodyText: '新正文',
    target: { text: '新目标', isSelf: false },
  }, { dir, now: now + 300_000 });
  assert.equal(pruneDouyinQuoteJobs({ dir, now: now + 400_000, maxAgeMs: 300_000 }), 1);
  const remaining = readdirSync(dir);
  assert.equal(remaining.length, 1);
  assert.ok(remaining[0].includes(String(newJob.id)) || readdirSync(dir).some(name => name.endsWith('.json')));
  const jobs = listDouyinQuoteJobs({ dir, now: now + 400_000 });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, newJob.id);
  assert.notEqual(jobs[0].id, oldJob.id);
}));

test('writeDouyinQuoteJob：拒绝没有正文/目标的空任务', withTemp(async dir => {
  assert.throws(() => writeDouyinQuoteJob({ peerName: '示例用户', bodyText: '', target: { text: 'x' } }, { dir }), /bodyText/);
  assert.throws(() => writeDouyinQuoteJob({ peerName: '示例用户', bodyText: '正文', target: {} }, { dir }), /target/);
  assert.equal(listDouyinQuoteJobs({ dir }).length, 0);
}));
