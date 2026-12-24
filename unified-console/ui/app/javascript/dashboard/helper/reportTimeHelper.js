// 报表时长中文化：秒 / 分 / 小时 / 天。
// 替代 @chatwoot/utils 的 formatTime（它固定输出 Day / Hr / Min / Sec 英文单位）。
export const formatDurationCN = timeInSeconds => {
  const value = Number(timeInSeconds);
  if (!Number.isFinite(value) || value <= 0) return '0 秒';
  if (value < 60) return `${Math.floor(value)} 秒`;
  if (value < 3600) {
    const minutes = Math.floor(value / 60);
    const seconds = Math.floor(value % 60);
    return `${minutes} 分${seconds > 0 ? ` ${seconds} 秒` : ''}`;
  }
  if (value < 86400) {
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    return `${hours} 小时${minutes > 0 ? ` ${minutes} 分` : ''}`;
  }
  const days = Math.floor(value / 86400);
  const hours = days >= 364 ? 0 : Math.floor((value % 86400) / 3600);
  return `${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`;
};

export default formatDurationCN;
