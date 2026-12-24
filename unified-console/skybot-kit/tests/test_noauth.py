"""No-auth acceptance tests for the extracted skybot-kit distribution.

Proves the kit's default ``auth.mode: none`` really serves the six feature areas
with **zero credentials** (no ``Authorization``, no ``X-API-Key``), that the
synthetic default Account/Workspace is a live tenant scope (reads return
``code=0`` and a scheduled-task write round-trips), that ``/api/v1/user/info``
answers with the default Account, and that ``auth.mode: required`` restores the
upstream ``401`` behaviour.

The suite owns its server: it wipes ``SKYBOT_TEST_NOAUTH_RUNTIME_ROOT`` (default
``F:\\work\\wechat\\temp\\skybot-noauth``), boots ``skybot serve`` on
``SKYBOT_TEST_PORT`` (default 8790) and kills the whole process tree afterwards.
A cold boot needs ~2 minutes (Alembic migrations, tiktoken cache, model
catalogue), hence the generous health timeout.

Because the development sandbox forbids ``create_subprocess_exec``, the bundled
Plugin Runtime can never connect there, and the two plugin-dependent areas
(``knowledge/bases``, ``extensions``) answer ``503 plugin_runtime_not_connected``
even though authentication passed. The suite therefore runs the kernel with
``PLUGIN__ENABLE=false`` by default, which lets all six areas answer real
business data. Set ``SKYBOT_TEST_NOAUTH_PLUGINS=1`` to keep the upstream default
and verify that those two areas fail with the documented runtime error instead
of an auth error.

Run with the kit virtualenv::

    skybot-kit\\.venv\\Scripts\\python.exe -m pytest tests/test_noauth.py -v -s

Environment
-----------
``SKYBOT_TEST_NOAUTH_RUNTIME_ROOT``  runtime root to wipe/reuse.
``SKYBOT_TEST_PORT``                 fixed port (default 8790).
``SKYBOT_TEST_STARTUP_TIMEOUT``      boot budget in seconds (default 360).
``SKYBOT_TEST_NOAUTH_PLUGINS``       ``1`` keeps plugins enabled (default ``0``).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from authhelper import AREA_PREFIXES, open_client, wait_for_health

KIT_ROOT = Path(__file__).resolve().parent.parent
RUNTIME_ROOT = Path(
    os.environ.get(
        'SKYBOT_TEST_NOAUTH_RUNTIME_ROOT',
        r'F:\work\wechat\temp\skybot-noauth',
    )
)
PORT = int(os.environ.get('SKYBOT_TEST_PORT', '8790'))
BASE_URL = os.environ.get('SKYBOT_TEST_BASE_URL', '').strip().rstrip('/') or f'http://127.0.0.1:{PORT}'
STARTUP_TIMEOUT = float(os.environ.get('SKYBOT_TEST_STARTUP_TIMEOUT', '360'))
DEFAULT_ACCOUNT_EMAIL = 'admin@skybot.local'
#: The sandbox used to develop this extraction forbids ``create_subprocess_exec``,
#: so the plugin runtime can never connect. The suite disables plugins by default
#: to exercise the full HTTP surface; set ``SKYBOT_TEST_NOAUTH_PLUGINS=1`` to keep
#: the upstream default and observe the documented 503 on plugin-dependent areas.
PLUGINS_ENABLED = os.environ.get('SKYBOT_TEST_NOAUTH_PLUGINS', '0').strip() == '1'

#: Real status codes seen in the default (no-auth) mode, printed for the report.
OBSERVED_NOAUTH_STATUS: dict[str, int] = {}
OBSERVED_REQUIRED_STATUS: dict[str, int] = {}

#: Feature areas whose GET needs a connected Plugin Runtime upstream.
PLUGIN_RUNTIME_AREAS = frozenset({'kb', 'extensions'})


def _patch_config(
    root: Path,
    *,
    mode: str | None = None,
) -> None:
    """Merge ``auth.mode`` into ``data/config.yaml`` (the file must already exist)."""

    import yaml

    path = root / 'data' / 'config.yaml'
    if not path.is_file():
        raise AssertionError(f'{path} does not exist yet; boot once before patching')
    data = yaml.safe_load(path.read_text(encoding='utf-8')) or {}
    if not isinstance(data, dict):
        raise AssertionError(f'{path} is not a YAML mapping')
    if mode is not None:
        data.setdefault('auth', {})['mode'] = mode
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding='utf-8')


class ServerHarness:
    """Start/stop one ``skybot serve`` process against a shared runtime root."""

    def __init__(self, root: Path = RUNTIME_ROOT, port: int = PORT) -> None:
        self.root = root
        self.port = port
        self.base_url = BASE_URL
        self.proc: subprocess.Popen[bytes] | None = None
        self.log_path: Path | None = None
        self._log_file = None

    # -- lifecycle ----------------------------------------------------------
    def start(
        self,
        *,
        mode: str | None = None,
        fresh: bool = False,
        plugins_enabled: bool | None = None,
    ) -> None:
        self.stop()
        if fresh:
            shutil.rmtree(self.root, ignore_errors=True)
        self.root.mkdir(parents=True, exist_ok=True)
        if mode is not None:
            _patch_config(self.root, mode=mode)

        self.log_path = self.root / f'pytest-noauth-{int(time.time())}.log'
        self._log_file = self.log_path.open('wb')
        env = os.environ.copy()
        # The switch test must exercise auth.mode in config.yaml, so the env
        # override must not leak into the child process.
        env.pop('SKYBOT_AUTH_MODE', None)
        if plugins_enabled is not None:
            # Upstream config env override (the generic NAME__KEY mechanism):
            # no config file surgery is needed, and the kernel logs it.
            env['PLUGIN__ENABLE'] = 'true' if plugins_enabled else 'false'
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

    # -- helpers ------------------------------------------------------------
    def log_tail(self, lines: int = 40) -> str:
        if self.log_path is None or not self.log_path.is_file():
            return '<no log>'
        content = self.log_path.read_text(encoding='utf-8', errors='replace').splitlines()
        return '\n'.join(content[-lines:])

    def log_text(self) -> str:
        if self.log_path is None or not self.log_path.is_file():
            return ''
        return self.log_path.read_text(encoding='utf-8', errors='replace')


@pytest.fixture(scope='module')
def harness():
    """Boot one fresh kernel in the default (no-auth) mode for the whole module."""

    server = ServerHarness()
    server.start(fresh=True, plugins_enabled=PLUGINS_ENABLED)
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture(scope='module')
def client():
    return open_client(BASE_URL)


# ---------------------------------------------------------------------------
# Default mode: no credentials at all
# ---------------------------------------------------------------------------
def test_startup_logs_the_effective_mode(harness: ServerHarness) -> None:
    """The mode is reported once at boot so operators cannot misread it."""

    text = harness.log_text()
    assert 'skybot-kit auth mode: none' in text, f'auth mode line missing from log:\n{harness.log_tail(80)}'

    # The headless Account/Workspace is prepared by a startup task: it can log
    # a fraction of a second after /healthz answers, so poll briefly.
    deadline = time.monotonic() + 60
    while 'skybot-kit no-auth default identity ready' not in harness.log_text():
        if time.monotonic() >= deadline:
            break
        time.sleep(0.5)

    text = harness.log_text()
    assert 'skybot-kit no-auth default identity ready' in text, (
        f'headless bootstrap did not run at startup:\n{harness.log_tail(80)}'
    )


def test_six_prefixes_accept_zero_credentials(harness: ServerHarness, client) -> None:
    """No Authorization / X-API-Key header, and never a 401, on all six areas."""

    failures: list[str] = []
    for area, path in AREA_PREFIXES.items():
        response = client.get(path)
        OBSERVED_NOAUTH_STATUS[area] = response.status
        assert not client.has_authorization_header(), (
            f'the test client sent a credential header to {path}: {sorted(client.last_sent_header_names)}'
        )
        assert response.status != 401, f'{area} {path} answered 401 without credentials: {response.raw[:300]!r}'
        if response.status >= 500:
            failures.append(f'{area} {path} -> {response.status}')
    print('\nno-auth status codes: ' + json.dumps(OBSERVED_NOAUTH_STATUS, indent=None))
    assert not failures, f'protected prefixes answered 5xx in no-auth mode: {failures}'


def test_read_endpoints_return_business_data(harness: ServerHarness, client) -> None:
    """A 200 is not enough: the injected Workspace context must be usable."""

    for area, path in AREA_PREFIXES.items():
        response = client.get(path)
        payload = response.json()
        assert isinstance(payload, dict), f'{area} {path} did not return a JSON object: {response.raw[:300]!r}'
        if area in PLUGIN_RUNTIME_AREAS and payload.get('code') == 'plugin_runtime_not_connected':
            # With the upstream default (plugins enabled) these two handlers
            # fail closed when the Plugin Runtime never connected. That is an
            # environment limit, not an authentication failure: the request
            # reached the handler with a valid Workspace context.
            assert response.status == 503, f'{area} {path} -> {response.status}'
            assert not client.has_authorization_header()
            continue
        assert response.status == 200, f'{area} {path} -> {response.status} {response.raw[:400]!r}'
        assert payload.get('code') == 0, f'{area} {path} -> code={payload.get("code")} msg={payload.get("msg")!r}'
        assert isinstance(payload.get('data'), dict), f'{area} {path} -> data is not an object'


def test_user_info_returns_the_default_account(harness: ServerHarness, client) -> None:
    """ACCOUNT_TOKEN route: the React UI's auth probe must succeed (no /login bounce)."""

    response = client.get('/api/v1/user/info')
    assert response.status == 200, response.raw[:400]
    payload = response.json()
    assert payload.get('code') == 0, payload
    data = payload.get('data') or {}
    assert data.get('user') == DEFAULT_ACCOUNT_EMAIL, data
    assert data.get('account_uuid'), data
    assert data.get('account_type') == 'local', data


