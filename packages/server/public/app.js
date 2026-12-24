// AllBot 收件箱：登录、会话列表、三栏对话、回复与新消息。
import {
  applyDirectoryResult,
  beginDirectoryRequest,
  eventRefreshTarget,
  stripMentionMarkers,
  takeMentionItems,
} from '/directory-state.js';

const MENTION_RENDER_LIMIT = 200;

const $ = (id) => document.getElementById(id);

const state = {
  me: null,
  cursor: 0,
  conversations: [],
  currentId: null,
  currentConversation: null,
  currentConnection: null,
  channels: [],
  allChannels: [],
  source: null,
  captchaId: null,
  resetToken: null,
  query: '',
  channelFilter: null,
  accountChannels: [],
  accountsChannel: null,
  accountFlow: null,
  statusTimer: null,
  flowTimer: null,
  qrWindow: null,
  chatStatusTimer: null,
  pendingUpload: null,
  uploading: false,
  replyTo: null,
  pendingSend: null,
  directory: null,
  directoryFor: null,
  mentionOpen: false,
  pendingMentions: new Map(),
};

function csrfToken() {
  const match = document.cookie.match(/(?:^|; )allbot_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : '';
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') {
    const token = csrfToken();
    if (token) headers['x-csrf-token'] = token;
  }
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function postMessage(body) {
  const signature = JSON.stringify(body);
  if (state.pendingSend?.signature !== signature) {
    state.pendingSend = {
      signature,
      key: Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, '0')).join(''),
    };
  }
  const pending = state.pendingSend;
  try {
    const result = await api('/api/messages', {
      method: 'POST',
      body: { ...body, idempotencyKey: pending.key },
    });
    if (result.status < 500 && state.pendingSend === pending) state.pendingSend = null;
    return result;
  } catch {
    return { status: 0, json: { message: '网络中断，再次提交会沿用同一发送请求。' } };
  }
}

function showPanel(name) {
  for (const id of ['auth-panel', 'app-panel', 'token-panel']) {
    $(id).hidden = id !== name;
  }
}

function setInlineMessage(id, text, isError = false) {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle('error', isError);
}

let toastTimer = null;
function notify(text, isError = false) {
  const element = $('app-message');
  element.textContent = text;
  element.classList.toggle('error', isError);
  element.classList.toggle('visible', Boolean(text));
  clearTimeout(toastTimer);
  if (text) {
    toastTimer = setTimeout(() => {
      element.classList.remove('visible');
      element.textContent = '';
    }, 4200);
  }
}

