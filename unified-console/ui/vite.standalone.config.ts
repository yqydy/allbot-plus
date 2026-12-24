import path from 'path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import yaml from '@rollup/plugin-yaml';
import postcssPresetEnv from 'postcss-preset-env';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
import { aliases, vueOptions } from './vite.shared.ts';

// The standalone preview swaps the cache-aware API client for a plain one,
// because there is no Rails backend behind it.
const cacheStubPlugin = () => ({
  name: 'chatwoot-preview-cache-stub',
  enforce: 'pre' as const,
  resolveId(source: string) {
    if (source === './CacheEnabledApiClient') {
      return path.resolve('./standalone/cache-api-stub.js');
    }
    return null;
  },
});

// Every data request goes to the local adapter through the dev server proxy,
// so the UI never talks to another origin and stays cookie-compatible.
const ADAPTER_ORIGIN = 'http://127.0.0.1:6180';

export default defineConfig({
  root: 'standalone',
  // Chatwoot 的静态资源（favicon、manifest、sw.js、语言相关的静态图）在 ui/public，
  // 而 root 指向 standalone/，默认的 publicDir 会落空，导致这些资源 404。
  publicDir: path.resolve('public'),
  plugins: [cacheStubPlugin(), vue(vueOptions), yaml()],
  cacheDir: path.resolve('.vite-cache'),
  css: {
    postcss: {
      plugins: [
        postcssPresetEnv({
          autoprefixer: {
            flexbox: 'no-2009',
          },
          stage: 3,
        }),
        // postcss-import is intentionally omitted: pnpm does not hoist it to a
        // top-level node_modules entry, and Chatwoot's styles rely on Tailwind
        // directives plus sass-resolved SCSS imports instead.
        tailwindcss({ config: path.resolve('./tailwind.config.js') }),
        autoprefixer(),
      ],
    },
    preprocessorOptions: {
      scss: {
        api: 'modern-compiler',
      },
    },
  },
  resolve: {
    alias: {
      ...aliases,
      // No ActionCable server exists; this adapter long-polls the console
      // event stream and dispatches it to the same subscribers.
      '@rails/actioncable': path.resolve('./standalone/actioncable-poll.js'),
    },
  },
  server: {
    port: 6178,
    strictPort: true,
    fs: {
      allow: [path.resolve('.')],
    },
    proxy: {
      '/api': ADAPTER_ORIGIN,
      '/auth': ADAPTER_ORIGIN,
      '/enterprise/api': ADAPTER_ORIGIN,
      '/cable': ADAPTER_ORIGIN,
    },
  },
});
