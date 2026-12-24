"""Unit tests for pipeline /run session reuse helpers."""

from __future__ import annotations

import pytest

from skybot.pkg.api.http.service.pipeline_run import (
    assistant_replies_after,
    normalize_run_session_id,
)


def test_normalize_keeps_valid_session_id():
    valid = '3f2c9d1e-6b1a-4c2d-9e0f-1a2b3c4d5e6f'
    assert normalize_run_session_id(valid) == valid
    assert normalize_run_session_id(None) is None
    assert normalize_run_session_id('   ') is None


@pytest.mark.parametrize(
    'value',
    [
        'console_abc-1.2:3',
        'has space',
        'bad/slash',
        'x' * 129,
        123,
        ['a'],
        '3F2C9D1E-6B1A-4C2D-9E0F-1A2B3C4D5E6F',
        '3f2c9d1e-6b1a-1c2d-9e0f-1a2b3c4d5e6f',
    ],
)
def test_normalize_rejects_invalid_session_id(value):
    with pytest.raises(ValueError):
        normalize_run_session_id(value)


def test_assistant_replies_after_keeps_only_new_assistant_messages():
    messages = [
        {'id': 1, 'role': 'assistant', 'content': '旧回复'},
        {'id': 2, 'role': 'user', 'content': '新问题'},
        {'id': 3, 'role': 'assistant', 'content': '新回复'},
        {'id': 4, 'role': 'user', 'content': '下一个问题'},
    ]
    assert assistant_replies_after(messages, 1) == [
        {'id': 3, 'role': 'assistant', 'content': '新回复'},
    ]
    assert assistant_replies_after(messages, 3) == []
