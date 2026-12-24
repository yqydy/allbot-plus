"""Unit tests for the SQLite vector database backend.

These tests exercise the backend directly (no SkyBot server required): SQLite
storage with sqlite-vec cosine distance, the SQLite FTS5 full-text companion,
hybrid RRF fusion, metadata filters and lifecycle operations.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

KIT_ROOT = Path(__file__).resolve().parents[1]
if str(KIT_ROOT) not in sys.path:
    sys.path.insert(0, str(KIT_ROOT))

from skybot.pkg.vector.vdb import SearchType  # noqa: E402
from skybot.pkg.vector.vdbs.sqlite_db import SQLiteVectorDatabase  # noqa: E402


class _Logger:
    def info(self, *args, **kwargs):
        pass

    def warning(self, *args, **kwargs):
        pass

    def debug(self, *args, **kwargs):
        pass

    def error(self, *args, **kwargs):
        pass


class _StubApp:
    def __init__(self, tmp_path: Path):
        self.logger = _Logger()
        self.instance_config = SimpleNamespace(data={})


def _run(coro):
    return asyncio.run(coro)


def _db(tmp_path: Path) -> SQLiteVectorDatabase:
    return SQLiteVectorDatabase(_StubApp(tmp_path), db_path=str(tmp_path / 'vectors.sqlite3'))


def _results_ids(result: dict) -> list[str]:
    return result['ids'][0] if result.get('ids') else []


def test_supported_search_types(tmp_path):
    db = _db(tmp_path)
    _run(db.close())
    assert db.supported_search_types() == [
        SearchType.VECTOR,
        SearchType.FULL_TEXT,
        SearchType.HYBRID,
    ]


def test_upsert_and_vector_search_preserve_metadata(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings(
            'c1',
            ['d1_0', 'd2_0', 'd3_0'],
            [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]],
            [
                {
                    'text': 'alpha',
                    'file_id': 'd1',
                    'document_id': 'd1',
                    'chunk_index': 0,
                    'heading_path': 'A > B',
                    'index_type': 'chunk',
                },
                {'text': 'beta', 'file_id': 'd2', 'chunk_index': 2, 'index_type': 'chunk'},
                {'text': 'gamma', 'file_id': 'd3', 'chunk_index': 1, 'index_type': 'chunk'},
            ],
            ['alpha text', 'beta text', 'gamma text'],
        )
    )
    result = _run(db.search('c1', [0.0, 1.0, 0.0, 0.0], k=2))
    assert _results_ids(result) == ['d2_0', 'd1_0']
    assert result['metadatas'][0][0]['text'] == 'beta'
    assert result['metadatas'][0][0]['chunk_index'] == 2
    assert len(result['distances'][0]) == 2
    assert result['distances'][0][0] == pytest.approx(0.0, abs=1e-5)
    _run(db.close())


def test_search_is_scoped_by_collection_and_dimension(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings('c1', ['a'], [[1.0, 0.0, 0.0]], [{'text': 'a', 'file_id': 'f1'}])
    )
    _run(
        db.add_embeddings(
            'c2', ['b'], [[1.0, 0.0, 0.0, 0.0]], [{'text': 'b', 'file_id': 'f2'}]
        )
    )
    assert _results_ids(_run(db.search('c1', [1.0, 0.0, 0.0], k=5))) == ['a']
    assert _results_ids(_run(db.search('c2', [1.0, 0.0, 0.0, 0.0], k=5))) == ['b']
    with pytest.raises(ValueError):
        _run(db.search('c1', [1.0, 0.0], k=5))
    _run(db.close())


def test_upsert_validates_input(tmp_path):
    db = _db(tmp_path)
    with pytest.raises(ValueError):
        _run(db.add_embeddings('c', ['a', 'b'], [[1.0, 0.0]], [{'text': 'a'}, {'text': 'b'}]))
    with pytest.raises(ValueError):
        _run(db.add_embeddings('c', ['a', 'a'], [[1.0, 0.0]], [{'text': 'a'}, {'text': 'b'}]))
    with pytest.raises(ValueError):
        _run(db.add_embeddings('c', ['a'], [[1.0, 0.0]], [{'text': 'a'}], ['doc', 'extra']))
    _run(db.close())


def test_upsert_updates_existing_id_and_fts(tmp_path):
    db = _db(tmp_path)
    _run(db.add_embeddings('c1', ['v1'], [[1.0, 0.0]], [{'text': '旧苹果说明', 'file_id': 'f1'}], ['旧苹果说明']))
    _run(db.add_embeddings('c1', ['v1'], [[0.0, 1.0]], [{'text': '新香蕉说明', 'file_id': 'f1'}], ['新香蕉说明']))
    assert len(_run(db.search('c1', [0.0, 1.0], k=1))['ids'][0]) == 1
    ft_old = _run(db.search('c1', [0.0, 1.0], k=5, search_type='full_text', query_text='旧苹果'))
    ft_new = _run(db.search('c1', [0.0, 1.0], k=5, search_type='full_text', query_text='新香蕉'))
    assert _results_ids(ft_old) == []
    assert _results_ids(ft_new) == ['v1']
    _run(db.close())


def test_full_text_search_chinese_and_english(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings(
            'c1',
            ['v1', 'v2', 'v3'],
            [[1.0, 0.0], [0.0, 1.0], [0.5, 0.5]],
            [
                {'text': '退款政策是七天无理由退货', 'file_id': 'f1', 'chunk_index': 0},
                {'text': '物流时效一般为三天', 'file_id': 'f2', 'chunk_index': 0},
                {'text': 'Refund policy for damaged goods', 'file_id': 'f3', 'chunk_index': 0},
            ],
            ['退款政策是七天无理由退货', '物流时效一般为三天', 'Refund policy for damaged goods'],
        )
    )
    zh = _run(db.search('c1', [], k=5, search_type='full_text', query_text='退款政策'))
    assert _results_ids(zh) == ['v1']
    assert zh['metadatas'][0][0]['file_id'] == 'f1'
    en = _run(db.search('c1', [], k=5, search_type='full_text', query_text='refund policy'))
    assert _results_ids(en) == ['v3']
    assert _results_ids(_run(db.search('c1', [], k=5, search_type='full_text', query_text='不存在词'))) == []
    _run(db.close())


def test_hybrid_search_fuses_vector_and_full_text(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings(
            'c1',
            ['d1_0', 'd2_0', 'd3_0'],
            [[1.0, 0.0, 0.0], [0.9, 0.1, 0.0], [0.0, 0.0, 1.0]],
            [
                {'text': 'alpha unrelated', 'file_id': 'd1'},
                {'text': '退款政策 details', 'file_id': 'd2'},
                {'text': '其他说明', 'file_id': 'd3'},
            ],
            ['alpha unrelated', '退款政策 details', '其他说明'],
        )
    )
    hybrid = _run(
        db.search(
            'c1',
            [1.0, 0.0, 0.0],
            k=2,
            search_type=SearchType.HYBRID,
            query_text='退款政策',
            vector_weight=0.7,
        )
    )
    ids = _results_ids(hybrid)
    assert ids[0] == 'd2_0'
    assert set(ids) <= {'d1_0', 'd2_0'}
    _run(db.close())


def test_filters_apply_to_search_and_list(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings(
            'c1',
            ['a', 'b', 'c'],
            [[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]],
            [
                {'text': 'A', 'file_id': 'f1', 'category': 'faq', 'priority': 1},
                {'text': 'B', 'file_id': 'f2', 'category': 'faq', 'priority': 2},
                {'text': 'C', 'file_id': 'f3', 'category': 'policy', 'priority': 3},
            ],
            ['A', 'B', 'C'],
        )
    )
    filtered = _run(db.search('c1', [1.0, 0.0], k=5, filter={'category': 'faq', 'priority': {'$gte': 2}}))
    assert _results_ids(filtered) == ['b']
    with_nin = _run(db.search('c1', [1.0, 0.0], k=5, filter={'file_id': {'$nin': ['f2', 'f3']}}))
    assert _results_ids(with_nin) == ['a']
    items, total = _run(db.list_by_filter('c1', {'category': {'$in': ['faq', 'policy']}}, limit=2, offset=1))
    assert total == 3
    assert [item['id'] for item in items] == ['b', 'c']
    assert items[0]['metadata']['category'] == 'faq'
    assert items[0]['document'] == 'B'
    with pytest.raises(ValueError):
        _run(db.search('c1', [1.0, 0.0], k=5, filter={'priority': {'$regex': 'x'}}))
    _run(db.close())


def test_delete_operations(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings(
            'c1',
            ['a', 'b', 'c', 'd'],
            [[1.0, 0.0], [0.9, 0.1], [0.0, 1.0], [0.1, 0.9]],
            [
                {'text': '退款政策 A', 'file_id': 'f1', 'tag': 'x'},
                {'text': '说明 B', 'file_id': 'f1', 'tag': 'x'},
                {'text': '其他 C', 'file_id': 'f2', 'tag': 'y'},
                {'text': '末条 D', 'file_id': 'f3', 'tag': 'y'},
            ],
            ['退款政策 A', '说明 B', '其他 C', '末条 D'],
        )
    )
    _run(db.delete_by_file_id('c1', 'f1'))
    assert set(_results_ids(_run(db.search('c1', [1.0, 0.0], k=10)))) == {'c', 'd'}
    assert _results_ids(_run(db.search('c1', [], k=10, search_type='full_text', query_text='退款政策'))) == []
    removed = _run(db.delete_by_filter('c1', {'tag': 'y'}))
    assert removed == 2
    assert _run(db.list_by_filter('c1')) == ([], 0)
    _run(
        db.add_embeddings('c2', ['x'], [[1.0, 0.0]], [{'text': 'X', 'file_id': 'f9'}], ['X'])
    )
    _run(db.delete_collection('c1'))
    assert _results_ids(_run(db.search('c2', [1.0, 0.0], k=5))) == ['x']
    assert _results_ids(_run(db.search('c1', [1.0, 0.0], k=5))) == []
    _run(db.close())


def test_persistence_and_fts_backfill_after_reopen(tmp_path):
    db = _db(tmp_path)
    _run(
        db.add_embeddings(
            'c1',
            ['v1'],
            [[1.0, 0.0]],
            [{'text': '退款政策说明', 'file_id': 'f1'}],
            ['退款政策说明'],
        )
    )
    _run(db.close())

    # Simulate a vectors database whose FTS companion is missing (old backup or
    # a backend switch): the next full-text search must backfill it.
    fts_files = list(tmp_path.glob('*fts*.sqlite3*'))
    assert fts_files, 'expected an FTS SQLite file next to the vectors database'
    for f in fts_files:
        f.unlink()

    reopened = _db(tmp_path)
    result = _run(
        reopened.search('c1', [], k=5, search_type='full_text', query_text='退款政策')
    )
    assert _results_ids(result) == ['v1']
    assert result['metadatas'][0][0]['text'] == '退款政策说明'
    _run(reopened.close())


def test_metadata_round_trip(tmp_path):
    db = _db(tmp_path)
    metadata = {
        'text': '标题：退款',
        'file_id': 'f1',
        'document_id': 'f1',
        'chunk_index': 7,
        'heading_path': '售后 > 退款',
        'page': 2,
        'has_table': False,
        'tags': ['a', 'b'],
        '_skybot_workspace_uuid': 'w1',
    }
    _run(db.add_embeddings('c1', ['v1'], [[1.0, 0.0]], [metadata], ['退款的说明']))
    text = _run(db.search('c1', [1.0, 0.0], k=1))
    assert text['metadatas'][0][0] == metadata
    _run(db.close())


def test_vector_manager_selects_sqlite_backend(tmp_path):
    from skybot.pkg.vector import mgr as mgr_module

    class _ManagerApp:
        logger = _Logger()
        instance_config = SimpleNamespace(
            data={
                'vdb': {
                    'use': 'sqlite',
                    'sqlite': {'path': str(tmp_path / 'vectors.sqlite3')},
                }
            }
        )

    manager = mgr_module.VectorDBManager(_ManagerApp())
    manager._initialize_backend()
    assert isinstance(manager.vector_db, SQLiteVectorDatabase)
    _run(manager.vector_db.close())


def test_stats_do_not_break_without_vectors(tmp_path):
    db = _db(tmp_path)
    assert _results_ids(_run(db.search('missing', [1.0, 0.0], k=3))) == []
    assert _results_ids(
        _run(db.search('missing', [1.0, 0.0], k=3, search_type='full_text', query_text='x'))
    ) == []
    assert _run(db.list_by_filter('missing')) == ([], 0)
    _run(db.close())
