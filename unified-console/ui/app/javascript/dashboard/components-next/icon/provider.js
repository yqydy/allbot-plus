import {
  INBOX_TYPES,
  TWILIO_CHANNEL_MEDIUM,
  isVoiceCallEnabled,
  getInboxVoiceIcon,
} from 'dashboard/helper/inbox';
import { computed } from 'vue';

const channelTypeIconMap = {
  'Channel::Api': 'i-woot-api',
  'Channel::Email': 'i-woot-mail',
  'Channel::FacebookPage': 'i-woot-messenger',
  'Channel::Line': 'i-woot-line',
  'Channel::Sms': 'i-woot-sms',
  'Channel::Telegram': 'i-woot-telegram',
  'Channel::TwilioSms': 'i-woot-sms',
  'Channel::TwitterProfile': 'i-woot-x',
  'Channel::WebWidget': 'i-woot-website',
  'Channel::Whatsapp': 'i-woot-whatsapp',
  'Channel::Instagram': 'i-woot-instagram',
  'Channel::Tiktok': 'i-woot-tiktok',
};

const providerIconMap = {
  microsoft: 'i-woot-outlook',
  google: 'i-woot-gmail',
};

// Full-color brand icons. Most come from the `logos` Iconify set; Instagram,
// Outlook and Line use custom `woot` glyphs since the `logos` versions are
// monochrome or missing. Channels not listed here have no brand variant and
// callers should fall back to the monochrome glyph via useChannelIcon.
const channelTypeBrandIconMap = {
  'Channel::FacebookPage': 'i-logos-messenger',
  'Channel::Line': 'i-woot-line-color',
  'Channel::Telegram': 'i-logos-telegram',
  'Channel::Whatsapp': 'i-logos-whatsapp-icon',
  'Channel::Instagram': 'i-woot-instagram-color',
  'Channel::Tiktok': 'i-logos-tiktok-icon',
};

const providerBrandIconMap = {
  microsoft: 'i-woot-outlook-color',
  google: 'i-logos-google-gmail',
};

// 统一控制台渠道图标：适配层把每个渠道账号都映射成 Channel::Api，只按
// channel_type 会全部落到 API 的 `{}` 图标。这里按 inbox 附带的
// additional_attributes.channelId（AllBot 渠道 id）与 platform 识别渠道，
// 优先使用对应的渠道/平台图标；标准 Chatwoot inbox 没有这些字段，行为不变。
const consoleChannelIconMap = {
  qqbot: 'i-ri-qq-fill',
  onebot: 'i-ri-qq-fill',
  wecom_kf: 'i-ri-customer-service-2-fill',
  wecom: 'i-ri-wechat-2-fill',
  wecom_aibot: 'i-ri-wechat-2-fill',
  feishu: 'i-ri-send-plane-fill',
  dingtalk: 'i-ri-dingding-fill',
  xianyu: 'i-lucide-fish',
  taobao: 'i-ri-taobao-fill',
  xhs: 'i-lucide-book-heart',
  douyin: 'i-ri-tiktok-fill',
  jd: 'i-lucide-shopping-bag',
  http: 'i-lucide-globe',
  openim: 'i-lucide-message-circle',
  bilibili: 'i-ri-bilibili-fill',
  weibo: 'i-ri-weibo-fill',
  weibo_web: 'i-ri-weibo-fill',
  wechat_ipad: 'i-ri-wechat-fill',
  wechat_selkies: 'i-ri-wechat-fill',
  kook: 'i-lucide-headset',
};

const consolePlatformIconMap = {
  QQ: 'i-ri-qq-fill',
  qq: 'i-ri-qq-fill',
  企业微信: 'i-ri-wechat-2-fill',
  飞书: 'i-ri-send-plane-fill',
  钉钉: 'i-ri-dingding-fill',
  闲鱼: 'i-lucide-fish',
  淘宝: 'i-ri-taobao-fill',
  小红书: 'i-lucide-book-heart',
  抖音: 'i-ri-tiktok-fill',
  京东: 'i-lucide-shopping-bag',
  HTTP: 'i-lucide-globe',
  http: 'i-lucide-globe',
  OpenIM: 'i-lucide-message-circle',
  openim: 'i-lucide-message-circle',
  'B站': 'i-ri-bilibili-fill',
  微博: 'i-ri-weibo-fill',
  微信: 'i-ri-wechat-fill',
  KOOK: 'i-lucide-headset',
  kook: 'i-lucide-headset',
};

const resolveInbox = inbox => inbox?.value ?? inbox;

function consoleIconOf(inboxDetails) {
  const attrs = inboxDetails?.additional_attributes;
  if (!attrs || typeof attrs !== 'object') return null;
  const channelId = typeof attrs.channelId === 'string' ? attrs.channelId : '';
  if (channelId && consoleChannelIconMap[channelId]) {
    return consoleChannelIconMap[channelId];
  }
  const platform = typeof attrs.platform === 'string' ? attrs.platform : '';
  if (platform && consolePlatformIconMap[platform]) {
    return consolePlatformIconMap[platform];
  }
  return null;
}

export function useChannelIcon(inbox) {
  const channelIcon = computed(() => {
    const inboxDetails = resolveInbox(inbox);
    const type = inboxDetails.channel_type;
    let icon = consoleIconOf(inboxDetails) ?? channelTypeIconMap[type];

    if (type === INBOX_TYPES.EMAIL && inboxDetails.provider) {
      if (Object.keys(providerIconMap).includes(inboxDetails.provider)) {
        icon = providerIconMap[inboxDetails.provider];
      }
    }

    // Special case for Twilio whatsapp
    if (
      type === INBOX_TYPES.TWILIO &&
      inboxDetails.medium === TWILIO_CHANNEL_MEDIUM.WHATSAPP
    ) {
      icon = 'i-woot-whatsapp';
    }

    // Voice-enabled inboxes use the combined channel + voice-wave badge glyph.
    if (isVoiceCallEnabled(inboxDetails)) {
      icon = getInboxVoiceIcon(type, inboxDetails.medium);
    }

    return icon ?? 'i-ri-global-fill';
  });

  return channelIcon;
}

export function useChannelBrandIcon(inbox) {
  return computed(() => {
    const inboxDetails = resolveInbox(inbox);
    const type = inboxDetails.channel_type;
    let icon = consoleIconOf(inboxDetails) ?? channelTypeBrandIconMap[type];

    if (type === INBOX_TYPES.EMAIL && inboxDetails.provider) {
      if (Object.keys(providerBrandIconMap).includes(inboxDetails.provider)) {
        icon = providerBrandIconMap[inboxDetails.provider];
      }
    }

    if (
      type === INBOX_TYPES.TWILIO &&
      inboxDetails.medium === TWILIO_CHANNEL_MEDIUM.WHATSAPP
    ) {
      icon = channelTypeBrandIconMap['Channel::Whatsapp'];
    }

    return icon ?? null;
  });
}