def test_workspace_current_is_resolved(harness: ServerHarness, client) -> None:
    """The UI's Workspace guard calls this before rendering /home."""

    response = client.get('/api/v1/workspaces/current')
    assert response.status == 200, response.raw[:400]
    payload = response.json()
    assert payload.get('code') == 0, payload
    workspace = ((payload.get('data') or {}).get('workspace') or {})
    assert workspace.get('uuid'), payload


def test_wizard_status_roundtrip(harness: ServerHarness, client) -> None:
    """``/system/info`` parses Authorization itself; no-auth must still see an identity.

    This is the gate the upstream WebUI uses to decide between ``/wizard`` and
    ``/home``: without the injected token the write below succeeded but the
    following ``/system/info`` read silently fell back to ``wizard_status=none``.
    """

    before = client.get('/api/v1/system/info')
    assert before.status == 200, before.raw[:400]
    before_status = (before.json().get('data') or {}).get('wizard_status')
    assert before_status == 'none', before.json()

    completed = client.post('/api/v1/system/wizard/completed', {'status': 'completed'})
    assert completed.status == 200, completed.raw[:400]
    assert completed.json().get('code') == 0, completed.json()

    after = client.get('/api/v1/system/info')
    assert after.status == 200, after.raw[:400]
    after_status = (after.json().get('data') or {}).get('wizard_status')
    assert after_status == 'completed', f'before={before_status!r} after={after_status!r}'


