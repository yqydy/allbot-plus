"""Default flat chunking strategy — preserves the original LangRAG behavior."""

from __future__ import annotations

from collections.abc import AsyncGenerator

from .base import IndexStrategy
from components.offload import BoundedOffload
from ..chunker import (
    DEFAULT_CHUNK_SIZE,
    DEFAULT_CHUNK_OVERLAP,
    chunk_sections,
    chunk_text_sections,
    display_document_name,
    format_chunk_text,
)


class ChunkStrategy(IndexStrategy):
    """Section-aware chunking with fixed-size fallback.

    When *sections* are provided (from an external parser), uses section-aware
    chunking that preserves heading/page metadata. Otherwise headings are
    auto-detected from the flat parser output (Markdown/numbered headings) so
    each product/section becomes its own chunk. Every chunk is prefixed with
    its document name and heading path before embedding.
    """

    async def build_chunks_and_metadata(
        self,
        text: str,
        doc_id: str,
        filename: str,
        creation_settings: dict,
        plugin=None,
        *,
        sections: list | None = None,
        doc_metadata: dict | None = None,
    ) -> AsyncGenerator[tuple[list[str], list[str], list[dict]], None]:
        chunk_size = creation_settings.get("chunk_size") or DEFAULT_CHUNK_SIZE
        overlap = creation_settings.get("overlap") or DEFAULT_CHUNK_OVERLAP
        doc_fields = self._build_doc_meta_fields(doc_metadata)
        offload = getattr(plugin, "offload", None) or BoundedOffload()
        doc_display_name = display_document_name(filename)

        if sections:
            # Section-aware path
            s_chunks = await offload.run(chunk_sections, sections, chunk_size, overlap)
            chunks_text: list[str] = []
            ids: list[str] = []
            metadatas: list[dict] = []
            for i, sc in enumerate(s_chunks):
                prefixed_text = format_chunk_text(
                    doc_display_name, sc.heading_path or sc.heading or "", sc.text
                )
                chunks_text.append(prefixed_text)
                ids.append(f"{doc_id}_{i}")
                meta = {
                    "file_id": doc_id,
                    "document_id": doc_id,
                    "document_name": filename,
                    "chunk_index": i,
                    "text": prefixed_text,
                    "index_type": "chunk",
                    "heading": sc.heading,
                    "level": sc.level,
                    "page": sc.page,
                    "heading_path": sc.heading_path,
                    "has_table": sc.has_table,
                    "section_index": sc.section_index,
                }
                meta.update(doc_fields)
                metadatas.append(meta)

            yield chunks_text, ids, metadatas
        else:
            # Auto-detect headings in flat parser output and chunk per section.
            s_chunks = await offload.run(
                chunk_text_sections, text, chunk_size, overlap, doc_display_name
            )

            ids = []
            metadatas = []
            chunks_text = []
            for i, sc in enumerate(s_chunks):
                chunk = sc.text
                chunks_text.append(chunk)
                ids.append(f"{doc_id}_{i}")
                meta = {
                    "file_id": doc_id,
                    "document_id": doc_id,
                    "document_name": filename,
                    "chunk_index": i,
                    "text": chunk,
                    "index_type": "chunk",
                    "heading": sc.heading,
                    "level": sc.level,
                    "page": sc.page,
                    "heading_path": sc.heading_path,
                    "has_table": sc.has_table,
                    "section_index": sc.section_index,
                }
                meta.update(doc_fields)
                metadatas.append(meta)

            yield chunks_text, ids, metadatas
