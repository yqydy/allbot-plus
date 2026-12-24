// 邮件驱动：首版只做控制台输出，SMTP 后续实现同一 send 接口。
export function createConsoleMailer({ write = (line) => console.log(line) } = {}) {
  return {
    driver: 'console',
    async send({ to, subject, text, purpose = 'mail' }) {
      const lines = [
        '--- AllBot 邮件（开发模式，仅输出到控制台） ---',
        `to: ${to}`,
        `subject: ${subject}`,
        `purpose: ${purpose}`,
        '',
        String(text ?? ''),
        '--- 邮件结束 ---',
      ];
      write(`${lines.join('\n')}\n`);
      return { ok: true };
    },
  };
}
