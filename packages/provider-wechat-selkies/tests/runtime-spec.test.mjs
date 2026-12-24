import test from 'node:test';
import assert from 'node:assert/strict';
import { posix as posixPath, win32 as win32Path } from 'node:path';

import {
  DEFAULT_CONTAINER,
  DEFAULT_IMAGE,
  assertPort,
  buildDockerRunArgs,
  buildRuntimeEnv,
  dataDirFile,
  defaultDataDir,
  normalizeRuntimeSpec,
} from '../src/runtime-spec.js';

const platformDefaults = { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, home: 'C:\\Users\\me' };

test('DEFAULT_IMAGE：默认使用本地构建的镜像（发布镜像不含导出 API）', () => {
  assert.equal(DEFAULT_IMAGE, 'allbot-wechat-selkies:local');
  assert.equal(normalizeRuntimeSpec({}, platformDefaults).image, 'allbot-wechat-selkies:local');
});

test('normalizeRuntimeSpec：补齐默认值，密码随机生成', () => {
  const spec = normalizeRuntimeSpec({}, platformDefaults);

  assert.equal(spec.image, DEFAULT_IMAGE);
  assert.equal(spec.containerName, DEFAULT_CONTAINER);
  assert.equal(spec.httpPort, 39000);
  assert.equal(spec.httpsPort, 39001);
  assert.equal(spec.exportPort, 39002);
  assert.equal(spec.enableExport, true);
  assert.equal(spec.username, 'abc');
  assert.equal(spec.shmSize, '1g');
  assert.equal(spec.restartPolicy, 'unless-stopped');
  // 24 字节 base64url 是 32 个字符，且不含 + / =
  assert.match(spec.password, /^[A-Za-z0-9_-]{32}$/);
  // Windows 默认 PUID/PGID
  assert.equal(spec.puid, 1000);
  assert.equal(spec.pgid, 100);
});

test('normalizeRuntimeSpec：显式值覆盖默认值，容器名可用 container 别名', () => {
  const spec = normalizeRuntimeSpec({
    image: 'img:1',
    container: 'my-box',
    dataDir: '/srv/data',
    httpPort: '40000',
    httpsPort: 40001,
    exportPort: 40002,
    enableExport: false,
    username: 'bob',
    password: 'secret',
    shmSize: '2g',
    restartPolicy: 'no',
  }, platformDefaults);

  assert.equal(spec.image, 'img:1');
  assert.equal(spec.containerName, 'my-box');
  assert.equal(spec.dataDir, '/srv/data');
  assert.equal(spec.httpPort, 40000);
  assert.equal(spec.httpsPort, 40001);
  assert.equal(spec.exportPort, 40002);
  assert.equal(spec.enableExport, false);
  assert.equal(spec.username, 'bob');
  assert.equal(spec.password, 'secret');
  assert.equal(spec.shmSize, '2g');
  assert.equal(spec.restartPolicy, 'no');
});

test('defaultDataDir：Windows 使用 %LOCALAPPDATA%\\AllBot\\runtime\\wechat-selkies\\<accountId>', () => {
  const dir = defaultDataDir({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    home: 'C:\\Users\\me',
    accountId: 'acc-1',
  });
  assert.equal(dir, win32Path.join('C:\\Users\\me\\AppData\\Local', 'AllBot', 'runtime', 'wechat-selkies', 'acc-1'));
});

test('defaultDataDir：Windows 缺少 LOCALAPPDATA 时回退 home\\AppData\\Local', () => {
  const dir = defaultDataDir({ platform: 'win32', env: {}, home: 'C:\\Users\\me', accountId: 'acc-1' });
  assert.equal(dir, win32Path.join('C:\\Users\\me', 'AppData', 'Local', 'AllBot', 'runtime', 'wechat-selkies', 'acc-1'));
});

test('defaultDataDir：Linux 优先 XDG_DATA_HOME', () => {
  const dir = defaultDataDir({
    platform: 'linux',
    env: { XDG_DATA_HOME: '/data' },
    home: '/home/me',
    accountId: 'acc-1',
  });
  assert.equal(dir, posixPath.join('/data', 'allbot', 'runtime', 'wechat-selkies', 'acc-1'));
});

test('defaultDataDir：Linux 默认 ~/.local/share/allbot/runtime/wechat-selkies/<accountId>', () => {
  const dir = defaultDataDir({ platform: 'linux', env: {}, home: '/home/me', accountId: 'acc-1' });
  assert.equal(dir, posixPath.join('/home/me', '.local', 'share', 'allbot', 'runtime', 'wechat-selkies', 'acc-1'));
});

test('defaultDataDir：macOS 使用 Application Support', () => {
  const dir = defaultDataDir({ platform: 'darwin', env: {}, home: '/Users/me', accountId: 'acc-1' });
  assert.equal(dir, posixPath.join('/Users/me', 'Library', 'Application Support', 'AllBot', 'runtime', 'wechat-selkies', 'acc-1'));
});

