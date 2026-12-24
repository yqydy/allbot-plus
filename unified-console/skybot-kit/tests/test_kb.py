"""Knowledge-base acceptance tests for the extracted skybot-kit distribution.

What the knowledge feature really is (measured, see ``markdown/skybot-kit-kb.md``)
----------------------------------------------------------------------------------
The kernel keeps the HTTP surface and the ``knowledge_bases`` /
``knowledge_base_files`` tables, but every Knowledge Engine operation is an RPC
to an installed engine plugin (``RAGManager`` -> ``PluginRuntimeConnector``).
Upstream ships no built-in engine.  Consequently the observable behaviour
depends on whether a Plugin Runtime is connected:

* **Plugin Runtime connected** with a Knowledge Engine installed (for example
  ``langbot-team/LangRAG``) and an embedding model configured: create ->
  ingest -> retrieve -> delete works end to end.
* **Plugin Runtime disabled or not connected** (this suite runs the kernel with
  ``PLUGIN__ENABLE=false``, which is also the only way the development sandbox
  can serve the area): ``engines``/``parsers`` are empty, an initialised create
  stops with ``503 plugin_runtime_not_connected``, and only *draft* bases
  (``defer_initialization: true``) can be created, renamed and deleted.  Drafts
  never enter the RAG runtime, so ingestion/retrieval on them answer
  ``404 resource_not_found``.

The suite asserts exactly that contract instead of pretending an empty result
list is a successful retrieval.

The full create/ingest/retrieve/delete flow is encoded in
:func:`test_full_ingestion_and_retrieval`.  It does **not** boot its own kernel:
it attaches to an externally managed kit that already has a connected Plugin
Runtime, an installed Knowledge Engine plugin and an embedding model.  It is
skipped by default (``pytest.mark.skipif``) and runs when these are set:

``SKYBOT_TEST_KB_LIVE_BASE_URL``      URL of the live kit, e.g. ``http://127.0.0.1:8825``.
``SKYBOT_TEST_KB_ENGINE_ID``          installed engine id, e.g. ``langbot-team/LangRAG``.
``SKYBOT_TEST_KB_CREATION_SETTINGS``  JSON engine creation settings, normally
                                     ``{"embedding_model_uuid": "<uuid>"}``.

See ``markdown/skybot-kit-kb.md`` for the recipe (the kit's stdio-managed
Plugin Runtime plus a local embedding model) that makes this test pass without
any API key.

The suite owns its server: it wipes ``SKYBOT_TEST_KB_RUNTIME_ROOT`` (default
``F:\\work\\wechat\\temp\\skybot-kb``), boots ``skybot serve`` on
``SKYBOT_TEST_KB_PORT`` (default ``8825``), and kills the process tree afterwards.
A cold boot needs ~2 minutes (Alembic migrations + model-catalogue sync).

Environment
-----------
``SKYBOT_TEST_KB_RUNTIME_ROOT``  runtime root to wipe/reuse (default the sandbox path).
``SKYBOT_TEST_KB_PORT``          fixed port (default ``8825``).
``SKYBOT_TEST_KB_BASE_URL``      full base URL; overrides host/port.
``SKYBOT_TEST_STARTUP_TIMEOUT``  boot budget in seconds (default ``360``).
``SKYBOT_TEST_KB_PLUGINS``       ``1`` keeps plugins enabled (default ``0``).
``SKYBOT_TEST_KB_FRESH``         ``0`` reuses an existing runtime root (default ``1``).
``SKYBOT_TEST_KB_LIVE_BASE_URL`` URL of the externally managed live kit (full-flow test only).
``SKYBOT_TEST_KB_ENGINE_ID``     installed engine id for the full-flow test.
``SKYBOT_TEST_KB_CREATION_SETTINGS`` JSON engine creation settings for the full-flow test.

Run with the kit virtualenv::

    skybot-kit\\.venv\\Scripts\\python.exe -m pytest tests/test_kb.py -q -rs
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

KIT_ROOT = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
for _path in (str(KIT_ROOT), str(TESTS_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from authhelper import open_client, wait_for_health  # noqa: E402

from skybot_kit.client import KitApiError  # noqa: E402
from skybot_kit.clients.kb import (  # noqa: E402
    LANGRAG_ENGINE_PLUGIN_ID,
    PLUGIN_RUNTIME_NOT_CONNECTED,
    KnowledgeClient,
    is_plugin_runtime_unavailable,
)

RUNTIME_ROOT = Path(
    os.environ.get(
        'SKYBOT_TEST_KB_RUNTIME_ROOT',
        r'F:\work\wechat\temp\skybot-kb',
    )
)
PORT = int(os.environ.get('SKYBOT_TEST_KB_PORT', '8825'))
BASE_URL = os.environ.get('SKYBOT_TEST_KB_BASE_URL', '').strip().rstrip('/') or f'http://127.0.0.1:{PORT}'
STARTUP_TIMEOUT = float(os.environ.get('SKYBOT_TEST_STARTUP_TIMEOUT', '360'))
PLUGINS_ENABLED = os.environ.get('SKYBOT_TEST_KB_PLUGINS', '0').strip() == '1'
FRESH = os.environ.get('SKYBOT_TEST_KB_FRESH', '1').strip() != '0'
LIVE_BASE_URL = os.environ.get('SKYBOT_TEST_KB_LIVE_BASE_URL', '').strip().rstrip('/')
LIVE_ENGINE_ID = os.environ.get('SKYBOT_TEST_KB_ENGINE_ID', '').strip()
LIVE_CREATION_SETTINGS = os.environ.get('SKYBOT_TEST_KB_CREATION_SETTINGS', '').strip()

#: Short corpus used by the runtime-path tests and (when an engine exists) the
#: full flow.  English keeps tokenisation deterministic for every engine.
PROBE_DOCUMENT_NAME = 'skybot-kb-probe.txt'
PROBE_DOCUMENT_TEXT = (
    'The quick brown fox jumps over the lazy dog. '
    'SkyBot knowledge bases keep document chunks in a vector collection. '
    'This probe sentence exists so a retrieval query can match one chunk.\n'
)


class ServerHarness:
    """Start/stop one ``skybot serve`` process on the KB task's own port."""

    def __init__(self, root: Path = RUNTIME_ROOT, port: int = PORT) -> None:
        self.root = root
        self.port = port
        self.base_url = BASE_URL
        self.proc: subprocess.Popen[bytes] | None = None
        self.log_path: Path | None = None
        self._log_file = None

    def start(self) -> None:
        self.stop()
        if FRESH:
            shutil.rmtree(self.root, ignore_errors=True)
        self.root.mkdir(parents=True, exist_ok=True)

        self.log_path = self.root / f'pytest-kb-{int(time.time())}.log'
        self._log_file = self.log_path.open('wb')
        env = os.environ.copy()
        env.pop('SKYBOT_AUTH_MODE', None)
        # The whole suite exercises the no-Plugin-Runtime contract unless the
        # operator explicitly asks for the upstream default.
        env['PLUGIN__ENABLE'] = 'true' if PLUGINS_ENABLED else 'false'
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == 'win32' else 0
        self.proc = subprocess.Popen(
            [
                sys.executable,
                '-m',
                'skybot_kit.cli',
                'serve',
                '--runtime-root',
                str(self.root),
                '--port',
                str(self.port),
            ],
            cwd=str(KIT_ROOT),
            stdout=self._log_file,
            stderr=subprocess.STDOUT,
            env=env,
            creationflags=creationflags,
        )
        try:
            wait_for_health(self.base_url, timeout=STARTUP_TIMEOUT)
        except AssertionError:
            self.stop()
            raise AssertionError(
                f'kit failed to boot on {self.base_url}\n--- {self.log_path} ---\n{self.log_tail()}'
            )

    def stop(self) -> None:
        proc = self.proc
        self.proc = None
        if proc is not None and proc.poll() is None:
            if sys.platform == 'win32':
                subprocess.run(
                    ['taskkill', '/F', '/T', '/PID', str(proc.pid)],
                    capture_output=True,
                    check=False,
                )
            else:
                proc.terminate()
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:  # pragma: no cover - defensive
                proc.kill()
                proc.wait(timeout=10)
        if self._log_file is not None:
            self._log_file.close()
            self._log_file = None

    def log_tail(self, lines: int = 40) -> str:
        if self.log_path is None or not self.log_path.is_file():
            return '<no log>'
        content = self.log_path.read_text(encoding='utf-8', errors='replace').splitlines()
        return '\n'.join(content[-lines:])


