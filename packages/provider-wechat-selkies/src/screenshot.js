// 从容器内 X11 显示抓取微信登录窗口（或整屏）的画面，供 AllBot 账号页显示二维码。
//
// 约束：
// - 只通过注入的 runner 在容器内执行 ffmpeg 与 base64，不依赖宿主机截图工具。
// - 截图写入容器内 /tmp，随后以 base64 读回内存；不落盘到仓库，也不离开本机。
// - 返回 data URL 直接交给前端展示；过大的图片必须显式拒绝，绝不静默截断。

export const SCREENSHOT_MAX_BASE64_CHARS = 700_000;

const CONTAINER_OUTPUT_DIR = '/tmp';

function mimeForFormat(format) {
  const value = String(format ?? 'png').toLowerCase();
  if (value === 'png') return 'image/png';
  if (value === 'jpg' || value === 'jpeg') return 'image/jpeg';
  return `image/${value}`;
}

// Pelorus 的 rect 是 [x, y, w, h]；缺失或非法时返回 null，由调用方退化为整屏截图。
function normalizeRect(rect) {
  if (!Array.isArray(rect) || rect.length < 4) return null;
  const [x, y, width, height] = rect.slice(0, 4).map((value) => Number(value));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;
  return [Math.round(x), Math.round(y), Math.round(width), Math.round(height)];
}

function screenshotFailure(message) {
  return { ok: false, code: 'SCREENSHOT_FAILED', error: message || '截图失败' };
}

// 把 runner 返回的非零退出 / 超时 / 异常收敛成可读的错误描述。
function commandError(result, label) {
  if (!result) return `${label} 未返回结果`;
  if (result.error) {
    const detail = result.error.message ?? result.error;
    return `${label} 执行失败：${detail}`;
  }
  const text = String(result.stderr ?? '').trim() || String(result.stdout ?? '').trim();
  if (text !== '') return `${label} 执行失败：${text}`;
  return `${label} 退出码 ${result.code ?? '未知'}`;
}

// 抓取一帧画面。rect 存在时只截取该区域；否则抓整屏。
//
// 区域截图直接让 x11grab 以 `${w}x${h} -i ${display}+${x},${y}` 抓取，
// 只读取登录窗口那一小块，避免每次轮询都解码整张 1920x1080。若区域截图失败，
// 再退回「整屏 + -vf crop」的老路径，保证老版本 ffmpeg / 特殊显示也能出图。
export async function captureWindow({
  runner,
  containerName,
  rect = null,
  display = ':20',
  screen = '1920x1080',
  format = 'png',
  timeoutMs = 5000,
} = {}) {
  if (!runner) return screenshotFailure('captureWindow 需要 runner');
  if (!containerName) return screenshotFailure('captureWindow 需要 containerName');

  const normalizedFormat = String(format ?? 'png').toLowerCase();
  const outputPath = `${CONTAINER_OUTPUT_DIR}/allbot-wechat-qr.${normalizedFormat}`;
  const crop = normalizeRect(rect);

  const baseArgs = [
    'exec', containerName, 'ffmpeg',
    '-hide_banner', '-loglevel', 'error',
    '-f', 'x11grab',
  ];

  // 区域截图：ffmpeg x11grab 支持 `:20+820,324` 形式直接把输入窗口限定到局部。
  const regionArgs = crop ? [
    ...baseArgs,
    '-video_size', `${crop[2]}x${crop[3]}`,
    '-i', `${display}+${crop[0]},${crop[1]}`,
    '-frames:v', '1',
    '-y', outputPath,
  ] : null;

  // 整屏兜底：先抓全屏，再用 -vf crop 裁出窗口。
  const fullScreenArgs = [
    ...baseArgs,
    '-video_size', String(screen),
    '-i', String(display),
    '-frames:v', '1',
    ...(crop ? ['-vf', `crop=${crop[2]}:${crop[3]}:${crop[0]}:${crop[1]}`] : []),
    '-y', outputPath,
  ];

  // 执行一次「抓帧 + base64 读回」；stage 用于区分失败点，决定是否值得回退整屏。
  async function captureOnce(ffmpegArgs) {
    let captured;
    try {
      captured = await runner.run(ffmpegArgs, { timeout: timeoutMs });
    } catch (error) {
      return { ok: false, stage: 'ffmpeg', error: `ffmpeg 抓屏异常：${error?.message ?? error}` };
    }
    if (!captured || captured.code !== 0) {
      return { ok: false, stage: 'ffmpeg', error: commandError(captured, 'ffmpeg 抓屏') };
    }

    let encoded;
    try {
      encoded = await runner.run(['exec', containerName, 'base64', outputPath], { timeout: timeoutMs });
    } catch (error) {
      return { ok: false, stage: 'read', error: `读取截图异常：${error?.message ?? error}` };
    }
    if (!encoded || encoded.code !== 0) {
      return { ok: false, stage: 'read', error: commandError(encoded, '读取截图') };
    }

    // base64 命令默认按行换行，必须去掉空白后再判断长度与拼接 data URL。
    const base64 = String(encoded.stdout ?? '').replace(/\s+/g, '');
    if (base64 === '') return { ok: false, stage: 'empty', error: '截图内容为空' };
    if (base64.length > SCREENSHOT_MAX_BASE64_CHARS) {
      return {
        ok: false,
        stage: 'too_large',
        error: `二维码截图过大（base64 ${base64.length} 字符，上限 ${SCREENSHOT_MAX_BASE64_CHARS}），已拒绝返回`,
      };
    }
    return { ok: true, base64 };
  }

  let attempt;
  if (regionArgs) {
    attempt = await captureOnce(regionArgs);
    // 区域截图非零退出或文件缺失时，退回整屏 + crop 再试一次。
    if (!attempt.ok && (attempt.stage === 'ffmpeg' || attempt.stage === 'read')) {
      attempt = await captureOnce(fullScreenArgs);
    }
  } else {
    attempt = await captureOnce(fullScreenArgs);
  }
  if (!attempt.ok) return screenshotFailure(attempt.error);

  const mime = mimeForFormat(normalizedFormat);
  return {
    ok: true,
    dataUrl: `data:${mime};base64,${attempt.base64}`,
    mime,
    bytes: Buffer.from(attempt.base64, 'base64').length,
  };
}
