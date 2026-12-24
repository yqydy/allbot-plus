// 日志契约测试入口：memory + SQLite + 真实 PostgreSQL（ALLBOT_TEST_PG_URL）。
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createMessageLog } from '../index.js';
import { createPgClient } from '../src/pg-wire.js';
import { registerLogContractTests } from './contract-suite.mjs';

registerLogContractTests({
  backend: 'memory',
  createLog: async (options = {}) => {
    const log = createMessageLog({ ...options, backend: 'memory' });
    return { log, cleanup: async () => { await log.close(); } };
  },
});

registerLogContractTests({
  backend: 'sqlite',
  createLog: async (options = {}) => {
    const log = createMessageLog({ ...options, backend: 'sqlite', path: ':memory:' });
    return { log, cleanup: async () => { await log.close(); } };
  },
});

const pgUrl = process.env.ALLBOT_TEST_PG_URL;

if (!pgUrl) {
  test('[postgres] 契约测试跳过：ALLBOT_TEST_PG_URL 未设置', {
    skip: 'ALLBOT_TEST_PG_URL 未设置；最终验收必须连接真实 PostgreSQL 运行',
  }, () => {});
} else {
  registerLogContractTests({
    backend: 'postgres',
    createLog: async (options = {}) => {
      const schema = `ml_contract_${randomBytes(6).toString('hex')}`;
      const admin = createPgClient(pgUrl);
      await admin.connect();
      try {
        await admin.query(`CREATE SCHEMA ${`"${schema}"`}`);
      } catch (error) {
        await admin.close();
        throw error;
      }
      let log;
      try {
        log = createMessageLog({
          ...options,
          backend: 'postgres',
          postgres: { url: pgUrl },
          schema,
        });
      } catch (error) {
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.close();
        throw error;
      }
      const cleanup = async () => {
        try {
          await log.close();
        } finally {
          try {
            await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
          } finally {
            await admin.close();
          }
        }
      };
      return { log, cleanup };
    },
  });
}