function initials(value) {
  const text = String(value ?? '').trim();
  if (!text) return '?';
  const parts = text.split(/[\s·/|,，-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return text.slice(0, 2).toUpperCase();
}

function asDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatTime(value, { full = false } = {}) {
  const date = asDate(value);
  if (!date) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (full && sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return date.toLocaleDateString('zh-CN', {
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    month: '2-digit',
    day: '2-digit',
  });
}

function formatClock(value) {
  const date = asDate(value);
  if (!date) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function dayLabel(date) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diff = Math.round((today - target) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff < 7) return date.toLocaleDateString('zh-CN', { weekday: 'long' });
  return date.toLocaleDateString('zh-CN', {
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    month: 'long',
    day: 'numeric',
  });
}

function switchTab(which) {
  const login = which === 'login';
  $('tab-login').classList.toggle('active', login);
  $('tab-register').classList.toggle('active', !login);
  $('tab-login').setAttribute('aria-selected', String(login));
  $('tab-register').setAttribute('aria-selected', String(!login));
  $('login-form').hidden = !login;
  $('register-form').hidden = login;
  setInlineMessage('auth-message', '');
}

function applyInstanceState(claimed) {
  // 单用户实例：已有账号后只保留登录入口。
  $('tab-register').hidden = claimed;
  switchTab(claimed ? 'login' : 'register');
}

async function loadCaptcha() {
  const response = await api('/api/auth/captcha');
  if (response.status === 200 && response.json?.svg) {
    state.captchaId = response.json.captchaId;
    $('captcha-box').innerHTML = response.json.svg;
  }
}

async function enterApp(user) {
  state.me = user;
  $('me-email').textContent = user.email;
  $('me-avatar').textContent = initials(user.displayName || user.email);
  showPanel('app-panel');

  // 页面刷新后 session 可能还在，但 CSRF cookie 被清掉；重新取一次。
  if (!csrfToken()) await api('/api/auth/csrf');

  await loadChannels();
  await loadInbox();
  loadAccounts().then(() => renderChatStatus());
  clearInterval(state.chatStatusTimer);
  // 会话顶部的在线状态定时刷新；不打开账号面板也能看到登录态变化。
  state.chatStatusTimer = setInterval(() => {
    if (document.hidden) return;
    loadAccounts().then(() => renderChatStatus());
  }, 15000);
  connectEvents();

  // 桌面端默认打开第一个会话，右侧不留一整块空白
  if (!state.currentId && state.conversations.length > 0
    && window.matchMedia('(min-width: 781px)').matches) {
    await openConversation(state.conversations[0].id);
  }
}

function leaveApp() {
  state.pendingSend = null;
  if (state.source) {
    state.source.close();
    state.source = null;
  }
  clearInterval(state.chatStatusTimer);
  state.chatStatusTimer = null;
  state.me = null;
  state.currentId = null;
  state.currentConversation = null;
  state.currentConnection = null;
  state.cursor = 0;
  state.conversations = [];
  state.channelFilter = null;
  clearAttachment();
  closeCompose();
  $('app-panel').classList.remove('chat-open');
  showPanel('auth-panel');
  loadCaptcha();
}

async function refreshChannelsAndInbox({ refreshAccounts = true } = {}) {
  await Promise.all([loadChannels(), loadInbox()]);
  await loadAccounts(refreshAccounts ? { refresh: true } : {});
  if (state.currentConnection) renderChatStatus();
}

async function loadChannels() {
  const response = await api('/api/channels');
  if (response.status === 401) {
    leaveApp();
    return;
  }
  const channels = response.json?.channels ?? [];
  state.allChannels = channels;
  state.channels = channels.filter((channel) => (
    channel.status === 'implemented' && channel.outboundAvailable && channel.accounts.length > 0
  ));

  renderRailChannels();

  const select = $('compose-channel');
  select.replaceChildren();
  if (state.channels.length === 0) {
    const option = document.createElement('option');
    option.disabled = true;
    option.textContent = '没有可发送的渠道';
    select.append(option);
  } else {
    for (const channel of state.channels) {
      const option = document.createElement('option');
      option.value = channel.id;
      option.textContent = `${channel.label} (${channel.id})`;
      select.append(option);
    }
  }
  fillAccounts();
}

const ACCOUNT_STATES = {
  online: { label: '在线', className: 'account-online' },
  offline: { label: '离线', className: 'account-offline' },
  expired: { label: '登录失效', className: 'account-expired' },
  unknown: { label: '未检测', className: 'account-unknown' },
};

function accountChannel(channelId) {
  return state.accountChannels.find((channel) => channel.id === channelId) ?? null;
}

function accountStatus(channelId, accountId) {
  return accountChannel(channelId)?.accounts.find((account) => account.id === accountId)?.status ?? null;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function stateChip(status) {
  const meta = ACCOUNT_STATES[status?.state] ?? ACCOUNT_STATES.unknown;
  const chip = element('span', `account-state ${meta.className}`, meta.label);
  chip.title = status?.detail ?? meta.label;
  return chip;
}

async function loadAccounts({ refresh = false } = {}) {
  const response = await api(`/api/accounts${refresh ? '?refresh=1' : ''}`);
  if (response.status === 401) {
    leaveApp();
    return;
  }
  if (response.status !== 200) return;
  state.accountChannels = response.json?.channels ?? [];
  if (state.currentConnection) renderChatStatus();
  // 账号健康状态变了才重绘渠道栏，否则定时轮询会不停重建 DOM、丢掉 hover
  const signature = state.allChannels
    .map((channel) => `${channel.id}:${channelAccountHealth(channel)}`)
    .join('|');
  if (signature !== railHealthSignature) {
    railHealthSignature = signature;
    renderRailChannels();
  }
}

function renderAccounts({ loading = false } = {}) {
  const body = $('accounts-body');
  body.replaceChildren();

  if (loading) {
    body.append(element('p', 'accounts-note', '正在读取账号状态…'));
    return;
  }
  if (state.accountChannels.length === 0) {
    body.append(element('p', 'accounts-note', '暂时没有可接入的渠道。请确认服务已加载 provider，或查看 docs/channel-setup/first-bind-guide.md。'));
    return;
  }

  const selected = state.accountsChannel;
  const ordered = [...state.accountChannels].sort((a, b) => {
    if (selected && a.id === selected) return -1;
    if (selected && b.id === selected) return 1;
    const aBound = a.accounts.length > 0 ? 1 : 0;
    const bBound = b.accounts.length > 0 ? 1 : 0;
    if (aBound !== bBound) return bBound - aBound;
    return a.label.localeCompare(b.label, 'zh-Hans-CN');
  });

  const bound = ordered.filter((channel) => channel.accounts.length > 0).length;
  body.append(element('p', 'accounts-note', `可接入 ${ordered.length} 个渠道 · 已绑定 ${bound} 个`));

  for (const channel of ordered) {
    const section = element('section', 'account-channel');
    section.dataset.channel = channel.id;
    if (channel.id === selected) section.classList.add('selected');

    const head = element('header', 'account-channel-head');
    const title = element('div', 'account-channel-title');
    title.append(element('strong', null, channel.label));
    title.append(element('span', 'account-channel-meta',
      channel.accounts.length > 0 ? `${channel.id} · ${channel.accounts.length} 个账号` : `${channel.id} · 未绑定`));
    head.append(title);

    const states = channel.accounts.map((account) => account.status?.state ?? 'unknown');
    const online = states.filter((item) => item === 'online').length;
    const expired = states.filter((item) => item === 'expired').length;
    const summary = element('span', 'account-channel-summary',
      channel.accounts.length === 0
        ? (channel.canAdd ? '未绑定，可添加' : '暂不可绑定')
        : (expired > 0 ? `${expired} 个需重新登录` : (online > 0 ? `${online}/${states.length} 在线` : '未检测')));
    head.append(summary);
    section.append(head);

    const list = element('ul', 'account-list');
    if (channel.accounts.length === 0) {
      list.append(element('li', 'account-empty', '还没有绑定账号；点下方按钮开始接入。'));
    }
    for (const account of channel.accounts) {
      const row = element('li', 'account-row');
      const info = element('div', 'account-info');
      info.append(element('strong', 'account-name', account.label || account.id));
      const detail = [account.id, account.detail].filter(Boolean).join(' · ');
      if (detail) info.append(element('span', 'account-detail', detail));
      row.append(info, stateChip(account.status));

      const actions = element('div', 'account-actions');
      if (channel.canLaunch && account.status?.state !== 'online') {
        const launch = element('button', 'ghost small', '启动协议端');
        launch.type = 'button';
        launch.dataset.action = 'launch';
        launch.dataset.account = account.id;
        launch.dataset.channel = channel.id;
        actions.append(launch);
      }
      if (channel.canLogin) {
        const relogin = element('button', 'ghost small', '重新登录');
        relogin.type = 'button';
        relogin.dataset.action = 'relogin';
        relogin.dataset.account = account.id;
        relogin.dataset.channel = channel.id;
        actions.append(relogin);
      }
      if (channel.statusSupported) {
        const check = element('button', 'ghost small', '检测');
        check.type = 'button';
        check.dataset.action = 'check';
        check.dataset.account = account.id;
        check.dataset.channel = channel.id;
        actions.append(check);
      }
      if (channel.canLogout) {
        const logout = element('button', 'ghost small danger', '解绑');
        logout.type = 'button';
        logout.dataset.action = 'logout';
        logout.dataset.account = account.id;
        logout.dataset.channel = channel.id;
        actions.append(logout);
      }
      row.append(actions);
      list.append(row);
    }
    section.append(list);

    if (channel.canAdd) {
      const add = element('button', 'account-add',
        channel.accounts.length === 0 ? '+ 绑定第一个账号' : '+ 绑定新账号');
      add.type = 'button';
      add.dataset.action = 'add';
      add.dataset.channel = channel.id;
      section.append(add);
    } else {
      section.append(element('p', 'accounts-note', '该渠道暂未提供页面内接入。'));
    }
    body.append(section);
  }
  body.append(renderAccountGuide());
}

function renderAccountGuide() {
  const details = element('details', 'account-guide');
  details.append(element('summary', 'account-guide-summary', '第一次接入？查看各渠道获取地址'));
  const body = element('div', 'account-guide-body');
  const items = [
    ['QQ 官方机器人', 'https://q.qq.com/', '应用管理 → 应用详情，拿 AppID / AppSecret'],
    ['钉钉', 'https://open-dev.dingtalk.com/', '企业内部应用 → 机器人，拿 Client ID / Secret'],
    ['飞书', 'https://open.feishu.cn/', '企业自建应用 → 凭证与基础信息，拿 AppID / AppSecret'],
    ['企业微信 / 微信客服', 'https://work.weixin.qq.com/', '自建应用 / 微信客服，拿 CorpID、Secret、Token、AESKey'],
    ['OneBot', 'https://im.qq.com/pcqq/index.shtml', '安装官方 QQ，再运行 npm run setup:onebot'],
  ];
  for (const [name, url, desc] of items) {
    const row = element('p', 'account-guide-item');
    row.append(element('strong', null, name));
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = url;
    row.append(link, element('span', null, desc));
    body.append(row);
  }
  const weibo = element('p', 'account-guide-item');
  weibo.append(element('strong', null, '微博官方'));
  weibo.append(element('span', null, '私信 @微博龙虾助手 发送「连接龙虾」获取 AppID / AppSecret'));
  body.append(weibo);
  body.append(element('p', 'accounts-note', '扫码/浏览器渠道直接点「绑定第一个账号」；详细步骤见 docs/channel-setup/first-bind-guide.md。'));
  details.append(body);
  return details;
}

function openAccounts(channelId = null) {
  state.accountsChannel = channelId ?? state.channelFilter ?? null;
  state.accountFlow = null;
  stopAccountTimers();
  closeQrWindow();
  $('login-flow').hidden = true;
  const dialog = $('accounts-dialog');
  dialog.classList.remove('login-active');
  if (!dialog.open) dialog.showModal();
  $('open-accounts').classList.add('is-open');
  $('open-accounts').setAttribute('aria-expanded', 'true');
  renderAccounts({ loading: true });
  loadAccounts().then(() => renderAccounts());
  state.statusTimer = setInterval(() => {
    if (!$('accounts-dialog').open) return;
    loadAccounts().then(() => {
      if (!state.accountFlow) renderAccounts();
    });
  }, 15000);
}

function stopAccountTimers() {
  clearInterval(state.statusTimer);
  state.statusTimer = null;
  clearTimeout(state.flowTimer);
  state.flowTimer = null;
}

function closeAccounts() {
  const flow = state.accountFlow;
  if (flow) {
    api(`/api/accounts/${encodeURIComponent(flow.channel)}/login/${encodeURIComponent(flow.flowId)}`, {
      method: 'DELETE',
    }).catch(() => {});
  }
  state.accountFlow = null;
  stopAccountTimers();
  closeQrWindow();
  const dialog = $('accounts-dialog');
  dialog.classList.remove('login-active');
  if (dialog.open) dialog.close();
  $('open-accounts').classList.remove('is-open');
  $('open-accounts').setAttribute('aria-expanded', 'false');
}

function closeQrWindow() {
  if (state.qrWindow && !state.qrWindow.closed) state.qrWindow.close();
  state.qrWindow = null;
}

function openQrWindow(flow) {
  if (!flow?.qr?.image) return;
  const popup = window.open('', 'allbot-login-qr', 'width=460,height=640');
  if (!popup) {
    notify('浏览器拦截了弹窗，请允许弹窗后重试', true);
    return;
  }
  const doc = popup.document;
  doc.title = 'AllBot 登录二维码';
  doc.body.replaceChildren();
  doc.body.style.cssText = [
    'margin:0', 'padding:24px', 'background:#faf9f4', 'color:#1b2525',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif',
    'display:flex', 'flex-direction:column', 'align-items:center', 'gap:12px',
  ].join(';');

  const title = doc.createElement('h1');
  title.textContent = flowTitle(flow);
  title.style.cssText = 'font-size:18px;margin:0';
  const image = doc.createElement('img');
  image.id = 'allbot-qr-img';
  image.src = flow.qr.image;
  image.alt = '登录二维码';
  image.style.cssText = 'width:320px;height:320px;padding:12px;background:#fff;border:1px solid #e2e2da;border-radius:8px';
  const hint = doc.createElement('p');
  hint.textContent = flow.instructions || '扫码后在手机上确认登录';
  hint.style.cssText = 'margin:0;font-size:13px;line-height:1.6;color:#5c6b69;text-align:center;max-width:340px';
  doc.body.append(title, image, hint);
  state.qrWindow = popup;
}

function flowTitle(flow) {
  if (flow.title) return flow.title;
  if (flow.kind === 'qr') return flow.accountId ? '重新扫码登录' : '扫码绑定账号';
  if (flow.kind === 'browser') return '浏览器登录';
  if (flow.kind === 'form') return '填写账号信息';
  return '按提示完成登录';
}

function renderLoginFlow() {
  const flow = state.accountFlow;
  const box = $('login-flow');
  const dialog = $('accounts-dialog');
  box.replaceChildren();
  if (!flow) {
    box.hidden = true;
    dialog.classList.remove('login-active');
    return;
  }
  box.hidden = false;
  dialog.classList.add('login-active');

  const head = element('header', 'login-flow-head');
  head.append(element('h3', null, flowTitle(flow)));
  head.append(stateChip({
    state: flow.state === 'success' ? 'online' : flow.state === 'failed' || flow.state === 'expired' ? 'expired' : 'unknown',
    detail: flow.message,
  }));
  box.append(head);

  if (flow.instructions) box.append(element('p', 'login-instructions', flow.instructions));

  if (flow.helpUrl && safeUrl(flow.helpUrl)) {
    const help = document.createElement('a');
    help.className = 'login-help-link';
    help.href = safeUrl(flow.helpUrl);
    help.target = '_blank';
    help.rel = 'noopener noreferrer';
    help.textContent = '查看获取步骤 →';
    box.append(help);
  }

  if (flow.qr?.image) {
    const wrap = element('div', 'login-qr');
    const image = document.createElement('img');
    image.src = flow.qr.image;
    image.alt = '登录二维码';
    image.width = 260;
    image.height = 260;
    wrap.append(image);
    box.append(wrap);

    const qrButton = element('button', 'ghost login-qr-window', '在新窗口打开二维码');
    qrButton.type = 'button';
    qrButton.id = 'login-qr-window';
    box.append(qrButton);
    if (state.qrWindow && !state.qrWindow.closed) {
      const remote = state.qrWindow.document.getElementById('allbot-qr-img');
      if (remote) remote.src = flow.qr.image;
    }
  }

  if (flow.url && safeUrl(flow.url)) {
    const link = document.createElement('a');
    link.className = 'login-link';
    link.href = safeUrl(flow.url);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开登录页面';
    box.append(link);
  }

  if (flow.kind === 'form' && Array.isArray(flow.fields) && flow.state !== 'success') {
    const form = element('form', 'login-form');
    form.id = 'account-login-form';
    for (const field of flow.fields) {
      const label = element('label', null, field.label);
      label.htmlFor = `login-field-${field.name}`;
      const input = document.createElement('input');
      input.id = `login-field-${field.name}`;
      input.name = field.name;
      input.type = field.type ?? 'text';
      input.required = field.required !== false;
      input.autocomplete = field.type === 'password' ? 'new-password' : 'off';
      if (field.placeholder) input.placeholder = field.placeholder;
      form.append(label, input);
      if (field.help) form.append(element('p', 'login-help', field.help));
    }
    const submit = element('button', 'primary', '提交并绑定');
    submit.type = 'submit';
    form.append(submit);
    box.append(form);
  }

  if (flow.message && flow.kind !== 'form') box.append(element('p', 'login-message', flow.message));
  if (flow.kind === 'form' && flow.message) box.append(element('p', 'login-message', flow.message));

  const actions = element('div', 'login-flow-actions');
  if (flow.state === 'success') {
    const done = element('button', 'primary', '完成');
    done.type = 'button';
    done.id = 'login-flow-done';
    actions.append(done);
  } else {
    const cancel = element('button', 'ghost', '返回账号列表');
    cancel.type = 'button';
    cancel.id = 'login-flow-cancel';
    actions.append(cancel);
    if (flow.state === 'failed' || flow.state === 'expired') {
      const retry = element('button', 'primary', '重新开始');
      retry.type = 'button';
      retry.id = 'login-flow-retry';
      actions.append(retry);
    }
  }
  box.append(actions);

  const form = $('account-login-form');
  if (form) form.addEventListener('submit', submitLoginFlow);
  $('login-flow-done')?.addEventListener('click', async () => {
    state.accountFlow = null;
    $('login-flow').hidden = true;
    $('accounts-dialog').classList.remove('login-active');
    await refreshChannelsAndInbox().catch(() => {});
    renderAccounts();
  });
  $('login-flow-cancel')?.addEventListener('click', cancelLoginFlow);
  $('login-flow-retry')?.addEventListener('click', () => beginLogin(flow.channel, flow.accountId ?? null));
  $('login-qr-window')?.addEventListener('click', () => openQrWindow(flow));
}

function applyFlow(flow) {
  state.accountFlow = flow;
  renderLoginFlow();
  clearTimeout(state.flowTimer);
  state.flowTimer = null;
  if (flow.state === 'success') {
    notify('账号已接入');
    // 刚绑定的账号立即探测一次在线状态，不等 15s 缓存或下一次轮询；
    // 其他渠道继续用缓存，避免为了一个渠道把 16 个渠道全部重新探测。
    const probe = flow.channel && flow.accountId
      ? api(`/api/accounts/${encodeURIComponent(flow.channel)}/${encodeURIComponent(flow.accountId)}/status`,
        { method: 'POST', body: {} })
      : Promise.resolve();
    probe.catch(() => {}).then(() => refreshChannelsAndInbox({ refreshAccounts: false }))
      .then(() => renderAccounts())
      .catch(() => {});
    return;
  }
  if (flow.state === 'failed' || flow.state === 'expired') return;
  if (flow.kind === 'form') return;
  state.flowTimer = setTimeout(pollLoginFlow, flow.pollMs ?? 1500);
}

async function pollLoginFlow() {
  const flow = state.accountFlow;
  if (!flow) return;
  const response = await api(`/api/accounts/${encodeURIComponent(flow.channel)}/login/${encodeURIComponent(flow.flowId)}`);
  if (response.status === 401) {
    leaveApp();
    return;
  }
  if (response.status === 404) {
    state.accountFlow = { ...flow, state: 'failed', message: '登录流程已失效，请重新开始' };
    renderLoginFlow();
    return;
  }
  if (response.status !== 200 || !response.json?.flow) {
    state.flowTimer = setTimeout(pollLoginFlow, 3000);
    return;
  }
  applyFlow({ ...flow, ...response.json.flow });
}

async function beginLogin(channelId, accountId) {
  const response = await api(`/api/accounts/${encodeURIComponent(channelId)}/login`, {
    method: 'POST',
    body: accountId ? { accountId } : {},
  });
  if (response.status !== 201 || !response.json?.flow) {
    notify(response.json?.message ?? '无法开始登录', true);
    return;
  }
  applyFlow(response.json.flow);
}

async function submitLoginFlow(event) {
  event.preventDefault();
  const flow = state.accountFlow;
  if (!flow) return;
  const form = event.currentTarget;
  const values = {};
  for (const field of flow.fields ?? []) {
    const input = form.elements.namedItem(field.name);
    values[field.name] = input?.value ?? '';
  }
  const response = await api(
    `/api/accounts/${encodeURIComponent(flow.channel)}/login/${encodeURIComponent(flow.flowId)}/submit`,
    { method: 'POST', body: { values } },
  );
  if (response.status === 401) {
    leaveApp();
    return;
  }
  if (response.status !== 200 || !response.json?.flow) {
    notify(response.json?.message ?? '提交失败', true);
    return;
  }
  applyFlow({ ...flow, ...response.json.flow });
}

async function cancelLoginFlow() {
  const flow = state.accountFlow;
  if (!flow) return;
  clearTimeout(state.flowTimer);
  state.flowTimer = null;
  await api(`/api/accounts/${encodeURIComponent(flow.channel)}/login/${encodeURIComponent(flow.flowId)}`, {
    method: 'DELETE',
  });
  state.accountFlow = null;
  $('login-flow').hidden = true;
  $('accounts-dialog').classList.remove('login-active');
  closeQrWindow();
  renderAccounts();
}

async function checkAccount(channelId, accountId, button = null) {
  if (button) button.disabled = true;
  const response = await api(
    `/api/accounts/${encodeURIComponent(channelId)}/${encodeURIComponent(accountId)}/status`,
    { method: 'POST' },
  );
  if (button) button.disabled = false;
  if (response.status !== 200 || !response.json?.status) {
    notify(response.json?.message ?? '状态检测失败', true);
    return;
  }
  const channel = accountChannel(channelId);
  const account = channel?.accounts.find((item) => item.id === accountId);
  if (account) account.status = response.json.status;
  renderAccounts();
}

async function launchAccount(channelId, accountId, button) {
  button.disabled = true;
  const response = await api(
    `/api/accounts/${encodeURIComponent(channelId)}/${encodeURIComponent(accountId)}/launch`,
    { method: 'POST' },
  );
  button.disabled = false;
  if (response.status !== 200) {
    notify(response.json?.message ?? '启动协议端失败', true);
    return;
  }
  notify(response.json?.launch?.message ?? '已启动协议端');
  await loadAccounts({ refresh: true });
  renderAccounts();
  // 协议端启动和 QQ 登录需要几秒，隔一段时间自动再测一次状态。
  for (const delay of [6000, 15000]) {
    setTimeout(() => {
      if ($('accounts-dialog').open) checkAccount(channelId, accountId);
    }, delay);
  }
}

async function logoutAccount(channelId, accountId) {
  const channel = accountChannel(channelId);
  const label = channel?.accounts.find((item) => item.id === accountId)?.label ?? accountId;
  if (!window.confirm(`解绑 ${label}？会删除该账号的本地配置并停止它的收发；历史消息保留，渠道会显示「未绑定」，可以重新绑定。`)) return;
  const response = await api(
    `/api/accounts/${encodeURIComponent(channelId)}/${encodeURIComponent(accountId)}/logout`,
    { method: 'POST' },
  );
  if (response.status !== 200) {
    notify(response.json?.message ?? '解绑失败', true);
    return;
  }
  notify('账号已解绑');
  await loadAccounts({ refresh: true });
  await refreshChannelsAndInbox().catch(() => {});
  renderAccounts();
}

function renderChatStatus() {
  const status = $('chat-status');
  const connection = state.currentConnection;
  if (!connection) {
    status.hidden = true;
    return;
  }
  const channel = state.allChannels.find((item) => item.id === connection.providerId);
  const account = accountStatus(connection.providerId, connection.accountId);
  if (account) {
    const meta = ACCOUNT_STATES[account.state] ?? ACCOUNT_STATES.unknown;
    status.hidden = false;
    status.textContent = meta.label;
    status.className = `status-chip ${meta.className}`;
    status.title = account.detail ?? '查看渠道账号与在线状态';
  } else if (channel?.risk === 'high') {
    status.hidden = false;
    status.textContent = '高风险渠道';
    status.className = 'status-chip risk-high';
  } else if (channel?.status === 'implemented') {
    status.hidden = false;
    status.textContent = '已接入';
    status.className = 'status-chip';
  } else {
    status.hidden = true;
  }
}

function toggleChannelFilter(channelId) {
  state.channelFilter = state.channelFilter === channelId ? null : channelId;
  renderRailChannels();
  syncChatScope();
  renderConversations();
}

// 筛选到某个渠道后，右侧只能显示该渠道的会话；没有会话就清空，
// 否则会停留在上一个渠道的对话上，看起来像「筛选没生效」或「消息串了」。
function syncChatScope() {
  if (!state.channelFilter || !state.currentId) return;
  const scoped = channelConversations();
  if (scoped.some((conversation) => conversation.id === state.currentId)) return;
  if (scoped.length > 0) {
    openConversation(scoped[0].id).catch(() => {});
    return;
  }
  clearChatPane();
}

function clearChatPane() {
  state.currentId = null;
  state.currentConversation = null;
  state.currentConnection = null;
  $('conversation-title').textContent = '选择一个会话';
  $('conversation-subtitle').textContent = '左侧会话会显示渠道、账号和对方 ID。';
  $('chat-avatar').textContent = '?';
  $('rename-conversation').hidden = true;
  $('messages').replaceChildren();
  $('messages').hidden = true;
  $('chat-empty').hidden = false;
  $('reply-form').hidden = true;
  $('app-panel').classList.remove('chat-open');
  renderConversations();
}

// 「全部会话」是视图而不是固定高亮：只有没选渠道时它才是当前项。
function syncRailNav() {
  const inbox = $('open-inbox');
  if (!inbox) return;
  const current = !state.channelFilter;
  inbox.classList.toggle('active', current);
  if (current) inbox.setAttribute('aria-current', 'page');
  else inbox.removeAttribute('aria-current');
}

// 渠道栏顺序存在浏览器本地；单用户部署下够用，不需要服务端接口。
const CHANNEL_ORDER_KEY = 'allbot.channelOrder';
let railDragEndedAt = 0;
let railHealthSignature = '';

function readChannelOrder() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CHANNEL_ORDER_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeChannelOrder(ids) {
  try {
    localStorage.setItem(CHANNEL_ORDER_KEY, JSON.stringify(ids));
  } catch {
    // 隐私模式写不进去，忽略即可，本次会话内顺序仍然生效
  }
}

// 「可用」= 渠道已实现且真的绑定了账号；只写代码没绑账号的不算。
function channelReady(channel) {
  return channel.status === 'implemented' && (channel.accounts?.length ?? 0) > 0;
}

// 渠道账号健康度：online 全部在线 / expired 有账号掉线或登录失效 / unknown 还没探测到
function channelAccountHealth(channel) {
  const entry = accountChannel(channel.id);
  const accounts = entry?.accounts ?? [];
  if (accounts.length === 0) return 'unknown';
  const states = accounts.map((account) => account.status?.state ?? 'unknown');
  if (states.some((state) => state === 'expired' || state === 'offline')) return 'expired';
  if (states.every((state) => state === 'online')) return 'online';
  return 'unknown';
}

function orderedChannels(channels) {
  const rank = new Map(readChannelOrder().map((id, index) => [id, index]));
  const ready = channels.filter(channelReady);
  const rest = channels.filter((channel) => !channelReady(channel));
  ready.sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
  return [...ready, ...rest];
}

function moveChannel(id, delta) {
  const ids = orderedChannels(state.allChannels)
    .filter(channelReady)
    .map((channel) => channel.id);
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return;
  ids.splice(from, 1);
  ids.splice(to, 0, id);
  writeChannelOrder(ids);
  renderRailChannels();
  $('rail-channel-list').querySelector(`[data-channel-id="${id}"]`)?.focus();
}

// 指针拖拽：浮层是独立克隆体，所以可以做成玻璃质感，而不是浏览器默认的拖影。
function setupChannelDrag() {
  const list = $('rail-channel-list');
  if (!list || list.dataset.dragBound === 'true') return;
  list.dataset.dragBound = 'true';

  let drag = null;

  const clearMarks = () => {
    list.querySelectorAll('.drop-before,.drop-after')
      .forEach((el) => el.classList.remove('drop-before', 'drop-after'));
  };

  const stop = () => {
    if (!drag) return;
    drag.ghost?.remove();
    drag.source?.classList.remove('is-dragging');
    clearMarks();
    document.body.classList.remove('is-dragging-channel');
    if (drag.moved) railDragEndedAt = Date.now();
    drag = null;
  };

  list.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.pointerType === 'touch') return;
    const source = event.target.closest('.rail-channel.clickable');
    if (!source || !list.contains(source)) return;
    const rect = source.getBoundingClientRect();
    drag = {
      source,
      startY: event.clientY,
      offsetY: event.clientY - rect.top,
      pointerId: event.pointerId,
      moved: false,
      ghost: null,
      target: null,
      after: false,
    };
  });

  list.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.abs(event.clientY - drag.startY) < 6) return;
      const rect = drag.source.getBoundingClientRect();
      const ghost = drag.source.cloneNode(true);
      ghost.classList.add('rail-ghost');
      ghost.style.width = `${rect.width}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      document.body.append(ghost);
      drag.ghost = ghost;
      drag.moved = true;
      drag.source.classList.add('is-dragging');
      try {
        drag.source.setPointerCapture?.(event.pointerId);
      } catch {
        // 合成事件或指针已释放时忽略
      }
      document.body.classList.add('is-dragging-channel');
    }
    event.preventDefault();
    drag.ghost.style.top = `${event.clientY - drag.offsetY}px`;

    clearMarks();
    drag.target = null;
    const under = document.elementFromPoint(event.clientX, event.clientY)?.closest('.rail-channel.clickable');
    if (under && under !== drag.source) {
      const rect = under.getBoundingClientRect();
      drag.after = event.clientY > rect.top + rect.height / 2;
      under.classList.add(drag.after ? 'drop-after' : 'drop-before');
      drag.target = under;
    } else if (!under) {
      const items = [...list.querySelectorAll('.rail-channel.clickable')];
      const last = items[items.length - 1];
      if (last && last !== drag.source) {
        last.classList.add('drop-after');
        drag.target = last;
        drag.after = true;
      }
    }
  });

  const finish = () => {
    if (!drag) return;
    const sourceId = drag.source?.dataset.channelId;
    const targetId = drag.target?.dataset.channelId;
    const after = drag.after;
    const moved = drag.moved;
    stop();
    if (!moved || !sourceId || !targetId || sourceId === targetId) return;
    const ids = [...list.querySelectorAll('.rail-channel.clickable')]
      .map((el) => el.dataset.channelId);
    const from = ids.indexOf(sourceId);
    let insertAt = ids.indexOf(targetId) + (after ? 1 : 0);
    if (from < 0 || insertAt < 0) return;
    ids.splice(from, 1);
    if (from < insertAt) insertAt -= 1;
    ids.splice(insertAt, 0, sourceId);
    writeChannelOrder(ids);
    renderRailChannels();
  };

  list.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    finish();
  });
  list.addEventListener('pointercancel', stop);
}

function renderRailChannels() {
  const list = $('rail-channel-list');
  list.replaceChildren();
  let pendingHeadingShown = false;
  for (const channel of orderedChannels(state.allChannels)) {
    const ready = channelReady(channel);
    // 绑定了账号的渠道在上面；没绑账号的（哪怕代码已实现）放分割线下面
    if (!pendingHeadingShown && !ready) {
      pendingHeadingShown = true;
      const divider = document.createElement('li');
      divider.className = 'rail-divider';
      divider.textContent = '未接入账号';
      list.append(divider);
    }
    const item = document.createElement('li');
    item.className = 'rail-channel';
    item.dataset.channelId = channel.id;
    const clickable = ready;
    const active = state.channelFilter === channel.id;
    if (clickable) item.classList.add('clickable');
    if (active) item.classList.add('active');

    const health = ready ? channelAccountHealth(channel) : 'none';
    const dot = document.createElement('span');
    const dotState = !ready
      ? (channel.status === 'implemented' ? 'idle'
        : channel.status === 'planned' ? 'planned' : 'unavailable')
      : health === 'online' ? 'ok'
        : health === 'expired' ? 'warn' : 'pending';
    dot.className = `dot ${dotState}`;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = channel.label;
    // 会与手机 App 抢消息的渠道（淘宝）在渠道栏直接标记，避免用户误以为推送丢了。
    const warnNote = typeof channel.note === 'string' && channel.note.includes('抢消息') ? channel.note : '';
    let warn = null;
    if (warnNote) {
      warn = document.createElement('span');
      warn.className = 'rail-warn';
      warn.textContent = '抢消息';
      warn.title = warnNote;
    }
    const count = document.createElement('span');
    count.className = 'count';
    const used = state.conversations.filter((conversation) => conversation.providerId === channel.id).length;
    count.textContent = used > 0 ? String(used) : '';

    const statusText = ready
      ? (health === 'expired' ? '账号登录失效' : health === 'online' ? '已接入' : '已接入 · 未检测')
      : channel.status === 'implemented' ? '未接入账号'
        : channel.status === 'planned' ? '计划中' : '不可用';
    item.title = `${channel.label} · ${statusText}${warnNote ? ` · ${warnNote}` : ''}${
      clickable ? ' · 点击筛选，拖动或 Alt+↑↓ 调整顺序' : ''
    }`;

    if (clickable) {
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-pressed', active ? 'true' : 'false');
      item.addEventListener('click', () => {
        // 刚拖完的那一下不要当成筛选点击
        if (Date.now() - railDragEndedAt < 300) return;
        toggleChannelFilter(channel.id);
      });
      item.addEventListener('keydown', (event) => {
        if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault();
          moveChannel(channel.id, event.key === 'ArrowUp' ? -1 : 1);
          return;
        }
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggleChannelFilter(channel.id);
      });
    } else {
      item.setAttribute('aria-disabled', 'true');
    }

    if (ready && health === 'expired') {
      const flag = document.createElement('span');
      flag.className = 'rail-flag';
      flag.textContent = '失效';
      item.append(dot, name, ...(warn ? [warn] : []), flag, count);
    } else {
      item.append(dot, name, ...(warn ? [warn] : []), count);
    }
    list.append(item);
  }
  syncRailNav();
}

function fillAccounts() {
  const channelId = $('compose-channel').value;
  const channel = state.channels.find((item) => item.id === channelId);
  const accounts = channel?.accounts ?? [];
  const select = $('compose-account');
  select.replaceChildren();
  if (accounts.length === 0) {
    const option = document.createElement('option');
    option.disabled = true;
    option.textContent = '没有账号';
    select.append(option);
    return;
  }
  for (const accountId of accounts) {
    const option = document.createElement('option');
    option.value = accountId;
    option.textContent = accountId;
    select.append(option);
  }
}

async function loadInbox() {
  // 一次多取一些会话，渠道筛选和侧栏计数才不会因为 50 条截断而漏消息。
  const response = await api('/api/inbox?limit=200');
  if (response.status === 401) {
    leaveApp();
    return;
  }
  if (response.status !== 200) {
    notify(response.json?.message ?? '加载收件箱失败', true);
    return;
  }
  state.cursor = Number.isInteger(response.json?.cursor) ? response.json.cursor : state.cursor;
  state.conversations = response.json?.conversations ?? [];
  renderConversations();
  syncChatScope();
  renderRailChannels();
}

// 发出回复后 lastMessage 会变成 outbound，senderName 随之丢失；
// 记住本次会话里见过的对方昵称，避免会话名退化成平台 ID。
const rememberedNames = new Map();

// 平台 ID 常常是一长串十六进制，直接当会话名会把列表撑满；
// 截成「头 6 位…尾 4 位」，完整值仍然留在会话副标题里。
function shortHandle(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length <= 12) return text;
  return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

function friendlyName(value) {
  const text = String(value ?? '').trim();
  if (/^wxid_[A-Za-z0-9_-]+$/i.test(text)) {
    const tail = text.replace(/^wxid_/i, '').slice(-4);
    return tail ? `成员 ${tail}` : '成员';
  }
  return text;
}

function looksLikePlatformId(value, conversation) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (text === conversation?.nativeId) return true;
  if (conversation?.nativeId && text.length >= 6 && conversation.nativeId.includes(text)) return true;
  return /^\d{6,}$/.test(text);
}

function conversationName(conversation) {
  if (conversation?.kind === 'group') {
    if (conversation?.peerName) return conversation.peerName;
    return conversation.nativeId ? `群聊 · ${conversation.nativeId}` : '群聊';
  }
  // 服务端解析出的昵称最可靠，优先于最后一条入站消息的 senderName（可能是旧数据里的平台 ID）。
  if (conversation?.peerName) return conversation.peerName;
  const last = conversation?.lastMessage;
  if (last && last.direction !== 'outbound' && last.senderName
    && !looksLikePlatformId(last.senderName, conversation)) {
    if (conversation?.id) rememberedNames.set(conversation.id, last.senderName);
    return last.senderName;
  }
  const remembered = conversation?.id ? rememberedNames.get(conversation.id) : null;
  if (remembered) return remembered;
  return shortHandle(conversation?.nativeId)
    || conversation?.label
    || shortHandle(conversation?.connectionId)
    || '会话';
}

async function renameCurrentConversation() {
  const conversationId = state.currentId;
  if (!conversationId) return;
  const summary = state.conversations.find((item) => item.id === conversationId);
  const current = summary ? conversationName(summary) : '';
  const input = window.prompt('会话名称（留空取消）', current === shortHandle(summary?.nativeId) ? '' : current);
  if (input === null) return;
  const name = input.trim();
  if (name === '') return;

  const response = await api(`/api/conversations/${encodeURIComponent(conversationId)}/name`, {
    method: 'POST',
    body: { name },
  });
  if (response.status === 401) {
    leaveApp();
    return;
  }
  if (response.status !== 200) {
    notify(response.json?.message ?? '重命名失败', true);
    return;
  }
  rememberedNames.set(conversationId, name);
  if (summary) summary.peerName = name;
  $('conversation-title').textContent = name;
  renderConversations();
  notify('会话名称已更新');
}

function previewText(conversation) {
  const last = conversation?.lastMessage;
  if (!last) return '（暂无消息）';
  if (last.deletedAt) return '该消息已撤回';
  if (last.text) return last.text;
  const segment = Array.isArray(last.segments) ? last.segments[0] : null;
  return segment?.fallbackText || segment?.summary || '[消息]';
}

function channelConversations() {
  return state.channelFilter
    ? state.conversations.filter((conversation) => conversation.providerId === state.channelFilter)
    : state.conversations;
}

function visibleConversations() {
  const scoped = channelConversations();
  const query = state.query.trim().toLowerCase();
  if (!query) return scoped;
  return scoped.filter((conversation) => {
    const haystack = [
      conversationName(conversation),
      conversation.nativeId,
      conversation.providerId,
      conversation.label,
      previewText(conversation),
    ].join(' ').toLowerCase();
    return haystack.includes(query);
  });
}

function renderConversations() {
  const list = $('conversation-list');
  list.replaceChildren();
  const conversations = visibleConversations();
  const counter = $('conversation-count');
  if (counter) counter.textContent = `${conversations.length} 个会话`;
  const scope = $('list-scope');
  if (scope) {
    const active = state.channelFilter
      ? state.allChannels.find((channel) => channel.id === state.channelFilter)
      : null;
    scope.textContent = active ? `筛选 · ${active.label}` : '按最近消息排序';
  }
  const empty = $('empty-inbox');
  empty.hidden = conversations.length > 0;
  empty.textContent = state.channelFilter && channelConversations().length === 0
    ? '该渠道还没有会话。收到新私信后会出现在这里。'
    : state.conversations.length === 0
      ? '还没有收到消息。渠道收到的新私信会出现在这里。'
      : '没有匹配的会话。';

  for (const conversation of conversations) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `conversation-item${conversation.id === state.currentId ? ' active' : ''}`;
    button.setAttribute('aria-current', conversation.id === state.currentId ? 'true' : 'false');

    const isGroup = conversation.kind === 'group';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    // 群聊头像直接写「群」，和同名私聊一眼分开
    avatar.textContent = isGroup ? '群' : initials(conversationName(conversation));

    const main = document.createElement('span');
    main.className = 'conversation-main';
    const nameRow = document.createElement('span');
    nameRow.className = 'conversation-name-row';
    const name = document.createElement('span');
    name.className = 'conversation-name';
    name.textContent = conversationName(conversation);
    nameRow.append(name);
    if (isGroup) {
      const kindTag = document.createElement('span');
      kindTag.className = 'conv-kind';
      kindTag.textContent = '群聊';
      nameRow.append(kindTag);
    }
    const preview = document.createElement('span');
    preview.className = 'conversation-preview';
    // 渠道名放进预览行，右侧只留时间：窄栏里不再被截成「微博个人机…」
    const channelMeta = state.allChannels.find((item) => item.id === conversation.providerId);
    const channelTag = document.createElement('b');
    channelTag.textContent = channelMeta?.label ?? conversation.providerId;
    preview.append(channelTag, ` · ${previewText(conversation)}`);
    main.append(nameRow, preview);

    const side = document.createElement('span');
    side.className = 'conversation-side';
    const time = document.createElement('span');
    time.className = 'conversation-time';
    time.textContent = formatTime(conversation.lastMessage?.occurredAt ?? conversation.lastMessageAt);
    side.append(time);

    button.append(avatar, main, side);
    button.addEventListener('click', () => openConversation(conversation.id));
    item.append(button);
    list.append(item);
  }
}

let openSequence = 0;

async function openConversation(conversationId) {
  // 只有切换会话才清空引用；SSE 刷新当前会话不能打断正在编辑的引用。
  if (conversationId !== state.currentId) clearQuote();
  const sequence = ++openSequence;
  const response = await api(`/api/conversations/${encodeURIComponent(conversationId)}/messages`);
  // SSE 会并发触发多次刷新；只允许最新一次请求渲染，避免旧响应覆盖新消息。
  if (sequence !== openSequence) return;
  if (response.status === 401) {
    leaveApp();
    return;
  }
  if (response.status !== 200) {
    notify(response.json?.message ?? '加载会话失败', true);
    return;
  }

  state.currentId = conversationId;
  const { conversation, connection, messages } = response.json;
  state.currentConversation = conversation;
  state.currentConnection = connection;

  // 从消息里补记对方昵称，避免最后一条是出站时会话名退化成平台 ID。
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (item.direction === 'outbound') continue;
    const name = item.senderName ?? item.sender?.name;
    if (name) rememberedNames.set(conversationId, name);
    break;
  }

  const summary = state.conversations.find((item) => item.id === conversationId);
  const title = summary ? conversationName(summary) : shortHandle(conversation.nativeId);
  const channel = state.allChannels.find((item) => item.id === connection.providerId);
  $('conversation-title').textContent = title;
  const kindLabel = conversation.kind === 'group' ? '群聊 · ' : '';
  $('conversation-subtitle').textContent =
    `${kindLabel}${channel?.label ?? connection.providerId} · ${connection.accountId} · ${conversation.nativeId}`;
  $('chat-avatar').textContent = initials(title);
  $('rename-conversation').hidden = false;
  renderChatStatus();

  renderMessages(messages);
  $('messages').hidden = false;
  $('chat-empty').hidden = true;
  $('reply-form').hidden = false;
  $('app-panel').classList.add('chat-open');
  state.pendingMentions.clear();
  closeMentionMenu();
  loadDirectory(conversationId);
  renderConversations();
}

function safeUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function safeImageUrl(value) {
  if (typeof value === 'string' && value.startsWith('data:image/')) return value;
  return safeUrl(value);
}

function mediaSrc(media, context) {
  if (media?.kind === 'uploadId' && typeof media.uploadId === 'string') {
    return `/api/media/${encodeURIComponent(media.uploadId)}`;
  }
  if (media?.kind === 'native' && context?.messageId && Number.isInteger(context.index)) {
    return `/api/messages/${encodeURIComponent(context.messageId)}/media/${context.index}`;
  }
  return safeImageUrl(media?.url);
}

function mediaMeta(media) {
  const parts = [];
  if (media?.width && media?.height) parts.push(`${media.width}×${media.height}`);
  const duration = Number(media?.durationMs);
  if (Number.isFinite(duration) && duration > 0) parts.push(`${Math.round(duration / 1000)}s`);
  const size = formatBytes(Number(media?.size));
  if (size) parts.push(size);
  return parts.length ? ` ${parts.join(' · ')}` : '';
}

// 平台只给引用内容、不给消息 ID 时，AMS 用 <provider>.quote.v1 的 custom 段承载。
// 这类段要画成引用块，而不是「平台内容」占位。
const QUOTE_SCHEMA = /\.quote\.v\d+$/;

function customQuote(segment) {
  if (typeof segment?.schema !== 'string' || !QUOTE_SCHEMA.test(segment.schema)) return null;
  const payload = segment.payload ?? {};
  const name = friendlyName(payload?.quoteUser ?? payload?.senderName ?? '引用');
  const text = payload?.quoteText ?? payload?.text ?? segment.fallbackText ?? '';
  return { name: String(name || '引用'), text: String(text) };
}

function segmentNode(segment, context) {
  const wrap = (className) => {
    const node = document.createElement('div');
    node.className = `seg ${className}`;
    return node;
  };
  const inlineWrap = (className) => {
    const node = document.createElement('span');
    node.className = `seg ${className}`;
    return node;
  };
  const captionNode = (text) => {
    const caption = document.createElement('span');
    caption.className = 'seg-caption';
    caption.textContent = text;
    return caption;
  };
  // 平台原生媒体引用（native）没有可访问 URL，标出「平台媒体」而不是只留一个空占位。
  const placeholder = (label, media) => {
    const node = wrap('seg-text');
    node.textContent = label;
    if (media?.kind === 'native') {
      const chip = document.createElement('span');
      chip.className = 'seg-chip';
      chip.textContent = '平台媒体';
      chip.title = '平台侧媒体引用，收件箱暂不能预览或下载';
      node.append(' ', chip);
    }
    return node;
  };

  switch (segment.type) {
    case 'text': {
      if (typeof segment.text !== 'string' || segment.text === '') return null;
      const node = inlineWrap('seg-text');
      node.textContent = segment.text;
      return node;
    }
    case 'mention': {
      const kind = ['user', 'role', 'channel'].includes(segment.kind) ? segment.kind : 'user';
      const label = segment.name ?? segment.userId ?? segment.nativeId ?? '';
      const node = inlineWrap(`seg-mention seg-mention-${kind}`);
      node.textContent = `${kind === 'channel' ? '#' : '@'}${label}`;
      node.title = kind === 'role' ? '角色提及' : (kind === 'channel' ? '频道提及' : '用户提及');
      return node;
    }
    case 'mention_all': {
      const node = inlineWrap('seg-mention seg-mention-all');
      node.textContent = '@所有人';
      node.title = '提及所有人';
      return node;
    }
    case 'image': {
      const url = mediaSrc(segment.media, context);
      if (!url) return placeholder(`[图片${mediaMeta(segment.media)}]`, segment.media);
      const node = wrap('seg-image');
      const image = document.createElement('img');
      image.src = url;
      image.alt = segment.alt ?? '图片消息';
      image.loading = 'lazy';
      image.addEventListener('error', () => {
        const fallback = document.createElement('div');
        fallback.className = 'seg seg-text';
        fallback.textContent = '[图片无法加载]';
        node.replaceWith(fallback);
      }, { once: true });
      node.append(image);
      if (segment.caption) node.append(captionNode(segment.caption));
      return node;
    }
    case 'video': {
      const url = mediaSrc(segment.media, context);
      if (!url) return placeholder(`[视频${mediaMeta(segment.media)}]`, segment.media);
      const node = wrap('seg-media');
      const video = document.createElement('video');
      video.src = url;
      video.controls = true;
      video.preload = 'metadata';
      video.addEventListener('error', () => {
        node.replaceWith(placeholder(`[视频${mediaMeta(segment.media)}]`, segment.media));
      }, { once: true });
      node.append(video);
      if (segment.caption) node.append(captionNode(segment.caption));
      return node;
    }
    case 'audio': {
      const url = mediaSrc(segment.media, context);
      if (!url) {
        const label = segment.audioKind === 'music' ? '音乐' : '语音';
        return placeholder(`[${label}${mediaMeta(segment.media)}]`, segment.media);
      }
      const node = wrap('seg-media');
      const audio = document.createElement('audio');
      audio.src = url;
      audio.controls = true;
      audio.preload = 'none';
      audio.addEventListener('error', () => {
        const failed = segment.audioKind === 'music' ? '音乐' : '语音';
        node.replaceWith(placeholder(`[${failed}${mediaMeta(segment.media)}]`, segment.media));
      }, { once: true });
      node.append(audio);
      return node;
    }
    case 'file': {
      const node = wrap('seg-file');
      const name = segment.filename || segment.media?.filename || '文件';
      const size = formatBytes(segment.media?.size);
      const label = size ? `${name} · ${size}` : name;
      const url = mediaSrc(segment.media, context);
      if (url) {
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = label;
        node.append(link);
        if (segment.caption) node.append(captionNode(segment.caption));
      } else {
        node.textContent = label;
        if (segment.media?.kind === 'native') {
          const chip = document.createElement('span');
          chip.className = 'seg-chip';
          chip.textContent = '平台媒体';
          chip.title = '平台侧媒体引用，收件箱暂不能预览或下载';
          node.append(' ', chip);
        }
      }
      return node;
    }
    case 'link': {
      const url = safeUrl(segment.url);
      const node = wrap('seg-text seg-link');
      if (!url) {
        node.textContent = segment.title ?? segment.url ?? '[链接]';
        return node;
      }
      const thumbUrl = mediaSrc(segment.thumbnail, context);
      if (thumbUrl) {
        const thumb = document.createElement('img');
        thumb.className = 'seg-link-thumb';
        thumb.src = thumbUrl;
        thumb.alt = segment.title ?? '链接缩略图';
        thumb.loading = 'lazy';
        thumb.addEventListener('error', () => thumb.remove(), { once: true });
        node.append(thumb);
      }
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = segment.title || segment.url;
      node.append(link);
      if (segment.description) {
        const description = document.createElement('span');
        description.className = 'seg-link-desc';
        description.textContent = segment.description;
        node.append(description);
      }
      return node;
    }
    case 'card': {
      const node = wrap('seg-text');
      node.textContent = segment.fallbackText ?? '[平台内容]';
      const chip = document.createElement('span');
      chip.className = 'seg-chip';
      chip.textContent = '卡片';
      node.append(' ', chip);
      return node;
    }
    case 'custom': {
      const quote = customQuote(segment);
      if (quote) {
        const node = document.createElement('div');
        node.className = 'quote custom-quote';
        const name = document.createElement('span');
        name.className = 'quote-name';
        name.textContent = quote.name;
        const body = document.createElement('span');
        body.className = 'quote-body';
        body.textContent = quote.text;
        node.append(name, body);
        return node;
      }
      const node = wrap('seg-text');
      node.textContent = segment.fallbackText ?? '[平台内容]';
      const chip = document.createElement('span');
      chip.className = 'seg-chip';
      chip.textContent = '平台内容';
      node.append(' ', chip);
      return node;
    }
    case 'sticker': {
      const url = mediaSrc(segment.media, context);
      if (url) {
        const node = wrap('seg-sticker');
        const image = document.createElement('img');
        image.src = url;
        image.alt = segment.alt ?? '表情';
        image.loading = 'lazy';
        image.addEventListener('error', () => {
          const fallback = wrap('seg-text');
          fallback.textContent = segment.alt ?? '[表情]';
          node.replaceWith(fallback);
        }, { once: true });
        node.append(image);
        return node;
      }
      const node = wrap('seg-text');
      node.textContent = segment.alt ?? '[表情]';
      return node;
    }
    case 'location': {
      const node = wrap('seg-text');
      const label = segment.title ?? `${segment.latitude}, ${segment.longitude}`;
      if (Number.isFinite(segment.latitude) && Number.isFinite(segment.longitude)) {
        const link = document.createElement('a');
        link.href = `https://www.openstreetmap.org/?mlat=${segment.latitude}&mlon=${segment.longitude}#map=16/${segment.latitude}/${segment.longitude}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `[位置] ${label}`;
        node.append(link);
      } else {
        node.textContent = `[位置] ${label}`;
      }
      return node;
    }
    case 'unsupported': {
      const node = wrap('seg-text');
      node.textContent = segment.summary ?? '[暂不支持的消息]';
      return node;
    }
    default:
      return null;
  }
}

