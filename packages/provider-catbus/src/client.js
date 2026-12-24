// catbus CLI 客户端：只走子进程，stdout 就是稳定契约。
// 不把 catbus 当 npm 依赖（自带约 115 MB onnx 模型，会拖垮每一个渠道）。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

// npm 的 .cmd shim 形如 `"%dp0%\node_modules\<pkg>\dist\cli\main.js" %*`。
// 解析出真正的 JS 入口，交给当前 node 执行。
export function parseCmdShim(shimPath, text) {
  const match = /"([^"]*node_modules[\\/][^"]+\.js)"/.exec(text);
  if (!match) return null;
  return match[1].replace(/%dp0%/gi, dirname(shimPath));
}

// Windows 的 npm 全局 CLI 是 .cmd shim，Node 直接 spawn .cmd 会 EINVAL。
// 解析 shim 后用 node 执行，避免经过 cmd.exe 的引号/百分号转义。
export function resolveWindowsCommand(command) {
  if (process.platform !== 'win32') return null;
  const candidates = [];
  if (/[/\\]/.test(command)) {
    candidates.push(command);
  } else {
    const dirs = String(process.env.PATH ?? '').split(delimiter).filter(Boolean);
    // npm 全局 bin 不一定在 PATH 里（例如从 Git Bash 启动）；Windows 默认在 %APPDATA%\npm。
    if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm'));
    if (process.env.npm_config_prefix) dirs.push(process.env.npm_config_prefix);
    for (const dir of dirs) {
      // Windows 上 npm 同时生成无扩展名的 shell 脚本和 .cmd；Node 只能执行后者。
      for (const ext of ['.cmd', '.bat', '.exe', '']) {
        candidates.push(join(dir, command + ext));
      }
    }
  }
  const shim = candidates.find((candidate) => existsSync(candidate));
  if (!shim || !/\.(cmd|bat)$/i.test(shim)) return null;
  const script = parseCmdShim(shim, readFileSync(shim, 'utf8'));
  if (!script) return null;
  return { command: process.execPath, prefix: [script] };
}

