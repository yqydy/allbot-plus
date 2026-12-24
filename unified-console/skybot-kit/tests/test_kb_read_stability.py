"""Knowledge-base read-path stability regressions.

The file list is polled every 3s by the console. It must not depend on the
plugin runtime (engine capability enrichment) and must not take the ingestion
admission lock / issue a write when there is nothing to reconcile.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

KIT_ROOT = Path(__file__).resolve().parents[1]
if str(KIT_ROOT) not in sys.path:
    sys.path.insert(0, str(KIT_ROOT))

from skybot.pkg.api.http.service.knowledge import KnowledgeService  # noqa: E402
from skybot.pkg.rag.knowledge.kbmgr import RuntimeKnowledgeBase  # noqa: E402
from skybot.pkg.vector.mgr import VectorDBManager  # noqa: E402
from skybot.pkg.workspace.errors import WorkspaceNotFoundError  # noqa: E402


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def first(self):
        return self._rows[0] if self._rows else None

    def all(self):
        return list(self._rows)


class _Persistence:
    def __init__(self, results):
        self._results = list(results)
        self.calls = []

    async def execute_async(self, statement, *args, **kwargs):
        self.calls.append(statement)
        return self._results.pop(0) if self._results else _Result([])

    def serialize_model(self, model, value):
        return value


class _Logger:
    def info(self, *args, **kwargs):
        pass

    def warning(self, *args, **kwargs):
        pass

    def error(self, *args, **kwargs):
        pass


class _ForbiddenLock:
    async def __aenter__(self):
        raise AssertionError('admission lock must not be taken for an empty reconcile')

    async def __aexit__(self, *exc):
        return False


def _run(coro):
    return asyncio.run(coro)


def _async_return(value):
    async def fn(*args, **kwargs):
        return value

    return fn


def test_file_list_reads_database_without_plugin_runtime_enrichment():
    persistence = _Persistence(
        [
            _Result([('kb-1',)]),
            _Result([{'uuid': 'file-1', 'file_name': 'a.txt', 'status': 'completed'}]),
        ]
    )
    service = KnowledgeService(
        SimpleNamespace(persistence_mgr=persistence, rag_mgr=None)
    )

    async def forbidden(*args, **kwargs):
        raise AssertionError('file list must not request engine-enriched KB details')

    service.get_knowledge_base = forbidden

    files = _run(service.get_files_by_knowledge_base('workspace-1', 'kb-1'))
    assert files == [{'uuid': 'file-1', 'file_name': 'a.txt', 'status': 'completed'}]
    assert len(persistence.calls) == 2
    sql = ' '.join(str(stmt) for stmt in persistence.calls)
    assert 'knowledge_bases' in sql
    assert 'knowledge_base_files' in sql


def test_file_list_rejects_missing_knowledge_base_without_plugin_call():
    persistence = _Persistence([_Result([])])
    service = KnowledgeService(
        SimpleNamespace(persistence_mgr=persistence, rag_mgr=None)
    )
    with pytest.raises(WorkspaceNotFoundError):
        _run(service.get_files_by_knowledge_base('workspace-1', 'missing'))
    assert len(persistence.calls) == 1


def test_reconcile_fast_path_skips_lock_and_write_without_pending_files():
    persistence = _Persistence([_Result([])])
    runtime_kb = object.__new__(RuntimeKnowledgeBase)
    context = SimpleNamespace(
        workspace_uuid='workspace-1',
        instance_uuid='instance-1',
        placement_generation=1,
    )
    runtime_kb.ap = SimpleNamespace(persistence_mgr=persistence)
    runtime_kb.knowledge_base_entity = SimpleNamespace(
        uuid='kb-1', workspace_uuid='workspace-1'
    )
    runtime_kb.execution_context = context
    runtime_kb._assert_execution_context = _async_return(None)
    runtime_kb.ingestion_admission_lock = _ForbiddenLock()

    _run(RuntimeKnowledgeBase.reconcile_interrupted_ingestions(runtime_kb, context))
    assert len(persistence.calls) == 1


def test_vector_backend_can_be_initialized_eagerly(tmp_path):
    ap = SimpleNamespace(
        logger=_Logger(),
        instance_config=SimpleNamespace(
            data={
                'vdb': {
                    'use': 'sqlite',
                    'sqlite': {'path': str(tmp_path / 'vectors.sqlite3')},
                }
            }
        ),
    )
    manager = VectorDBManager(ap)

    async def exercise():
        await manager.initialize()
        assert manager.vector_db is not None
        await manager.shutdown()

    _run(exercise())


def test_build_app_initializes_vector_backend_at_startup():
    source = (
        KIT_ROOT
        / 'skybot'
        / 'pkg'
        / 'core'
        / 'stages'
        / 'build_app.py'
    ).read_text(encoding='utf-8')
    assert 'await vectordb_mgr_inst.initialize()' in source
