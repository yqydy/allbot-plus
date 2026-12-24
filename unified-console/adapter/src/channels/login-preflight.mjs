// 登录前清理：AllBot 的抖音 provider 读取 <accountsDir>/qrcode.png 时不校验文件时间，
// 目录里上一轮残留的旧二维码会被立即当成新码返回给页面。用户扫了旧码后 bridge 永远停在
// last=new，约 120 秒后报 `QR login timeout ...; last=new`。发起抖音登录前先删除旧文件，
// 让 provider 等到 bridge 写出本轮的新二维码。

import { existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expandConfiguredPath(value) {
  let text = String(value ?? '').trim();
  if (text === '~') text = os.homedir();
  else if (text.startsWith('~/') || text.startsWith('~\\')) {
    text = path.join(os.homedir(), text.slice(2));
  }
  text = text.replace(/%([A-Za-z0-9_]+)%/g, (_match, name) => {
    const key = Object.keys(process.env).find(item => item.toLowerCase() === name.toLowerCase());
    return key ? String(process.env[key]) : '';
  });
  return path.resolve(text);
}

/** 与 AllBot provider 的 dirFor() 保持一致：账号级 accountsDir → 全局 → 首个账号 → 默认目录。 */
export function resolveDouyinAccountsDir(config = {}, accountId = null) {
  const douyin = isPlainObject(config?.douyin) ? config.douyin : {};
  const accounts = Array.isArray(douyin.accounts) ? douyin.accounts : [];
  let configured = '';
  if (accountId) {
    const account = accounts.find(item => item && item.id === accountId);
    if (account && typeof account.accountsDir === 'string' && account.accountsDir.trim() !== '') {
      configured = account.accountsDir;
    }
  }
  if (!configured && typeof douyin.accountsDir === 'string' && douyin.accountsDir.trim() !== '') {
    configured = douyin.accountsDir;
  }
  if (!configured) {
    const first = accounts.find(item =>
      item && typeof item.accountsDir === 'string' && item.accountsDir.trim() !== '');
    if (first) configured = first.accountsDir;
  }
  if (!configured) return path.join(os.homedir(), '.allbot', 'douyin');
  return expandConfiguredPath(configured);
}

/**
 * 抖音登录前删除旧 qrcode.png。其它渠道不处理；读配置失败时退回默认目录，不阻塞登录。
 * @returns {{removed: boolean, error?: string}}
 */
export function clearStaleLoginQr({ channelId, accountId = null, runtimeDir, log = () => {} } = {}) {
  if (channelId !== 'douyin') return { removed: false };
  if (!runtimeDir) return { removed: false };
  let config = {};
  try {
    const configPath = path.join(String(runtimeDir), 'allbot.config.json');
    if (existsSync(configPath)) {
      const raw = readFileSync(configPath, 'utf8');
      if (raw.trim() !== '') config = JSON.parse(raw);
    }
  } catch {
    config = {};
  }
  const accountsDir = resolveDouyinAccountsDir(config, accountId);
  const qrFile = path.join(accountsDir, 'qrcode.png');
  if (!existsSync(qrFile)) return { removed: false };
  try {
    rmSync(qrFile, { force: true });
    log('douyin: 已清理旧登录二维码，等待 bridge 写入本轮新码');
    return { removed: true };
  } catch (error) {
    log(`douyin: 清理旧登录二维码失败：${error?.message ?? error}`);
    return { removed: false, error: error?.message ?? String(error) };
  }
}

export default clearStaleLoginQr;
