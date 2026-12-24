import fs from 'node:fs';
import path from 'node:path';

const now = Math.floor(Date.now() / 1000);

const account = {
  id: 1,
  name: '示例客服',
  locale: 'zh_CN',
  status: 'active',
  features: {
    agent_bots: true,
    agent_management: true,
    assignment_v2: true,
    advanced_assignment: true,
    auto_resolve_conversations: true,
    auto_translate: true,
    automations: true,
    campaigns: true,
    campaign_analytics: true,
    whatsapp_embedded_signup_inbox_creation: true,
    whatsapp_manual_transfer: true,
    canned_responses: true,
    crm: true,
    custom_attributes: true,
    data_import: true,
    delayed_automations: true,
    api_and_webhooks: true,
    inbox_management: true,
    integrations: true,
    labels: true,
    last_message_sort: true,
    macros: true,
    help_center: true,
    reports: true,
    conversation_monitors: true,
    team_management: true,
    voice_recorder: true,
    audit_logs: true,
    audit_log_ip_address: true,
    inbox_view: true,
    sla: true,
    channel_email: true,
    channel_facebook: true,
    channel_website: true,
    custom_reply_domain: true,
    custom_reply_email: true,
    disable_branding: true,
    email_continuity_on_api_channel: true,
    inbound_emails: true,
    ip_lookup: true,
    linear_integration: true,
    shopify_integration: true,
    shopify_custom_apps: true,
    stripe_integration: true,
    captain_integration: true,
    custom_roles: true,
    chatwoot_v4: true,
    channel_instagram: true,
    channel_tiktok: true,
    channel_voice: true,
    mobile_voice_push: true,
    contact_chatwoot_support_team: true,
    custom_tools: true,
    captain_tasks: true,
    captain_classifier: true,
    captain_document_auto_sync: true,
    captain_mcp_servers: true,
    saml: true,
    companies: true,
    company_enrichment: true,
    advanced_search: true,
    conversation_required_attributes: true,
    conversation_unread_counts: true,
    unread_count_for_filters: true,
  },
  limits: {},
  latest_chatwoot_version: '',
  created_at: now - 86400 * 90,
};

const owner = {
  id: 1,
  account_id: 1,
  name: '客服小王',
  available_name: '客服小王',
  email: 'owner@example.com',
  role: 'administrator',
  availability_status: 'online',
  auto_offline: false,
  confirmed: true,
  provider: null,
  thumbnail: null,
  avatar_url: null,
  custom_attributes: {},
  type: 'user',
};

const user = {
  id: 1,
  account_id: 1,
  accounts: [
    {
      id: 1,
      name: '示例客服',
      role: 'administrator',
      status: 'active',
      permissions: [
        'administrator',
        'agent',
        'conversation_manage',
        'conversation_unassigned_manage',
        'conversation_participating_manage',
        'contact_manage',
        'report_manage',
        'knowledge_base_manage',
        'custom_role',
        'portal_manage',
        'inbox_manage',
        'label_manage',
        'team_manage',
        'canned_response_manage',
        'automation_manage',
        'webhook_manage',
        'integration_manage',
      ],
      availability: 'online',
      auto_offline: false,
      accepts_conversations: true,
      accepts_calls: false,
      locale: 'zh_CN',
      onboarding_step: 'completed',
    },
  ],
  email: 'owner@example.com',
  name: '客服小王',
  available_name: '客服小王',
  pubsub_token: 'preview',
  ui_settings: { locale: 'zh_CN' },
  message_signature: '',
  confirmed: true,
  type: 'User',
};

const contacts = [
  {
    id: 11,
    name: '张伟',
    email: 'alice@example.com',
    phone_number: '+1 555 0100',
    thumbnail: null,
    identifier: null,
    blocked: false,
    additional_attributes: { city: 'New York' },
    custom_attributes: {},
    contact_type: 'visitor',
    type: 'contact',
  },
  {
    id: 12,
    name: '李娜',
    email: 'bob@example.com',
    phone_number: '+1 555 0101',
    thumbnail: null,
    identifier: null,
    blocked: false,
    additional_attributes: { city: 'Berlin' },
    custom_attributes: {},
    contact_type: 'visitor',
    type: 'contact',
  },
  {
    id: 13,
    name: '王芳',
    email: 'carol@example.com',
    phone_number: '+1 555 0102',
    thumbnail: null,
    identifier: null,
    blocked: false,
    additional_attributes: { city: 'Singapore' },
    custom_attributes: {},
    contact_type: 'visitor',
    type: 'contact',
  },
];

