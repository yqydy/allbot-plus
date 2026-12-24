// 本地假渠道，接收真实 HTTP 回发，可模拟平台处理后响应丢失。
import { once } from 'node:events';
import { createServer } from 'node:http';

export async function startAmsReplyStub() {
  const sent = [];
  let loseNextResponse = false;
  const server = createServer(async (request, response) => {
    const chunks = [];
    try {
      for await (const chunk of request) chunks.push(chunk);
      sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (loseNextResponse) {
        loseNextResponse = false;
        response.destroy();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ messageId: `reply-native-${sent.length}` }));
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}/reply`,
    sent,
    loseNextResponse() { loseNextResponse = true; },
    close() {
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
