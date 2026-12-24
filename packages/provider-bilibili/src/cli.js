// bili-cli 子进程封装：只负责启动、读 JSONL / JSON 信封、把退出码变成结果。
// 上游（MIT）：https://github.com/kukemc/bili-cli  ·  PyPI: bili-agent  ·  命令: bili
import { spawn } from 'node:child_process';

function parseJsonDocument(text) {
  const value = String(text ?? '').trim();
  if (value === '') return null;
  try {
    return JSON.parse(value);
  } catch {
    const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]);
      } catch {
        // 继续找上一行
      }
    }
    return null;
  }
}

function spawnError(error, binPath) {
  const missing = error?.code === 'ENOENT';
  return {
    ok: false,
    code: 'SPAWN_ERROR',
    error: missing
      ? `找不到 bili 命令（${binPath}）；先安装 bili-cli：uv tool install bili-agent（或 pipx install bili-agent）`
      : `启动 bili-cli 失败：${error?.message ?? error}`,
    retryable: true,
    // 进程都没起来，肯定没有发出去。
    outcomeKnown: true,
  };
}

export function createBiliCli({
  binPath = 'bili',
  nodePath = process.execPath,
  cliPath = null,
  env = null,
  spawnImpl = spawn,
} = {}) {
  function spawnCli(args, { signal, stdio } = {}) {
    const command = cliPath ? nodePath : binPath;
    const argv = cliPath ? [cliPath, ...args] : args;
      const options = {
        stdio: stdio ?? ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      };
    if (env && typeof env === 'object') options.env = { ...process.env, ...env };
    const child = spawnImpl(command, argv, options);
    const abort = () => {
      try {
        child.kill();
      } catch {
        // 进程已退出
      }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    return child;
  }

  // 通用命令：启动 bili <args>，读最后一个 JSON 信封。用于 auth status / auth login 等。
  function run(args, { signal, input } = {}) {
    return new Promise((resolveResult) => {
      let child;
      try {
        child = spawnCli(args, { signal, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        resolveResult(spawnError(error, binPath));
        return;
      }

      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk) => { stderr += chunk; });

      if (input !== undefined) {
        try {
          child.stdin?.end(String(input));
        } catch {
          // EPIPE：子进程已退出，等 close 结果
        }
      } else {
        child.stdin?.end();
      }

      child.once('error', (error) => resolveResult(spawnError(error, binPath)));
      child.once('close', (code) => {
        const envelope = parseJsonDocument(stdout);
        if (envelope?.ok === true) {
          resolveResult({ ok: true, data: envelope.data ?? null });
          return;
        }
        if (envelope?.ok === false) {
          const error = envelope.error ?? {};
          resolveResult({
            ok: false,
            error: error.message ?? `bili-cli 失败（退出码 ${code}）`,
            code: error.code ?? 'UPSTREAM',
            ...(error.hint ? { hint: error.hint } : {}),
            ...(error.detail ? { detail: error.detail } : {}),
            exitCode: code,
          });
          return;
        }
        resolveResult({
          ok: false,
          error: stderr.trim() || `bili-cli 退出码 ${code}`,
          code: 'UPSTREAM',
          exitCode: code,
        });
      });
    });
  }

  async function send(args, options = {}) {
    const result = await run(['dm', 'send', ...args], options);
    if (result.ok) return result;
    if (result.code === 'SPAWN_ERROR') return result;
    return {
      ...result,
      // 结构化错误说明平台已经拒绝；但网络类错误可能发生在发出之后。
      retryable: result.code === 'rate_limited' || result.code === 'network_error',
      outcomeKnown: result.code !== 'network_error'
        && result.code !== 'internal_error'
        && result.code !== 'UPSTREAM',
    };
  }

  async function watch({ args, signal, onEvent, onStderr } = {}) {
    let child;
    try {
      child = spawnCli(['dm', 'watch', ...args], { signal, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      throw new Error(spawnError(error, binPath).error);
    }

    let stderr = '';
    let failure = null;
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
      onStderr?.(chunk);
    });

    let buffer = '';
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (line === '') continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        try {
          onEvent?.(event);
        } catch (error) {
          failure = error;
          try {
            child.kill();
          } catch {
            // 进程已退出
          }
        }
      }
    });

    const result = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      child.once('close', (code, signalName) => resolve({ code, signalName }));
    });

    if (failure) throw failure;
    if (result.error) throw new Error(`启动 bili-cli 失败：${result.error.message ?? result.error}`);
    if (signal?.aborted) return;
    if (result.code !== 0) {
      throw new Error(`bili dm watch 退出码 ${result.code}${stderr.trim() ? `：${stderr.trim()}` : ''}`);
    }
  }

  return { run, send, watch, spawnCli };
}

export { parseJsonDocument };
