import test from 'node:test';
import assert from 'node:assert/strict';

import { createFakeWechatSelkies } from './fake-wechat-selkies.mjs';
import { createPelorusClient, PelorusError } from '../src/pelorus.js';
import { createExportClient, parseExportJson, ExportClientError } from '../src/export-client.js';

function basicHeader(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

async function withFake(options, run) {
  const fake = await createFakeWechatSelkies(options);
  try {
    return await run(fake);
  } finally {
    await fake.close();
  }
}

// ---------- parseExportJson ----------

test('parseExportJson 保留 19 位整数为字符串，且不改动字符串里的数字内容', () => {
  const parsed = parseExportJson(
    '{"server_id":1740000000000000001,"local_id":1740000000000000002,'
      + '"note":"server_id: 42 和 local_id 7","count":3,"ok":true,"empty":[],"nothing":null}',
  );

  assert.equal(parsed.server_id, '1740000000000000001');
  assert.equal(parsed.local_id, '1740000000000000002');
  assert.equal(parsed.note, 'server_id: 42 和 local_id 7');
  assert.equal(parsed.count, '3');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.empty, []);
  assert.equal(parsed.nothing, null);
});

test('parseExportJson 尊重字符串转义并保留负数/小数/指数', () => {
  const parsed = parseExportJson(
    '{"text":"引号 \\" 与反斜杠 \\\\ 之后的数字 42","n":-1.5e3,"m":0}',
  );

  assert.equal(parsed.text, '引号 " 与反斜杠 \\ 之后的数字 42');
  assert.equal(parsed.n, '-1.5e3');
  assert.equal(parsed.m, '0');
});

test('parseExportJson 对空文本返回 null', () => {
  assert.equal(parseExportJson(''), null);
  assert.equal(parseExportJson('   '), null);
});

// ---------- 认证头 ----------

test('Pelorus 客户端发送正确的 Basic 头', async () => {
  await withFake({ username: 'abc', password: 'p@ss' }, async (fake) => {
    const client = createPelorusClient({
      baseUrl: `${fake.origin}/`,
      username: 'abc',
      password: 'p@ss',
    });

    const result = await client.listWindows();
    assert.equal(result.windows[0].id, 7);
    assert.equal(fake.state.requests[0].authorization, basicHeader('abc', 'p@ss'));
  });
});

test('导出客户端在提供 token 时优先使用 Bearer', async () => {
  await withFake({ token: 'tok-123', username: 'abc', password: 'secret' }, async (fake) => {
    const client = createExportClient({
      baseUrl: fake.origin,
      username: 'abc',
      password: 'secret',
      token: 'tok-123',
    });

    await client.chats();
    assert.equal(fake.state.requests[0].authorization, 'Bearer tok-123');
  });
});

test('导出客户端没有 token 时使用 username:password 的 Basic 头', async () => {
  await withFake({ username: 'abc', password: 'secret' }, async (fake) => {
    const client = createExportClient({
      baseUrl: fake.origin,
      username: 'abc',
      password: 'secret',
    });

    await client.status();
    assert.equal(fake.state.requests[0].authorization, basicHeader('abc', 'secret'));
  });
});

// ---------- HTTP 状态映射 ----------

test('Pelorus 将 401/403/409/503 映射为错误码', async () => {
  await withFake(undefined, async (fake) => {
    const client = createPelorusClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });
    const cases = [
      [401, 'AUTH_FAILED'],
      [403, 'FORBIDDEN'],
      [409, 'UI_WINDOW_NOT_FOUND'],
      [503, 'SERVICE_UNAVAILABLE'],
    ];

    for (const [status, code] of cases) {
      fake.setStatus('desktop', status);
      let caught = null;
      try {
        await client.listWindows();
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, `HTTP ${status} 应抛错`);
      assert.ok(caught instanceof PelorusError);
      assert.equal(caught.code, code);
      assert.equal(caught.status, status);
    }
  });
});

test('导出客户端将 401/503 映射为错误码', async () => {
  await withFake(undefined, async (fake) => {
    const client = createExportClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    fake.setStatus('status', 401);
    let caught = null;
    try {
      await client.status();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ExportClientError);
    assert.equal(caught.code, 'AUTH_FAILED');
    assert.equal(caught.status, 401);

    fake.setStatus('status', 503);
    caught = null;
    try {
      await client.status();
    } catch (error) {
      caught = error;
    }
    assert.equal(caught.code, 'SERVICE_UNAVAILABLE');
    assert.equal(caught.status, 503);
  });
});

// ---------- Pelorus 工具 ----------

test('Pelorus 工具 HTTP 200 但 failed 非空时抛 UI_ACTION_FAILED 并带 failed/text', async () => {
  await withFake({ toolResult: 'failed' }, async (fake) => {
    const client = createPelorusClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    let caught = null;
    try {
      await client.click('e41');
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof PelorusError);
    assert.equal(caught.code, 'UI_ACTION_FAILED');
    assert.deepEqual(caught.failed, ['click e40: node not found']);
    assert.equal(caught.text, 'node not found');
    assert.equal(fake.state.requests[0].method, 'POST');
    assert.equal(fake.state.requests[0].path, '/api/pelorus/tool');
  });
});