@pytest.fixture(scope='module')
def harness():
    """Boot one kernel for the module; plugins disabled by default."""
    server = ServerHarness()
    server.start()
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture(scope='module')
def client() -> KnowledgeClient:
    """Zero-credential knowledge client bound to the fixture instance."""
    kb_client = KnowledgeClient(BASE_URL)
    assert kb_client.api_key is None and kb_client.user_token is None
    return kb_client


def _delete_quietly(kb_client: KnowledgeClient, kb_uuid: str) -> None:
    try:
        kb_client.delete_base(kb_uuid)
    except KitApiError:
        pass


# ---------------------------------------------------------------------------
# Surface: zero credentials, real handler, documented empty catalogs
# ---------------------------------------------------------------------------
def test_area_is_credential_free(harness: ServerHarness, client: KnowledgeClient) -> None:
    """All three knowledge prefixes answer ``code=0`` without any credential."""

    credential_free = open_client(BASE_URL)
    checks = (
        ('/api/v1/knowledge/bases', 'bases'),
        ('/api/v1/knowledge/engines', 'engines'),
        ('/api/v1/knowledge/parsers', 'parsers'),
    )
    for path, key in checks:
        response = credential_free.get(path)
        assert response.status == 200, f'{path} -> {response.status} {response.raw[:300]!r}'
        assert not credential_free.has_authorization_header(), (
            f'the test client sent a credential header to {path}: {sorted(credential_free.last_sent_header_names)}'
        )
        payload = response.json()
        assert payload.get('code') == 0, payload
        assert isinstance(payload.get('data', {}).get(key), list), payload

    # The typed client is credential-free too and reaches the same handlers.
    assert isinstance(client.list_bases(), list)
    print(f'\nknowledge surface on {BASE_URL}: bases=200 engines=200 parsers=200 (no credentials)')


