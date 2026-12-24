import { formatDurationCN } from '../reportTimeHelper';

describe('formatDurationCN', () => {
  it.each([
    [0, '0 秒'],
    [10, '10 秒'],
    [65, '1 分 5 秒'],
    [120, '2 分'],
    [2580, '43 分'],
    [50000, '13 小时 53 分'],
    [540000, '6 天 6 小时'],
    [128, '2 分 8 秒'],
  ])('formats %s seconds as %s', (seconds, expected) => {
    expect(formatDurationCN(seconds)).toBe(expected);
  });

  it('never returns English duration units', () => {
    expect(formatDurationCN(50000)).not.toMatch(/Day|Hr|Min|Sec/);
    expect(formatDurationCN(65)).not.toMatch(/Day|Hr|Min|Sec/);
  });
});