export function createCatbusClient({
  binPath = 'catbus',
  platform,
  account,
  spawnImpl = spawn,
} = {}) {
  const command = account?.binPath ?? binPath;
  const prefix = account?.script ? [account.script, platform] : [platform];
  // 渠道插件会把 catbus-cli 随包携带，binPath 指向插件内 dist/cli/main.js；
  // 直接用当前 node 执行 JS 入口，跨平台都可用（不需要 .cmd shim）。
  const commandText = String(command ?? '');
  const jsEntry = /\.(?:mjs|cjs|js)$/i.test(commandText) && !account?.script;
  const resolved = account?.script || jsEntry ? null : resolveWindowsCommand(command);
  const spawnCommand = jsEntry ? process.execPath : (resolved?.command ?? command);
  const spawnPrefix = jsEntry
    ? [command, ...prefix]
    : (resolved ? [...resolved.prefix, ...prefix] : prefix);
  const accountArg = account?.account ?? account?.id ?? 'default';

  return {
    listen({ onLine, signal } = {}) {
      return new Promise((resolve) => {
        let child;
        try {
          child = spawnImpl(
            spawnCommand,
            [...spawnPrefix, 'msg', 'listen', '-o', 'jsonl', '-a', accountArg],
            { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
          );
        } catch {
          resolve();
          return;
        }

        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        child.once('error', finish);
        child.once('close', finish);

        if (child.stdout) {
          const lines = createInterface({ input: child.stdout });
          lines.on('line', (line) => {
            if (!line) return;
            try {
              onLine?.(line);
            } catch {
              // 单条坏数据不影响整条流
            }
          });
        }
        child.stderr?.resume?.();

        const abort = () => {
          try {
            child.kill();
          } catch {
            // 进程已经退出
          }
        };
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });
      });
    },

    send(text, conversationId, { signal, image, video, file, share, item } = {}) {
      return new Promise((resolve) => {
        const mediaArgs = [];
        // catbus 的 --image 可重复；一条消息里多张图要逐个传，不能只保留最后一张。
        for (const value of (Array.isArray(image) ? image : (image ? [image] : []))) {
          mediaArgs.push('--image', String(value));
        }
        if (video) mediaArgs.push('--video', String(video));
        if (file) mediaArgs.push('--file', String(file));
        if (share) mediaArgs.push('--share', String(share));

        // 淘宝等平台没有 --to：收件人二选一，--item（商品）或 --conversation（已有会话）。
        const targetArgs = item !== undefined && item !== null
          ? ['--item', String(item)]
          : ['--conversation', String(conversationId ?? '')];

        let child;
        try {
          child = spawnImpl(
            spawnCommand,
            [
              ...spawnPrefix, 'msg', 'send',
              // 纯媒体消息不要传空文本，否则 catbus 会先发一条空文字。
              ...(String(text ?? '') !== '' ? [String(text)] : []),
              ...targetArgs,
              ...mediaArgs,
              '-o', 'json', '-a', accountArg,
            ],
            { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
          );
        } catch (error) {
          resolve({ ok: false, error: error.message, retryable: true });
          return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer = null;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(result);
        };
        // catbus 在连接升级阶段可能永久挂起；给每次发送一个硬超时，避免 outbox 卡在 sending。
        timer = setTimeout(() => {
          try { child.kill(); } catch { /* 已退出 */ }
          finish({ ok: false, error: 'catbus send 超时（20s）', retryable: true, code: 'TIMEOUT' });
        }, 20000);
        timer.unref?.();

        child.stdout?.setEncoding?.('utf8');
        child.stdout?.on('data', (chunk) => { stdout += chunk; });
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', (chunk) => { stderr += chunk; });

        const abort = () => {
          try {
            child.kill();
          } catch {
            // 进程已经退出
          }
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });

        child.once('error', (error) => finish({ ok: false, error: error.message, retryable: true }));
        child.once('close', (code) => finish(parseEnvelope(stdout, stderr, code)));
      });
    },

    // 历史消息：catbus stdout 是逐行 Message JSON（不是单个信封），退出时摘要写 stderr。
    history(conversationId, { limit = 20, signal, timeoutMs = 25000 } = {}) {
      return new Promise((resolve) => {
        let child;
        try {
          child = spawnImpl(
            spawnCommand,
            [
              ...spawnPrefix, 'msg', 'history', String(conversationId),
              '--limit', String(limit), '-o', 'jsonl', '-a', accountArg,
            ],
            { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
          );
        } catch (error) {
          resolve({ ok: false, messages: [], error: error.message });
          return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer = null;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(result);
        };
        // 历史拉取同样可能在连接升级阶段挂起；超时后杀掉子进程并返回可重试失败。
        timer = setTimeout(() => {
          try { child.kill(); } catch { /* 已退出 */ }
          finish({ ok: false, messages: [], error: `catbus history 超时（${timeoutMs}ms）`, retryable: true, timeout: true, code: 'TIMEOUT' });
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.setEncoding?.('utf8');
        child.stdout?.on('data', (chunk) => { stdout += chunk; });
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', (chunk) => { stderr += chunk; });

        const abort = () => {
          try {
            child.kill();
          } catch {
            // 进程已经退出
          }
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });

        child.once('error', (error) => finish({ ok: false, messages: [], error: error.message }));
        child.once('close', (code) => {
          const messages = stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .flatMap((line) => {
              try {
                const value = JSON.parse(line);
                return value && typeof value === 'object' && !Array.isArray(value) ? [value] : [];
              } catch {
                return [];
              }
            });
          finish({
            ok: code === 0,
            messages,
            ...(code === 0 ? {} : { error: stderr.trim() || `catbus 退出码 ${code}` }),
          });
        });
      });
    },

    // 执行一条 catbus 命令并解析最后一个 JSON 信封；账号接入的状态探测/登录检查/注销共用。
    exec(args, { signal, timeoutMs = 6000 } = {}) {
      return new Promise((resolve) => {
        let child;
        try {
          child = spawnImpl(spawnCommand, [...spawnPrefix, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (error) {
          resolve({ ok: false, error: error.message, code: 'SPAWN' });
          return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer = null;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(result);
        };

        timer = setTimeout(() => {
          try { child.kill(); } catch { /* 已退出 */ }
          finish({ ok: false, timeout: true, error: `catbus ${args[0] ?? '命令'} 超时（${timeoutMs}ms）`, code: 'TIMEOUT' });
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.setEncoding?.('utf8');
        child.stdout?.on('data', (chunk) => { stdout += chunk; });
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', (chunk) => { stderr += chunk; });

        const abort = () => {
          try { child.kill(); } catch { /* 已退出 */ }
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });

        child.once('error', (error) => finish({ ok: false, error: error.message, code: 'SPAWN' }));
        child.once('close', (code) => {
          const envelope = parseLastJson(stdout);
          const errorCode = envelope?.error?.code ?? fallbackErrorCode(code);
          finish({
            ok: envelope?.ok === true,
            envelope,
            stdout,
            stderr,
            code,
            ...(envelope?.ok === true ? {} : {
              error: envelope?.error?.message ?? (stderr.trim() || `catbus 退出码 ${code}`),
              errorCode,
            }),
          });
        });
      });
    },

    // 扫码登录是长进程：立即返回子进程，调用方从 stdout/stderr 解析二维码路径并自行轮询 auth status。
    startLogin({ onLine, signal } = {}) {
      let child;
      try {
        child = spawnImpl(
          spawnCommand,
          [...spawnPrefix, 'auth', 'login', '-a', accountArg],
          { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        );
      } catch (error) {
        return { child: null, error };
      }

      const wire = (stream, name) => {
        if (!stream) return;
        stream.setEncoding?.('utf8');
        createInterface({ input: stream }).on('line', (line) => onLine?.(line, name));
      };
      wire(child.stdout, 'stdout');
      wire(child.stderr, 'stderr');

      const stop = () => {
        try { child.kill(); } catch { /* 已退出 */ }
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });

      return { child, stop };
    },
  };
}

function parseLastJson(stdout) {
  const candidates = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(candidates[index]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // 继续找上一行
    }
  }
  return null;
}

function fallbackErrorCode(code) {
  return {
    3: 'AUTH_EXPIRED',
    4: 'NOT_IMPLEMENTED',
    5: 'RISK_CONTROL',
    6: 'NETWORK',
    7: 'UPSTREAM',
  }[code];
}

// 信封形如 { ok, data, page, error }；退出码 5 = RISK_CONTROL。
function parseEnvelope(stdout, stderr, code) {
  const candidates = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let envelope = null;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    try {
      envelope = JSON.parse(candidates[index]);
      break;
    } catch {
      // 继续找上一行
    }
  }

  if (envelope?.ok === true) {
    const id = envelope.data?.id ?? envelope.data?.messageId;
    return { ok: true, ...(id !== undefined ? { platformMessageId: String(id) } : {}) };
  }

  const fallbackCode = {
    3: 'AUTH_EXPIRED',
    4: 'NOT_IMPLEMENTED',
    5: 'RISK_CONTROL',
    6: 'NETWORK',
    7: 'UPSTREAM',
  }[code];
  const errorCode = envelope?.error?.code ?? fallbackCode ?? 'CATBUS_ERROR';
  const message = envelope?.error?.message ?? (stderr.trim() || `catbus 退出码 ${code}`);
  // 唤醒连接未让出时，catbus 常见错误是 WebSocket handshake 被 reset；这类可安全重试一次。
  // RISK_CONTROL 仍不可重试，避免连续请求放大风控。
  const connectionReset = /connection reset without closing handshake|websocket protocol error|econnreset|socket hang up/i.test(message)
    && !/risk_control|fail_sys_user_validate|rgv587/i.test(message);
  // 只有网络错误与连接 reset 可重试；UPSTREAM 要人工看 detail。
  const retryable = errorCode === 'NETWORK' || connectionReset;
  return {
    ok: false,
    error: message,
    retryable,
    code: connectionReset ? 'CONNECTION_RESET' : errorCode,
  };
}
