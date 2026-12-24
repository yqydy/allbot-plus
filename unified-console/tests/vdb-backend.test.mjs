// Vector-backend selection and config rewriting for the local SQLite default.
// Local deployments use `vdb.use: sqlite` and must never start PostgreSQL;
// pgvector bootstrap is opt-in (CONSOLE_VDB_BACKEND=pgvector or vdb.use=pgvector).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  enforcePgvectorConfig,
  readVdbSettings,
  resolveVdbMode,
} from '../scripts/ensure-pgvector.mjs';

function configFile(dir, body) {
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, body, 'utf8');
  return file;
}

const SQLITE_CONFIG = `database:
    use: sqlite
vdb:
    use: sqlite
    sqlite:
        path: 'data/sqlite/vectors.sqlite3'
    pgvector:
        host: '127.0.0.1'
        port: '55433'
        database: 'skybot'
        user: 'postgres'
        password: 'postgres'
        use_business_database: false
`;

const PGVECTOR_CONFIG = `vdb:
    use: pgvector
    pgvector:
        host: 127.0.0.1
        port: 55433
        database: skybot
        user: postgres
        password: postgres
        use_business_database: false
`;

test('fresh runtime without config defaults to local SQLite and does not start PostgreSQL', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vdb-mode-'));
  try {
    const configPath = path.join(dir, 'missing.yaml');
    const settings = readVdbSettings(configPath);
    assert.equal(settings.exists, false);
    const mode = resolveVdbMode({ configPath });
    assert.equal(mode.backend, 'sqlite');
    assert.equal(mode.startEmbeddedPg, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local SQLite config selects SQLite and never starts embedded PostgreSQL', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vdb-mode-'));
  try {
    const configPath = configFile(dir, SQLITE_CONFIG);
    const settings = readVdbSettings(configPath);
    assert.equal(settings.use, 'sqlite');
    assert.equal(settings.useBusinessDatabase, false);
    const mode = resolveVdbMode({ configPath });
    assert.equal(mode.backend, 'sqlite');
    assert.equal(mode.startEmbeddedPg, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit pgvector config opts into embedded PostgreSQL; managed PostgreSQL does not', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vdb-mode-'));
  try {
    const localPg = configFile(dir, PGVECTOR_CONFIG);
    const localMode = resolveVdbMode({ configPath: localPg });
    assert.equal(localMode.backend, 'pgvector');
    assert.equal(localMode.managedPgvector, false);
    assert.equal(localMode.startEmbeddedPg, true);

    const managed = configFile(
      dir,
      PGVECTOR_CONFIG.replace('use_business_database: false', 'use_business_database: true'),
    );
    const managedMode = resolveVdbMode({ configPath: managed });
    assert.equal(managedMode.backend, 'pgvector');
    assert.equal(managedMode.managedPgvector, true);
    assert.equal(managedMode.startEmbeddedPg, false);

    const withDsn = configFile(
      dir,
      PGVECTOR_CONFIG + "        connection_string: 'postgresql://u:p@db.example/skybot'\n",
    );
    const dsnMode = resolveVdbMode({ configPath: withDsn });
    assert.equal(dsnMode.managedPgvector, true);
    assert.equal(dsnMode.startEmbeddedPg, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CONSOLE_VDB_BACKEND overrides the config file selection', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vdb-mode-'));
  try {
    const configPath = configFile(dir, SQLITE_CONFIG);
    const forced = resolveVdbMode({ requested: 'pgvector', configPath });
    assert.equal(forced.backend, 'pgvector');
    assert.equal(forced.startEmbeddedPg, true);

    const sqliteCfgFile = configFile(dir, PGVECTOR_CONFIG);
    const local = resolveVdbMode({ requested: 'sqlite', configPath: sqliteCfgFile });
    assert.equal(local.backend, 'sqlite');
    assert.equal(local.startEmbeddedPg, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enforcePgvectorConfig rewrites the local sqlite default when pgvector is requested', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vdb-rewrite-'));
  try {
    const configPath = configFile(dir, SQLITE_CONFIG);
    const backupDir = path.join(dir, 'backups');
    const result = enforcePgvectorConfig(configPath, { backupDir, port: 55433, log: () => {} });
    assert.equal(result.changed, true);
    assert.equal(result.from, 'sqlite');
    const text = readFileSync(configPath, 'utf8');
    assert.match(text, /^vdb:\n\s+use: pgvector$/m);
    assert.equal(readVdbSettings(configPath).use, 'pgvector');
    assert.equal(readdirSync(backupDir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enforcePgvectorConfig leaves an explicit non-default backend untouched', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vdb-rewrite-'));
  try {
    const configPath = configFile(
      dir,
      `vdb:\n    use: qdrant\n    qdrant:\n        host: localhost\n`,
    );
    const result = enforcePgvectorConfig(configPath, { backupDir: path.join(dir, 'b'), log: () => {} });
    assert.equal(result.changed, false);
    assert.match(result.reason, /保持不动/);
    assert.equal(readVdbSettings(configPath).use, 'qdrant');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