const inboxes = [
  {
    id: 1,
    name: '网站',
    channel_type: 'Channel::WebWidget',
    channel_id: 1,
    avatar_url: null,
    greeting_enabled: false,
    working_hours_enabled: false,
    csat_survey_enabled: false,
    enable_auto_assignment: true,
    timezone: 'UTC',
  },
  {
    id: 2,
    name: '客服邮箱',
    channel_type: 'Channel::Email',
    channel_id: 2,
    avatar_url: null,
    greeting_enabled: false,
    working_hours_enabled: false,
    csat_survey_enabled: false,
    enable_auto_assignment: true,
    timezone: 'UTC',
  },
  {
    id: 3,
    name: 'WhatsApp',
    channel_type: 'Channel::Whatsapp',
    channel_id: 3,
    avatar_url: null,
    greeting_enabled: false,
    working_hours_enabled: false,
    csat_survey_enabled: false,
    enable_auto_assignment: true,
    timezone: 'UTC',
  },
];

const labels = [
  { id: 1, title: 'VIP', color: '#e11d48', description: '重要客户', show_on_sidebar: true },
  { id: 2, title: '账单', color: '#2563eb', description: '账单相关问题', show_on_sidebar: true },
  { id: 3, title: '故障', color: '#d97706', description: '故障反馈', show_on_sidebar: false },
];

const teams = [{ id: 1, name: '客服组', description: '一线客服团队', allow_auto_assign: true }];

const cannedResponses = [
  { id: 1, short_code: 'greeting', content: '您好，感谢联系，请问有什么可以帮您？' },
  { id: 2, short_code: 'refund', content: '可以帮您处理，方便提供一下订单号吗？' },
];

function message(id, conversationId, type, sender, content, minutesAgo, extra = {}) {
  return {
    id,
    content,
    account_id: 1,
    inbox_id: 1,
    conversation_id: conversationId,
    message_type: type,
    content_type: 'text',
    status: type === 1 ? 'delivered' : 'sent',
    private: false,
    source_id: null,
    created_at: now - minutesAgo * 60,
    sender,
    attachments: [],
    content_attributes: {},
    ...extra,
  };
}

const aliceMessages = [
  message(101, 1, 0, contacts[0], '你好，我的订单还没到。', 42),
  message(102, 1, 1, owner, '抱歉，方便提供一下订单号吗？', 40),
  message(103, 1, 0, contacts[0], '好的，订单号是 #48213。', 36),
  message(104, 1, 1, owner, '谢谢，我正在联系快递核实。', 30),
];

const bobMessages = [
  message(201, 2, 0, contacts[1], '我的订阅被扣了两次费。', 120),
  message(202, 2, 1, owner, '我帮你查一下账单记录。', 110),
];

const carolMessages = [
  message(301, 3, 0, contacts[2], '我可以修改收货地址吗？', 300),
  message(302, 3, 2, null, '会话已标记为已解决', 240),
];

const daveMessages = [
  message(401, 4, 0, contacts[0], '你们支持开年度发票吗？', 600),
];

const eveMessages = [
  message(501, 5, 0, contacts[1], '仪表盘导出还是失败。', 20),
  message(502, 5, 1, owner, '我已复现，修复马上上线。', 15),
];

