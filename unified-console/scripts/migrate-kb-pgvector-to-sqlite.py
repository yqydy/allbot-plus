#!/usr/bin/env python3
"""Migrate SkyBot knowledge-base vectors from pgvector to the SQLite backend.

Run with the skybot-kit virtual environment Python, for example:

    <kit>/.venv/Scripts/python.exe scripts/migrate-kb-pgvector-to-sqlite.py \
        --runtime-dir F:/work/wechat/project/rt --dry-run

Only knowledge bases that still exist in the SkyBot SQLite database are
migrated; vectors belonging to deleted/orphan knowledge bases are ignored.
The script is read-only by default (`--dry-run`); pass `--apply` to write the
SQLite database. Existing target collections are skipped unless `--replace`.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import sqlite3
import sys
import uuid
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - stdlib fallback for minimal envs
    yaml = None

DEFAULT_SQLITE_RELATIVE = 'data/sqlite/vectors.sqlite3'


def _resolve_runtime_dir(value: str | None) -> Path:
    if value:
        return Path(value).expanduser().resolve()
    env = os.environ.get('CONSOLE_RUNTIME_DIR', '').strip()
    if env:
        return Path(env).expanduser().resolve()
    return (Path(__file__).resolve().parent.parent / 'runtime').resolve()


def _read_config(path: Path) -> dict:
    if not path.exists():
        return {}
    text = path.read_text(encoding='utf-8')
    if yaml is not None:
        data = yaml.safe_load(text) or {}
        return data if isinstance(data, dict) else {}
    raise RuntimeError('PyYAML is unavailable; cannot read config.yaml')


def _load_kb_rows(skybot_db: Path) -> tuple[list[dict], dict[str, dict], bool]:
    con = sqlite3.connect(f'file:{skybot_db}?mode=ro', uri=True)
    con.row_factory = sqlite3.Row
    try:
        kb_rows = [
            dict(row)
            for row in con.execute(
                'SELECT uuid, workspace_uuid, name, collection_id, legacy_vector_collection, '
                'embedding_dimension, knowledge_engine_plugin_id, deleting FROM knowledge_bases'
            )
        ]
        files_by_kb: dict[str, dict[str, dict]] = {}
        for row in con.execute(
            'SELECT uuid, kb_id, engine_document_id, status, extension FROM knowledge_base_files'
        ):
            item = dict(row)
            files_by_kb.setdefault(item['kb_id'], {})[item['uuid']] = item
        instance_uuid = None
        try:
            row = con.execute("SELECT value FROM metadata WHERE key = 'instance_uuid'").fetchone()
            instance_uuid = row['value'] if row else None
        except sqlite3.Error:
            pass
        workspaces = {row['uuid']: dict(row) for row in con.execute('SELECT * FROM workspaces')}
        return kb_rows, {'files_by_kb': files_by_kb, 'workspaces': workspaces,
                         'instance_uuid': instance_uuid, 'kb_count': len(kb_rows)}
    finally:
        con.close()


def _physical_collection(kb: dict, workspace: dict | None, instance_uuid: str) -> str:
    workspace_uuid = str(kb.get('workspace_uuid') or '')
    kb_uuid = str(kb.get('uuid') or '')
    legacy = kb.get('legacy_vector_collection')
    single_local = len(workspace) >= 0 and bool(workspace and workspace.get('source') == 'local')
    if legacy and single_local and kb.get('collection_id'):
        return str(kb['collection_id'])
    value = uuid.uuid5(
        uuid.NAMESPACE_URL,
        f'skybot:knowledge-vector:{instance_uuid}:{workspace_uuid}:{kb_uuid}',
    )
    return f'lb_{value.hex}'


def _parse_vector_id(vector_id: str) -> dict:
    """Recover LangRAG metadata fields that pgvector did not persist."""
    base = vector_id
    if '_p' in vector_id and '_c' in vector_id.rsplit('_p', 1)[-1]:
        try:
            doc_id, rest = vector_id.rsplit('_p', 1)
            parent_part, child_part = rest.split('_c', 1)
            return {
                'document_id': doc_id,
                'index_type': 'parent_child',
                'parent_index': int(parent_part),
                'child_index': int(child_part),
            }
        except (ValueError, IndexError):
            pass
    if vector_id.endswith(tuple(f'_qa{i}' for i in range(10))) or '_qa' in vector_id:
        try:
            doc_id, rest = vector_id.rsplit('_', 1)
            chunk_part, qa_part = rest.split('_qa', 1)
            return {
                'document_id': doc_id,
                'index_type': 'qa',
                'chunk_index': int(chunk_part),
                'qa_index': int(qa_part),
            }
        except (ValueError, IndexError):
            pass
    if '_' in vector_id:
        doc_id, index_part = vector_id.rsplit('_', 1)
        try:
            index = int(index_part)
            return {'document_id': doc_id, 'index_type': 'chunk', 'chunk_index': index}
        except ValueError:
            pass
    return {'index_type': 'chunk'}


def _parse_vector_text(raw) -> list[float]:
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode('utf-8')
    if isinstance(raw, list):
        return [float(v) for v in raw]
    text = str(raw).strip()
    if text.startswith('[') and text.endswith(']'):
        return [float(v) for v in text[1:-1].split(',') if v.strip()]
    return [float(v) for v in json.loads(text)]


def _pg_connect_options(config: dict) -> dict:
    pg = ((config.get('vdb') or {}).get('pgvector') or {})
    if pg.get('connection_string'):
        dsn = str(pg['connection_string'])
        # Normalize SQLAlchemy-style URLs for psycopg.
        for prefix in ('postgresql+psycopg://', 'postgresql+asyncpg://'):
            if dsn.startswith(prefix):
                dsn = 'postgresql://' + dsn[len(prefix):]
        return {'dsn': dsn}
    return {
        'host': pg.get('host', '127.0.0.1'),
        'port': int(pg.get('port', 5432)),
        'user': pg.get('user', 'postgres'),
        'password': pg.get('password', 'postgres'),
        'dbname': pg.get('database', 'skybot'),
    }


def _read_pg_rows(config: dict, kb_rows: list[dict]) -> tuple[dict[str, list[dict]], dict]:
    import psycopg

    options = _pg_connect_options(config)
    dsn = options.get('dsn')
    conn = psycopg.connect(dsn) if dsn else psycopg.connect(**options)
    by_collection: dict[str, list[dict]] = {}
    orphan: dict = {'rows': 0, 'kbs': 0}
    try:
        with conn.cursor() as cur:
            cur.execute(
                'SELECT workspace_uuid, knowledge_base_uuid, vector_id, embedding::text, '
                'text, file_id, chunk_uuid, embedding_dimension FROM langbot_vectors'
            )
            all_rows = cur.fetchall()
        known = {(str(kb['workspace_uuid']), str(kb['uuid'])) for kb in kb_rows}
        seen_orphan_kbs: set[tuple[str, str]] = set()
        meta_by_kb: dict[tuple[str, str], dict] = {
            (str(kb['workspace_uuid']), str(kb['uuid'])): kb for kb in kb_rows
        }
        for (workspace_uuid, kb_uuid, vector_id, embedding_text, text, file_id,
             chunk_uuid, dimension) in all_rows:
            key = (str(workspace_uuid), str(kb_uuid))
            if key not in known:
                orphan['rows'] += 1
                seen_orphan_kbs.add(key)
                continue
            kb = meta_by_kb[key]
            collection = kb['_physical_collection']
            by_collection.setdefault(collection, []).append(
                {
                    'vector_id': vector_id,
                    'embedding': _parse_vector_text(embedding_text),
                    'text': text or '',
                    'file_id': file_id or '',
                    'chunk_uuid': chunk_uuid or '',
                    'dimension': int(dimension),
                    'kb_uuid': str(kb_uuid),
                    'workspace_uuid': str(workspace_uuid),
                }
            )
        orphan['kbs'] = len(seen_orphan_kbs)
    finally:
        conn.close()
    return by_collection, orphan


def _build_metadata(row: dict) -> dict:
    metadata = {'text': row['text'], 'file_id': row['file_id']}
    metadata.update(_parse_vector_id(row['vector_id']))
    if row.get('chunk_uuid'):
        metadata['uuid'] = row['chunk_uuid']
    return metadata


def _prepare_backup(skybot_db: Path, config_path: Path, backup_dir: Path) -> dict:
    backup_dir.mkdir(parents=True, exist_ok=True)
    stamp = __import__('datetime').datetime.now().strftime('%Y%m%d-%H%M%S')
    config_backup = backup_dir / f'skybot-config-{stamp}.yaml'
    if config_path.exists():
        shutil.copy2(config_path, config_backup)
    db_backup = backup_dir / f'skybot-db-{stamp}.sqlite'
    src = sqlite3.connect(f'file:{skybot_db}?mode=ro', uri=True)
    dst = sqlite3.connect(str(db_backup))
    try:
        src.backup(dst)
    except Exception:
        dst.close()
        dst = None
        raise
    finally:
        src.close()
        if dst is not None:
            dst.close()
    return {'config': str(config_backup), 'skybot_db': str(db_backup)}


def _export_source(by_collection: dict[str, list[dict]], export_path: Path) -> None:
    export_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {'collections': {}}
    for collection, rows in by_collection.items():
        payload['collections'][collection] = [
            {
                'vector_id': row['vector_id'],
                'embedding': base64.b64encode(
                    __import__('array').array('f', row['embedding']).tobytes()
                ).decode('ascii'),
                'dimension': row['dimension'],
                'metadata': _build_metadata(row),
            }
            for row in rows
        ]
    export_path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')


def _sqlite_count(path: Path, collection: str) -> int:
    if not path.exists():
        return 0
    con = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
    try:
        row = con.execute(
            'SELECT COUNT(*) FROM vectors WHERE collection = ?', (collection,)
        ).fetchone()
        return int(row[0]) if row else 0
    except sqlite3.Error:
        return 0
    finally:
        con.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime-dir', default=None)
    parser.add_argument('--config', default=None)
    parser.add_argument('--skybot-db', default=None)
    parser.add_argument('--sqlite-db', default=None)
    parser.add_argument('--apply', action='store_true', help='write the SQLite database (default: dry-run)')
    parser.add_argument('--dry-run', action='store_true', help='only read and report (default)')
    parser.add_argument('--replace', action='store_true', help='replace existing target collections')
    parser.add_argument('--backup-dir', default=None)
    parser.add_argument('--export-source', default=None)
    args = parser.parse_args()
    if args.dry_run:
        args.apply = False

    runtime_dir = _resolve_runtime_dir(args.runtime_dir)
    data_dir = runtime_dir / 'skybot' / 'data'
    config_path = Path(args.config) if args.config else data_dir / 'config.yaml'
    skybot_db = Path(args.skybot_db) if args.skybot_db else data_dir / 'skybot.db'
    config = _read_config(config_path)
    vdb_cfg = config.get('vdb') or {}
    sqlite_rel = str((vdb_cfg.get('sqlite') or {}).get('path') or DEFAULT_SQLITE_RELATIVE)
    sqlite_db = Path(args.sqlite_db) if args.sqlite_db else (runtime_dir / 'skybot' / sqlite_rel)
    if not sqlite_db.is_absolute():
        sqlite_db = (runtime_dir / 'skybot' / sqlite_db).resolve()

    if not skybot_db.exists():
        print(f'ERROR: skybot database not found: {skybot_db}', file=sys.stderr)
        return 2
    if not config_path.exists():
        print(f'ERROR: skybot config not found: {config_path}', file=sys.stderr)
        return 2

    kb_rows, info = _load_kb_rows(skybot_db)
    instance_uuid = info['instance_uuid'] or ''
    workspaces = info['workspaces']
    for kb in kb_rows:
        kb['_physical_collection'] = _physical_collection(
            kb, workspaces.get(kb['workspace_uuid']), instance_uuid
        )

    print(f'runtime: {runtime_dir}')
    print(f'skybot DB: {skybot_db}')
    print(f'config: {config_path}')
    print(f'sqlite target: {sqlite_db}')
    print(f'knowledge bases in DB: {len(kb_rows)}')
    for kb in kb_rows:
        print(f"  KB {kb['uuid']} -> collection {kb['_physical_collection']}")

    by_collection, orphan = _read_pg_rows(config, kb_rows)
    print(f"pgvector rows matched to live KBs: {sum(len(v) for v in by_collection.values())} "
          f"across {len(by_collection)} collections; orphan rows skipped: {orphan['rows']} "
          f"(from {orphan['kbs']} removed KBs)")

    for collection, rows in by_collection.items():
        dims = {row['dimension'] for row in rows}
        if len(dims) != 1:
            print(f'WARN: collection {collection} has mixed dimensions {sorted(dims)}')
        kb_row = next(k for k in kb_rows if k['_physical_collection'] == collection)
        if kb_row.get('embedding_dimension') and kb_row['embedding_dimension'] not in dims:
            print(f'WARN: KB dimension {kb_row["embedding_dimension"]} differs from vectors {sorted(dims)}')

    if args.export_source:
        _export_source(by_collection, Path(args.export_source))
        print(f'exported pgvector source snapshot: {args.export_source}')

    if not args.apply:
        print('DRY RUN: no files written. Re-run with --apply to write the SQLite database.')
        return 0

    if args.backup_dir:
        backups = _prepare_backup(skybot_db, config_path, Path(args.backup_dir))
        print(f"backups: {backups['config']} , {backups['skybot_db']}")

    kit_root = Path(__file__).resolve().parents[1] / 'skybot-kit'
    if str(kit_root) not in sys.path:
        sys.path.insert(0, str(kit_root))
    from skybot.pkg.vector.vdbs.sqlite_db import SQLiteVectorDatabase

    import asyncio

    async def migrate() -> dict:
        backend = SQLiteVectorDatabase(None, db_path=str(sqlite_db))
        summary = {'migrated': {}, 'skipped': {}, 'replaced': {}}
        try:
            for collection, rows in by_collection.items():
                existing = _sqlite_count(sqlite_db, collection)
                if existing > 0:
                    if not args.replace:
                        summary['skipped'][collection] = existing
                        print(f'SKIP collection {collection}: {existing} rows already present (use --replace)')
                        continue
                    await backend.delete_collection(collection)
                    summary['replaced'][collection] = existing
                    print(f'REPLACE collection {collection}: removed {existing} existing rows')
                ids = [row['vector_id'] for row in rows]
                embeddings = [row['embedding'] for row in rows]
                metadatas = [_build_metadata(row) for row in rows]
                await backend.add_embeddings(collection, ids, embeddings, metadatas, [row['text'] for row in rows])
                written = _sqlite_count(sqlite_db, collection)
                if written != len(rows):
                    raise RuntimeError(
                        f'verification failed for {collection}: wrote {written}, expected {len(rows)}'
                    )
                summary['migrated'][collection] = written
                print(f'MIGRATED collection {collection}: {written} vectors')
        finally:
            await backend.close()
        return summary

    summary = asyncio.run(migrate())
    print('RESULT: ' + json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
