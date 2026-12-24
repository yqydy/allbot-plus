"""Typed client for the SkyBot knowledge-base API (``/api/v1/knowledge``).

Upstream SkyBot delegates **all** Knowledge Engine work (document chunking,
embedding and vector retrieval) to an installed Knowledge Engine plugin such as
``langbot-team/LangRAG``.  The kernel itself only owns the HTTP surface and the
``knowledge_bases`` / ``knowledge_base_files`` tables; ``RAGManager`` calls the
Plugin Runtime for every create/ingest/retrieve/delete.  That is why a kit
instance without a connected Plugin Runtime degrades to *draft* knowledge-base
CRUD: initialised creation stops with ``503 plugin_runtime_not_connected`` and
ingestion/retrieval never reach a vector store.  See
``markdown/skybot-kit-kb.md`` for the measured two-mode matrix.

Routes wrapped by this client
-----------------------------
=================================================================  ==========================================
HTTP route                                                           method
=================================================================  ==========================================
``GET    /api/v1/knowledge/bases``                                   :meth:`KnowledgeClient.list_bases`
``POST   /api/v1/knowledge/bases``                                   :meth:`KnowledgeClient.create_base`
``GET    /api/v1/knowledge/bases/<uuid>``                            :meth:`KnowledgeClient.get_base`
``PUT    /api/v1/knowledge/bases/<uuid>``                            :meth:`KnowledgeClient.update_base`
``DELETE /api/v1/knowledge/bases/<uuid>``                            :meth:`KnowledgeClient.delete_base`
``GET    /api/v1/knowledge/bases/<uuid>/files``                      :meth:`KnowledgeClient.list_files`
``POST   /api/v1/knowledge/bases/<uuid>/files``                      :meth:`KnowledgeClient.store_file`
``POST   /api/v1/knowledge/bases/<uuid>/files/artifact``             :meth:`KnowledgeClient.store_artifact`
``DELETE /api/v1/knowledge/bases/<uuid>/files/<file_uuid>``          :meth:`KnowledgeClient.delete_file`
``POST   /api/v1/knowledge/bases/<uuid>/retrieve``                   :meth:`KnowledgeClient.retrieve`
``GET    /api/v1/knowledge/engines``                                 :meth:`KnowledgeClient.list_engines`
``GET    /api/v1/knowledge/engines/<author>/<name>/creation-schema`` :meth:`KnowledgeClient.get_engine_creation_schema`
``GET    /api/v1/knowledge/engines/<author>/<name>/retrieval-schema``:meth:`KnowledgeClient.get_engine_retrieval_schema`
``GET    /api/v1/knowledge/parsers``                                 :meth:`KnowledgeClient.list_parsers`
``POST   /api/v1/files/documents``                                   :meth:`KnowledgeClient.upload_document`
=================================================================  ==========================================

The kit runs with ``auth.mode: none`` by default, so every call works
**without** ``Authorization`` / ``X-API-Key``.  Only pass ``api_key`` /
``user_token`` when the target instance was switched back to
``auth.mode: required``.

Response unwrapping: the kernel envelope is
``{"code": 0, "msg": "ok", "data": ...}``; these methods return the unwrapped
``data`` (a base dict, a list of results, ...).  Errors raise
:class:`skybot_kit.client.KitApiError`.

Create / initialise is a two-phase operation upstream
-----------------------------------------------------
An engine plugin may need user-supplied settings (embedding model, API keys,
...).  The WebUI therefore creates a **draft** with ``defer_initialization``
and only later sends ``initialize_engine: true`` with the real settings, which
is when the engine is asked to create its collection::

    kb_uuid = client.create_base('notes', 'langbot-team/LangRAG',
                                 defer_initialization=True)       # draft, no runtime call
    client.initialize_base(kb_uuid, creation_settings={...},
                           retrieval_settings={...})              # engine call

A draft is intentionally absent from the RAG runtime, so ``files``/``retrieve``
on it answer ``404 resource_not_found`` instead of ``503``.

Ingestion is asynchronous: :meth:`store_file` returns a task id and the file
row moves ``pending -> processing -> completed`` (or ``failed`` /
``interrupted``).  :meth:`wait_for_files` polls the file rows, which is the
supported completion signal (the task id is a core task index, not a knowledge
file id).

Retrieval results (``data.results[]``) are serialised
``RetrievalResultEntry`` objects::

    {"id": "...", "content": [{"type": "text", "text": "..."}],
     "metadata": {...}, "distance": 0.31, "score": 0.69}

``distance`` is a dissimilarity (lower is closer), ``score`` an optional
similarity (higher is closer; ``None`` when the engine does not provide one).
"""

