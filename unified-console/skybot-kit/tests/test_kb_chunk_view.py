"""Unit tests for the knowledge-base chunk view returned to the console."""

from __future__ import annotations

import sys
from pathlib import Path

KIT_ROOT = Path(__file__).resolve().parents[1]
if str(KIT_ROOT) not in sys.path:
    sys.path.insert(0, str(KIT_ROOT))

from skybot.pkg.rag.knowledge.chunk_view import build_chunk_view  # noqa: E402


def test_build_chunk_view_sorts_by_chunk_index_and_extracts_text():
    items = [
        {
            'id': 'doc_2',
            'document': '后端文本',
            'metadata': {'text': '第二块', 'chunk_index': 2, 'file_id': 'doc'},
        },
        {
            'id': 'doc_0',
            'document': '第一块备用文本',
            'metadata': {'text': '第一块', 'chunk_index': 0, 'file_id': 'doc'},
        },
        {
            'id': 'doc_1',
            'document': '第二块用 document 字段',
            'metadata': {'chunk_index': 1, 'file_id': 'doc'},
        },
    ]
    chunks = build_chunk_view(items)
    assert [chunk['chunk_index'] for chunk in chunks] == [0, 1, 2]
    assert [chunk['text'] for chunk in chunks] == [
        '第一块',
        '第二块用 document 字段',
        '第二块',
    ]
    assert chunks[0]['id'] == 'doc_0'
    assert chunks[0]['length'] == len('第一块')


def test_build_chunk_view_keeps_order_when_index_missing_and_skips_invalid_items():
    items = [
        None,
        'not-a-dict',
        {'id': 'a', 'document': '甲', 'metadata': {}},
        {'id': 'b', 'document': '乙', 'metadata': {'chunk_index': 'x'}},
    ]
    chunks = build_chunk_view(items)
    assert [chunk['id'] for chunk in chunks] == ['a', 'b']
    assert [chunk['chunk_index'] for chunk in chunks] == [None, None]
    assert [chunk['text'] for chunk in chunks] == ['甲', '乙']
