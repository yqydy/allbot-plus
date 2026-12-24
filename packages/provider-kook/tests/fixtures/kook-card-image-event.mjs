// KOOK 卡片消息（type=10）脱敏事件样例。
// 结构依据官方文档：
// - 卡片消息：https://developer.kookapp.cn/doc/cardmessage
// - 消息事件：https://developer.kookapp.cn/doc/event/message
// 所有 ID / URL / 昵称均为占位符，不含真实用户数据。
const card = [
  {
    type: 'card',
    theme: 'primary',
    size: 'lg',
    modules: [
      {
        type: 'header',
        text: { type: 'plain-text', content: '示例卡片标题' },
      },
      {
        type: 'section',
        text: { type: 'kmarkdown', content: '(met)user-example-02(met) 请看这张图' },
        accessory: {
          type: 'image',
          src: 'https://img.kook.test/card-accessory.png',
          alt: '侧边图',
        },
      },
      {
        type: 'image-group',
        elements: [
          { type: 'image', src: 'https://img.kook.test/card-a.png', alt: '图片一' },
          { type: 'image', src: 'https://img.kook.test/card-b.png' },
        ],
      },
      {
        type: 'container',
        elements: [
          { type: 'image', src: 'https://img.kook.test/card-c.png' },
        ],
      },
      {
        type: 'context',
        elements: [
          { type: 'plain-text', content: '底部说明' },
          { type: 'image', src: 'https://img.kook.test/card-d.png' },
        ],
      },
    ],
  },
];

export const kookCardImageEvent = {
  s: 0,
  sn: 1,
  d: {
    channel_type: 'GROUP',
    type: 10,
    target_id: 'channel-example-01',
    author_id: 'user-example-01',
    content: JSON.stringify(card),
    msg_id: 'msg-card-image-0001',
    msg_timestamp: 1762900000000,
    nonce: '',
    extra: {
      type: 10,
      guild_id: 'guild-example-01',
      channel_name: '示例频道',
      mention: ['user-example-02'],
      mention_all: false,
      mention_roles: [],
      mention_here: false,
      author: {
        id: 'user-example-01',
        username: 'example_user',
        nickname: '示例用户',
        bot: false,
      },
      kmarkdown: {
        mention_part: [{ id: 'user-example-02', username: 'example_other' }],
        mention_role_part: [],
      },
      channel_type: 1,
    },
  },
};
