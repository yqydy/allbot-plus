"""Scheduler (scheduled tasks) acceptance tests for the extracted kit.

Scope
-----
The suite exercises the **real** ``/api/v1/schedules`` surface of a running kit
process with zero credentials (``auth.mode: none``), and proves that the
scheduler kernel actually dispatches work — not only that CRUD succeeds:

1. create a ``cron`` task and prove ``next_run_at`` is computed by the parser;
2. create an ``interval`` task and prove the upstream 60-second floor;
3. create a ``once`` task due in a few seconds and wait for the *automatic*
   run record (``trigger_source='schedule'``, ``last_run_at`` written);
4. wait for the ``interval`` task to fire automatically (60 s, the minimum);
5. trigger a task manually (``trigger_source='manual'``) and wait for the run;
6. pause / resume / update and read every state back through the API;
7. restart the very same runtime root and prove the tasks are still listed
   (the SQLite database lives under the kit's own ``data/`` directory);
8. delete everything and prove the list has no residue.

Action type
-----------
``box_script`` is the only built-in executor that needs no Agent, Bot,
workflow or plugin. It still needs a Box backend to *succeed*; this sandbox
has none, so the run terminates as ``failed`` with ``error_code`` in
``{box_disabled, box_unavailable}``. The dispatch itself, the run row, its
timestamps and ``last_run_at`` are real — that is what the test asserts, and
it never mocks or bypasses the scheduler.

Environment
-----------
``SKYBOT_TEST_SCHEDULER_RUNTIME_ROOT``  runtime root (default
                                        ``<workspace>/temp/skybot-scheduler``).
``SKYBOT_TEST_SCHEDULER_PORT``          fixed port (default ``8822``).
``SKYBOT_TEST_STARTUP_TIMEOUT``         boot budget in seconds (default 420).
``SKYBOT_TEST_SCHEDULER_PLUGINS``       ``1`` keeps the plugin runtime enabled
                                        (default ``0``; the scheduler does not
                                        depend on it).
``SKYBOT_TEST_SCHEDULER_FRESH``         ``1`` wipes the runtime root first.

The development sandbox has no route to SkyBot Space, and the optional
model-catalogue / release-check / telemetry round-trips performed during boot
have no short timeout there (they can stall the boot for many minutes). The
harness therefore sets the kit's own documented switches
``SPACE__DISABLE_MODELS_SERVICE`` / ``SPACE__DISABLE_RELEASE_CHECK`` /
``SPACE__DISABLE_TELEMETRY`` to ``true``. They touch neither authentication nor
the scheduler; export them as ``false`` to exercise the upstream defaults.

Run with the kit virtualenv::

    .venv\\Scripts\\python.exe -m pytest tests/test_scheduler.py -v -s
"""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest

from authhelper import open_client, wait_for_health
from skybot_kit.client import KitApiError
from skybot_kit.clients.scheduler import (
    TERMINAL_RUN_STATUSES,
    SchedulerClient,
    parse_timestamp,
)

KIT_ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_ROOT = KIT_ROOT.parents[2]  # F:\work\wechat in this checkout
RUNTIME_ROOT = Path(
    os.environ.get('SKYBOT_TEST_SCHEDULER_RUNTIME_ROOT', str(WORKSPACE_ROOT / 'temp' / 'skybot-scheduler'))
)
PORT = int(os.environ.get('SKYBOT_TEST_SCHEDULER_PORT', '8822'))
BASE_URL = f'http://127.0.0.1:{PORT}'
STARTUP_TIMEOUT = float(os.environ.get('SKYBOT_TEST_STARTUP_TIMEOUT', '420'))
PLUGINS_ENABLED = os.environ.get('SKYBOT_TEST_SCHEDULER_PLUGINS', '0').strip() == '1'
FRESH_START = os.environ.get('SKYBOT_TEST_SCHEDULER_FRESH', '0').strip() == '1'

#: Prefix so stale leftovers from an interrupted run are easy to find and remove.
TEST_PREFIX = 'skybot-scheduler-test'

#: Upstream ``ScheduleSpec`` rejects ``interval_seconds`` below this value.
INTERVAL_FLOOR_SECONDS = 60

