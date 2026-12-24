// 测试用内存邮件驱动：收集 send 调用，不访问网络。
export function createFakeMailer() {
  const messages = [];
  return {
    driver: 'fake',
    messages,
    async send(message) {
      messages.push(message);
      return { ok: true };
    },
    last() {
      return messages.at(-1) ?? null;
    },
    byPurpose(purpose) {
      return messages.filter((message) => message.purpose === purpose);
    },
  };
}
