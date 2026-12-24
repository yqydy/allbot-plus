import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cookieAppliesToHost,
  cookieHeaderFromJar,
  cookieNames,
  mergeWeiboWebAccount,
} from '../src/login.js';

test('login：只保留对 api.weibo.com 有效的 Cookie', () => {
  const header = cookieHeaderFromJar([
    { name: 'SUB', value: 'web-sub', domain: '.weibo.com', path: '/', expires: -1 },
    { name: 'SUBP', value: 'web-subp', domain: '.weibo.com', path: '/', expires: -1 },
    { name: 'SCF', value: 'web-scf', domain: '.weibo.com', path: '/', expires: -1 },
    { name: 'SUB', value: 'mobile-sub', domain: '.weibo.cn', path: '/', expires: -1 },
    { name: 'OTHER', value: 'x', domain: '.example.com', path: '/', expires: -1 },
  ]);

  assert.match(header, /SUB=web-sub/);
  assert.match(header, /SUBP=web-subp/);
  assert.match(header, /SCF=web-scf/);
  assert.doesNotMatch(header, /mobile-sub/);
  assert.doesNotMatch(header, /OTHER=/);
});

test('login：同名 Cookie 优先更具体的域名，且与输入顺序无关', () => {
  const cookies = [
    { name: 'SUB', value: 'root', domain: '.weibo.com', path: '/', expires: -1 },
    { name: 'SUB', value: 'api', domain: 'api.weibo.com', path: '/', expires: -1 },
  ];
  assert.equal(cookieHeaderFromJar(cookies), 'SUB=api');
  assert.equal(cookieHeaderFromJar([...cookies].reverse()), 'SUB=api');
});

test('login：过期 Cookie 不进入请求头', () => {
  const now = 1_800_000_000_000;
  const header = cookieHeaderFromJar([
    { name: 'SUB', value: 'old', domain: '.weibo.com', path: '/', expires: 1_799_999_999 },
    { name: 'SUBP', value: 'fresh', domain: '.weibo.com', path: '/', expires: 1_800_000_100 },
  ], { now: () => now });

  assert.doesNotMatch(header, /SUB=old/);
  assert.match(header, /SUBP=fresh/);
});

test('login：cookieAppliesToHost 正确处理子域和前缀点', () => {
  assert.equal(cookieAppliesToHost({ domain: '.weibo.com' }, 'api.weibo.com'), true);
  assert.equal(cookieAppliesToHost({ domain: 'weibo.com' }, 'api.weibo.com'), true);
  assert.equal(cookieAppliesToHost({ domain: '.weibo.cn' }, 'api.weibo.com'), false);
  assert.equal(cookieAppliesToHost({ domain: 'api.weibo.com' }, 'api.weibo.com'), true);
  assert.equal(cookieAppliesToHost({}, 'api.weibo.com'), false);
});

test('login：cookieNames 只返回名称', () => {
  assert.deepEqual(cookieNames('SUB=a; SUBP=b; SCF=c'), ['SUB', 'SUBP', 'SCF']);
  assert.deepEqual(cookieNames(''), []);
});

test('login：配置缺少 weibo/web 时自动创建账号', () => {
  const next = mergeWeiboWebAccount({ onebot: { accounts: [] } }, {
    id: 'weibo-friends',
    cookie: 'SUB=x',
    uid: 42,
  });

  assert.deepEqual(next.onebot, { accounts: [] });
  assert.deepEqual(next.weibo.web.accounts, [{
    id: 'weibo-friends',
    cookie: 'SUB=x',
    uid: '42',
    pollSeconds: 20,
  }]);
});

test('login：更新已有账号并保留官方 Open IM 账号与其他配置', () => {
  const config = {
    weibo: {
      accounts: [{ id: 'weibo-main', appId: 'a', appSecret: 'b' }],
      web: {
        accounts: [{
          id: 'weibo-friends',
          cookie: 'SUB=old',
          uid: '1',
          pollSeconds: 45,
        }],
      },
    },
  };
  const next = mergeWeiboWebAccount(config, {
    id: 'weibo-friends',
    cookie: 'SUB=new',
    uid: 42,
  });

  assert.deepEqual(next.weibo.accounts, [{ id: 'weibo-main', appId: 'a', appSecret: 'b' }]);
  assert.deepEqual(next.weibo.web.accounts, [{
    id: 'weibo-friends',
    cookie: 'SUB=new',
    uid: '42',
    pollSeconds: 45,
  }]);
  // 原配置不被原地修改
  assert.equal(config.weibo.web.accounts[0].cookie, 'SUB=old');
});