def test_engines_and_parsers_are_plugin_provided(client: KnowledgeClient) -> None:
    """Without a connected Plugin Runtime the engine/parser catalogs are empty.

    This is the honest definition of the degraded mode: the kernel has no
    built-in Knowledge Engine, so there is nothing to chunk or embed with.
    """

    engines = client.list_engines()
    parsers = client.list_parsers()
    if engines:
        pytest.skip(
            'a connected Plugin Runtime delivered Knowledge Engines; the degraded-mode '
            f'assertion does not apply (engines={[e.get("plugin_id") for e in engines]!r})'
        )
    assert engines == []
    assert parsers == []
    assert client.list_parsers(mime_type='text/plain') == []

    # Engine schema lookup is engine-gated: no engine means 404, not an empty schema.
    with pytest.raises(KitApiError) as excinfo:
        client.get_engine_creation_schema(LANGRAG_ENGINE_PLUGIN_ID)
    assert excinfo.value.status == 404, excinfo.value.payload
    print('\nengines=[] parsers=[] schema lookup -> 404 (plugin-provided catalogs)')


def test_engine_schema_path_requires_author_slash_name(client: KnowledgeClient) -> None:
    """The route captures ``author/name`` as one path; reject malformed ids locally."""

    with pytest.raises(ValueError, match='author/name'):
        client.get_engine_creation_schema('LangRAG')