from __future__ import annotations

import json
import mimetypes
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Mapping
from typing import Any

from ..client import DEFAULT_BASE_URL, KitApiError, KitClient

KNOWLEDGE_PATH = '/api/v1/knowledge'
BASES_PATH = f'{KNOWLEDGE_PATH}/bases'
ENGINES_PATH = f'{KNOWLEDGE_PATH}/engines'
PARSERS_PATH = f'{KNOWLEDGE_PATH}/parsers'
DOCUMENTS_PATH = '/api/v1/files/documents'

#: Error code the kernel returns when a handler needs the Plugin Runtime
#: (``group.RouterGroup.handler_error`` maps ``PluginRuntimeNotConnectedError``).
PLUGIN_RUNTIME_NOT_CONNECTED = 'plugin_runtime_not_connected'

#: Official Knowledge Engine plugin id (``plugins/KnowledgeEngine/LangRAG``).
#: It is not bundled with the kit; install it from the marketplace first.
LANGRAG_ENGINE_PLUGIN_ID = 'langbot-team/LangRAG'

#: Knowledge-file statuses that will not change again (see ``kbmgr.py``).
FILE_TERMINAL_STATUSES = frozenset({'completed', 'failed', 'interrupted'})
#: Knowledge-file statuses that block deletion and mean "ingestion in flight".
FILE_ACTIVE_STATUSES = frozenset({'pending', 'processing'})


def _unwrap(payload: Any) -> Any:
    """Return ``payload['data']`` for the kernel envelope, else ``payload``."""
    if isinstance(payload, Mapping) and 'data' in payload:
        return payload['data']
    return payload


def _decode(raw: str) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return raw


def _payload_code(payload: Any) -> Any:
    return payload.get('code') if isinstance(payload, dict) else None


def _payload_message(payload: Any, fallback: str) -> str:
    if isinstance(payload, dict):
        message = payload.get('msg') or payload.get('message')
        if message:
            return str(message)
    return fallback


def is_plugin_runtime_unavailable(error: BaseException) -> bool:
    """Whether *error* is the kernel's "Plugin Runtime not connected" answer.

    A ``True`` result means the request reached the knowledge handler and failed
    on the plugin dependency, not on authentication or input validation.
    """
    return (
        isinstance(error, KitApiError)
        and error.status == 503
        and error.code == PLUGIN_RUNTIME_NOT_CONNECTED
    )