const SEGMENT_PREVIEW = {
  image: '[图片]', video: '[视频]', audio: '[语音]', file: '[文件]',
  sticker: '[表情]', location: '[位置]', link: '[链接]', card: '[卡片]',
  custom: '[平台内容]', unsupported: '[暂不支持的消息]',
};

function messagePreview(message) {
  if (message?.deletedAt) return '[已撤回]';
  const segments = Array.isArray(message.segments) ? message.segments : [];
  // 引用消息的 text 是「[引用 谁] 被引用内容 + 正文」的合成串；作为会话预览时
  // 只展示正文，被引用内容在消息自己的气泡里已经画成引用块。
  const hasQuote = segments.some((segment) => segment?.type === 'custom'
    && typeof segment.schema === 'string' && /\.quote\.v\d+$/.test(segment.schema));
  if (hasQuote) {
    const body = segments
      .filter((segment) => segment?.type === 'text')
      .map((segment) => segment.text ?? '')
      .join(' ')
      .trim();
    if (body) return body;
  }
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (text) return text;
  const parts = segments.map((segment) => {
    if (segment.type === 'text') return segment.text ?? '';
    if (segment.type === 'mention') {
      const label = segment.name ?? segment.userId ?? segment.nativeId ?? '';
      return `${segment.kind === 'channel' ? '#' : '@'}${label}`;
    }
    if (segment.type === 'mention_all') return '@所有人';
    if (segment.type === 'card' || segment.type === 'custom') {
      return segment.fallbackText || SEGMENT_PREVIEW[segment.type];
    }
    if (segment.type === 'link') return segment.title || segment.url || SEGMENT_PREVIEW.link;
    if (segment.type === 'location') return segment.title || SEGMENT_PREVIEW.location;
    if (segment.type === 'file' && segment.filename) return `[文件 ${segment.filename}]`;
    return SEGMENT_PREVIEW[segment.type] ?? `[${segment.type}]`;
  });
  return parts.join(' ').trim() || '[消息]';
}

