// 极简 CDP 客户端（Node 内置 WebSocket），供浏览器验收与截图使用。
//
// 不引入任何第三方依赖；只做 Page/Runtime/Log/Emulation 四类操作。
import fs from 'node:fs';
import path from 'node:path';

class CdpSession {
  constructor(ws, target) {
    this.ws = ws;
    this.target = target;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.httpErrors = [];
    this.consoleErrorEntries = [];
    this.ready = false;

    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params?.exceptionDetails;
          this.exceptions.push(String(detail?.exception?.description ?? detail?.text ?? 'unknown'));
        }
        if (message.method === 'Log.entryAdded' && message.params?.entry?.level === 'error') {
          const entry = message.params.entry;
          this.consoleErrors.push(String(entry.text ?? ''));
          this.consoleErrorEntries.push({
            text: String(entry.text ?? ''),
            url: String(entry.url ?? ''),
            source: String(entry.source ?? ''),
          });
        }
        if (message.method === 'Network.responseReceived') {
          const response = message.params?.response;
          const status = Number(response?.status);
          if (Number.isFinite(status) && status >= 400) {
            this.httpErrors.push({ status, url: String(response?.url ?? '') });
          }
        }
        const handlers = this.listeners.get(message.method);
        if (handlers) for (const handler of handlers) handler(message.params);
      }
    };
  }

  async init() {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Log.enable');
    await this.send('Network.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: 1920,
      height: 1080,
      deviceScaleFactor: 1,
      mobile: false,
    });
    this.ready = true;
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  send(method, params = {}, timeoutMs = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 在页面里求值；表达式应是可返回值的 IIFE。 */
  async evaluate(expression, { awaitPromise = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        ?? result.exceptionDetails.text
        ?? 'evaluate failed';
      throw new Error(String(description).split('\n')[0]);
    }
    return result.result?.value;
  }

  async navigate(url) {
    await this.send('Page.navigate', { url });
  }

  /** 轮询到 #app 文本达到阈值（冷启动模块图较慢）。 */
  async waitForApp(minLength = 220, timeoutMs = 90000) {
    const startedAt = Date.now();
    let last = { length: 0, readyState: 'unknown' };
    while (Date.now() - startedAt < timeoutMs) {
      try {
        last = await this.evaluate(`(() => {
          const app = document.querySelector('#app');
          const text = app ? app.innerText : '';
          return { length: text.length, readyState: document.readyState, url: location.href };
        })()`);
        if (last && last.length >= minLength) {
          return { ok: true, ...last, elapsedMs: Date.now() - startedAt };
        }
      } catch {
        // 页面正在导航，忽略
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return { ok: false, ...last, elapsedMs: Date.now() - startedAt };
  }

  async innerText(selector = '#app') {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? el.innerText : '';
    })()`);
  }

  /** 点击包含文字的元素：先精确匹配，再按提示行收敛。 */
  async clickText(text, hint = '') {
    return this.evaluate(`(() => {
      const wanted = ${JSON.stringify(text)};
      const hint = ${JSON.stringify(hint)};
      const clickable = [...document.querySelectorAll('button, a, [role="button"], [role="tab"]')];
      const exact = clickable.filter((el) => el.textContent.trim() === wanted);
      const loose = clickable.filter((el) => el.textContent.includes(wanted));
      const pools = exact.length ? exact : loose;
      if (!pools.length) return { clicked: false, reason: 'not-found' };
      if (hint) {
        for (const el of pools) {
          let node = el;
          for (let i = 0; i < 8 && node; i += 1) {
            if (node.textContent && node.textContent.includes(hint)) {
              el.click();
              return { clicked: true, via: 'hint', hint };
            }
            node = node.parentElement;
          }
        }
      }
      pools[0].click();
      return { clicked: true, via: 'first', count: pools.length };
    })()`);
  }

  /** 点击某行（行内含 labelText）里的按钮（按钮文字 buttonText）。 */
  async clickRowButton(labelText, buttonText) {
    return this.evaluate(`(() => {
      const label = [...document.querySelectorAll('*')].find(
        (el) => el.children.length === 0 && el.textContent.trim() === ${JSON.stringify(labelText)},
      );
      if (!label) return { clicked: false, reason: 'label-not-found' };
      let node = label;
      for (let i = 0; i < 12 && node; i += 1) {
        const button = [...node.querySelectorAll('button, a, [role="button"]')]
          .find((el) => el.textContent.trim() === ${JSON.stringify(buttonText)});
        if (button) {
          button.click();
          return { clicked: true, depth: i };
        }
        node = node.parentElement;
      }
      return { clicked: false, reason: 'button-not-found' };
    })()`);
  }

  async shot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }

  errors() {
    return {
      uncaught: [...new Set(this.exceptions)],
      consoleErrors: [...new Set(this.consoleErrors)].filter((text) => !text.includes('favicon')),
      httpErrors: [...new Map(this.httpErrors.map((item) => [`${item.status} ${item.url}`, item])).values()],
      consoleErrorEntries: [...new Map(this.consoleErrorEntries.map((item) => [`${item.url} ${item.text}`, item])).values()],
    };
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // 已关闭
    }
  }
}

export async function connectCdp({ port = 9224 } = {}) {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await listRes.json();
  let target = targets.find((item) => item.type === 'page');
  if (!target) {
    const createRes = await fetch(
      `http://127.0.0.1:${port}/json/new?about:blank`,
      { method: 'PUT' },
    );
    target = await createRes.json();
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 15000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket 连接失败'));
    };
  });
  const session = new CdpSession(ws, target);
  await session.init();
  return session;
}

export { CdpSession };
