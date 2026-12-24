// planned / unavailable 渠道登记表：未实现的渠道也必须出现在注册表里，否则用户会以为漏了。
// 状态与风险必须以 docs/channel-matrix.md 为准；registry 一致性由 tests/planned.test.mjs 守护。
import { defineProvider } from '../core/index.js';

// 当前没有登记在册的 planned / unavailable 渠道：
// milky、wechat_auto、douyin_im 三条已按用户要求连同代码一起移除。
// 将来登记新渠道时往 SPECS 里加回条目即可，tests/planned.test.mjs 会继续校验。
const SPECS = [];

export function createPlannedProviders() {
  return SPECS.map((spec) => defineProvider(spec));
}