// 引用块：优先按 messageId / nativeId 在当前已加载消息里找回被引用的那条。
function quoteNode(message, messageById, labelFor) {
  const replyTo = message.replyTo;
  if (!replyTo) return null;
  const target = messageById.get(replyTo.messageId)
    ?? (replyTo.nativeMessageId ? messageById.get(replyTo.nativeMessageId) : undefined)
    // 引用我们发出的消息时，replyTo 存的是平台 ID，靠服务端预览的内部 ID 才能定位到气泡。
    ?? (message.quoted?.messageId ? messageById.get(message.quoted.messageId) : undefined);
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'quote';
  const name = document.createElement('span');
  name.className = 'quote-name';
  const body = document.createElement('span');
  body.className = 'quote-body';
  if (target) {
    name.textContent = labelFor(target);
    body.textContent = messagePreview(target);
    node.dataset.target = target.messageId ?? target.nativeId ?? '';
    node.title = '定位到被引用的消息';
  } else if (message.quoted) {
    // 目标不在本次加载范围内，但服务端补了预览（含我们自己发出的消息）。
    name.textContent = labelFor(message.quoted);
    body.textContent = messagePreview(message.quoted);
    node.title = '被引用的消息不在当前加载范围';
  } else {
    name.textContent = '引用';
    body.textContent = replyTo.fallbackText || '引用的消息不在当前加载范围';
    node.disabled = true;
    node.title = '被引用的消息不在当前加载范围';
  }
  node.append(name, body);
  return node;
}

