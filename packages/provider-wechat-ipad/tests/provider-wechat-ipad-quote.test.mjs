import test from 'node:test';
import assert from 'node:assert/strict';

import { toDraft } from '../src/inbound-mapper.js';

function frameWithAppmsg(xml) {
  return {
    msg_id: 'q-1',
    new_msg_id: 2,
    msg_type: 49,
    from_user_name: { str: '123@chatroom' },
    to_user_name: { str: 'wxid_self' },
    content: { str: `wxid_a:\n${xml}` },
    create_time: 1763600000,
  };
}

test('wechat_ipad：引用消息从 refermsg.content 读取被引用原文', () => {
  const xml = '<appmsg><title>高跟鞋</title><type>57</type>'
    + '<refermsg><displayname>氧气邮递员</displayname><content>被引用的原文</content></refermsg>'
    + '</appmsg>';
  const draft = toDraft(frameWithAppmsg(xml), { selfWxid: 'wxid_self' });
  const quote = draft.segments.find((segment) => segment.type === 'custom');

  assert.ok(quote);
  assert.equal(quote.payload.quoteUser, '氧气邮递员');
  assert.equal(quote.payload.quoteText, '被引用的原文');
});

test('wechat_ipad：引用消息兼容转义 content', () => {
  const xml = '<appmsg><title>高跟鞋</title><type>57</type>'
    + '<refermsg><displayname>张三</displayname><content>&lt;title&gt;转义原文&lt;/title&gt;</content></refermsg>'
    + '</appmsg>';
  const draft = toDraft(frameWithAppmsg(xml), { selfWxid: 'wxid_self' });
  const quote = draft.segments.find((segment) => segment.type === 'custom');

  assert.ok(quote);
  assert.equal(quote.payload.quoteUser, '张三');
  assert.equal(quote.payload.quoteText, '转义原文');
});