test('buildDockerRunArgs：只绑 127.0.0.1，并在启用导出时才加 SYS_PTRACE', () => {
  const spec = normalizeRuntimeSpec({ image: 'img:1', containerName: 'c', dataDir: '/tmp/d', password: 'p' });
  const args = buildDockerRunArgs(spec);

  assert.ok(args.includes('127.0.0.1:39000:3000'));
  assert.ok(args.includes('127.0.0.1:39001:3001'));
  assert.ok(args.includes('127.0.0.1:39002:3003'));
  assert.ok(args.includes('--cap-add'));
  assert.ok(args.includes('SYS_PTRACE'));
  // 密码不能出现在参数里
  assert.ok(!args.some((arg) => arg === 'p' || arg.startsWith('PASSWORD=')));
  // 参数必须是数组，且含 run/-d
  assert.ok(Array.isArray(args));
  assert.equal(args[0], 'run');
  assert.equal(args[1], '-d');
});

test('buildDockerRunArgs：--no-export 不添加 SYS_PTRACE', () => {
  const spec = normalizeRuntimeSpec({
    image: 'img:1',
    containerName: 'c',
    dataDir: '/tmp/d',
    password: 'p',
    enableExport: false,
  });
  const args = buildDockerRunArgs(spec);

  assert.ok(!args.includes('--cap-add'));
  assert.ok(!args.includes('SYS_PTRACE'));
});

test('buildDockerRunArgs：--env-file 指向数据目录，-v 挂载 /config', () => {
  const spec = normalizeRuntimeSpec({ image: 'img:1', containerName: 'c', dataDir: '/tmp/d', password: 'p' });
  const args = buildDockerRunArgs(spec);

  const envIndex = args.indexOf('--env-file');
  assert.ok(envIndex >= 0);
  assert.equal(args[envIndex + 1], '/tmp/d/runtime.env');

  const volumeIndex = args.indexOf('-v');
  assert.ok(volumeIndex >= 0);
  assert.equal(args[volumeIndex + 1], '/tmp/d:/config');

  const restartIndex = args.indexOf('--restart');
  assert.equal(args[restartIndex + 1], 'unless-stopped');

  const shmIndex = args.indexOf('--shm-size');
  assert.equal(args[shmIndex + 1], '1g');

  // 镜像必须是最后一个参数
  assert.equal(args[args.length - 1], 'img:1');
});

test('dataDirFile：Windows 数据目录用反斜杠，Linux 用斜杠', () => {
  assert.equal(dataDirFile('C:\\data\\wechat', 'runtime.env'), win32Path.join('C:\\data\\wechat', 'runtime.env'));
  assert.equal(dataDirFile('/data/wechat', 'runtime.env'), '/data/wechat/runtime.env');
});

test('assertPort：接受整数与数字字符串，拒绝越界和非整数', () => {
  assert.equal(assertPort(39000, 'httpPort'), 39000);
  assert.equal(assertPort('39000', 'httpPort'), 39000);
  assert.throws(() => assertPort(0, 'httpPort'), RangeError);
  assert.throws(() => assertPort(65536, 'httpPort'), RangeError);
  assert.throws(() => assertPort(3.14, 'httpPort'), RangeError);
  assert.throws(() => assertPort('abc', 'httpPort'), RangeError);
});

test('normalizeRuntimeSpec：端口越界时抛错', () => {
  assert.throws(
    () => normalizeRuntimeSpec({ httpPort: 70000 }, platformDefaults),
    RangeError,
  );
});

test('buildRuntimeEnv：包含密码、PUID/PGID 与导出开关', () => {
  const spec = normalizeRuntimeSpec({
    image: 'img:1',
    containerName: 'c',
    dataDir: '/tmp/d',
    password: 'p',
    enableExport: true,
  }, { platform: 'linux', env: {}, home: '/home/me' });

  const env = buildRuntimeEnv(spec);
  assert.equal(env.PASSWORD, 'p');
  assert.equal(env.CUSTOM_USER, 'abc');
  assert.equal(env.ENABLE_WECHAT_EXPORT, 'true');
  assert.equal(env.WECHAT_EXPORT_PORT, '3003');
  assert.equal(env.TZ, 'Asia/Shanghai');
  assert.equal(env.LC_ALL, 'zh_CN.UTF-8');
  assert.equal(env.AUTO_START_WECHAT, 'true');
  assert.equal(env.ENABLE_WECHAT_AUTO_LOGIN, 'true');
  assert.ok(Object.hasOwn(env, 'PUID'));
  assert.ok(Object.hasOwn(env, 'PGID'));
});

test('buildRuntimeEnv：导出关闭时 ENABLE_WECHAT_EXPORT=false', () => {
  const spec = normalizeRuntimeSpec({
    dataDir: '/tmp/d',
    password: 'p',
    enableExport: false,
  });
  assert.equal(buildRuntimeEnv(spec).ENABLE_WECHAT_EXPORT, 'false');
});
