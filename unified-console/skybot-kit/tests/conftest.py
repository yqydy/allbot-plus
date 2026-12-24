"""Shared fixtures for the skybot-kit smoke tests.

The kernel is exercised as a real process, exactly the way an integrator runs
it: ``python -m skybot_kit.cli serve --runtime-root <dir> --port <port>``.

Cold start (empty runtime root) creates the SQLite schema, runs the Alembic
migrations, downloads the tiktoken cache and syncs the model catalogue, so the
fixture allows several minutes. The runtime root is stable across runs (see
``SKYBOT_TEST_RUNTIME_ROOT``), which makes subsequent runs much faster.
"""

from __future__ import annotations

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
HEALTH_POLL_INTERVAL_SECONDS = 2.0


def _runtime_root() -> Path:
    override = os.environ.get('SKYBOT_TEST_RUNTIME_ROOT', '').strip()
    if override:
        return Path(override).expanduser()
    return Path(tempfile.gettempdir()) / 'skybot-pytest-runtime'


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return int(sock.getsockname()[1])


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
        # /T also stops the plugin-runtime child process started by the kernel.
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


@pytest.fixture(scope='session')
def server() -> Iterator[str]:
    """Boot one kernel process for the whole test session and yield its URL."""
    runtime_root = _runtime_root()
    runtime_root.mkdir(parents=True, exist_ok=True)
    port = _free_port()
    base_url = f'http://127.0.0.1:{port}'
    log_path = runtime_root / f'pytest-server-{port}.log'
    log_file = log_path.open('w', encoding='utf-8')

    creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == 'win32' else 0
    proc = subprocess.Popen(
        [
            sys.executable,
            '-m',
            'skybot_kit.cli',
            'serve',
            '--runtime-root',
            str(runtime_root),
            '--port',
            str(port),
        ],
        cwd=str(runtime_root),
        stdout=log_file,
        stderr=subprocess.STDOUT,
        creationflags=creationflags,
    )

    deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
    last_error: Exception | None = None
    try:
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise AssertionError(
                    f'kernel exited with code {proc.returncode} before binding {base_url}\n'
                    f'--- {log_path} ---\n{_log_tail(log_path)}'
                )
            try:
                with urllib.request.urlopen(f'{base_url}/healthz', timeout=5) as response:
                    if response.status == 200:
                        break
            except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
                last_error = error
            time.sleep(HEALTH_POLL_INTERVAL_SECONDS)
        else:
            raise AssertionError(
                f'kernel did not answer /healthz within {STARTUP_TIMEOUT_SECONDS:.0f}s '
                f'(last error: {last_error!r})\n--- {log_path} ---\n{_log_tail(log_path)}'
            )
        yield base_url
    finally:
        _terminate(proc)
        log_file.close()
