"""Typed client for the SkyBot scheduled-task API (``/api/v1/schedules``).

The kit ships the upstream scheduler subsystem unchanged, so this client is a
thin, typed wrapper over the eight upstream route groups:

=========================================  =====================================
HTTP route                                 method
=========================================  =====================================
``GET    /api/v1/schedules``               :meth:`SchedulerClient.list_schedules`
``POST   /api/v1/schedules``               :meth:`SchedulerClient.create_schedule`
``POST   /api/v1/schedules/preview``       :meth:`SchedulerClient.preview_schedule`
``GET    /api/v1/schedules/<uuid>``        :meth:`SchedulerClient.get_schedule`
``PUT    /api/v1/schedules/<uuid>``        :meth:`SchedulerClient.update_schedule`
``DELETE /api/v1/schedules/<uuid>``        :meth:`SchedulerClient.delete_schedule`
``POST   /api/v1/schedules/<uuid>/pause``  :meth:`SchedulerClient.pause_schedule`
``POST   /api/v1/schedules/<uuid>/resume`` :meth:`SchedulerClient.resume_schedule`
``POST   /api/v1/schedules/<uuid>/archive``:meth:`SchedulerClient.archive_schedule`
``POST   /api/v1/schedules/<uuid>/trigger``:meth:`SchedulerClient.trigger_schedule`
``GET    /api/v1/schedules/<uuid>/runs``   :meth:`SchedulerClient.list_runs`
``POST   .../runs/<run_uuid>/cancel``      :meth:`SchedulerClient.cancel_run`
=========================================  =====================================

The kit runs in ``auth.mode: none`` by default, so every call works **without**
``Authorization`` / ``X-API-Key``. Only pass ``api_key`` / ``user_token`` when
the target instance was switched back to ``auth.mode: required``.

Response unwrapping: the kernel envelope is ``{"code": 0, "msg": "ok",
"data": ...}``. Unlike :class:`~skybot_kit.client.KitClient`, these methods
return the unwrapped ``data`` (a schedule dict, a run list, ...), because that
is what integrators consume. Errors raise
:class:`~skybot_kit.client.KitApiError`.

Action specifications
---------------------
``action_spec.type`` must be one of the upstream executors: ``agent``,
``bot_message``, ``conversation``, ``workflow``, ``plugin_handler``,
``box_script``. Agent / conversation / bot_message need a configured Agent or
Bot, ``plugin_handler`` needs the plugin runtime, and ``workflow`` needs a
defined workflow. :data:`BOX_SCRIPT_NOOP` is the smallest built-in action: it
needs no Agent, Bot, workflow or plugin, only a Box runtime at execution time.
When Box is disabled the run is still claimed and recorded, then fails with
``error_code == "box_disabled"`` — enough to observe a real dispatch, not a
green result.

Timestamps
----------
Every timestamp in a schedule/run (``next_run_at``, ``last_run_at``,
``scheduled_for``, ``started_at``, ``finished_at``) is a **naive UTC** ISO-8601
string; the persistence layer deliberately strips the offset. Treat them as UTC
(:func:`parse_timestamp` does exactly that) or use :func:`format_utc` to build
``run_at`` values for one-shot tasks.

Example
-------
>>> from skybot_kit.clients.scheduler import SchedulerClient, once_task
>>> client = SchedulerClient('http://127.0.0.1:8822')      # no credentials
>>> task = client.create_schedule(once_task('smoke', after_seconds=5))
>>> run = client.wait_for_run(task['uuid'], trigger_source='schedule', timeout=30)
>>> run['status'], run['trigger_source']
('failed', 'schedule')
"""

from __future__ import annotations

import datetime as dt
import time
from collections.abc import Mapping
from typing import Any

from ..client import KitClient

SCHEDULES_PATH = '/api/v1/schedules'

#: Run states that will not change again (see ``TERMINAL_RUN_STATUSES`` upstream).
TERMINAL_RUN_STATUSES = frozenset(
    {
        'completed',
        'failed',
        'skipped',
        'misfired',
        'cancelled',
        'interrupted',
    }
)

#: Smallest action that needs no Agent / Bot / workflow / plugin runtime.
#: Executing it still needs Box; without Box the run fails with ``box_disabled``.
BOX_SCRIPT_NOOP: dict[str, Any] = {
    'type': 'box_script',
    'language': 'python',
    'script_body': "print('skybot-kit scheduled task')",
}


def parse_timestamp(value: str | dt.datetime | None) -> dt.datetime | None:
    """Parse an API timestamp into an aware UTC datetime (``None`` passes through)."""
    if value is None or isinstance(value, dt.datetime):
        result = value
    else:
        result = dt.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if result is None:
        return None
    if result.tzinfo is None:
        return result.replace(tzinfo=dt.timezone.utc)
    return result.astimezone(dt.timezone.utc)


def format_utc(value: dt.datetime) -> str:
    """Serialise a datetime as the naive-UTC ISO string the API expects."""
    aware = parse_timestamp(value)
    assert aware is not None
    return aware.astimezone(dt.timezone.utc).replace(tzinfo=None).isoformat()