function renderMessages(messages) {
  const box = $('messages');
  box.replaceChildren();
  if (!messages || messages.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-note';
    empty.textContent = '这个会话还没有消息。';
    box.append(empty);
    return;
  }

  // 私聊消息没带昵称时，用会话显示名兜底，避免气泡上方又退回平台 ID。
  const summary = state.conversations.find((item) => item.id === state.currentId);
  const conversation = state.currentConversation;
  const peerDisplay = conversation?.kind === 'dm' && summary ? conversationName(summary) : '';
  const peerNameFallback = peerDisplay && peerDisplay !== shortHandle(conversation?.nativeId)
    ? peerDisplay
    : '';

  const messageById = new Map();
  for (const item of messages) {
    if (item.messageId) messageById.set(item.messageId, item);
    if (item.nativeId) messageById.set(item.nativeId, item);
  }
  // 引用块与小气泡共用同一套发送者显示规则：历史消息可能把平台 ID 存成昵称。
  const labelFor = (item) => (item.direction === 'outbound'
    ? '我'
    : friendlyName(
      (item.senderName && !looksLikePlatformId(item.senderName, conversation))
        ? item.senderName
        : (peerNameFallback || item.senderId || '对方'),
    ));

  let lastDay = '';
  for (const message of messages) {
    const date = asDate(message.occurredAt ?? message.receivedAt);
    const key = date ? date.toDateString() : '';
    if (key && key !== lastDay) {
      const divider = document.createElement('div');
      divider.className = 'day-divider';
      const label = document.createElement('span');
      label.textContent = dayLabel(date);
      divider.append(label);
      box.append(divider);
      lastDay = key;
    }

    const outbound = message.direction === 'outbound';
    const senderName = labelFor(message);
    const row = document.createElement('div');
    row.className = `message-row ${outbound ? 'outbound' : 'inbound'}${message.deletedAt ? ' deleted' : ''}`;
    if (message.messageId) row.dataset.messageId = message.messageId;
    if (message.nativeId) row.dataset.nativeId = message.nativeId;

    if (!outbound) {
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = initials(senderName);
      row.append(avatar);
    }

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const meta = document.createElement('div');
    meta.className = 'meta';
    const sender = document.createElement('span');
    sender.textContent = senderName;
    const time = document.createElement('span');
    time.textContent = formatClock(message.occurredAt ?? message.receivedAt);
    meta.append(sender, time);

    if (outbound && message.delivery) {
      const labels = {
        queued: '待发送', sending: '发送中', submitted: '平台已接受', failed: '发送失败',
        unknown: '结果未知', retry_wait: '等待重试', expired: '已过期',
      };
      const label = labels[message.delivery.status];
      if (label) {
        const chip = document.createElement('span');
        chip.className = `delivery-chip ${message.delivery.status}`;
        chip.textContent = label;
        chip.title = message.delivery.error || label;
        meta.append(chip);
      }
    }

    if (message.messageId && !message.deletedAt) {
      const quoteAction = document.createElement('button');
      quoteAction.type = 'button';
      quoteAction.className = 'quote-action';
      quoteAction.textContent = '引用';
      quoteAction.title = '引用这条消息';
      quoteAction.addEventListener('click', () => selectQuote(message, senderName));
      meta.append(quoteAction);
    }

    const body = document.createElement('div');
    body.className = 'text';
    if (message.deletedAt) {
      const note = document.createElement('span');
      note.className = 'recalled-note';
      note.textContent = '该消息已撤回';
      body.append(note);
    } else {
      const segments = Array.isArray(message.segments) && message.segments.length > 0
        ? message.segments
        : [{ type: 'text', text: message.text ?? '' }];
      let rendered = 0;
      for (const [index, segment] of segments.entries()) {
        const node = segmentNode(segment, { messageId: message.messageId, index });
        if (node) {
          body.append(node);
          rendered += 1;
        }
      }
      if (rendered === 0) {
        body.textContent = message.text ?? '[空消息]';
      }
    }

    const quote = message.deletedAt ? null : quoteNode(message, messageById, labelFor);
    bubble.append(meta, ...(quote ? [quote] : []), body);
    row.append(bubble);
    box.append(row);
  }
  box.scrollTop = box.scrollHeight;
}