#: Observed evidence, printed once so the report can quote real timestamps.
EVIDENCE: dict[str, object] = {}


class ServerHarness:
    """Start/stop one ``skybot serve`` process against the scheduler runtime root."""

    def __init__(self, root: Path = RUNTIME_ROOT, port: int = PORT) -> None:
        self.root = root
        self.port = port
        self.base_url = f'http://127.0.0.1:{port}'
        self.proc: subprocess.Popen[bytes] | None = None
        self.log_path: Path | None = None
        self._log_file = None

    def start(self, *, fresh: bool = False) -> None:
        self.stop()
        if fresh:
            shutil.rmtree(self.root, ignore_errors=True)
        self.root.mkdir(parents=True, exist_ok=True)

        self.log_path = self.root / f'pytest-scheduler-{int(time.time())}-{self.port}.log'
        self._log_file = self.log_path.open('wb')
        env = os.environ.copy()
        # The scheduler suite always checks the default zero-credential mode.
        env.pop('SKYBOT_AUTH_MODE', None)
        # The scheduler does not use the Plugin Runtime; keeping it disabled
        # avoids a 180 s startup wait for a runtime the sandbox cannot spawn.
        env['PLUGIN__ENABLE'] = 'true' if PLUGINS_ENABLED else 'false'
        # Offline-safe boot: these optional Space round-trips have no short
        # timeout in the sandbox and can stall start-up indefinitely.
        env.setdefault('SPACE__DISABLE_MODELS_SERVICE', 'true')
        env.setdefault('SPACE__DISABLE_RELEASE_CHECK', 'true')
        env.setdefault('SPACE__DISABLE_TELEMETRY', 'true')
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

    def restart(self) -> None:
        """Stop and start again against the same runtime root (persistence check)."""

        self.stop()
        self.start()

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
    """Boot one kit process for the whole module and keep the runtime root."""

    server = ServerHarness()
    server.start(fresh=FRESH_START)
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture(scope='module')
def raw(harness: ServerHarness):
    """Credential-free transport client (status codes, not exceptions)."""

    return open_client(harness.base_url)


@pytest.fixture(scope='module')
def api(harness: ServerHarness) -> SchedulerClient:
    """Typed scheduler client against the same instance (no credentials)."""

    return SchedulerClient(harness.base_url)


def _cleanup_leftovers(api: SchedulerClient) -> None:
    for task in api.list_schedules(include_archived=True):
        if str(task.get('name', '')).startswith(TEST_PREFIX):
            api.delete_schedule(task['uuid'])


def _wait_for_auto_run(
    api: SchedulerClient,
    schedule_uuid: str,
    expected_scheduled_for: str,
    *,
    timeout: float,
    label: str,
) -> tuple[dict, float]:
    """Poll a task's run ledger until its scheduled occurrence reaches a terminal state."""

    started = time.monotonic()
    deadline = started + timeout
    expected = parse_timestamp(expected_scheduled_for)
    last: list[dict] = []
    while time.monotonic() < deadline:
        last = api.list_runs(schedule_uuid)
        for run in last:
            scheduled_for = parse_timestamp(run.get('scheduled_for'))
            if run.get('trigger_source') != 'schedule' or scheduled_for != expected:
                continue
            if run.get('status') in TERMINAL_RUN_STATUSES:
                return run, time.monotonic() - started
        time.sleep(2.0)
    raise AssertionError(
        f'{label}: no automatic run for schedule {schedule_uuid} with '
        f'scheduled_for={expected_scheduled_for!r} within {timeout:.0f}s; last runs={last!r}'
    )


# ---------------------------------------------------------------------------
# Mounted and credential-free
# ---------------------------------------------------------------------------
def test_schedules_are_mounted_with_zero_credentials(raw, api: SchedulerClient) -> None:
    response = raw.get('/api/v1/schedules')
    assert response.status == 200, response.raw[:400]
    payload = response.json()
    assert payload.get('code') == 0, payload
    assert isinstance(payload['data']['schedules'], list)
    assert not raw.has_authorization_header(), 'the test client must not send credentials'
    # The typed client reads the same route and unwraps data.schedules.
    assert isinstance(api.list_schedules(), list)