def _utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def _unwrap(payload: Any) -> Any:
    """Return ``payload['data']`` for the kernel envelope, else ``payload``."""
    if isinstance(payload, Mapping) and 'data' in payload:
        return payload['data']
    return payload


class SchedulerClient(KitClient):
    """Scheduled-task API client for a running ``skybot-kit`` instance.

    Inherits the HTTP plumbing (timeout, optional credentials, error mapping)
    from :class:`~skybot_kit.client.KitClient` and returns unwrapped payloads.
    """

    # ------------------------------------------------------------- lifecycle
    def list_schedules(
        self,
        *,
        status: str | None = None,
        owner_type: str | None = None,
        action_type: str | None = None,
        include_archived: bool = False,
    ) -> list[dict[str, Any]]:
        """``GET /api/v1/schedules`` -> the task list (archived hidden by default)."""
        payload = self.request(
            'GET',
            SCHEDULES_PATH,
            params={
                'status': status,
                'owner_type': owner_type,
                'action_type': action_type,
                'include_archived': include_archived or None,
            },
        )
        data = _unwrap(payload) or {}
        return list(data.get('schedules') or [])

    def create_schedule(self, schedule: Mapping[str, Any]) -> dict[str, Any]:
        """``POST /api/v1/schedules`` -> the created task (validated upstream).

        Required: ``name``, ``schedule_type`` (``cron`` / ``interval`` / ``once``)
        and ``action_spec``. Raises :class:`KitApiError` with ``status == 400``
        for invalid input (for example ``interval_seconds`` below 60).
        """
        return _unwrap(self.request('POST', SCHEDULES_PATH, json_body=dict(schedule))) or {}

    def preview_schedule(self, schedule: Mapping[str, Any], count: int = 5) -> dict[str, Any]:
        """``POST /api/v1/schedules/preview`` -> ``{next_runs, warning}``.

        The preview runs the pure parser only: the task is not stored. Handy to
        verify a cron expression before creating anything.
        """
        payload = dict(schedule)
        payload['count'] = int(count)
        return _unwrap(self.request('POST', f'{SCHEDULES_PATH}/preview', json_body=payload)) or {}

    def get_schedule(self, schedule_uuid: str) -> dict[str, Any] | None:
        """``GET /api/v1/schedules/<uuid>`` -> the task, or ``None`` once deleted."""
        return _unwrap(self.request('GET', f'{SCHEDULES_PATH}/{schedule_uuid}'))

    def update_schedule(self, schedule_uuid: str, changes: Mapping[str, Any]) -> dict[str, Any] | None:
        """``PUT /api/v1/schedules/<uuid>`` -> the updated task.

        Only user-owned fields are accepted (``name``, ``description``,
        ``enabled``, timing fields, ``action_spec``, ...). Changing a timing
        field recomputes ``next_run_at``.
        """
        return _unwrap(self.request('PUT', f'{SCHEDULES_PATH}/{schedule_uuid}', json_body=dict(changes)))

    def delete_schedule(self, schedule_uuid: str) -> bool:
        """``DELETE /api/v1/schedules/<uuid>`` -> whether the row was removed."""
        data = _unwrap(self.request('DELETE', f'{SCHEDULES_PATH}/{schedule_uuid}')) or {}
        return bool(data.get('deleted'))

    # ----------------------------------------------------------------- state
    def pause_schedule(self, schedule_uuid: str) -> dict[str, Any] | None:
        """``POST .../pause`` -> task with ``status='paused'`` and no next run."""
        return _unwrap(self.request('POST', f'{SCHEDULES_PATH}/{schedule_uuid}/pause'))

    def resume_schedule(self, schedule_uuid: str, run_at: str | dt.datetime | None = None) -> dict[str, Any] | None:
        """``POST .../resume`` -> task reactivated with a recomputed next run.

        ``run_at`` only matters for an expired ``once`` task; it must be in the
        future. For cron/interval tasks the parser recomputes the next slot.
        """
        body: dict[str, Any] = {}
        if run_at is not None:
            body['run_at'] = format_utc(run_at) if isinstance(run_at, dt.datetime) else run_at
        return _unwrap(self.request('POST', f'{SCHEDULES_PATH}/{schedule_uuid}/resume', json_body=body))

    def archive_schedule(self, schedule_uuid: str) -> dict[str, Any] | None:
        """``POST .../archive`` -> task archived (hidden from default lists)."""
        return _unwrap(self.request('POST', f'{SCHEDULES_PATH}/{schedule_uuid}/archive'))

    def trigger_schedule(self, schedule_uuid: str) -> dict[str, Any] | None:
        """``POST .../trigger`` -> the manually created run.

        The request only *starts* the run (``status='running'``); poll
        :meth:`list_runs` / :meth:`wait_for_run` for the terminal state.
        """
        return _unwrap(self.request('POST', f'{SCHEDULES_PATH}/{schedule_uuid}/trigger'))

    # ------------------------------------------------------------------ runs
    def list_runs(self, schedule_uuid: str, limit: int = 50) -> list[dict[str, Any]]:
        """``GET .../runs`` -> newest-first run records for one task."""
        payload = self.request('GET', f'{SCHEDULES_PATH}/{schedule_uuid}/runs', params={'limit': limit})
        data = _unwrap(payload) or {}
        return list(data.get('runs') or [])

    def latest_run(self, schedule_uuid: str) -> dict[str, Any] | None:
        """Newest run record, or ``None`` when the task has never fired."""
        runs = self.list_runs(schedule_uuid, limit=1)
        return runs[0] if runs else None

    def cancel_run(self, schedule_uuid: str, run_uuid: str) -> dict[str, Any] | None:
        """``POST .../runs/<run_uuid>/cancel`` -> the cancelled run (or ``None``)."""
        return _unwrap(
            self.request('POST', f'{SCHEDULES_PATH}/{schedule_uuid}/runs/{run_uuid}/cancel', json_body={})
        )

    # --------------------------------------------------------------- polling
    def wait_for_run(
        self,
        schedule_uuid: str,
        *,
        run_uuid: str | None = None,
        trigger_source: str | None = None,
        timeout: float = 60.0,
        poll_interval: float = 1.0,
        require_terminal: bool = True,
    ) -> dict[str, Any]:
        """Poll ``.../runs`` until one run matches and (by default) is terminal.

        ``run_uuid`` selects one specific run; ``trigger_source`` filters by
        ``'schedule'`` (automatic dispatch) or ``'manual'`` (explicit trigger).
        Raises :class:`TimeoutError` with the last observed run list.
        """
        deadline = time.monotonic() + float(timeout)
        seen: list[dict[str, Any]] = []
        while True:
            seen = self.list_runs(schedule_uuid)
            for run in seen:
                if run_uuid is not None and run.get('uuid') != run_uuid:
                    continue
                if trigger_source is not None and run.get('trigger_source') != trigger_source:
                    continue
                if not require_terminal or run.get('status') in TERMINAL_RUN_STATUSES:
                    return run
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f'no matching run for schedule {schedule_uuid} within {timeout:.0f}s '
                    f'(run_uuid={run_uuid!r}, trigger_source={trigger_source!r}, '
                    f'require_terminal={require_terminal}); last runs={seen!r}'
                )
            time.sleep(max(0.05, float(poll_interval)))

    # ------------------------------------------------- schedule spec helpers
    @classmethod
    def cron_task(
        cls,
        name: str,
        cron_expression: str,
        *,
        action_spec: Mapping[str, Any] | None = None,
        timezone: str = 'UTC',
        **fields: Any,
    ) -> dict[str, Any]:
        """Build a ``cron`` schedule payload (five-field expression, min 1/minute)."""
        schedule: dict[str, Any] = {
            'name': name,
            'schedule_type': 'cron',
            'cron_expression': cron_expression,
            'timezone': timezone,
            'action_spec': dict(action_spec or BOX_SCRIPT_NOOP),
        }
        schedule.update(fields)
        return schedule

    @classmethod
    def interval_task(
        cls,
        name: str,
        interval_seconds: int,
        *,
        action_spec: Mapping[str, Any] | None = None,
        timezone: str = 'UTC',
        **fields: Any,
    ) -> dict[str, Any]:
        """Build an ``interval`` schedule payload.

        Upstream rejects ``interval_seconds < 60`` (``ScheduleSpec``), so a
        ticking task costs at least a minute per occurrence.
        """
        schedule: dict[str, Any] = {
            'name': name,
            'schedule_type': 'interval',
            'interval_seconds': int(interval_seconds),
            'timezone': timezone,
            'action_spec': dict(action_spec or BOX_SCRIPT_NOOP),
        }
        schedule.update(fields)
        return schedule

    @classmethod
    def once_task(
        cls,
        name: str,
        run_at: str | dt.datetime | None = None,
        *,
        after_seconds: float | None = None,
        action_spec: Mapping[str, Any] | None = None,
        timezone: str = 'UTC',
        **fields: Any,
    ) -> dict[str, Any]:
        """Build a ``once`` schedule payload due at ``run_at`` / now + ``after_seconds``.

        This is the only schedule type that can fire within seconds: the
        interval parser enforces a 60-second floor. Pass exactly one of
        ``run_at`` and ``after_seconds``.
        """
        if (run_at is None) == (after_seconds is None):
            raise ValueError('pass exactly one of run_at / after_seconds')
        if after_seconds is not None:
            due = _utc_now() + dt.timedelta(seconds=float(after_seconds))
        else:
            due = parse_timestamp(run_at)
            assert due is not None
        schedule: dict[str, Any] = {
            'name': name,
            'schedule_type': 'once',
            'run_at': format_utc(due),
            'timezone': timezone,
            'action_spec': dict(action_spec or BOX_SCRIPT_NOOP),
        }
        schedule.update(fields)
        return schedule


__all__ = [
    'BOX_SCRIPT_NOOP',
    'SCHEDULES_PATH',
    'SchedulerClient',
    'TERMINAL_RUN_STATUSES',
    'format_utc',
    'parse_timestamp',
]