function closeCompose() {
  const dialog = $('compose-dialog');
  if (dialog?.open) dialog.close();
}

function openCompose() {
  const dialog = $('compose-dialog');
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  $('compose-peer').focus();
}

let refreshQueue = Promise.resolve();
let refreshTimer = null;
let refreshNeedsCurrent = false;

// 串行刷新会话列表与当前对话：SSE 事件密集时并发请求会互相覆盖。
// 事件按 150ms 合并，且只有「当前会话」的消息才重载气泡，其他会话只更新列表。
function queueRefresh({ includeCurrent = true } = {}) {
  refreshNeedsCurrent = refreshNeedsCurrent || includeCurrent;
  if (!refreshTimer) {
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      const include = refreshNeedsCurrent;
      refreshNeedsCurrent = false;
      refreshQueue = refreshQueue.then(async () => {
        await loadInbox();
        if (include && state.currentId) await openConversation(state.currentId);
      }).catch(() => {});
    }, 150);
  }
  return refreshQueue;
}

function refreshAfterEvent(conversationId = null) {
  const includeCurrent = !conversationId || !state.currentId || conversationId === state.currentId;
  return queueRefresh({ includeCurrent });
}

function connectEvents() {
  if (state.source) state.source.close();
  const source = new EventSource(`/api/events?after=${encodeURIComponent(String(state.cursor))}`);
  state.source = source;
  let openedOnce = false;

  source.addEventListener('event', (event) => {
    let conversationId = null;
    let eventType = '';
    try {
      const data = JSON.parse(event.data);
      if (Number.isInteger(data.cursor)) state.cursor = data.cursor;
      conversationId = data.conversationId ?? null;
      eventType = data.eventType ?? '';
    } catch {
      // 忽略无法解析的事件
    }
    const target = eventRefreshTarget(eventType);
    if (target === 'accounts') {
      loadAccounts({ refresh: true }).catch(() => {});
      loadChannels().catch(() => {});
      return;
    }
    if (target === 'conversation') refreshAfterEvent(conversationId);
  });

  // 服务重启后 provider 会补全历史会话昵称；SSE 重连时重新拉一次会话，避免页面停留在旧名称。
  // 首次 open 紧跟在 enterApp 的首次加载之后，不再重复请求。
  source.addEventListener('open', () => {
    if (!openedOnce) {
      openedOnce = true;
      return;
    }
    refreshAfterEvent();
    loadAccounts({ refresh: true }).catch(() => {});
    loadChannels().catch(() => {});
  });

  source.addEventListener('error', async () => {
    const response = await api('/api/auth/me');
    if (response.status === 401) leaveApp();
  });
}

