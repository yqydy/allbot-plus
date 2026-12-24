// 文档一致性门：验证台账、渠道矩阵与任务进度面板必须同步。
// 任何渠道升级/降级后忘了改面板，node --test 会直接失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const VERIFICATION = new URL('../../../docs/verification.md', import.meta.url);
const MATRIX = new URL('../../../docs/channel-matrix.md', import.meta.url);
const PANEL = new URL('../../../docs/channel-task-progress.md', import.meta.url);
const SETUP = new URL('../../../docs/channel-setup/README.md', import.meta.url);

const LEVEL_TO_PROGRESS = {
  L4: '6/6',
  L3: '5/6',
  L2: '4/6',
  L1: '4/6',
  L0: '1/6',
};

function read(url) {
  return readFileSync(url, 'utf8');
}

function sliceSection(text, start, end) {
  const startIndex = text.indexOf(start);
  assert.ok(startIndex >= 0, `缺少章节：${start}`);
  const rest = text.slice(startIndex + start.length);
  const endIndex = rest.indexOf(end);
  return endIndex >= 0 ? rest.slice(0, endIndex) : rest;
}

function splitRow(line) {
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

function clean(value) {
  return value.replace(/\*\*/g, '').replace(/`/g, '').trim();
}

function idOf(cells) {
  const match = clean(cells[1] ?? '').match(/^([a-z][a-z0-9_]*)$/);
  return match?.[1] ?? null;
}

function levelOf(cells) {
  return cells.map(clean).find((value) => /^L[0-4]$/.test(value)) ?? null;
}

function parseVerification() {
  const block = sliceSection(read(VERIFICATION), '## 逐渠道', '## 统计');
  return block.split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/.test(line))
    .map((line) => {
      const cells = splitRow(line);
      return {
        id: idOf(cells),
        status: clean(cells[4] ?? ''),
        level: levelOf(cells),
        cells,
      };
    });
}

function parsePanel() {
  const block = sliceSection(read(PANEL), '## 1. 逐渠道面板', '## 2. 阻塞清单');
  return block.split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/.test(line))
    .map((line) => {
      const cells = splitRow(line);
      return {
        id: idOf(cells),
        progress: clean(cells[4] ?? ''),
        status: clean(cells[5] ?? ''),
        cells,
      };
    });
}

function parseMatrix() {
  const block = sliceSection(read(MATRIX), '| # | id | 平台', '## 统计');
  return block.split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/.test(line))
    .map((line) => {
      const cells = splitRow(line);
      return { id: idOf(cells), status: clean(cells[4] ?? ''), cells };
    });
}

function dashboardCount(block, label) {
  const line = block.split('\n').find((item) => item.trim().startsWith(`| ${label}`));
  assert.ok(line, `面板看板缺少「${label}」行`);
  const cells = splitRow(line);
  return Number(cells[1]);
}

test('进度面板：覆盖台账里的全部渠道且数量一致', () => {
  const verification = parseVerification();
  const panel = parsePanel();

  assert.equal(verification.length, 21, '验证台账应有 21 个渠道');
  assert.equal(panel.length, 21, '进度面板应有 21 个渠道');
  assert.deepEqual(
    panel.map((row) => row.id).sort(),
    verification.map((row) => row.id).sort(),
    '面板与台账的渠道 id 不一致',
  );
});

test('进度面板：每个渠道的阶段与验证等级一致', () => {
  const verification = parseVerification();
  const panel = new Map(parsePanel().map((row) => [row.id, row]));

  for (const item of verification) {
    const row = panel.get(item.id);
    assert.ok(row, `${item.id} 未出现在进度面板`);
    const expected = LEVEL_TO_PROGRESS[item.level];
    assert.ok(expected, `${item.id} 的台账等级非法：${item.level}`);
    assert.ok(
      row.progress.includes(expected),
      `${item.id} 台账为 ${item.level}（应为 ${expected}），面板进度是「${row.progress}」。请同步 docs/channel-task-progress.md`,
    );

    if (item.level === 'L4') {
      assert.ok(row.status.includes('真机可用'), `${item.id} 已是 L4，面板状态应为「真机可用」`);
    } else if (item.level === 'L3') {
      assert.ok(
        row.status.includes('待真机') || row.status.includes('L3 收口'),
        `${item.id} 是 L3，面板状态应为「待真机」或「L3 收口」`,
      );
    } else if (item.level === 'L2' || item.level === 'L1') {
      assert.ok(row.status.includes('待真机'), `${item.id} 是 ${item.level}，面板状态应为「待真机」`);
    } else if (item.level === 'L0') {
      if (item.status.includes('planned')) {
        assert.ok(row.status.includes('planned'), `${item.id} 是 planned，面板状态应包含 planned`);
      }
      if (item.status.includes('unavailable')) {
        assert.ok(row.status.includes('unavailable'), `${item.id} 是 unavailable，面板状态应包含 unavailable`);
      }
    }
  }
});

test('进度面板：看板统计与明细行一致', () => {
  const panelText = read(PANEL);
  const dashboard = sliceSection(panelText, '## 0. 一页看板', '## 1. 逐渠道面板');
  const rows = parsePanel();

  const stageCounts = { G5: 0, G4: 0, G3: 0, G0: 0 };
  const statusCounts = { real: 0, generic: 0, ready: 0, planned: 0, unavailable: 0 };

  for (const row of rows) {
    const match = row.progress.match(/(\d)\/6/);
    assert.ok(match, `${row.id} 的进度格式非法：${row.progress}`);
    const stage = Number(match[1]);
    if (stage === 6) stageCounts.G5 += 1;
    else if (stage === 5) stageCounts.G4 += 1;
    else if (stage === 4) stageCounts.G3 += 1;
    else if (stage === 1) stageCounts.G0 += 1;
    else assert.fail(`${row.id} 使用了未定义的阶段进度：${row.progress}`);

    if (row.status.startsWith('✅')) statusCounts.real += 1;
    else if (row.status.startsWith('🟢')) statusCounts.generic += 1;
    else if (row.status.startsWith('🟡')) statusCounts.ready += 1;
    else if (row.status.startsWith('⏳')) statusCounts.planned += 1;
    else if (row.status.startsWith('⛔')) statusCounts.unavailable += 1;
    else assert.fail(`${row.id} 的状态未使用约定图标：${row.status}`);
  }

  assert.equal(dashboardCount(dashboard, 'G5 真机'), stageCounts.G5, '看板 G5 数量与明细不一致');
  assert.equal(dashboardCount(dashboard, 'G4 E2E'), stageCounts.G4, '看板 G4 数量与明细不一致');
  assert.equal(dashboardCount(dashboard, 'G3 实现'), stageCounts.G3, '看板 G3 数量与明细不一致');
  assert.equal(dashboardCount(dashboard, 'G0 登记'), stageCounts.G0, '看板 G0 数量与明细不一致');

  assert.equal(dashboardCount(dashboard, '✅ 真机可用（L4）'), statusCounts.real, '看板「真机可用」数量与明细不一致');
  assert.equal(dashboardCount(dashboard, '🟢 可用（L3 收口，无需 L4）'), statusCounts.generic, '看板「L3 收口」数量与明细不一致');
  assert.equal(dashboardCount(dashboard, '🟡 代码就绪、待真机'), statusCounts.ready, '看板「代码就绪」数量与明细不一致');
  assert.equal(dashboardCount(dashboard, '⏳ planned'), statusCounts.planned, '看板 planned 数量与明细不一致');
  assert.equal(dashboardCount(dashboard, '⛔ unavailable'), statusCounts.unavailable, '看板 unavailable 数量与明细不一致');
});

test('渠道矩阵：状态与验证台账等级一致', () => {
  const verification = parseVerification();
  const matrix = new Map(parseMatrix().map((row) => [row.id, row]));

  for (const item of verification) {
    const row = matrix.get(item.id);
    assert.ok(row, `${item.id} 未出现在渠道矩阵`);
    if (item.level === 'L4') {
      assert.ok(row.status.includes('已实现'), `${item.id} 已是 L4，矩阵状态应为「已实现」`);
    } else if (['L1', 'L2', 'L3'].includes(item.level)) {
      assert.ok(row.status.includes('代码就绪'), `${item.id} 是 ${item.level}，矩阵状态应为「代码就绪」`);
    } else if (item.status.includes('planned')) {
      assert.ok(row.status.includes('planned'), `${item.id} 是 planned，矩阵状态应包含 planned`);
    } else if (item.status.includes('unavailable')) {
      assert.ok(row.status.includes('unavailable'), `${item.id} 是 unavailable，矩阵状态应包含 unavailable`);
    }
  }
});

test('台账与矩阵顶部口径与逐渠道行一致', () => {
  const l4Count = parseVerification().filter((item) => item.level === 'L4').length;
  const verification = read(VERIFICATION);
  const matrix = read(MATRIX);

  assert.match(
    verification,
    new RegExp(`真正已实现（L4 真机可用）\\*\\*有 ${l4Count} 个`),
    `verification.md 顶部「真正已实现」应为 ${l4Count} 个`,
  );
  assert.match(
    matrix,
    new RegExp(`当前真正已实现：\\*\\*${l4Count} 个`),
    `channel-matrix.md 顶部「真正已实现」应为 ${l4Count} 个`,
  );
});

test('逐渠道接入文档：每个渠道都有单页并进入索引', () => {
  const index = read(SETUP);
  for (const item of parseVerification()) {
    const candidates = [`${item.id}.md`, `${item.id.replace(/_/g, '-')}.md`];
    const found = candidates.some((name) => existsSync(
      new URL(`../../../docs/channel-setup/${name}`, import.meta.url),
    ));
    assert.ok(found, `${item.id} 缺少 docs/channel-setup 单页`);
    assert.ok(index.includes(`\`${item.id}\``), `docs/channel-setup/README.md 索引缺少 ${item.id}`);
  }
});
