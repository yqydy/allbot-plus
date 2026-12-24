import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { prepareDouyinQuoteJob } from '../adapter/src/chatwoot/douyin-quote.mjs';

test('prepareDouyinQuoteJob：抖音纯文本引用生成任务，带 peerName/正文/目标', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'douyin-prepare-'));
  const old = process.env.CONSOLE_QUOTE_JOBS_DIR;
  process.env.CONSOLE_QUOTE_JOBS_DIR = dir;
  try {
    const allbot = {
      async conversation(uuid) {
        assert.equal(uuid, 'conv-1');
        return {
          messages: [
            { messageId: 'target-uuid', nativeId: 'native-1', text: '被引用的原消息', direction: 'inbound', senderName: '示例用户' },
            { messageId: 'other', text: '其他', direction: 'outbound' },
          ],
        };
      },
    };
    const store = { uuidOf(kind, cid) { return kind === 'message' && cid === 12345 ? 'target-uuid' : null; } };
    const job = await prepareDouyinQuoteJob({
      allbot,
      uuid: 'conv-1',
      summary: { id: 'conv-1', providerId: 'douyin', peerName: '示例用户*' },
      store,
      body: {
        content: '你好',
        content_attributes: { in_reply_to: 12345 },
      },
    });
    assert.ok(job, '应生成引用任务');
    assert.equal(job.peerName, '示例用户*');
    assert.equal(job.bodyText, '你好');
    assert.equal(job.target.messageId, 'target-uuid');
    assert.equal(job.target.nativeId, 'native-1');
    assert.equal(job.target.text, '被引用的原消息');
    assert.equal(job.target.isSelf, false);
    assert.equal(job.conversationUuid, 'conv-1');
  } finally {
    if (old === undefined) delete process.env.CONSOLE_QUOTE_JOBS_DIR;
    else process.env.CONSOLE_QUOTE_JOBS_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareDouyinQuoteJob：非抖音/带附件/无引用/找不到目标时不生成任务', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'douyin-prepare-'));
  const old = process.env.CONSOLE_QUOTE_JOBS_DIR;
  process.env.CONSOLE_QUOTE_JOBS_DIR = dir;
  try {
    const allbot = { async conversation() { return { messages: [] }; } };
    const store = { uuidOf() { return 'target-uuid'; } };
    const base = {
      allbot, uuid: 'conv-1', store,
      summary: { id: 'conv-1', providerId: 'douyin', peerName: '示例用户' },
      body: { content: '你好', content_attributes: { in_reply_to: 1 } },
    };
    assert.equal(await prepareDouyinQuoteJob({ ...base, summary: { ...base.summary, providerId: 'onebot' } }), null);
    assert.equal(await prepareDouyinQuoteJob({ ...base, body: { ...base.body, attachments: [{ filename: 'a.png' }] } }), null);
    assert.equal(await prepareDouyinQuoteJob({ ...base, body: { content: '你好' } }), null);
    // 目标不在会话消息里（可能太旧），不生成任务，保留原降级行为
    assert.equal(await prepareDouyinQuoteJob(base), null);
  } finally {
    if (old === undefined) delete process.env.CONSOLE_QUOTE_JOBS_DIR;
    else process.env.CONSOLE_QUOTE_JOBS_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
