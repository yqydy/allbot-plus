// 微信 Selkies 运行环境 CLI 入口。
// 只做入口与退出码设置；参数解析和命令逻辑在 provider 的 runtime-cli.js 里。
import { pathToFileURL } from 'node:url';

import { runRuntimeCommand } from '../packages/provider-wechat-selkies/src/runtime-cli.js';

export async function main(argv = process.argv.slice(2)) {
  return runRuntimeCommand({ argv });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`运行失败：${error?.message ?? error}`);
      process.exitCode = 1;
    });
}