# ---------------------------------------------------------------------------
# Initialised create fails closed (the shell evidence)
# ---------------------------------------------------------------------------
def test_initialised_creation_fails_closed_without_runtime(client: KnowledgeClient) -> None:
    """A real (initialised) knowledge base cannot be created without the runtime.

    The request is authenticated and reaches ``KnowledgeService``; it fails on
    the plugin dependency with ``503 plugin_runtime_not_connected`` and the
    kernel rolls the row back.
    """

    if client.list_engines():
        pytest.skip('plugin runtime is connected; degraded-mode assertion does not apply')

    before = {base['uuid'] for base in client.list_bases()}
    with pytest.raises(KitApiError) as excinfo:
        client.create_base('kb-init-probe', LANGRAG_ENGINE_PLUGIN_ID)
    error = excinfo.value
    assert is_plugin_runtime_unavailable(error), (
        f'unexpected error status={error.status} code={error.code!r} message={error!s}'
    )
    assert error.status == 503
    assert error.code == PLUGIN_RUNTIME_NOT_CONNECTED
    assert 'Plugin runtime is not connected' in str(error)
    # Rollback: the failed create must not leave a row behind.
    assert {base['uuid'] for base in client.list_bases()} == before
    print(f'\ninitialised create -> 503 {PLUGIN_RUNTIME_NOT_CONNECTED} (row rolled back)')


def test_create_without_engine_id_is_rejected(client: KnowledgeClient) -> None:
    """The service refuses a create without a Knowledge Engine id (400)."""

    with pytest.raises(ValueError, match='knowledge_engine_plugin_id'):
        client.create_base('kb-no-engine', '')


# ---------------------------------------------------------------------------
# Draft CRUD: the part of the feature that really works without a runtime
# ---------------------------------------------------------------------------
def test_draft_base_crud_roundtrip(client: KnowledgeClient) -> None:
    """Deferred creation is a DB-only path: create/list/get/rename/delete work."""

    before = {base['uuid'] for base in client.list_bases()}
    kb_uuid = client.create_base(
        'kb-draft-probe',
        LANGRAG_ENGINE_PLUGIN_ID,
        description='draft created without a Plugin Runtime',
        defer_initialization=True,
    )
    try:
        assert kb_uuid

        base = client.get_base(kb_uuid)
        assert base is not None, 'draft knowledge base is missing'
        assert base['uuid'] == kb_uuid
        assert base['initialized'] is False
        assert base['collection_id'] == kb_uuid
        assert base['knowledge_engine_plugin_id'] == LANGRAG_ENGINE_PLUGIN_ID
        # No engine details are available without the plugin runtime.
        assert base['knowledge_engine']['plugin_id'] == LANGRAG_ENGINE_PLUGIN_ID
        assert base['knowledge_engine']['capabilities'] == []
        assert base['workspace_uuid']

        assert kb_uuid in {item['uuid'] for item in client.list_bases()}

        updated = client.update_base(kb_uuid, {'name': 'kb-draft-renamed'})
        assert updated.get('uuid') == kb_uuid
        assert client.get_base(kb_uuid)['name'] == 'kb-draft-renamed'

        assert client.delete_base(kb_uuid) is True
        assert client.get_base(kb_uuid) is None
        kb_uuid = ''
    finally:
        if kb_uuid:
            _delete_quietly(client, kb_uuid)

    assert {base['uuid'] for base in client.list_bases()} == before
    print('\ndraft CRUD: create(200) -> get(initialized=false) -> rename(200) -> delete(200)')


def test_draft_runtime_paths_are_unavailable(client: KnowledgeClient) -> None:
    """Ingestion/retrieval on a draft fail closed; they never fake a result."""

    kb_uuid = client.create_base(
        'kb-runtime-probe',
        LANGRAG_ENGINE_PLUGIN_ID,
        defer_initialization=True,
    )
    try:
        upload = client.upload_document(PROBE_DOCUMENT_NAME, PROBE_DOCUMENT_TEXT)
        assert upload['file_id'], upload

        # A draft is intentionally not loaded into the RAG runtime.
        with pytest.raises(KitApiError) as excinfo:
            client.store_file(kb_uuid, upload['file_id'])
        ingestion_error = excinfo.value
        assert ingestion_error.status in (404, 503), (
            f'store_file -> {ingestion_error.status} {ingestion_error.code!r} {ingestion_error.payload!r}'
        )
        assert client.list_files(kb_uuid) == []

        with pytest.raises(KitApiError) as excinfo:
            client.retrieve(kb_uuid, 'quick brown fox')
        retrieval_error = excinfo.value
        assert retrieval_error.status in (404, 503), (
            f'retrieve -> {retrieval_error.status} {retrieval_error.code!r} {retrieval_error.payload!r}'
        )

        # Missing file id and empty query are input errors, not runtime errors.
        with pytest.raises(KitApiError) as excinfo:
            client.store_file(kb_uuid, '')
        assert excinfo.value.status == 400

        with pytest.raises(ValueError, match='query'):
            client.retrieve(kb_uuid, '   ')

        print(
            f'\nruntime paths on draft: store_file -> {ingestion_error.status} '
            f'{ingestion_error.code!r}, retrieve -> {retrieval_error.status} {retrieval_error.code!r}'
        )
    finally:
        _delete_quietly(client, kb_uuid)

    # An unknown base is a 404 on retrieval as well.
    with pytest.raises(KitApiError) as excinfo:
        client.retrieve('00000000-0000-0000-0000-000000000000', 'anything')
    assert excinfo.value.status == 404


