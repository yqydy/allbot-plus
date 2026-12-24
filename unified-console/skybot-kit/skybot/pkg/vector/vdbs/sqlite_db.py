"""SQLite vector database backend with sqlite-vec distances and SQLite FTS5.

This is the local/OSS default backend. Embeddings, metadata and chunk text are
stored in one SQLite database; vector search computes cosine distances through
sqlite-vec's ``vec_distance_cosine`` function and full-text / hybrid search
reuse the SQLite FTS5 companion index in :mod:`sqlite_fts`. Cloud deployments
that share a managed PostgreSQL stay on the pgvector backend.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sqlite3
import sys
import threading
import time
from array import array
from typing import TYPE_CHECKING, Any

import sqlite_vec

from skybot.pkg.vector.filter_utils import normalize_filter
from skybot.pkg.vector.vdb import SearchType, VectorDatabase
from skybot.pkg.vector.vdbs.sqlite_fts import SQLiteFTSIndex, build_fts_query

if TYPE_CHECKING:
    from skybot.pkg.core import app

# RRF smoothing constant (same value as the other hybrid-capable backends).
_RRF_K = 60
_FTS_BACKFILL_BATCH = 1000
_SQL_IN_BATCH = 500


def _encode_embedding(values: list[float]) -> bytes:
    """Serialize an embedding as little-endian float32 for sqlite-vec."""
    packed = array('f', (float(value) for value in values))
    if sys.byteorder != 'little':
        packed.byteswap()
    return packed.tobytes()


def _metadata_get(metadata: Any, key: str, default: Any = None) -> Any:
    if isinstance(metadata, dict):
        return metadata.get(key, default)
    return default


class SQLiteVectorDatabase(VectorDatabase):
    """Single-file SQLite vector store with scoped collections."""

    def __init__(
        self,
        ap: 'app.Application | None' = None,
        db_path: str = './data/sqlite/vectors.sqlite3',
        fts_path: str | None = None,
    ):
        self.ap = ap
        self._logger = getattr(ap, 'logger', None) or logging.getLogger(__name__)
        self._db_path = os.fspath(db_path)
        os.makedirs(os.path.dirname(os.path.abspath(self._db_path)), exist_ok=True)
        if fts_path is None:
            base, _extension = os.path.splitext(self._db_path)
            fts_path = f'{base}.fts.sqlite3'
        self._fts_path = os.fspath(fts_path)
        self._lock = threading.RLock()
        self._closed = False

        self._conn = sqlite3.connect(self._db_path, check_same_thread=False)
        try:
            self._conn.enable_load_extension(True)
            sqlite_vec.load(self._conn)
        finally:
            try:
                self._conn.enable_load_extension(False)
            except sqlite3.Error:
                pass
        self._conn.execute('PRAGMA journal_mode=WAL')
        self._conn.execute('PRAGMA synchronous=NORMAL')
        self._conn.execute('PRAGMA busy_timeout=5000')
        self._conn.execute('PRAGMA temp_store=MEMORY')
        with self._conn:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS vectors (
                    collection TEXT NOT NULL,
                    vector_id TEXT NOT NULL,
                    workspace_uuid TEXT NOT NULL DEFAULT '',
                    knowledge_base_uuid TEXT NOT NULL DEFAULT '',
                    embedding_dimension INTEGER NOT NULL,
                    embedding BLOB NOT NULL,
                    text TEXT NOT NULL DEFAULT '',
                    document_text TEXT NOT NULL DEFAULT '',
                    file_id TEXT NOT NULL DEFAULT '',
                    metadata_json TEXT NOT NULL DEFAULT '{}',
                    created_at REAL NOT NULL,
                    PRIMARY KEY (collection, vector_id)
                )
                """
            )
            self._conn.execute(
                'CREATE INDEX IF NOT EXISTS idx_vectors_collection ON vectors(collection)'
            )
            self._conn.execute(
                'CREATE INDEX IF NOT EXISTS idx_vectors_collection_file ON vectors(collection, file_id)'
            )
        self._fts = SQLiteFTSIndex(self._fts_path)
        self._fts_synced_collections: set[str] = set()
        self._logger.info(
            f"SQLite vector backend ready: db={self._db_path} fts={self._fts_path} "
            f"fts_available={self._fts.available}"
        )

    @classmethod
    def supported_search_types(cls) -> list[SearchType]:
        return [SearchType.VECTOR, SearchType.FULL_TEXT, SearchType.HYBRID]

    async def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._fts_synced_collections.clear()
            await asyncio.to_thread(self._fts.close)
            self._conn.close()

    async def get_or_create_collection(self, collection: str):
        if not isinstance(collection, str) or not collection.strip():
            raise ValueError('collection must be a non-empty string')
        return collection

    # ------------------------------------------------------------------ helpers
    def _require_open(self) -> None:
        if self._closed:
            raise RuntimeError('SQLite vector database is closed')

    def _ensure_fts_synced(self, collection: str) -> None:
        """Bring the FTS companion index in sync with the vectors table."""
        if not self._fts.available or collection in self._fts_synced_collections:
            return
        if self._fts.is_collection_synced(collection):
            self._fts_synced_collections.add(collection)
            return
        offset = 0
        while True:
            rows = self._conn.execute(
                'SELECT vector_id, document_text, metadata_json FROM vectors '
                'WHERE collection = ? ORDER BY rowid LIMIT ? OFFSET ?',
                (collection, _FTS_BACKFILL_BATCH, offset),
            ).fetchall()
            if not rows:
                break
            ids = [row[0] for row in rows]
            docs = [row[1] for row in rows]
            metas = [self._decode_metadata(row[2]) for row in rows]
            self._fts.upsert_documents(collection, ids, docs, metas)
            if len(rows) < _FTS_BACKFILL_BATCH:
                break
            offset += len(rows)
        self._fts.mark_collection_synced(collection)
        self._fts_synced_collections.add(collection)

    @staticmethod
    def _decode_metadata(raw: str | None) -> dict[str, Any]:
        if not raw:
            return {}
        try:
            value = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}

    @staticmethod
    def _matches_filter(metadata: dict[str, Any], triples: list[tuple[str, str, Any]]) -> bool:
        for field, op, expected in triples:
            actual = metadata.get(field)
            if op == '$eq':
                matches = actual == expected
            elif op == '$ne':
                matches = actual != expected
            elif op == '$in':
                matches = isinstance(expected, (list, tuple, set)) and actual in expected
            elif op == '$nin':
                matches = isinstance(expected, (list, tuple, set)) and actual not in expected
            elif op in ('$gt', '$gte', '$lt', '$lte'):
                if actual is None or expected is None:
                    matches = False
                else:
                    try:
                        if op == '$gt':
                            matches = actual > expected
                        elif op == '$gte':
                            matches = actual >= expected
                        elif op == '$lt':
                            matches = actual < expected
                        else:
                            matches = actual <= expected
                    except TypeError:
                        matches = False
            else:  # normalize_filter rejects unknown operators first
                raise ValueError(f'Unsupported filter operator: {op}')
            if not matches:
                return False
        return True

    def _rows_for_ids(
        self, collection: str, ids: list[str]
    ) -> dict[str, tuple[str, str, str]]:
        """Return {id: (metadata_json, document_text, text)} for one collection."""
        found: dict[str, tuple[str, str, str]] = {}
        for start in range(0, len(ids), _SQL_IN_BATCH):
            batch = ids[start : start + _SQL_IN_BATCH]
            if not batch:
                continue
            placeholders = ','.join('?' for _ in batch)
            rows = self._conn.execute(
                f'SELECT vector_id, metadata_json, document_text, text FROM vectors '
                f'WHERE collection = ? AND vector_id IN ({placeholders})',
                [collection, *batch],
            ).fetchall()
            for vector_id, metadata_json, document_text, text in rows:
                found[vector_id] = (metadata_json, document_text, text)
        return found

    @staticmethod
    def _empty_result() -> dict[str, Any]:
        return {
            'ids': [[]],
            'distances': [[]],
            'metadatas': [[]],
            'documents': [[]],
        }

    @staticmethod
    def _rrf_fuse(
        result_lists: list[list[str]], k: int, weights: list[float] | None = None
    ) -> list[tuple[str, float]]:
        if weights is None:
            weights = [1.0] * len(result_lists)
        scores: dict[str, float] = {}
        for list_index, ranked_ids in enumerate(result_lists):
            weight = weights[list_index]
            for rank, doc_id in enumerate(ranked_ids):
                scores[doc_id] = scores.get(doc_id, 0.0) + weight / (_RRF_K + rank + 1)
        return sorted(scores.items(), key=lambda item: item[1], reverse=True)[:k]

    # ------------------------------------------------------------------ upsert
    async def add_embeddings(
        self,
        collection: str,
        ids: list[str],
        embeddings_list: list[list[float]],
        metadatas: list[dict[str, Any]],
        documents: list[str] | None = None,
    ) -> None:
        await asyncio.to_thread(
            self._add_embeddings_sync, collection, ids, embeddings_list, metadatas, documents
        )

    def _add_embeddings_sync(
        self,
        collection: str,
        ids: list[str],
        embeddings_list: list[list[float]],
        metadatas: list[dict[str, Any]],
        documents: list[str] | None,
    ) -> None:
        with self._lock:
            self._require_open()
            if not isinstance(collection, str) or not collection.strip():
                raise ValueError('collection must be a non-empty string')
            if len(ids) != len(embeddings_list) or len(ids) != len(metadatas):
                raise ValueError('ids, embeddings and metadatas lengths must match')
            if documents is not None and len(documents) != len(ids):
                raise ValueError('documents length must match ids')
            if len(set(ids)) != len(ids):
                raise ValueError('ids must be unique within one upsert')
            if any(not isinstance(item, str) or not item.strip() for item in ids):
                raise ValueError('ids must be non-empty strings')
            if not ids:
                return
            dimension = len(embeddings_list[0])
            if any(len(embedding) != dimension for embedding in embeddings_list):
                raise ValueError('all embeddings in one upsert must share a dimension')

            now = time.time()
            rows = []
            fts_ids: list[str] = []
            fts_docs: list[str] = []
            fts_metas: list[dict[str, Any]] = []
            for index, vector_id in enumerate(ids):
                metadata = metadatas[index] if isinstance(metadatas[index], dict) else {}
                raw_document = documents[index] if documents is not None else None
                document_text = raw_document if isinstance(raw_document, str) else ''
                if not document_text:
                    document_text = str(metadata.get('text', '') or '')
                text = str(metadata.get('text', document_text) or '')
                rows.append(
                    (
                        collection,
                        vector_id,
                        str(metadata.get('_skybot_workspace_uuid', '') or ''),
                        str(metadata.get('_skybot_knowledge_base_uuid', '') or ''),
                        dimension,
                        _encode_embedding(embeddings_list[index]),
                        text,
                        document_text,
                        str(metadata.get('file_id', '') or ''),
                        json.dumps(metadata, ensure_ascii=False),
                        now,
                    )
                )
                fts_ids.append(vector_id)
                fts_docs.append(document_text)
                fts_metas.append(metadata)

            with self._conn:
                self._conn.executemany(
                    """
                    INSERT INTO vectors(
                        collection, vector_id, workspace_uuid, knowledge_base_uuid,
                        embedding_dimension, embedding, text, document_text, file_id,
                        metadata_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(collection, vector_id) DO UPDATE SET
                        workspace_uuid = excluded.workspace_uuid,
                        knowledge_base_uuid = excluded.knowledge_base_uuid,
                        embedding_dimension = excluded.embedding_dimension,
                        embedding = excluded.embedding,
                        text = excluded.text,
                        document_text = excluded.document_text,
                        file_id = excluded.file_id,
                        metadata_json = excluded.metadata_json,
                        created_at = excluded.created_at
                    """,
                    rows,
                )
            if self._fts.available:
                self._ensure_fts_synced(collection)
                self._fts.upsert_documents(collection, fts_ids, fts_docs, fts_metas)
                self._fts.mark_collection_synced(collection)
                self._fts_synced_collections.add(collection)

    # ------------------------------------------------------------------ search
    async def search(
        self,
        collection: str,
        query_embedding: list[float],
        k: int = 5,
        search_type: str = 'vector',
        query_text: str = '',
        filter: dict[str, Any] | None = None,
        vector_weight: float | None = None,
    ) -> dict[str, Any]:
        return await asyncio.to_thread(
            self._search_sync,
            collection,
            query_embedding,
            k,
            search_type,
            query_text,
            filter,
            vector_weight,
        )

    def _search_sync(
        self,
        collection: str,
        query_embedding: list[float],
        k: int,
        search_type: Any,
        query_text: str,
        filter: dict[str, Any] | None,
        vector_weight: float | None,
    ) -> dict[str, Any]:
        with self._lock:
            self._require_open()
            if not isinstance(collection, str) or not collection.strip():
                raise ValueError('collection must be a non-empty string')
            if k <= 0:
                raise ValueError('search k must be positive')
            triples = normalize_filter(filter)
            mode = getattr(search_type, 'value', search_type)
            if mode == SearchType.FULL_TEXT.value:
                return self._full_text_search_sync(
                    collection, k, query_text, triples, len(query_embedding or [])
                )
            if mode == SearchType.HYBRID.value:
                if not query_text:
                    return self._vector_search_sync(
                        collection, query_embedding, k, triples
                    )
                return self._hybrid_search_sync(
                    collection, query_embedding, k, query_text, triples, vector_weight
                )
            return self._vector_search_sync(collection, query_embedding, k, triples)

    def _stored_dimensions(self, collection: str) -> list[int]:
        rows = self._conn.execute(
            'SELECT DISTINCT embedding_dimension FROM vectors WHERE collection = ?',
            (collection,),
        ).fetchall()
        return [int(row[0]) for row in rows]

    def _vector_search_sync(
        self,
        collection: str,
        query_embedding: list[float],
        k: int,
        triples: list[tuple[str, str, Any]],
    ) -> dict[str, Any]:
        if not query_embedding:
            raise ValueError('vector search requires a non-empty query embedding')
        dimensions = self._stored_dimensions(collection)
        if not dimensions:
            return self._empty_result()
        if len(query_embedding) not in dimensions:
            raise ValueError(
                f'query embedding dimension {len(query_embedding)} does not match '
                f'stored dimensions {dimensions} for collection {collection!r}'
            )
        query_blob = _encode_embedding(query_embedding)
        if triples:
            rows = self._conn.execute(
                """
                SELECT vector_id, metadata_json, document_text,
                       vec_distance_cosine(embedding, ?) AS distance
                FROM vectors
                WHERE collection = ? AND embedding_dimension = ?
                ORDER BY distance ASC
                """,
                (query_blob, collection, len(query_embedding)),
            ).fetchall()
            rows = [
                row
                for row in rows
                if self._matches_filter(self._decode_metadata(row[1]), triples)
            ][:k]
        else:
            rows = self._conn.execute(
                """
                SELECT vector_id, metadata_json, document_text,
                       vec_distance_cosine(embedding, ?) AS distance
                FROM vectors
                WHERE collection = ? AND embedding_dimension = ?
                ORDER BY distance ASC
                LIMIT ?
                """,
                (query_blob, collection, len(query_embedding), k),
            ).fetchall()
        if not rows:
            return self._empty_result()
        return {
            'ids': [[row[0] for row in rows]],
            'distances': [[float(row[3]) for row in rows]],
            'metadatas': [[self._decode_metadata(row[1]) for row in rows]],
            'documents': [[row[2] for row in rows]],
        }

    def _full_text_search_sync(
        self,
        collection: str,
        k: int,
        query_text: str,
        triples: list[tuple[str, str, Any]],
        _query_dimension: int = 0,
    ) -> dict[str, Any]:
        if not query_text or not query_text.strip():
            return self._empty_result()
        if not self._fts.available:
            return self._full_text_fallback_sync(collection, k, query_text, triples)
        fts_query = build_fts_query(query_text)
        if not fts_query:
            return self._empty_result()
        self._ensure_fts_synced(collection)

        allowed_ids: list[str] | None = None
        if triples:
            allowed_ids = []
            for vector_id, metadata_json in self._conn.execute(
                'SELECT vector_id, metadata_json FROM vectors WHERE collection = ?',
                (collection,),
            ):
                if self._matches_filter(self._decode_metadata(metadata_json), triples):
                    allowed_ids.append(vector_id)
            if not allowed_ids:
                return self._empty_result()

        scored = self._fts.search(collection, fts_query, k, allowed_ids)
        if not scored:
            return self._empty_result()
        ordered_ids = [doc_id for doc_id, _score in scored]
        found = self._rows_for_ids(collection, ordered_ids)
        present = [(doc_id, score) for doc_id, score in scored if doc_id in found]
        if not present:
            return self._empty_result()
        max_score = present[0][1]
        min_score = present[-1][1]
        score_range = max_score - min_score
        distances = [
            1.0 - (score - min_score) / score_range if score_range > 0 else 0.0
            for _doc_id, score in present
        ]
        return {
            'ids': [[doc_id for doc_id, _score in present]],
            'distances': [distances],
            'metadatas': [[self._decode_metadata(found[doc_id][0]) for doc_id, _ in present]],
            'documents': [[found[doc_id][1] for doc_id, _ in present]],
        }

    def _full_text_fallback_sync(
        self,
        collection: str,
        k: int,
        query_text: str,
        triples: list[tuple[str, str, Any]],
    ) -> dict[str, Any]:
        rows = self._conn.execute(
            "SELECT vector_id, metadata_json, document_text FROM vectors "
            "WHERE collection = ? AND document_text LIKE ? ORDER BY rowid LIMIT ?",
            (collection, f'%{query_text}%', k * 4),
        ).fetchall()
        result = []
        for vector_id, metadata_json, document_text in rows:
            metadata = self._decode_metadata(metadata_json)
            if triples and not self._matches_filter(metadata, triples):
                continue
            result.append((vector_id, metadata, document_text))
            if len(result) >= k:
                break
        if not result:
            return self._empty_result()
        return {
            'ids': [[item[0] for item in result]],
            'distances': [[0.0] * len(result)],
            'metadatas': [[item[1] for item in result]],
            'documents': [[item[2] for item in result]],
        }

    def _hybrid_search_sync(
        self,
        collection: str,
        query_embedding: list[float],
        k: int,
        query_text: str,
        triples: list[tuple[str, str, Any]],
        vector_weight: float | None,
    ) -> dict[str, Any]:
        if not query_text:
            return self._vector_search_sync(collection, query_embedding, k, triples)
        count_row = self._conn.execute(
            'SELECT COUNT(*) FROM vectors WHERE collection = ?', (collection,)
        ).fetchone()
        count = int(count_row[0]) if count_row else 0
        if count == 0:
            return self._empty_result()
        vector_candidate_k = min(max(k * 3, 20), count)
        text_candidate_k = max(k * 3, 20)

        vector_ids: list[str] = []
        if query_embedding:
            vector_results = self._vector_search_sync(
                collection, query_embedding, vector_candidate_k, triples
            )
            vector_ids = vector_results['ids'][0]
        text_results = self._full_text_search_sync(
            collection, text_candidate_k, query_text, triples
        )
        text_ids = text_results['ids'][0]
        if not vector_ids and not text_ids:
            return self._empty_result()
        weights = None
        if vector_weight is not None:
            weight = min(max(float(vector_weight), 0.0), 1.0)
            weights = [weight, 1.0 - weight]
        self._logger.info(
            f"SQLite hybrid fusion collection={collection!r} "
            f'vector_weight={vector_weight} vector_hits={len(vector_ids)} '
            f'text_hits={len(text_ids)}'
        )
        fused = self._rrf_fuse([vector_ids, text_ids], k, weights=weights)
        if not fused:
            return self._empty_result()
        fused_ids = [doc_id for doc_id, _score in fused]
        found = self._rows_for_ids(collection, fused_ids)
        present = [(doc_id, score) for doc_id, score in fused if doc_id in found]
        if not present:
            return self._empty_result()
        max_score = present[0][1]
        min_score = present[-1][1]
        score_range = max_score - min_score
        distances = [
            1.0 - (score - min_score) / score_range if score_range > 0 else 0.0
            for _doc_id, score in present
        ]
        return {
            'ids': [[doc_id for doc_id, _score in present]],
            'distances': [distances],
            'metadatas': [[self._decode_metadata(found[doc_id][0]) for doc_id, _ in present]],
            'documents': [[found[doc_id][1] for doc_id, _ in present]],
        }

    # ------------------------------------------------------------------ deletes
    async def delete_by_file_id(self, collection: str, file_id: str) -> None:
        await asyncio.to_thread(self._delete_by_file_id_sync, collection, file_id)

    def _delete_by_file_id_sync(self, collection: str, file_id: str) -> None:
        with self._lock:
            self._require_open()
            with self._conn:
                self._conn.execute(
                    'DELETE FROM vectors WHERE collection = ? AND file_id = ?',
                    (collection, file_id),
                )
            if self._fts.available:
                self._ensure_fts_synced(collection)
                self._fts.delete_by_file_id(collection, file_id)

    async def delete_by_filter(self, collection: str, filter: dict[str, Any]) -> int:
        return await asyncio.to_thread(self._delete_by_filter_sync, collection, filter)

    def _delete_by_filter_sync(self, collection: str, filter: dict[str, Any]) -> int:
        with self._lock:
            self._require_open()
            triples = normalize_filter(filter)
            if not triples:
                return 0
            matching_ids: list[str] = []
            for vector_id, metadata_json in self._conn.execute(
                'SELECT vector_id, metadata_json FROM vectors WHERE collection = ?',
                (collection,),
            ):
                if self._matches_filter(self._decode_metadata(metadata_json), triples):
                    matching_ids.append(vector_id)
            if not matching_ids:
                return 0
            if self._fts.available:
                self._ensure_fts_synced(collection)
            with self._conn:
                for start in range(0, len(matching_ids), _SQL_IN_BATCH):
                    batch = matching_ids[start : start + _SQL_IN_BATCH]
                    placeholders = ','.join('?' for _ in batch)
                    self._conn.execute(
                        f'DELETE FROM vectors WHERE collection = ? AND vector_id IN ({placeholders})',
                        [collection, *batch],
                    )
            if self._fts.available:
                self._fts.delete_by_ids(collection, matching_ids)
            return len(matching_ids)

    async def delete_collection(self, collection: str) -> None:
        await asyncio.to_thread(self._delete_collection_sync, collection)

    def _delete_collection_sync(self, collection: str) -> None:
        with self._lock:
            self._require_open()
            if self._fts.available:
                self._ensure_fts_synced(collection)
            with self._conn:
                self._conn.execute('DELETE FROM vectors WHERE collection = ?', (collection,))
            self._fts_synced_collections.discard(collection)
            if self._fts.available:
                self._fts.delete_collection(collection)

    # ------------------------------------------------------------------ list
    async def list_by_filter(
        self,
        collection: str,
        filter: dict[str, Any] | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        return await asyncio.to_thread(
            self._list_by_filter_sync, collection, filter, limit, offset
        )

    def _list_by_filter_sync(
        self,
        collection: str,
        filter: dict[str, Any] | None,
        limit: int,
        offset: int,
    ) -> tuple[list[dict[str, Any]], int]:
        with self._lock:
            self._require_open()
            triples = normalize_filter(filter)
            rows = self._conn.execute(
                'SELECT vector_id, metadata_json, document_text FROM vectors '
                'WHERE collection = ? ORDER BY rowid',
                (collection,),
            ).fetchall()
            items: list[dict[str, Any]] = []
            for vector_id, metadata_json, document_text in rows:
                metadata = self._decode_metadata(metadata_json)
                if triples and not self._matches_filter(metadata, triples):
                    continue
                items.append(
                    {'id': vector_id, 'document': document_text, 'metadata': metadata}
                )
            total = len(items)
            safe_limit = max(int(limit), 0)
            safe_offset = max(int(offset), 0)
            return items[safe_offset : safe_offset + safe_limit], total