function showPasswordReset() {
  showPanel('token-panel');
  const token = new URLSearchParams(location.search).get('token');
  if (!token) {
    setInlineMessage('token-message', '链接缺少 token。', true);
    return;
  }
  state.resetToken = token;
  $('reset-form').hidden = false;
}

function submitReply(event) {
  if (event) event.preventDefault();
  const text = $('reply-text').value.trim();
  if (!state.currentId) return;
  if (!text && !state.pendingUpload) return;
  sendReply(text);
}

function base64FromBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function formatBytes(size) {
  if (!Number.isFinite(size) || size <= 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function extensionOf(name) {
  const match = String(name ?? '').match(/\.([a-zA-Z0-9]{1,5})$/);
  return match ? match[1].toUpperCase() : 'FILE';
}

function probeMedia(file) {
  const url = URL.createObjectURL(file);
  const mime = file.type || '';

  if (mime.startsWith('image/')) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve({ previewUrl: url, width: image.naturalWidth, height: image.naturalHeight });
      image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取图片')); };
      image.src = url;
    });
  }
  if (mime.startsWith('video/')) {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.onloadedmetadata = () => resolve({
        previewUrl: url,
        width: video.videoWidth || undefined,
        height: video.videoHeight || undefined,
        durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined,
      });
      video.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取视频')); };
      video.src = url;
    });
  }
  if (mime.startsWith('audio/')) {
    return new Promise((resolve, reject) => {
      const audio = document.createElement('audio');
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => resolve({
        previewUrl: url,
        durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined,
      });
      audio.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取音频')); };
      audio.src = url;
    });
  }
  return Promise.resolve({ previewUrl: null });
}

function updateComposerState() {
  const attach = $('attach-file');
  const send = document.querySelector('.send-btn');
  if (attach) attach.disabled = state.uploading;
  if (send) send.disabled = state.uploading;
}

function clearAttachment() {
  if (state.pendingUpload?.previewUrl) URL.revokeObjectURL(state.pendingUpload.previewUrl);
  state.pendingUpload = null;
  const preview = $('attachment-preview');
  preview.replaceChildren();
  preview.hidden = true;
}

function renderAttachment() {
  const preview = $('attachment-preview');
  preview.replaceChildren();
  const upload = state.pendingUpload;
  if (!upload) {
    preview.hidden = true;
    return;
  }
  preview.hidden = false;

  if (upload.kind === 'image' && upload.previewUrl) {
    const image = document.createElement('img');
    image.src = upload.previewUrl;
    image.alt = upload.filename ?? '附件';
    preview.append(image);
  } else {
    const mark = document.createElement('span');
    mark.className = 'file-mark';
    mark.textContent = extensionOf(upload.filename);
    preview.append(mark);
  }

  const text = document.createElement('span');
  text.className = 'attachment-text';
  const name = document.createElement('strong');
  name.textContent = upload.filename ?? '附件';
  const meta = document.createElement('span');
  meta.textContent = [formatBytes(upload.size), upload.mime].filter(Boolean).join(' · ');
  text.append(name, meta);

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-attachment';
  remove.setAttribute('aria-label', '移除附件');
  remove.textContent = '×';
  remove.addEventListener('click', clearAttachment);

  preview.append(text, remove);
}

async function uploadAttachment(file) {
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) {
    notify('附件不能超过 8 MB', true);
    return;
  }
  if (file.size === 0) {
    notify('文件内容为空', true);
    return;
  }

  state.uploading = true;
  updateComposerState();
  try {
    const probe = await probeMedia(file);
    const buffer = await file.arrayBuffer();
    const response = await api('/api/uploads', {
      method: 'POST',
      body: {
        filename: file.name,
        mime: file.type || 'application/octet-stream',
        data: base64FromBuffer(buffer),
        ...(probe.width ? { width: probe.width } : {}),
        ...(probe.height ? { height: probe.height } : {}),
      },
    });
    if (response.status !== 201) {
      if (probe.previewUrl) URL.revokeObjectURL(probe.previewUrl);
      notify(response.json?.message ?? '附件上传失败', true);
      return;
    }
    const mime = response.json.upload.mime;
    state.pendingUpload = {
      ...response.json.upload,
      previewUrl: probe.previewUrl,
      durationMs: probe.durationMs,
      kind: mime.startsWith('image/') ? 'image'
        : mime.startsWith('video/') ? 'video'
          : mime.startsWith('audio/') ? 'audio' : 'file',
    };
    renderAttachment();
  } catch (error) {
    notify(error.message || '附件上传失败', true);
  } finally {
    state.uploading = false;
    updateComposerState();
  }
}

function mentionToken(segment) {
  const name = segment.type === 'mention_all'
    ? (segment.scope === 'here' ? '在线成员' : '所有人')
    : (segment.name ?? segment.nativeId ?? '');
  return `​@${name}​`;
}

function closeMentionMenu() {
  state.mentionOpen = false;
  const menu = $('mention-menu');
  if (menu) menu.hidden = true;
}

function insertMention(segment) {
  const token = mentionToken(segment);
  state.pendingMentions.set(token, segment);
  const textarea = $('reply-text');
  const value = textarea.value;
  const start = textarea.selectionStart ?? value.length;
  const end = textarea.selectionEnd ?? start;
  let before = value.slice(0, start);
  if (before.endsWith('@')) before = before.slice(0, -1);
  const after = value.slice(end);
  const separator = after === '' || after.startsWith(' ') || after.startsWith('\n') ? '' : ' ';
  textarea.value = `${before}${token}${separator}${after}`;
  const caret = before.length + token.length + separator.length;
  textarea.setSelectionRange(caret, caret);
  textarea.focus();
  closeMentionMenu();
}

function renderMentionMenu() {
  const list = $('mention-list');
  if (!list) return;
  list.textContent = '';
  const directory = state.directory;
  if (!directory) {
    const empty = document.createElement('div');
    empty.className = 'mention-empty';
    empty.textContent = '正在加载成员…';
    list.append(empty);
    return;
  }

  const query = ($('mention-search')?.value ?? '').trim().toLowerCase();
  const match = (name) => query === '' || String(name).toLowerCase().includes(query);
  let rendered = 0;

  const appendSection = (title, items) => {
    if (items.length === 0 || rendered >= MENTION_RENDER_LIMIT) return;
    const limited = takeMentionItems(items, MENTION_RENDER_LIMIT - rendered);
    const heading = document.createElement('div');
    heading.className = 'mention-section-title';
    heading.textContent = title;
    list.append(heading);
    for (const item of limited) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mention-item';
      const name = document.createElement('span');
      name.className = 'mention-name';
      name.textContent = item.label;
      button.append(name);
      if (item.meta) {
        const meta = document.createElement('span');
        meta.className = 'mention-meta';
        meta.textContent = item.meta;
        button.append(meta);
      }
      button.addEventListener('click', () => insertMention(item.segment));
      list.append(button);
      rendered += 1;
    }
  };

  const specials = [];
  if ((directory.special ?? []).includes('all') && match('所有人')) {
    specials.push({ label: '@所有人', meta: '特殊', segment: { type: 'mention_all', scope: 'all' } });
  }
  if ((directory.special ?? []).includes('here') && match('在线成员')) {
    specials.push({ label: '@在线成员', meta: '特殊', segment: { type: 'mention_all', scope: 'here' } });
  }
  appendSection('特殊', specials);
  appendSection(
    '角色',
    (directory.roles ?? [])
      .filter((role) => match(role.name))
      .map((role) => ({
        label: `@${role.name}`,
        meta: '角色',
        segment: { type: 'mention', kind: 'role', nativeId: String(role.id), name: role.name },
      })),
  );
  appendSection(
    '成员',
    (directory.users ?? [])
      .filter((user) => match(user.name))
      .map((user) => ({
        label: `@${user.name}`,
        meta: user.bot ? '机器人' : '成员',
        segment: { type: 'mention', kind: 'user', nativeId: String(user.id), name: user.name },
      })),
  );

  // 即使有 @所有人，成员列表失败或来自最近发言兜底时也要把原因显示出来。
  if (rendered > 0 && directory.message) {
    const hint = document.createElement('div');
    hint.className = 'mention-empty';
    hint.textContent = directory.message;
    list.append(hint);
  }
  if (rendered > 0 && (directory.truncated || rendered >= MENTION_RENDER_LIMIT)) {
    const hint = document.createElement('div');
    hint.className = 'mention-empty';
    hint.textContent = '成员较多，仅显示前一部分；可用搜索缩小范围。';
    list.append(hint);
  }

  if (rendered === 0) {
    const empty = document.createElement('div');
    empty.className = 'mention-empty';
    empty.textContent = directory.users?.length || directory.roles?.length
      ? '没有匹配的成员或角色'
      : (directory.message || '该渠道暂不提供成员列表');
    list.append(empty);
  }
}

async function loadDirectory(conversationId) {
  // 请求序号防止快速切换会话时，旧响应覆盖新会话的成员目录。
  const seq = beginDirectoryRequest(state, conversationId);
  closeMentionMenu();
  const group = state.currentConversation?.kind === 'group';
  $('mention-btn').hidden = !group;
  if (!group) return;
  let directory;
  try {
    const response = await api(`/api/conversations/${encodeURIComponent(conversationId)}/directory`);
    directory = response.status === 200 && response.json?.ok
      ? response.json
      : { users: [], roles: [], special: [] };
  } catch {
    directory = { users: [], roles: [], special: [] };
  }
  if (!applyDirectoryResult(state, seq, directory)) return;
  if (directory.enabled === false) $('mention-btn').hidden = true;
  if (state.currentId === conversationId && state.mentionOpen) renderMentionMenu();
}