# ---------------------------------------------------------------------------
# The DoD flow, runnable only against a live kit with runtime + engine + model
# ---------------------------------------------------------------------------
@pytest.mark.skipif(
    not (LIVE_BASE_URL and LIVE_ENGINE_ID),
    reason=(
        'requires an externally managed live kit with a connected Plugin Runtime, an '
        'installed Knowledge Engine and an embedding model; set '
        'SKYBOT_TEST_KB_LIVE_BASE_URL=http://127.0.0.1:8825, '
        'SKYBOT_TEST_KB_ENGINE_ID=langbot-team/LangRAG and '
        'SKYBOT_TEST_KB_CREATION_SETTINGS={"embedding_model_uuid":"<uuid>"}'
    ),
)
def test_full_ingestion_and_retrieval() -> None:
    """Create -> ingest a short text -> retrieve a real hit -> delete (live kit).

    Preconditions (see ``markdown/skybot-kit-kb.md`` §8.1): an external Plugin
    Runtime connected to the live kit, an installed Knowledge Engine plugin, and
    an embedding model usable by that engine (for example an OpenAI-compatible
    embedding provider configured in the kit).
    """

    live = KnowledgeClient(LIVE_BASE_URL)
    engines = live.list_engines()
    assert engines, (
        'the live kit exposes no Knowledge Engine: connect the Plugin Runtime and install '
        'the engine plugin first'
    )
    installed_ids = [str(engine.get('plugin_id')) for engine in engines]
    assert LIVE_ENGINE_ID in installed_ids, (
        f'engine {LIVE_ENGINE_ID!r} is not installed on {LIVE_BASE_URL}; '
        f'available engines: {installed_ids!r}'
    )

    creation_settings: dict[str, Any] = {}
    if LIVE_CREATION_SETTINGS:
        creation_settings = json.loads(LIVE_CREATION_SETTINGS)

    kb_uuid = live.create_base(
        f'kb-full-probe-{int(time.time())}',
        LIVE_ENGINE_ID,
        creation_settings=creation_settings,
        retrieval_settings={'top_k': 5},
    )
    try:
        stored = live.store_document(
            kb_uuid,
            PROBE_DOCUMENT_NAME,
            PROBE_DOCUMENT_TEXT,
            timeout=240,
        )
        file_row = stored.get('file') or {}
        assert file_row.get('status') == 'completed', file_row
        assert file_row.get('engine_document_id'), file_row

        files = live.list_files(kb_uuid)
        assert len(files) == 1, files

        results = live.retrieve(kb_uuid, 'quick brown fox', top_k=5)
        assert results, 'retrieval returned no hits for an ingested document'
        texts = [live.result_text(result) for result in results]
        assert any('quick brown fox' in text.lower() for text in texts), texts
        assert all(result.get('id') for result in results), results
        print(
            '\nretrieval hits: '
            + json.dumps(
                [
                    {
                        'text': live.result_text(result)[:200],
                        'score': result.get('score'),
                        'distance': result.get('distance'),
                    }
                    for result in results
                ],
                ensure_ascii=False,
            )
        )
    finally:
        _delete_quietly(live, kb_uuid)