const conversations = [
  {
    id: 1,
    account_id: 1,
    inbox_id: 1,
    uuid: 'conv-1',
    status: 'open',
    unread_count: 2,
    labels: ['VIP'],
    priority: 'urgent',
    muted: false,
    snoozed_until: null,
    can_reply: true,
    created_at: now - 3600,
    updated_at: now - 1800,
    timestamp: now - 1800,
    last_activity_at: now - 1800,
    last_message_at: now - 1800,
    first_reply_created_at: now - 2400,
    waiting_since: now - 3500,
    agent_last_seen_at: now - 900,
    contact_last_seen_at: now - 1700,
    assignee_last_seen_at: now - 900,
    additional_attributes: {},
    custom_attributes: {},
    meta: {
      sender: contacts[0],
      channel: 'Channel::WebWidget',
      assignee: owner,
      assignee_type: 'User',
    },
    messages: [aliceMessages[3]],
    last_non_activity_message: aliceMessages[3],
  },
  {
    id: 2,
    account_id: 1,
    inbox_id: 2,
    uuid: 'conv-2',
    status: 'pending',
    unread_count: 0,
    labels: ['账单'],
    priority: null,
    muted: false,
    snoozed_until: null,
    can_reply: true,
    created_at: now - 7200,
    updated_at: now - 6600,
    timestamp: now - 6600,
    last_activity_at: now - 6600,
    last_message_at: now - 6600,
    first_reply_created_at: now - 7000,
    waiting_since: now - 7100,
    agent_last_seen_at: now - 900,
    contact_last_seen_at: now - 6500,
    assignee_last_seen_at: now - 900,
    additional_attributes: {},
    custom_attributes: {},
    meta: {
      sender: contacts[1],
      channel: 'Channel::Email',
      assignee: owner,
      assignee_type: 'User',
    },
    messages: [bobMessages[1]],
    last_non_activity_message: bobMessages[1],
  },
  {
    id: 3,
    account_id: 1,
    inbox_id: 3,
    uuid: 'conv-3',
    status: 'resolved',
    unread_count: 0,
    labels: ['VIP', '故障'],
    priority: null,
    muted: false,
    snoozed_until: null,
    can_reply: true,
    created_at: now - 14400,
    updated_at: now - 14000,
    timestamp: now - 14000,
    last_activity_at: now - 14000,
    last_message_at: now - 14400,
    first_reply_created_at: now - 14300,
    waiting_since: now - 14400,
    agent_last_seen_at: now - 900,
    contact_last_seen_at: now - 14000,
    assignee_last_seen_at: now - 900,
    additional_attributes: {},
    custom_attributes: {},
    meta: {
      sender: contacts[2],
      channel: 'Channel::Whatsapp',
      assignee: owner,
      assignee_type: 'User',
    },
    messages: [carolMessages[0]],
    last_non_activity_message: carolMessages[0],
  },
  {
    id: 4,
    account_id: 1,
    inbox_id: 1,
    uuid: 'conv-4',
    status: 'snoozed',
    unread_count: 0,
    labels: [],
    priority: 'low',
    muted: false,
    snoozed_until: now + 86400,
    can_reply: true,
    created_at: now - 86400,
    updated_at: now - 82800,
    timestamp: now - 82800,
    last_activity_at: now - 82800,
    last_message_at: now - 82800,
    first_reply_created_at: 0,
    waiting_since: now - 86400,
    agent_last_seen_at: now - 900,
    contact_last_seen_at: now - 82800,
    assignee_last_seen_at: now - 900,
    additional_attributes: {},
    custom_attributes: {},
    meta: {
      sender: contacts[0],
      channel: 'Channel::WebWidget',
      assignee: owner,
      assignee_type: 'User',
    },
    messages: [daveMessages[0]],
    last_non_activity_message: daveMessages[0],
  },
  {
    id: 5,
    account_id: 1,
    inbox_id: 2,
    uuid: 'conv-5',
    status: 'open',
    unread_count: 1,
    labels: ['故障'],
    priority: null,
    muted: false,
    snoozed_until: null,
    can_reply: true,
    created_at: now - 1200,
    updated_at: now - 900,
    timestamp: now - 900,
    last_activity_at: now - 900,
    last_message_at: now - 900,
    first_reply_created_at: now - 1000,
    waiting_since: now - 1100,
    agent_last_seen_at: now - 900,
    contact_last_seen_at: now - 900,
    assignee_last_seen_at: now - 900,
    additional_attributes: {},
    custom_attributes: {},
    meta: {
      sender: contacts[1],
      channel: 'Channel::Email',
      assignee: owner,
      assignee_type: 'User',
    },
    messages: [eveMessages[1]],
    last_non_activity_message: eveMessages[1],
  },
];

const messageLists = {
  1: aliceMessages,
  2: bobMessages,
  3: carolMessages,
  4: daveMessages,
  5: eveMessages,
};

const meta = {
  mine_count: 3,
  assigned_count: 3,
  unassigned_count: 2,
  all_count: 5,
};

const empty = { payload: [], data: { meta: {}, payload: [] }, meta: {} };

function conversationById(id) {
  return conversations.find(conversation => conversation.id === id) || conversations[0];
}