test('look/click/type/key 映射到正确的 Pelorus 工具参数', async () => {
  await withFake(undefined, async (fake) => {
    const client = createPelorusClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    await client.look(7);
    await client.click('e41');
    await client.type('你好');
    await client.key('Return');

    assert.deepEqual(fake.state.toolCalls, [
      { name: 'look', arguments: { window: 7 } },
      { name: 'click', arguments: { ref: 'e41' } },
      { name: 'type', arguments: { text: '你好' } },
      { name: 'key', arguments: { keys: 'Return' } },
    ]);
  });
});

test('readTree 使用窗口 id 请求 /api/pelorus/window/{id}/tree', async () => {
  await withFake(undefined, async (fake) => {
    const client = createPelorusClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    const tree = await client.readTree(7);
    assert.equal(tree.window, 7);
    assert.ok(Array.isArray(tree.nodes));
    assert.equal(fake.state.requests.at(-1).path, '/api/pelorus/window/7/tree');
  });
});

test('outline 以纯文本读取 /api/pelorus/window/{id}/outline，不做 JSON 解析', async () => {
  const requests = [];
  const rawOutline = 'window 7 "微信"\nlabel "文件传输助手"\n  list item "张三 你好" @1181,391\n';
  const client = createPelorusClient({
    baseUrl: 'http://pelorus.test/',
    username: 'abc',
    password: 'p@ss',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 200, async text() { return rawOutline; } };
    },
  });

  const outline = await client.outline(7);

  assert.equal(outline, rawOutline);
  assert.equal(requests[0].url, 'http://pelorus.test/api/pelorus/window/7/outline');
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.headers.authorization, basicHeader('abc', 'p@ss'));
});

test('outline 沿用 HTTP 状态码映射（409 → UI_WINDOW_NOT_FOUND）', async () => {
  const client = createPelorusClient({
    baseUrl: 'http://pelorus.test',
    username: 'abc',
    password: 'p@ss',
    fetchImpl: async () => ({ ok: false, status: 409, async text() { return 'window gone'; } }),
  });

  let caught = null;
  try {
    await client.outline(7);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof PelorusError);
  assert.equal(caught.code, 'UI_WINDOW_NOT_FOUND');
  assert.equal(caught.status, 409);
  assert.equal(caught.body, 'window gone');
});

// ---------- 导出 API ----------

test('/messages 返回消息并把 19 位 server_id/local_id 保留为字符串', async () => {
  await withFake(undefined, async (fake) => {
    const client = createExportClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    const result = await client.messages('wxid_friend', { limit: 50 });
    assert.equal(result.messages.length, 1);

    const message = result.messages[0];
    assert.equal(message.server_id, '1740000000000000001');
    assert.equal(message.local_id, '1740000000000000001');
    assert.equal(message.timestamp, '1763600000');
    assert.equal(message.is_self, false);
    assert.equal(message.content, '您好');
    assert.equal(fake.state.requests.at(-1).search, '?chat=wxid_friend&limit=50');
  });
});

test('/messages 空列表不报错', async () => {
  await withFake({ messages: [] }, async (fake) => {
    const client = createExportClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    const result = await client.messages('wxid_friend');
    assert.deepEqual(result.messages, []);
  });
});

test('messages 对 chatId 做 encodeURIComponent 并支持 before 参数', async () => {
  await withFake(undefined, async (fake) => {
    const client = createExportClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    await client.messages('12345678@chatroom', { limit: 5, before: 1763600100 });
    assert.equal(
      fake.state.requests.at(-1).search,
      '?chat=12345678%40chatroom&limit=5&before=1763600100',
    );
  });
});

test('chats/status 通过 parseExportJson 解析', async () => {
  await withFake(undefined, async (fake) => {
    const client = createExportClient({ baseUrl: fake.origin, username: 'abc', password: 'secret' });

    const status = await client.status();
    assert.equal(status.key_state.keys_ready, true);

    const chats = await client.chats();
    assert.equal(chats.chats.length, 2);
    assert.equal(chats.last_timestamp, '1763600100');
  });
});

// ---------- 超时与关闭 ----------

test('Pelorus 按 timeoutMs 超时失败', async () => {
  await withFake({ delays: { desktop: 300 } }, async (fake) => {
    const client = createPelorusClient({
      baseUrl: fake.origin,
      username: 'abc',
      password: 'secret',
      timeoutMs: 50,
    });

    let caught = null;
    try {
      await client.listWindows();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof PelorusError);
    assert.equal(caught.code, 'TIMEOUT');
  });
});

test('假服务关闭后端口不再接受连接', async () => {
  const fake = await createFakeWechatSelkies();
  assert.equal(fake.server.listening, true);

  await fake.close();
  assert.equal(fake.server.listening, false);
  await assert.rejects(fetch(`${fake.origin}/api/export/status`));
});