# ---------------------------------------------------------------------------
# Validation: the 60 s interval floor is real, not a client-side invention
# ---------------------------------------------------------------------------
def test_interval_floor_and_invalid_input(api: SchedulerClient) -> None:
    too_fast = SchedulerClient.interval_task(f'{TEST_PREFIX}-too-fast-{uuid.uuid4().hex[:6]}', 2)
    with pytest.raises(KitApiError) as caught:
        api.create_schedule(too_fast)
    assert caught.value.status == 400, caught.value.payload
    assert 'at least 60' in str(caught.value), str(caught.value)
    print(f"\ninterval_seconds=2 rejected: HTTP 400 msg={caught.value!s}")

    with pytest.raises(KitApiError) as caught:
        api.create_schedule({'name': 'missing-action', 'schedule_type': 'interval', 'interval_seconds': 60})
    assert caught.value.status == 400, caught.value.payload
    assert 'action_spec is required' in str(caught.value), str(caught.value)

    with pytest.raises(KitApiError) as caught:
        api.create_schedule(
            {**SchedulerClient.interval_task('unknown-field', 60), 'not_a_real_field': True}
        )
    assert caught.value.status == 400, caught.value.payload
    assert 'unsupported schedule fields' in str(caught.value), str(caught.value)


# ---------------------------------------------------------------------------
# Full lifecycle: create -> read -> dispatch -> restart -> delete
# ---------------------------------------------------------------------------
def test_full_lifecycle_with_real_dispatch_and_restart(harness: ServerHarness, api: SchedulerClient) -> None:
    _cleanup_leftovers(api)
    token = uuid.uuid4().hex[:8]
    cron_name = f'{TEST_PREFIX}-cron-{token}'
    interval_name = f'{TEST_PREFIX}-interval-{token}'
    once_name = f'{TEST_PREFIX}-once-{token}'
    cron_expression = '0 3 * * *'  # daily at 03:00 UTC: far outside the 180 s horizon

    # ---------------------------------------------------------- 1) cron
    created_at = dt.datetime.now(dt.timezone.utc)
    cron_task = api.create_schedule(SchedulerClient.cron_task(cron_name, cron_expression))
    cron_uuid = cron_task['uuid']
    assert cron_task['schedule_type'] == 'cron'
    assert cron_task['action_type'] == 'box_script'
    assert cron_task['status'] == 'active'
    assert cron_task['workspace_uuid'], 'no-auth must inject a real Workspace scope'
    cron_next = cron_task['next_run_at']
    cron_next_dt = parse_timestamp(cron_next)
    assert cron_next_dt is not None and cron_next_dt > created_at
    assert cron_next_dt.hour == 3 and cron_next_dt.minute == 0, cron_next
    assert cron_next_dt.second == 0 and cron_next_dt.microsecond == 0, cron_next
    assert cron_next_dt - created_at <= dt.timedelta(days=1, minutes=1), cron_next

    # The pure parser exposed through /preview must agree with what was stored.
    preview = api.preview_schedule(
        {'schedule_type': 'cron', 'cron_expression': cron_expression, 'timezone': 'UTC'}, count=3
    )
    preview_runs = [parse_timestamp(value) for value in preview['next_runs']]
    assert len(preview_runs) == 3, preview
    assert preview_runs == sorted(preview_runs), preview
    assert all(b - a == dt.timedelta(hours=24) for a, b in zip(preview_runs, preview_runs[1:])), preview
    assert cron_next_dt == preview_runs[0], (cron_next, preview['next_runs'])

    # ------------------------------------------------------ 2) interval
    interval_task = api.create_schedule(SchedulerClient.interval_task(interval_name, INTERVAL_FLOOR_SECONDS))
    interval_uuid = interval_task['uuid']
    assert interval_task['schedule_type'] == 'interval'
    assert interval_task['interval_seconds'] == INTERVAL_FLOOR_SECONDS
    interval_delta = parse_timestamp(interval_task['next_run_at']) - dt.datetime.now(dt.timezone.utc)
    assert 55 <= interval_delta.total_seconds() <= 65, interval_task['next_run_at']

    # ---------------------------------------------------------- 3) once
    once_task = api.create_schedule(SchedulerClient.once_task(once_name, after_seconds=4))
    once_uuid = once_task['uuid']
    once_next = once_task['next_run_at']
    assert once_task['run_at'] is not None

    # ------------------------------------------- read list + detail back
    listed = {task['uuid']: task for task in api.list_schedules()}
    assert {cron_uuid, interval_uuid, once_uuid} <= set(listed), sorted(listed)
    fetched_once = api.get_schedule(once_uuid)
    assert fetched_once is not None
    assert fetched_once['name'] == once_name
    assert fetched_once['next_run_at'] == once_next

    # -------------------------------------------------- update (no timing)
    renamed = api.update_schedule(cron_uuid, {'name': f'{cron_name}-renamed', 'description': 'updated by pytest'})
    assert renamed is not None
    assert renamed['name'] == f'{cron_name}-renamed'
    assert renamed['description'] == 'updated by pytest'
    assert renamed['next_run_at'] == cron_next, 'a non-timing update must not move the cursor'

    # --------------------------------------- pause / resume the interval
    paused = api.pause_schedule(interval_uuid)
    assert paused is not None and paused['status'] == 'paused', paused
    assert paused['manual_paused'] is True
    assert paused['next_run_at'] is None, paused
    assert api.get_schedule(interval_uuid)['status'] == 'paused'

    resumed = api.resume_schedule(interval_uuid)
    assert resumed is not None and resumed['status'] == 'active', resumed
    assert resumed['enabled'] is True and resumed['manual_paused'] is False
    interval_fire_at = resumed['next_run_at']
    assert interval_fire_at is not None
    fire_delta = parse_timestamp(interval_fire_at) - dt.datetime.now(dt.timezone.utc)
    assert 55 <= fire_delta.total_seconds() <= 65, (interval_fire_at, fire_delta)

    # -------------------------------- 4) automatic dispatch: once task
    once_run, once_elapsed = _wait_for_auto_run(
        api, once_uuid, once_next, timeout=45.0, label='once task automatic dispatch'
    )
    assert once_run['trigger_source'] == 'schedule', once_run
    assert once_run['status'] in TERMINAL_RUN_STATUSES, once_run
    assert once_run['started_at'] and once_run['finished_at'], once_run
    # A Box-less sandbox cannot run the script, but the dispatch and its
    # classification must be recorded honestly.
    assert once_run.get('error_code') in {None, 'box_disabled', 'box_unavailable'}, once_run
    once_after = api.get_schedule(once_uuid)
    assert parse_timestamp(once_after['last_run_at']) == parse_timestamp(once_next), once_after
    assert once_after['last_run_status'] == once_run['status'], once_after
    assert once_after['next_run_at'] is None and once_after['status'] == 'completed', once_after

    # --------------------------------- 5) automatic dispatch: interval task
    interval_run, interval_elapsed = _wait_for_auto_run(
        api, interval_uuid, interval_fire_at, timeout=90.0, label='interval task automatic dispatch'
    )
    assert interval_run['trigger_source'] == 'schedule', interval_run
    assert interval_run['status'] in TERMINAL_RUN_STATUSES, interval_run
    interval_after = api.get_schedule(interval_uuid)
    assert parse_timestamp(interval_after['last_run_at']) == parse_timestamp(interval_fire_at)
    advanced = parse_timestamp(interval_after['next_run_at']) - parse_timestamp(interval_fire_at)
    assert advanced == dt.timedelta(seconds=INTERVAL_FLOOR_SECONDS), (interval_fire_at, interval_after['next_run_at'])

    # ------------------------------------------- 6) manual trigger
    manual = api.trigger_schedule(cron_uuid)
    assert manual is not None
    assert manual['trigger_source'] == 'manual', manual
    assert manual['occurrence_key'].startswith('manual:'), manual
    manual_terminal = api.wait_for_run(cron_uuid, run_uuid=manual['uuid'], timeout=45.0)
    assert manual_terminal['trigger_source'] == 'manual', manual_terminal
    assert manual_terminal['status'] in TERMINAL_RUN_STATUSES, manual_terminal
    cron_after_manual = api.get_schedule(cron_uuid)
    assert parse_timestamp(cron_after_manual['last_run_at']) is not None

    EVIDENCE.update(
        {
            'created_at_utc': created_at.isoformat(),
            'cron': {'uuid': cron_uuid, 'next_run_at': cron_next},
            'once': {
                'uuid': once_uuid,
                'next_run_at': once_next,
                'run_uuid': once_run['uuid'],
                'status': once_run['status'],
                'error_code': once_run.get('error_code'),
                'started_at': once_run['started_at'],
                'finished_at': once_run['finished_at'],
                'dispatched_after_seconds': round(once_elapsed, 2),
            },
            'interval': {
                'uuid': interval_uuid,
                'scheduled_for': interval_fire_at,
                'run_uuid': interval_run['uuid'],
                'status': interval_run['status'],
                'next_run_at_after_fire': interval_after['next_run_at'],
                'dispatched_after_seconds': round(interval_elapsed, 2),
            },
            'manual': {
                'run_uuid': manual_terminal['uuid'],
                'status': manual_terminal['status'],
                'occurrence_key': manual_terminal['occurrence_key'],
            },
        }
    )
    print('\nscheduler dispatch evidence: ' + json.dumps(EVIDENCE, indent=2, sort_keys=True))

    # ------------------------------- 7) persistence across a real restart
    before = {task['uuid']: task for task in api.list_schedules()}
    api.pause_schedule(interval_uuid)  # keep the cursor still while the process restarts
    before[interval_uuid] = api.get_schedule(interval_uuid)
    assert before[interval_uuid]['status'] == 'paused'

    restarted_at = time.monotonic()
    harness.restart()
    restart_seconds = time.monotonic() - restarted_at
    survivor_client = SchedulerClient(harness.base_url)
    after = {task['uuid']: task for task in survivor_client.list_schedules()}
    for task_uuid in (cron_uuid, interval_uuid, once_uuid):
        assert task_uuid in after, f'{task_uuid} vanished after restart; list={sorted(after)}'
        assert after[task_uuid]['name'] == before[task_uuid]['name']
        assert after[task_uuid]['next_run_at'] == before[task_uuid]['next_run_at']
        assert after[task_uuid]['status'] == before[task_uuid]['status']
    assert after[interval_uuid]['status'] == 'paused'
    assert after[once_uuid]['status'] == 'completed'
    assert after[cron_uuid]['next_run_at'] == cron_next
    assert api.get_schedule(once_uuid)['uuid'] == once_uuid
    EVIDENCE['restart'] = {
        'runtime_root': str(RUNTIME_ROOT),
        'restart_seconds': round(restart_seconds, 2),
        'surviving_uuids': sorted([cron_uuid, interval_uuid, once_uuid]),
    }
    print(f"\nrestart took {restart_seconds:.1f}s; tasks still listed: {sorted(after)}")

    # ---------------------------------------------- 8) delete + residue
    assert api.delete_schedule(cron_uuid) is True
    assert api.delete_schedule(interval_uuid) is True
    assert api.delete_schedule(once_uuid) is True
    assert api.delete_schedule(cron_uuid) is False, 'a second delete must report false'
    assert api.get_schedule(cron_uuid) is None
    assert api.get_schedule(interval_uuid) is None
    assert api.get_schedule(once_uuid) is None
    residue = [
        task for task in api.list_schedules(include_archived=True) if str(task.get('name', '')).startswith(TEST_PREFIX)
    ]
    assert residue == [], f'deletion left tasks behind: {residue!r}'
    print('post-delete list has no residue for prefix ' + TEST_PREFIX)


def test_restart_is_zero_credential_too(harness: ServerHarness) -> None:
    """The restarted instance must still answer without credentials (not a 401)."""

    client = open_client(harness.base_url)
    response = client.get('/api/v1/schedules')
    assert response.status == 200, response.raw[:400]
    assert response.json().get('code') == 0
    assert not client.has_authorization_header()