function respond(method, rawPath, searchParams) {
  const path = rawPath.replace(/\/+$/, '') || '/';
  const accountPrefix = '/api/v1/accounts/1';
  const page = Number(searchParams?.get('page') || 1);

  if (path === '/auth/validate_token') {
    return { payload: { data: user } };
  }

  if (path === '/api/v1/profile') {
    return user;
  }

  if (path === accountPrefix) {
    return account;
  }

  if (path.startsWith('/api/v2/')) {
    if (path.includes('/live_reports/conversation_metrics')) {
      return { open: 3, unattended: 1, unassigned: 2, pending: 1 };
    }
    if (path.includes('/live_reports/grouped_conversation_metrics')) {
      return [];
    }
    if (path.includes('/reports')) {
      return { data: [] };
    }
    return {};
  }

  if (path === `${accountPrefix}/campaigns`) {
    return [];
  }

  if (path.endsWith('/notifications/unread_count')) {
    return 0;
  }

  if (path.endsWith('/custom_filters')) {
    return [];
  }

  if (path.endsWith('/custom_attribute_definitions')) {
    return { payload: [] };
  }

  if (path.endsWith('/dashboard_apps')) {
    return [];
  }

  if (path.endsWith('/portals')) {
    return { payload: [] };
  }

  if (path === `${accountPrefix}/inboxes`) {
    return { payload: inboxes };
  }

  if (path === `${accountPrefix}/agents`) {
    return [owner];
  }

  if (path === `${accountPrefix}/labels`) {
    return { payload: labels };
  }

  if (path === `${accountPrefix}/teams`) {
    return teams;
  }

  if (path === `${accountPrefix}/canned_responses`) {
    return cannedResponses;
  }

  if (path === `${accountPrefix}/contacts`) {
    return { payload: contacts };
  }

  if (path === `${accountPrefix}/cache_keys`) {
    return { cache_keys: {} };
  }

  if (path === `${accountPrefix}/custom_views`) {
    return [];
  }

  if (path === `${accountPrefix}/conversation_unread_counts`) {
    return { payload: meta };
  }

  if (path === `${accountPrefix}/conversations`) {
    return page > 1
      ? { data: { meta, payload: [] } }
      : { data: { meta, payload: conversations } };
  }

  const conversationMatch = path.match(
    new RegExp(`^${accountPrefix}/conversations/(\\d+)(/.*)?$`)
  );

  if (conversationMatch) {
    const id = Number(conversationMatch[1]);
    const suffix = conversationMatch[2] || '';

    if (suffix === '/messages' && method === 'POST') {
      const conversation = conversationById(id);
      const created = message(
        9000 + conversation.id,
        id,
        1,
        owner,
        '谢谢更新。',
        0
      );
      conversation.messages = [created];
      conversation.last_non_activity_message = created;
      conversation.last_activity_at = now;
      conversation.timestamp = now;
      return created;
    }

    if (suffix === '/messages') {
      return {
        meta: {
          labels: conversationById(id).labels,
          additional_attributes: {},
          contact: conversationById(id).meta.sender,
          assignee: owner,
        },
        payload: messageLists[id] || [],
      };
    }

    if (suffix === '/assignments') {
      return owner;
    }

    if (suffix === '/labels') {
      return { payload: conversationById(id).labels };
    }

    if (suffix === '') {
      return conversationById(id);
    }

    return {};
  }

  return empty;
}

export function mockApiPlugin() {
  return {
    name: 'chatwoot-standalone-mock',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url, 'http://localhost');

        if (url.pathname.includes('/assets/images/no-chat')) {
          const file = path.resolve(
            './app/javascript/dashboard/assets/images',
            url.pathname.split('/').pop()
          );
          res.setHeader('content-type', 'image/svg+xml');
          res.end(fs.readFileSync(file));
          return;
        }

        if (
          !url.pathname.startsWith('/api/') &&
          !url.pathname.startsWith('/auth/') &&
          !url.pathname.startsWith('/enterprise/api/')
        ) {
          return next();
        }

        // eslint-disable-next-line no-console
        console.log(`[chatwoot-preview] ${req.method} ${url.pathname}${url.search}`);
        if (req.method !== 'GET') req.resume();

        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(respond(req.method, url.pathname, url.searchParams)));
      });
    },
  };
}
