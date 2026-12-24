"""Smoke tests for the extracted skybot-kit distribution.

The checks are **capability aware**: the two plugin-dependent areas
(``knowledge/bases`` and ``extensions``) legitimately answer ``503
plugin_runtime_not_connected`` when the kernel has no plugin runtime, and ``200``
once the Core-managed stdio plugin runtime connects.

So the module boots one kernel process, reads
``/healthz -> resources.runtimes.plugin_runtime_connected`` and asserts the
expected behaviour for that capability — a 503 in a runtime-less environment is
an assertion, not a skip.

Environment knobs:

``SKYBOT_TEST_RUNTIME_ROOT``
    Runtime root to reuse (default ``%TEMP%/skybot-smoke-runtime``).
``SKYBOT_TEST_STARTUP_TIMEOUT``
    Seconds to wait for ``/healthz`` (default 360; cold start takes ~2 min).
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path

import pytest

KIT_ROOT = Path(__file__).resolve().parent.parent
STARTUP_TIMEOUT_SECONDS = float(os.environ.get('SKYBOT_TEST_STARTUP_TIMEOUT', '360'))

# The four areas that never depend on the plugin runtime.
CORE_AREA_PREFIXES = {
    'dashboard': '/api/v1/monitoring/overview',
    'scheduler': '/api/v1/schedules',
    'bots': '/api/v1/platform/bots',
    'pipeline': '/api/v1/pipelines',
}

# Routes served by the plugin runtime; 503 plugin_runtime_not_connected is correct
# when it is absent.
PLUGIN_AREA_PREFIXES = {
    'knowledge': '/api/v1/knowledge/bases',
    'extensions': '/api/v1/extensions',
}


def _runtime_root() -> Path:
    override = os.environ.get('SKYBOT_TEST_RUNTIME_ROOT', '').strip()
    if override:
        return Path(override).expanduser()
    return Path(tempfile.gettempdir()) / 'skybot-smoke-runtime'


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return int(sock.getsockname()[1])


def _http_json(url: str, timeout: float = 15.0) -> tuple[int, dict | None]:
    """Return ``(status, decoded_json_or_None)``; connection/HTTP errors are not raised.

    A refused connection means "the server has not bound yet", so it maps to
    status ``0`` and lets the start-up poll retry instead of aborting the fixture.
    """
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            raw = response.read()
            status = response.status
    except urllib.error.HTTPError as error:
        raw = error.read()
        status = error.code
    except (urllib.error.URLError, ConnectionError, TimeoutError, OSError):
        return 0, None
    try:
        payload = json.loads(raw.decode('utf-8', errors='replace'))
    except (json.JSONDecodeError, UnicodeDecodeError):
        payload = None
    return status, payload


def _log_tail(log_path: Path, lines: int = 40) -> str:
    try:
        content = log_path.read_text(encoding='utf-8', errors='replace').splitlines()
    except OSError:
        return '<no log>'
    return '\n'.join(content[-lines:])


def _terminate(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    if sys.platform == 'win32':
        subprocess.run(['taskkill', '/F', '/T', '/PID', str(proc.pid)], capture_output=True, check=False)
    else:
        proc.terminate()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:  # pragma: no cover - defensive
        proc.kill()
        proc.wait(timeout=10)


@pytest.fixture(scope='module')
def smoke_server() -> Iterator[tuple[str, dict]]:
    """Boot one kernel process and yield ``(base_url, capability)``."""
    runtime_root = _runtime_root()
    runtime_root.mkdir(parents=True, exist_ok=True)
    port = _free_port()
    base_url = f'http://127.0.0.1:{port}'
    log_path = runtime_root / f'pytest-smoke-{port}.log'
    log_file = log_path.open('w', encoding='utf-8')

    argv = [
        sys.executable,
        '-m',
        'skybot_kit.cli',
        'serve',
        '--no-ui',
        '--runtime-root',
        str(runtime_root),
        '--port',
        str(port),
    ]
    creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == 'win32' else 0
    proc = subprocess.Popen(
        argv,
        cwd=str(runtime_root),
        stdout=log_file,
        stderr=subprocess.STDOUT,
        creationflags=creationflags,
    )

    def _healthz() -> dict | None:
        status, payload = _http_json(f'{base_url}/healthz')
        return payload if status == 200 else None

    try:
        deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise AssertionError(
                    f'kernel exited with code {proc.returncode} before binding {base_url}\n'
                    f'--- {log_path} ---\n{_log_tail(log_path)}'
                )
            if _healthz() is not None:
                break
            time.sleep(2)
        else:
            raise AssertionError(
                f'kernel did not answer /healthz within {STARTUP_TIMEOUT_SECONDS:.0f}s\n'
                f'--- {log_path} ---\n{_log_tail(log_path)}'
            )

        payload = _healthz() or {}
        runtimes = payload.get('resources', {}).get('runtimes', {}) or {}
        capability = {
            'plugin_runtime_connected': bool(runtimes.get('plugin_runtime_connected')),
            'runtimes': runtimes,
        }
        yield base_url, capability
    finally:
        _terminate(proc)
        log_file.close()


def test_healthz_reports_runtime_resources(smoke_server: tuple[str, dict]) -> None:
    base_url, capability = smoke_server
    status, payload = _http_json(f'{base_url}/healthz')
    assert status == 200
    assert payload is not None and payload['code'] == 0
    resources = payload['resources']
    # `runtimes` is produced by Application.get_runtime_resource_stats().
    runtimes = resources['runtimes']
    assert isinstance(runtimes, dict)
    for key in ('plugin_runtime_connected', 'bots', 'pipelines', 'knowledge_bases'):
        assert key in runtimes, f'{key} missing from /healthz resources.runtimes'
    assert isinstance(resources['asyncio_tasks'], int)
    assert capability['plugin_runtime_connected'] == bool(runtimes['plugin_runtime_connected'])


@pytest.mark.parametrize('area,path', sorted(CORE_AREA_PREFIXES.items()))
def test_core_area_prefix_returns_200(smoke_server: tuple[str, dict], area: str, path: str) -> None:
    base_url, _capability = smoke_server
    status, payload = _http_json(f'{base_url}{path}')
    assert status == 200, f'{area} route {path} answered {status}: {payload!r}'
    assert payload is not None and payload.get('code') == 0, f'{area} answered a non-zero envelope: {payload!r}'


@pytest.mark.parametrize('area,path', sorted(PLUGIN_AREA_PREFIXES.items()))
def test_plugin_area_matches_runtime_capability(
    smoke_server: tuple[str, dict], area: str, path: str
) -> None:
    base_url, capability = smoke_server
    status, payload = _http_json(f'{base_url}{path}')

    if capability['plugin_runtime_connected']:
        assert status == 200, (
            f'{area} route {path} must be 200 while the plugin runtime is connected, got {status}: {payload!r}'
        )
        assert payload is not None and payload.get('code') == 0, f'{area} answered a non-zero envelope: {payload!r}'
        return

    # No plugin runtime: 503 plugin_runtime_not_connected is the documented,
    # expected behaviour — assert it explicitly instead of skipping.
    assert status == 503, (
        f'{area} route {path} must answer 503 while no plugin runtime is connected, got {status}: {payload!r}'
    )
    blob = json.dumps(payload, ensure_ascii=False) if payload is not None else ''
    assert 'plugin_runtime_not_connected' in blob, (
        f'{area} 503 body should carry plugin_runtime_not_connected, got: {blob[:300]!r}'
    )
