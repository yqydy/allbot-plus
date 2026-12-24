// 统一控制台只面向中文用户：`standalone/index.html` 里 enabledLanguages 仅 zh_CN，
// selectedLocale 为 zh_CN，dashboard 入口的 locale / fallbackLocale 也都是 zh_CN。
// 因此 locale/ 下只保留 zh_CN，这里也只 eager 引入它。
//
// 上游 Chatwoot 会一次性引入 40+ 种语言（每种约 650KB），开发服务器要为此多编译
// 数千个 JSON 模块，生产构建则会产出 25MB 级的主包，首屏随之变慢。
// 若要新增界面语言：把对应目录放回 locale/，在这里补一条 `./locale/<code>/*.json`，
// 并同步 `entrypoints/dashboard.js` 的默认语言。
const localeFiles = import.meta.glob(['./locale/zh_CN/*.json'], {
  eager: true,
  import: 'default',
});

const messages = {};

Object.entries(localeFiles).forEach(([path, translations]) => {
  const locale = path.split('/')[2];
  messages[locale] = { ...messages[locale], ...translations };
});

export default messages;
