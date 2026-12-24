"""Shape vector-store entries into the readable knowledge-base chunk view."""

from __future__ import annotations

import typing


def _chunk_index(value: typing.Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def _chunk_text(item: dict[str, typing.Any], metadata: dict[str, typing.Any]) -> str:
    text = metadata.get('text')
    if isinstance(text, str) and text:
        return text
    document = item.get('document')
    return document if isinstance(document, str) else ''


def build_chunk_view(items: typing.Iterable[typing.Any] | None) -> list[dict[str, typing.Any]]:
    """Return ``{id, chunk_index, text, length}`` entries ordered by chunk index.

    Some backends store no ``chunk_index`` metadata; those entries keep the
    order returned by the vector store. Entries with an index sort first.
    """
    chunks: list[dict[str, typing.Any]] = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        metadata = item.get('metadata')
        if not isinstance(metadata, dict):
            metadata = {}
        text = _chunk_text(item, metadata)
        index = _chunk_index(metadata.get('chunk_index'))
        chunk_id = item.get('id')
        chunks.append(
            {
                'id': chunk_id if isinstance(chunk_id, str) else '',
                'chunk_index': index,
                'text': text,
                'length': len(text),
            }
        )

    chunks.sort(
        key=lambda chunk: (
            chunk['chunk_index'] is None,
            chunk['chunk_index'] if chunk['chunk_index'] is not None else 0,
        )
    )
    return chunks