class KnowledgeClient(KitClient):
    """Knowledge-base API client for a running ``skybot-kit`` instance.

    Inherits the HTTP plumbing (timeout, optional credentials, error mapping)
    from :class:`~skybot_kit.client.KitClient` and returns unwrapped payloads.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        *,
        api_key: str | None = None,
        user_token: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        super().__init__(base_url, api_key=api_key, user_token=user_token, timeout=timeout)

    # --------------------------------------------------------------- engines
    def list_engines(self) -> list[dict[str, Any]]:
        """``GET /api/v1/knowledge/engines`` -> installed Knowledge Engines.

        Each item is ``{plugin_id, name, description, capabilities, ...}``;
        ``capabilities`` contains ``doc_ingestion`` / ``retrieval``, which gate
        the file and retrieve endpoints.  The list is plugin-provided and is an
        empty list when the Plugin Runtime is disabled or not connected — the
        kernel does not ship a built-in engine.
        """
        payload = self.request('GET', ENGINES_PATH)
        data = _unwrap(payload) or {}
        engines = data.get('engines')
        if not isinstance(engines, list):
            raise KitApiError(f'unexpected engines payload: {payload!r}')
        return engines

    @staticmethod
    def _engine_schema_path(plugin_id: str, schema: str) -> str:
        """Build ``/engines/<author>/<name>/<schema>`` from ``author/name``.

        Upstream captures the whole ``<path:plugin_id>`` and rejects ids
        without a slash (``400 Invalid plugin_id format. Expected author/name.``).
        """
        author, separator, name = str(plugin_id).partition('/')
        if not separator or not author or not name:
            raise ValueError(
                f'invalid knowledge engine plugin id {plugin_id!r}; expected the '
                "'author/name' format (for example 'langbot-team/LangRAG')"
            )
        return f"{ENGINES_PATH}/{urllib.parse.quote(author, safe='')}/{urllib.parse.quote(name, safe='')}/{schema}"

    def get_engine_creation_schema(self, plugin_id: str) -> dict[str, Any]:
        """``GET .../engines/<author>/<name>/creation-schema`` -> ``{schema: [...]}``.

        Lists the settings a Knowledge Engine needs to create a collection
        (for example ``embedding_model_uuid``).  Unknown or unavailable engines
        answer ``404 resource_not_found``.
        """
        payload = self.request('GET', self._engine_schema_path(plugin_id, 'creation-schema'))
        return _unwrap(payload) or {}

    def get_engine_retrieval_schema(self, plugin_id: str) -> dict[str, Any]:
        """``GET .../engines/<author>/<name>/retrieval-schema`` -> ``{schema: [...]}``."""
        payload = self.request('GET', self._engine_schema_path(plugin_id, 'retrieval-schema'))
        return _unwrap(payload) or {}

    # --------------------------------------------------------------- parsers
    def list_parsers(self, mime_type: str | None = None) -> list[dict[str, Any]]:
        """``GET /api/v1/knowledge/parsers`` -> installed document parsers.

        ``mime_type`` filters server-side (``text/plain``, ``application/pdf``,
        ...).  Like engines, parsers are plugin-provided: the list is empty
        without a connected Plugin Runtime, and plain-text ingestion still works
        without a parser (the engine receives the raw text).
        """
        payload = self.request('GET', PARSERS_PATH, params={'mime_type': mime_type})
        data = _unwrap(payload) or {}
        parsers = data.get('parsers')
        if not isinstance(parsers, list):
            raise KitApiError(f'unexpected parsers payload: {payload!r}')
        return parsers

    # ----------------------------------------------------------------- bases
    def list_bases(self) -> list[dict[str, Any]]:
        """``GET /api/v1/knowledge/bases`` -> knowledge bases in this Workspace."""
        payload = self.request('GET', BASES_PATH)
        data = _unwrap(payload) or {}
        bases = data.get('bases')
        if not isinstance(bases, list):
            raise KitApiError(f'unexpected knowledge bases payload: {payload!r}')
        return bases

    def create_base(
        self,
        name: str,
        knowledge_engine_plugin_id: str,
        *,
        creation_settings: Mapping[str, Any] | None = None,
        retrieval_settings: Mapping[str, Any] | None = None,
        description: str = '',
        defer_initialization: bool = False,
    ) -> str:
        """``POST /api/v1/knowledge/bases`` -> new knowledge-base UUID.

        ``knowledge_engine_plugin_id`` is required and must name an installed
        engine when the Plugin Runtime is connected.  ``defer_initialization``
        creates a draft (``initialized: false``, no engine call); finish it with
        :meth:`initialize_base`.  Without a connected Plugin Runtime an
        initialised create fails with ``503 plugin_runtime_not_connected``; a
        draft create still succeeds because it only writes the kernel row.
        """
        if not str(knowledge_engine_plugin_id or '').strip():
            raise ValueError("knowledge_engine_plugin_id is required ('author/name')")
        body: dict[str, Any] = {
            'name': name,
            'description': description,
            'knowledge_engine_plugin_id': knowledge_engine_plugin_id,
            'creation_settings': dict(creation_settings or {}),
            'retrieval_settings': dict(retrieval_settings or {}),
        }
        if defer_initialization:
            body['defer_initialization'] = True
        payload = self.request('POST', BASES_PATH, json_body=body)
        data = _unwrap(payload) or {}
        kb_uuid = data.get('uuid')
        if not kb_uuid:
            raise KitApiError(f'unexpected create knowledge base payload: {payload!r}')
        return str(kb_uuid)

    def get_base(self, kb_uuid: str) -> dict[str, Any] | None:
        """``GET /api/v1/knowledge/bases/<uuid>`` -> the base, or ``None`` if gone.

        Upstream answers ``404 resource_not_found`` once the base is deleted;
        this method maps exactly that answer to ``None`` so a delete can be
        verified.  Every other error is re-raised.

        Real payload fields: ``uuid``, ``name``, ``description``, ``emoji``,
        ``knowledge_engine_plugin_id``, ``collection_id``, ``initialized``,
        ``creation_settings``, ``retrieval_settings``, ``knowledge_engine``
        (``{plugin_id, name, capabilities}``), ``created_at``, ``updated_at``,
        ``workspace_uuid``.
        """
        try:
            payload = self.request('GET', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}')
        except KitApiError as error:
            if error.status == 404 and error.code in ('resource_not_found', None):
                return None
            raise
        data = _unwrap(payload) or {}
        base = data.get('base')
        return base if isinstance(base, dict) else None

    def update_base(self, kb_uuid: str, changes: Mapping[str, Any]) -> dict[str, Any]:
        """``PUT /api/v1/knowledge/bases/<uuid>`` -> ``{uuid}``.

        Upstream only accepts ``name``, ``description`` and
        ``retrieval_settings`` for an initialised base; other keys are ignored.
        """
        payload = self.request('PUT', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}', json_body=dict(changes))
        return _unwrap(payload) or {}

    def initialize_base(
        self,
        kb_uuid: str,
        *,
        creation_settings: Mapping[str, Any] | None = None,
        retrieval_settings: Mapping[str, Any] | None = None,
        name: str | None = None,
        description: str | None = None,
    ) -> dict[str, Any]:
        """``PUT .../bases/<uuid>`` with ``initialize_engine: true`` -> ``{uuid}``.

        Second phase of a deferred create: the kernel loads the runtime base and
        asks the engine plugin to create its collection.  If the engine call
        fails, the row is rolled back to ``initialized: false`` and the error is
        re-raised.  Without a connected Plugin Runtime this answers
        ``503 plugin_runtime_not_connected``.
        """
        body: dict[str, Any] = {'initialize_engine': True}
        if name is not None:
            body['name'] = name
        if description is not None:
            body['description'] = description
        if creation_settings is not None:
            body['creation_settings'] = dict(creation_settings)
        if retrieval_settings is not None:
            body['retrieval_settings'] = dict(retrieval_settings)
        payload = self.request('PUT', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}', json_body=body)
        return _unwrap(payload) or {}

    def delete_base(self, kb_uuid: str) -> bool:
        """``DELETE /api/v1/knowledge/bases/<uuid>`` -> ``True`` on success.

        The kernel deletes the engine collection first, then chunks, files and
        the base row.  A base with ``pending``/``processing`` files refuses
        deletion (``KnowledgeIngestionInProgressError``); drafts delete cleanly.
        """
        self.request('DELETE', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}')
        return True

    # ----------------------------------------------------------------- files
    def list_files(self, kb_uuid: str) -> list[dict[str, Any]]:
        """``GET .../bases/<uuid>/files`` -> file rows of one base.

        Each row is ``{uuid, kb_id, file_name, extension, status,
        engine_document_id, artifact_id, created_at, workspace_uuid}``.
        ``file_name`` is the storage upload key returned by
        :meth:`upload_document`, *not* the original filename.
        """
        payload = self.request('GET', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}/files')
        data = _unwrap(payload) or {}
        files = data.get('files')
        if not isinstance(files, list):
            raise KitApiError(f'unexpected knowledge files payload: {payload!r}')
        return files

    def store_file(
        self,
        kb_uuid: str,
        file_id: str,
        *,
        parser_plugin_id: str | None = None,
    ) -> int | str | None:
        """``POST .../bases/<uuid>/files`` -> ingestion task id.

        ``file_id`` is the ``file_id`` returned by :meth:`upload_document`
        (a scoped ``upload_document`` storage key).  ``parser_plugin_id``
        selects a parser plugin for PDF/DOCX/... files; plain text needs none.
        Ingestion runs as a user task; poll :meth:`wait_for_files` for status.
        """
        body: dict[str, Any] = {'file_id': file_id}
        if parser_plugin_id is not None:
            body['parser_plugin_id'] = parser_plugin_id
        payload = self.request('POST', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}/files', json_body=body)
        data = _unwrap(payload) or {}
        return data.get('task_id')

    def store_artifact(
        self,
        kb_uuid: str,
        artifact_id: str,
        *,
        parser_plugin_id: str | None = None,
    ) -> int | str | None:
        """``POST .../bases/<uuid>/files/artifact`` -> ingestion task id.

        Ingests an owned Artifact instead of an upload key.  The kernel binds the
        artifact to the knowledge file and releases it when the file/base is
        deleted.
        """
        body: dict[str, Any] = {'artifact_id': artifact_id}
        if parser_plugin_id is not None:
            body['parser_plugin_id'] = parser_plugin_id
        payload = self.request('POST', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}/files/artifact', json_body=body)
        data = _unwrap(payload) or {}
        return data.get('task_id')

    def delete_file(self, kb_uuid: str, file_uuid: str) -> bool:
        """``DELETE .../bases/<uuid>/files/<file_uuid>`` -> ``True`` on success.

        ``file_uuid`` is the ``uuid`` of a File row from :meth:`list_files`,
        not the upload key.  Active (pending/processing) files are refused.
        """
        self.request('DELETE', f'{BASES_PATH}/{_quote_uuid(kb_uuid)}/files/{_quote_uuid(file_uuid)}')
        return True

    def wait_for_files(
        self,
        kb_uuid: str,
        *,
        file_id: str | None = None,
        timeout: float = 120.0,
        poll_interval: float = 0.5,
        require_terminal: bool = True,
    ) -> list[dict[str, Any]]:
        """Poll :meth:`list_files` until the matching rows are settled.

        ``file_id`` filters by the upload storage key (``file_name``) or the
        File row UUID.  With ``require_terminal`` (default) the call waits until
        every matching row is ``completed`` / ``failed`` / ``interrupted``.
        Raises :class:`TimeoutError` with the last observed rows.
        """
        deadline = time.monotonic() + float(timeout)
        while True:
            files = self.list_files(kb_uuid)
            matching = files
            if file_id is not None:
                matching = [
                    item
                    for item in files
                    if item.get('file_name') == file_id or item.get('uuid') == file_id
                ]
            settled = not require_terminal or all(
                str(item.get('status')) in FILE_TERMINAL_STATUSES for item in matching
            )
            if matching and settled:
                return matching
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f'knowledge files for base {kb_uuid} did not settle within {timeout:.0f}s '
                    f'(file_id={file_id!r}); last rows={matching!r}'
                )
            time.sleep(max(0.05, float(poll_interval)))

    # -------------------------------------------------------------- retrieve
    def retrieve(
        self,
        kb_uuid: str,
        query: str,
        *,
        retrieval_settings: Mapping[str, Any] | None = None,
        top_k: int | None = None,
        filters: Mapping[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """``POST .../bases/<uuid>/retrieve`` -> ranked result entries.

        *query* must be a non-empty string.  ``top_k`` defaults to the engine's
        stored ``retrieval_settings`` or 5.  Results are ordered by the engine;
        ``distance`` is lower-better and ``score`` (optional) higher-better.
        A base with no ingested document returns ``[]`` from a real engine,
        never an error.
        """
        if not isinstance(query, str) or not query.strip():
            raise ValueError('query is required and cannot be empty')
        settings: dict[str, Any] = dict(retrieval_settings or {})
        if top_k is not None:
            settings['top_k'] = int(top_k)
        if filters is not None:
            settings['filters'] = dict(filters)
        payload = self.request(
            'POST',
            f'{BASES_PATH}/{_quote_uuid(kb_uuid)}/retrieve',
            json_body={'query': query, 'retrieval_settings': settings},
        )
        data = _unwrap(payload) or {}
        results = data.get('results')
        if not isinstance(results, list):
            raise KitApiError(f'unexpected retrieval payload: {payload!r}')
        return results

    @staticmethod
    def result_text(result: Mapping[str, Any]) -> str:
        """Concatenate the text elements of one retrieval result."""
        parts: list[str] = []
        for element in result.get('content') or []:
            if isinstance(element, Mapping) and element.get('type') == 'text' and element.get('text'):
                parts.append(str(element['text']))
        return '\n'.join(parts)

    # --------------------------------------------------------------- uploads
    def upload_document(
        self,
        filename: str,
        content: bytes | str,
        *,
        mime_type: str | None = None,
    ) -> dict[str, Any]:
        """``POST /api/v1/files/documents`` (multipart) -> ``{file_id, ...}``.

        Returns the upload record with the scoped ``file_id`` used by
        :meth:`store_file` (and, briefly, ``artifact_id``).  The kernel caps the
        payload at 10 MB.  This is the only endpoint in this module that does not
        use :meth:`KitClient.request`, because the base client only sends JSON.
        """
        if isinstance(content, str):
            content = content.encode('utf-8')
        body_bytes = bytes(content)
        boundary = f'----skybotkit{uuid.uuid4().hex}'
        safe_name = str(filename).replace('"', '\\"')
        detected = mime_type or mimetypes.guess_type(str(filename))[0] or 'application/octet-stream'
        body = b''.join(
            [
                f'--{boundary}\r\n'.encode('utf-8'),
                f'Content-Disposition: form-data; name="file"; filename="{safe_name}"\r\n'.encode('utf-8'),
                f'Content-Type: {detected}\r\n\r\n'.encode('utf-8'),
                body_bytes,
                b'\r\n',
                f'--{boundary}--\r\n'.encode('utf-8'),
            ]
        )
        headers = {
            'Accept': 'application/json',
            'Content-Type': f'multipart/form-data; boundary={boundary}',
        }
        if self.api_key:
            headers['X-API-Key'] = self.api_key
        if self.user_token:
            headers['Authorization'] = f'Bearer {self.user_token}'

        request = urllib.request.Request(
            self.base_url + DOCUMENTS_PATH,
            data=body,
            headers=headers,
            method='POST',
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read().decode('utf-8', errors='replace')
                status = response.status
        except urllib.error.HTTPError as error:
            raw = error.read().decode('utf-8', errors='replace')
            payload = _decode(raw)
            raise KitApiError(
                _payload_message(payload, f'HTTP {error.code} for POST {DOCUMENTS_PATH}'),
                status=error.code,
                code=_payload_code(payload),
                payload=payload,
            ) from error
        except urllib.error.URLError as error:
            raise KitApiError(f'cannot reach {self.base_url}: {error.reason}') from error

        payload = _decode(raw)
        if isinstance(payload, dict) and payload.get('code') not in (None, 0, 'ok'):
            raise KitApiError(
                _payload_message(payload, 'upload failed'),
                status=status,
                code=payload.get('code'),
                payload=payload,
            )
        data = _unwrap(payload) or {}
        if not data.get('file_id'):
            raise KitApiError(f'unexpected document upload payload: {payload!r}')
        return data

    def store_document(
        self,
        kb_uuid: str,
        filename: str,
        content: bytes | str,
        *,
        parser_plugin_id: str | None = None,
        wait: bool = True,
        timeout: float = 120.0,
        poll_interval: float = 0.5,
    ) -> dict[str, Any]:
        """Upload + ingest one document; optionally wait for the file row.

        Returns ``{file_id, task_id, upload, file}`` where ``file`` is the settled
        File row when ``wait`` is true.  A ``completed`` file means the engine
        accepted the document, so :meth:`retrieve` can find it.
        """
        uploaded = self.upload_document(filename, content)
        file_id = str(uploaded['file_id'])
        task_id = self.store_file(kb_uuid, file_id, parser_plugin_id=parser_plugin_id)
        result: dict[str, Any] = {'file_id': file_id, 'task_id': task_id, 'upload': uploaded}
        if wait:
            files = self.wait_for_files(
                kb_uuid,
                file_id=file_id,
                timeout=timeout,
                poll_interval=poll_interval,
            )
            result['file'] = files[-1] if files else None
        return result


def _quote_uuid(value: str) -> str:
    """Percent-encode one path segment (UUIDs stay unchanged)."""
    return urllib.parse.quote(str(value), safe='')


__all__ = [
    'BASES_PATH',
    'DOCUMENTS_PATH',
    'ENGINES_PATH',
    'FILE_ACTIVE_STATUSES',
    'FILE_TERMINAL_STATUSES',
    'KNOWLEDGE_PATH',
    'LANGRAG_ENGINE_PLUGIN_ID',
    'PARSERS_PATH',
    'PLUGIN_RUNTIME_NOT_CONNECTED',
    'KnowledgeClient',
    'is_plugin_runtime_unavailable',
]