def test_self_authenticating_handlers_see_the_default_account(harness: ServerHarness, client) -> None:
    """Two handlers that parse ``Authorization`` directly must not degrade to anonymous.

    * ``GET /api/v1/system/info`` (AuthType.NONE) resolves Workspace metadata.
    * ``POST /api/v1/invitations/accept`` (AuthType.NONE) takes its *signed-in*
      branch: on an OSS deployment it refuses to create an invited local Account
      while a session is present (``409 invitation_logout_required``). Before the
      token injection it silently took the anonymous registration branch.
    """

    info = client.get('/api/v1/system/info')
    assert info.status == 200, info.raw[:400]
    data = info.json().get('data') or {}
    assert data.get('wizard_status') == 'completed', data

    accept = client.post('/api/v1/invitations/accept', {'token': 'not-a-real-invitation'})
    assert accept.status == 409, accept.raw[:400]
    assert accept.json().get('code') == 'invitation_logout_required', accept.json()


def test_schedule_write_roundtrip(harness: ServerHarness, client) -> None:
    """Create -> list -> get -> delete proves the tenant/Workspace scope is live."""

    name = f'noauth-probe-{int(time.time())}'
    created = client.post(
        '/api/v1/schedules',
        {
            'name': name,
            'schedule_type': 'interval',
            'interval_seconds': 3600,
            'action_spec': {
                'type': 'box_script',
                'language': 'python',
                'script_body': "print('skybot-kit noauth probe')",
            },
        },
    )
    assert created.status == 200, created.raw[:600]
    created_payload = created.json()
    assert created_payload.get('code') == 0, created_payload
    schedule_uuid = created_payload['data']['uuid']
    assert schedule_uuid

    listed = client.get('/api/v1/schedules')
    assert listed.status == 200, listed.raw[:400]
    schedules = (listed.json().get('data') or {}).get('schedules') or []
    assert any(item.get('uuid') == schedule_uuid for item in schedules), (
        f'created schedule {schedule_uuid} missing from {[item.get("uuid") for item in schedules]}'
    )

    fetched = client.get(f'/api/v1/schedules/{schedule_uuid}')
    assert fetched.status == 200, fetched.raw[:400]
    assert (fetched.json().get('data') or {}).get('uuid') == schedule_uuid

    deleted = client.delete(f'/api/v1/schedules/{schedule_uuid}')
    assert deleted.status == 200, deleted.raw[:400]
    assert (deleted.json().get('data') or {}).get('deleted') is True

    after = client.get(f'/api/v1/schedules/{schedule_uuid}')
    assert after.status == 200, after.raw[:400]
    assert after.json().get('data') is None, after.json()