async function openMentionMenu() {
  if (!state.currentId) return;
  if (state.mentionOpen) {
    closeMentionMenu();
    return;
  }
  if (state.directoryFor !== state.currentId) await loadDirectory(state.currentId);
  if (!state.currentId || $('mention-btn').hidden) return;
  state.mentionOpen = true;
  $('mention-menu').hidden = false;
  $('mention-search').value = '';
  renderMentionMenu();
  $('mention-search').focus();
}

function buildOutgoingSegments(text) {
  const segments = [];
  const input = String(text ?? '');
  const tokenPattern = /​@([^​\n]+)​/g;
  let last = 0;
  let match;
  while ((match = tokenPattern.exec(input)) !== null) {
    const before = stripMentionMarkers(input.slice(last, match.index));
    if (before) segments.push({ type: 'text', text: before });
    const mention = state.pendingMentions.get(match[0]);
    segments.push(mention ?? { type: 'text', text: `@${match[1]}` });
    last = match.index + match[0].length;
  }
  const tail = stripMentionMarkers(input.slice(last));
  if (tail) segments.push({ type: 'text', text: tail });
  if (segments.length === 0 && input) {
    segments.push({ type: 'text', text: stripMentionMarkers(input) });
  }

  const upload = state.pendingUpload;
  if (!upload) return segments;

  const media = {
    kind: 'uploadId',
    uploadId: upload.uploadId,
    mime: upload.mime,
    size: upload.size,
    ...(upload.width ? { width: upload.width } : {}),
    ...(upload.height ? { height: upload.height } : {}),
    ...(upload.filename ? { filename: upload.filename } : {}),
  };

  if (upload.kind === 'image') {
    segments.push({ type: 'image', media, alt: upload.filename });
  } else if (upload.kind === 'video') {
    segments.push({ type: 'video', media, ...(upload.durationMs ? { durationMs: upload.durationMs } : {}) });
  } else if (upload.kind === 'audio') {
    segments.push({ type: 'audio', media, audioKind: 'voice', ...(upload.durationMs ? { durationMs: upload.durationMs } : {}) });
  } else {
    segments.push({ type: 'file', media, filename: upload.filename });
  }
  return segments;
}

// 引用始终以 mode=quote 发起，由服务端按目标渠道能力决定原生引用还是 custom 引用段。
function selectQuote(message, senderName) {
  if (!message?.messageId) return;
  state.replyTo = { messageId: message.messageId, senderName };
  const bar = $('quote-preview');
  const body = $('quote-preview-body');
  if (bar) bar.hidden = false;
  if (body) body.textContent = `${senderName}：${messagePreview(message)}`;
}

function clearQuote() {
  state.replyTo = null;
  const bar = $('quote-preview');
  if (bar) bar.hidden = true;
  const body = $('quote-preview-body');
  if (body) body.textContent = '';
}

async function sendReply(text) {
  if (!text && !state.pendingUpload) return;
  if (state.uploading) {
    notify('附件还在上传，请稍候', true);
    return;
  }

  const replyTo = state.replyTo ? { messageId: state.replyTo.messageId, mode: 'quote' } : null;
  const cleanedText = stripMentionMarkers(text);
  const hasMention = /​@[^​\n]+​/.test(text);
  const useSegments = Boolean(state.pendingUpload || hasMention);
  if (!useSegments && cleanedText === '') {
    notify('请输入内容', true);
    return;
  }
  const body = useSegments
    ? {
      conversationId: state.currentId,
      segments: buildOutgoingSegments(text),
      ...(replyTo ? { replyTo } : {}),
    }
    : {
      conversationId: state.currentId,
      text: cleanedText,
      ...(replyTo ? { replyTo } : {}),
    };

  const response = await postMessage(body);
  if (response.status === 202) {
    $('reply-text').value = '';
    state.pendingMentions.clear();
    closeMentionMenu();
    clearAttachment();
    clearQuote();
    notify('已入队，等待渠道发送。');
    await openConversation(state.currentId);
    await loadInbox();
    return;
  }
  notify(response.json?.message ?? '发送失败', true);
}

async function boot() {
  $('tab-login').addEventListener('click', () => switchTab('login'));
  $('tab-register').addEventListener('click', () => switchTab('register'));
  $('captcha-refresh').addEventListener('click', loadCaptcha);
  $('compose-channel').addEventListener('change', fillAccounts);
  setupChannelDrag();

  // 回到页面/切回标签时立即重测状态，不用等 15 秒定时器。
  const refreshPresence = () => {
    if (!state.me) return;
    loadAccounts({ refresh: true }).catch(() => {});
    loadChannels().catch(() => {});
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshPresence();
  });
  window.addEventListener('focus', refreshPresence);

  $('conversation-search').addEventListener('input', (event) => {
    state.query = event.target.value;
    renderConversations();
  });

  // 空态里写了「/ 搜索」，这里让它真的生效。
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = event.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if ($('app-panel').hidden || $('compose-dialog')?.open) return;
    event.preventDefault();
    $('conversation-search').focus();
  });

  $('open-compose').addEventListener('click', openCompose);
  $('close-compose').addEventListener('click', closeCompose);
  $('cancel-compose').addEventListener('click', closeCompose);

  $('open-accounts').addEventListener('click', () => openAccounts());
  $('open-inbox').addEventListener('click', () => {
    if (!state.channelFilter) return;
    state.channelFilter = null;
    renderRailChannels();
    renderConversations();
  });
  $('close-accounts').addEventListener('click', closeAccounts);
  $('chat-status').addEventListener('click', () => {
    openAccounts(state.currentConnection?.providerId ?? null);
  });
  $('accounts-dialog').addEventListener('close', () => {
    const flow = state.accountFlow;
    if (flow) {
      api(`/api/accounts/${encodeURIComponent(flow.channel)}/login/${encodeURIComponent(flow.flowId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    state.accountFlow = null;
    stopAccountTimers();
    // 关闭弹层时再兜底刷新一次，覆盖流程成功但用户直接关闭的情况。
    refreshChannelsAndInbox().catch(() => {});
  });
  $('accounts-body').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const { action, channel, account } = button.dataset;
    if (action === 'add') beginLogin(channel, null);
    else if (action === 'relogin') beginLogin(channel, account);
    else if (action === 'check') checkAccount(channel, account, button);
    else if (action === 'launch') launchAccount(channel, account, button);
    else if (action === 'logout') logoutAccount(channel, account);
  });

  $('back-to-list').addEventListener('click', () => {
    $('app-panel').classList.remove('chat-open');
  });

  // 点击引用块定位到被引用的那条消息并短暂高亮。
  $('messages').addEventListener('click', (event) => {
    const target = event.target.closest('.quote')?.dataset.target;
    if (!target) return;
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(target) : target;
    const row = $('messages').querySelector(`[data-message-id="${escaped}"],[data-native-id="${escaped}"]`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1300);
  });

  $('reply-text').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submitReply();
    }
  });
  $('reply-form').addEventListener('submit', submitReply);
  $('quote-cancel').addEventListener('click', clearQuote);

  $('mention-btn').addEventListener('click', openMentionMenu);
  $('mention-close').addEventListener('click', closeMentionMenu);
  $('mention-search').addEventListener('input', renderMentionMenu);
  $('mention-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  document.addEventListener('click', (event) => {
    if (!state.mentionOpen) return;
    if (!event.target.closest('.composer')) closeMentionMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.mentionOpen) closeMentionMenu();
  });

  $('attach-file').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (event) => {
    const [file] = event.target.files ?? [];
    event.target.value = '';
    if (file) await uploadAttachment(file);
  });

  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    setInlineMessage('auth-message', '');
    const response = await api('/api/auth/login', {
      method: 'POST',
      body: {
        email: $('login-email').value.trim(),
        password: $('login-password').value,
        captchaId: state.captchaId,
        captchaAnswer: $('captcha-answer').value.trim(),
      },
    });
    if (response.status === 200 && response.json?.user) {
      await enterApp(response.json.user);
      return;
    }
    setInlineMessage('auth-message', response.json?.message ?? '登录失败', true);
    $('captcha-answer').value = '';
    await loadCaptcha();
  });

  $('register-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const email = $('register-email').value.trim();
    const response = await api('/api/auth/register', {
      method: 'POST',
      body: {
        email,
        password: $('register-password').value,
        displayName: $('register-name').value.trim() || null,
      },
    });
    if (response.status === 202) {
      applyInstanceState(true);
      $('login-email').value = email;
      $('register-password').value = '';
      setInlineMessage('auth-message', '注册成功，请输入密码和图形验证码登录。');
      $('login-password').focus();
      await loadCaptcha();
    } else {
      if (response.status === 409 && response.json?.code === 'INSTANCE_ALREADY_CLAIMED') {
        applyInstanceState(true);
      }
      setInlineMessage('auth-message', response.json?.message ?? '注册失败', true);
    }
  });

  $('logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    leaveApp();
  });

  $('rename-conversation').addEventListener('click', renameCurrentConversation);

  $('refresh').addEventListener('click', async () => {
    await loadInbox();
    if (state.currentId) await openConversation(state.currentId);
  });

  $('compose-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const channel = $('compose-channel').value;
    const accountId = $('compose-account').value;
    const kind = $('compose-kind').value;
    const peerId = $('compose-peer').value.trim();
    const text = $('compose-text').value.trim();
    if (!channel || !accountId || !peerId || !text) {
      notify('请填写完整。', true);
      return;
    }
    const response = await postMessage({ channel, accountId, kind, peerId, text });
    if (response.status === 202) {
      $('compose-text').value = '';
      closeCompose();
      notify('已入队，等待渠道发送。');
      await loadInbox();
      if (response.json?.conversationId) await openConversation(response.json.conversationId);
    } else {
      notify(response.json?.message ?? '发送失败', true);
    }
  });

  $('reset-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const response = await api('/api/auth/reset-password', {
      method: 'POST',
      body: { token: state.resetToken, password: $('reset-password').value },
    });
    if (response.status === 200) {
      $('reset-form').hidden = true;
      setInlineMessage('token-message', '密码已重置，请返回首页登录。');
    } else {
      setInlineMessage('token-message', response.json?.message ?? '重置失败', true);
    }
  });

  if (location.pathname === '/reset-password') {
    showPasswordReset();
    return;
  }

  const [me, instance] = await Promise.all([
    api('/api/auth/me'),
    api('/api/auth/instance'),
  ]);
  if (me.status === 200 && me.json?.user) {
    await enterApp(me.json.user);
    return;
  }

  showPanel('auth-panel');
  const claimed = instance.status === 200 ? Boolean(instance.json?.claimed) : true;
  applyInstanceState(claimed);
  await loadCaptcha();
}

boot();
