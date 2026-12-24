"""Pipeline (processor) feature tests for the extracted skybot-kit distribution.

Owns its instance: unless a kit is already answering on ``SKYBOT_TEST_BASE_URL``
or ``http://127.0.0.1:8824`` it boots one with
``serve --runtime-root F:\\work\\wechat\\temp\\skybot-pipeline --port 8824`` and
kills the whole process tree afterwards. The runtime root is deliberately
*reused* across runs (a cold root needs ~2 minutes); set
``SKYBOT_TEST_PIPELINE_FRESH=1`` to wipe it first.

Zero credentials are mandatory (kit default ``auth.mode: none``): every request
below goes through :class:`skybot_kit.client.KitClient` with neither
``Authorization`` nor ``X-API-Key``. A 401 anywhere is a defect; this file has no
token fallback.

Plugin runtime: the development sandbox forbids ``create_subprocess_exec``, so
the bundled Plugin Runtime can never connect and no Agent Runner is registered.
The suite therefore runs the kernel with ``PLUGIN__ENABLE=false`` by default
(same switch as ``tests/test_noauth.py``). A debug run is still real -- it walks
the pipeline stages, records the execution and returns the failure -- and the
assertions check that the failure is the *expected missing Runner dependency*
(``no runner selected`` / ``Agent runner not found``), not a code defect.

Environment
-----------
``SKYBOT_TEST_BASE_URL``               reuse this base URL (else port 8824).
``SKYBOT_TEST_PIPELINE_PORT``          port to boot (default ``8824``).
``SKYBOT_TEST_PIPELINE_RUNTIME_ROOT``  runtime root (default ``temp\\skybot-pipeline``).
``SKYBOT_TEST_STARTUP_TIMEOUT``        boot budget seconds (default ``420``).
``SKYBOT_TEST_PIPELINE_REUSE``         ``0`` forces a private instance even if one is up.
``SKYBOT_TEST_PIPELINE_FRESH``         ``1`` wipes the runtime root before boot.
``SKYBOT_TEST_PIPELINE_PLUGINS``       ``1`` keeps the upstream plugin default.

Run with the kit virtualenv::

    skybot-kit\\.venv\\Scripts\\python.exe -m pytest tests/test_pipeline.py -q -s
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid as uuid_module
from pathlib import Path

import pytest

from authhelper import open_client, wait_for_health
from skybot_kit.client import KitApiError
from skybot_kit.clients.pipeline import PIPELINES_PREFIX, PipelineClient, minimal_config

KIT_ROOT = Path(__file__).resolve().parent.parent
RUNTIME_ROOT = Path(
    os.environ.get('SKYBOT_TEST_PIPELINE_RUNTIME_ROOT', r'F:\work\wechat\temp\skybot-pipeline')
)
PORT = int(os.environ.get('SKYBOT_TEST_PIPELINE_PORT', '8824'))
BASE_URL = (
    os.environ.get('SKYBOT_TEST_BASE_URL', '').strip().rstrip('/') or f'http://127.0.0.1:{PORT}'
)
STARTUP_TIMEOUT = float(os.environ.get('SKYBOT_TEST_STARTUP_TIMEOUT', '420'))
REUSE_RUNNING = os.environ.get('SKYBOT_TEST_PIPELINE_REUSE', '1').strip() != '0'
FRESH_RUNTIME_ROOT = os.environ.get('SKYBOT_TEST_PIPELINE_FRESH', '0').strip() == '1'
PLUGINS_ENABLED = os.environ.get('SKYBOT_TEST_PIPELINE_PLUGINS', '0').strip() == '1'

#: Facts captured from the real run and printed for the report.
OBSERVED: dict[str, object] = {}


def _health_status(base_url: str) -> int | None:
    try:
        with urllib.request.urlopen(f'{base_url}/healthz', timeout=3) as response:
            return int(response.status)
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
        return None


class ServerHarness:
    """Start/stop one kit process, or attach to an already running instance."""

    def __init__(self) -> None:
        self.base_url = BASE_URL
        self.runtime_root = RUNTIME_ROOT
        self.proc: subprocess.Popen[bytes] | None = None
        self.log_path: Path | None = None
        self.owned = False
        self._log_file = None

    # -- lifecycle ----------------------------------------------------------
    def attach_or_start(self) -> None:
        if REUSE_RUNNING and _health_status(self.base_url) == 200:
            self.owned = False
            return
        if FRESH_RUNTIME_ROOT:
            shutil.rmtree(self.runtime_root, ignore_errors=True)
        self.runtime_root.mkdir(parents=True, exist_ok=True)
        self.log_path = self.runtime_root / f'pytest-pipeline-{int(time.time())}.log'
        self._log_file = self.log_path.open('wb')
        env = os.environ.copy()
        # Upstream generic env override: keep or disable the plugin runtime
        # without editing config.yaml (this sandbox cannot start it anyway).
        env['PLUGIN__ENABLE'] = 'true' if PLUGINS_ENABLED else 'false'
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == 'win32' else 0
        self.proc = subprocess.Popen(
            [
                sys.executable,
                '-u',
                '-m',
                'skybot_kit.cli',
                'serve',
                '--runtime-root',
                str(self.runtime_root),
                '--port',
                str(PORT),
            ],
            cwd=str(KIT_ROOT),
            stdout=self._log_file,
            stderr=subprocess.STDOUT,
            env=env,
            creationflags=creationflags,
        )
        self.owned = True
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

    # -- helpers ------------------------------------------------------------
    def log_tail(self, lines: int = 60) -> str:
        if self.log_path is None or not self.log_path.is_file():
            return '<external instance or no log>'
        content = self.log_path.read_text(encoding='utf-8', errors='replace').splitlines()
        return '\n'.join(content[-lines:])


@pytest.fixture(scope='module')
def harness() -> ServerHarness:
    server = ServerHarness()
    server.attach_or_start()
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture(scope='module')
def pipelines(harness: ServerHarness) -> PipelineClient:
    return PipelineClient(harness.base_url)


# ---------------------------------------------------------------------------
# Surface: zero credentials, metadata
# ---------------------------------------------------------------------------
def test_zero_credential_access(harness: ServerHarness) -> None:
    """The feature answers with no ``Authorization`` / ``X-API-Key`` header."""

    raw = open_client(harness.base_url)
    response = raw.get(PIPELINES_PREFIX)
    assert response.status == 200, f'{PIPELINES_PREFIX} answered {response.status}'
    assert response.code == 0, f'unexpected envelope: {response.body!r}'
    assert not raw.has_authorization_header(), 'the test client must stay credential-free'
    assert isinstance(response.data['pipelines'], list)


def test_pipeline_metadata(pipelines: PipelineClient) -> None:
    """The config schema exposes the three pipeline sections."""

    sections = pipelines.metadata()
    names = {section.get('name') for section in sections}
    assert names == {'ai', 'speech', 'output'}, names
    ai = next(section for section in sections if section['name'] == 'ai')
    runner_stage = next(stage for stage in ai['stages'] if stage['name'] == 'runner')
    runner_fields = {field['name'] for field in runner_stage['config']}
    assert 'id' in runner_fields and 'group-context' in runner_fields


# ---------------------------------------------------------------------------
# Lifecycle: create -> list -> get -> update -> run -> records -> copy -> delete
# ---------------------------------------------------------------------------
def test_pipeline_lifecycle_with_real_run(pipelines: PipelineClient) -> None:
    """One real processor lifecycle, including a debug run and its trace."""

    created: list[str] = []
    name = f'pytest-pipeline-{uuid_module.uuid4().hex[:8]}'
    renamed = f'{name}-renamed'
    try:
        # 1) create -------------------------------------------------------
        pipeline_uuid = pipelines.create(
            name,
            description='skybot-kit pipeline test',
            config=minimal_config(),
        )
        created.append(pipeline_uuid)
        OBSERVED['uuid'] = pipeline_uuid
        assert isinstance(pipeline_uuid, str) and len(pipeline_uuid) == 36, pipeline_uuid

        # 2) detail: the stored shape is real, not an echo of the request ---
        detail = pipelines.get(pipeline_uuid)
        assert detail is not None
        assert detail['uuid'] == pipeline_uuid
        assert detail['name'] == name
        assert detail['description'] == 'skybot-kit pipeline test'
        assert set(detail['config']) >= {'ai', 'output'}
        # The kernel owns the stage chain and ignores caller-provided stages:
        # stage names come from its `default_stage_order`.
        stages = detail['stages']
        assert isinstance(stages, list) and len(stages) >= 2, stages
        for required in ('MessageProcessor', 'SendResponseBackStage'):
            assert required in stages, f'{required} missing from {stages}'

        # 3) list -----------------------------------------------------------
        listed = pipelines.list()
        assert any(item['uuid'] == pipeline_uuid for item in listed), 'created pipeline not listed'

        # 4) update ---------------------------------------------------------
        ignored = pipelines.update(pipeline_uuid, name=renamed, description='updated by pytest')
        assert isinstance(ignored, list), ignored
        updated = pipelines.get(pipeline_uuid)
        assert updated is not None
        assert updated['name'] == renamed
        assert updated['description'] == 'updated by pytest'
        # `stages` / `is_default` are protected and must not change.
        assert updated['stages'] == stages

        # 5) extension preferences round-trip -------------------------------
        extensions = pipelines.get_extensions(pipeline_uuid)
        assert isinstance(extensions.get('bound_plugins'), list), extensions
        pipelines.update_extensions(pipeline_uuid, bound_plugins=[], enable_all_plugins=True)
        after = pipelines.get_extensions(pipeline_uuid)
        assert after['bound_plugins'] == []

        # 6) real debug run --------------------------------------------------
        run = pipelines.run(pipeline_uuid, 'hello from skybot-kit pytest')
        OBSERVED['run'] = run
        assert run['pipeline_uuid'] == pipeline_uuid, run
        assert run['query_id'], run
        assert run['session_id'], run
        assert run['status'] in {'completed', 'failed'}, run
        assert isinstance(run['replies'], list), run
        if run['status'] != 'completed':
            # No plugin runtime -> no Agent Runner. This must be reported as
            # the missing dependency by the kernel, not swallowed.
            assert run.get('error'), f"failed run without error: {run}"
            lowered = json.dumps(run, ensure_ascii=False).lower()
            assert 'runner' in lowered, f'unexpected failure reason: {run}'

        # 7) run record / trace from the monitoring REST read path ----------
        execution = pipelines.wait_for_execution(
            pipeline_uuid,
            execution_id=run.get('message_id') or None,
            timeout=20,
        )
        assert execution is not None, 'the debug run left no execution record'
        OBSERVED['execution'] = execution
        assert execution['source'] == 'pipeline', execution
        assert execution['target_id'] == pipeline_uuid, execution
        assert execution['status'] in {'success', 'error', 'pending'}, execution

        trace = pipelines.execution(execution['id'])
        OBSERVED['trace'] = {
            'source': trace.get('source'),
            'status': trace.get('row', {}).get('status'),
            'counts': trace.get('counts'),
            'errors': trace.get('errors'),
        }
        assert trace['source'] == 'pipeline', trace
        assert trace['row']['id'] == execution['id']
        assert isinstance(trace.get('pages'), dict)
        if run['status'] == 'failed':
            errors = trace.get('errors') or []
            assert errors, 'failed run must leave an error entry on its trace'
            serialized = json.dumps(errors, ensure_ascii=False).lower()
            assert 'runner' in serialized, f'trace does not explain the missing Runner: {errors}'

        # 8) copy -----------------------------------------------------------
        copied = pipelines.copy(pipeline_uuid)
        copy_uuid = copied['uuid']
        created.append(copy_uuid)
        assert copy_uuid != pipeline_uuid
        copy_detail = pipelines.get(copy_uuid)
        assert copy_detail is not None
        assert copy_detail['name'] == f'{renamed} (Copy)'

        # 9) delete ---------------------------------------------------------
        assert pipelines.delete(pipeline_uuid) is True
        assert pipelines.get(pipeline_uuid) is None
        assert all(item['uuid'] != pipeline_uuid for item in pipelines.list())
        status, payload = pipelines.raw_get(f'{PIPELINES_PREFIX}/{pipeline_uuid}')
        assert status == 404, (status, payload)
        assert payload.get('code') == -1, payload
    finally:
        for pipeline_uuid in created:
            try:
                pipelines.delete(pipeline_uuid)
            except KitApiError:
                pass


def test_unknown_pipeline_is_404(pipelines: PipelineClient) -> None:
    """A missing id is an explicit 404 instead of an empty 200."""

    missing = str(uuid_module.uuid4())
    status, payload = pipelines.raw_get(f'{PIPELINES_PREFIX}/{missing}')
    assert status == 404, (status, payload)
    assert payload.get('msg') == 'pipeline not found', payload