def test_env_override_wins_over_config(monkeypatch) -> None:
    """``SKYBOT_AUTH_MODE`` must override ``auth.mode`` without a server boot."""

    from skybot_kit import noauth

    fake_ap = SimpleNamespace(instance_config=SimpleNamespace(data={'auth': {'mode': 'required'}}))
    monkeypatch.delenv('SKYBOT_AUTH_MODE', raising=False)
    assert noauth.resolve_auth_mode(fake_ap) == 'required'
    monkeypatch.setenv('SKYBOT_AUTH_MODE', 'none')
    assert noauth.resolve_auth_mode(fake_ap) == 'none'
    monkeypatch.setenv('SKYBOT_AUTH_MODE', 'bogus')
    assert noauth.resolve_auth_mode(fake_ap) == 'required'
    monkeypatch.delenv('SKYBOT_AUTH_MODE')
    assert noauth.resolve_auth_mode(SimpleNamespace(instance_config=SimpleNamespace(data={}))) == 'none'


# ---------------------------------------------------------------------------
# Required mode: the upstream 401 behaviour comes back
# ---------------------------------------------------------------------------
def test_required_mode_restores_401(harness: ServerHarness) -> None:
    """``auth.mode: required`` in config.yaml must re-enable token auth."""

    harness.start(mode='required')  # warm runtime root, same port
    harness_client = open_client(BASE_URL)
    failures: list[str] = []
    for area, path in AREA_PREFIXES.items():
        response = harness_client.get(path)
        OBSERVED_REQUIRED_STATUS[area] = response.status
        if response.status != 401:
            failures.append(f'{area} {path} -> {response.status}')
    print('\nrequired-mode status codes: ' + json.dumps(OBSERVED_REQUIRED_STATUS, indent=None))
    assert not failures, f'protected prefixes are still open in required mode: {failures}'

    user_info = harness_client.get('/api/v1/user/info')
    assert user_info.status == 401, f'/api/v1/user/info -> {user_info.status} {user_info.raw[:300]!r}'
    wizard = harness_client.post('/api/v1/system/wizard/completed', {'status': 'completed'})
    assert wizard.status == 401, f'/api/v1/system/wizard/completed -> {wizard.status} {wizard.raw[:300]!r}'
    # AuthType.NONE route: no injection in required mode, so it stays anonymous
    # even though the database already stores wizard_status=completed.
    system_info = harness_client.get('/api/v1/system/info')
    assert system_info.status == 200, system_info.raw[:300]
    assert (system_info.json().get('data') or {}).get('wizard_status') == 'none', system_info.json()
    assert 'auth mode: required' in harness.log_text(), harness.log_tail(80)
