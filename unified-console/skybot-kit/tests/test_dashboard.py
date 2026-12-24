"""Real-instance acceptance tests for the dashboard sub-client.

The kernel is exercised as a **real process**, exactly the way an integrator
runs it::

    python -m skybot_kit.cli serve --runtime-root <root> --port 8821

and every assertion below is made against the real upstream routes
(``/api/v1/stats/basic`` + the 18 ``/api/v1/monitoring`` routes). Nothing is
mocked, no fixture from ``conftest.py`` is used, and the client sends **no
credentials** (``auth.mode: none`` is the kit default).

Environment variables
---------------------
``SKYBOT_DASHBOARD_BASE_URL``       reuse an already running instance instead of
                                    starting one (must have empty monitoring
                                    tables for the zero-value assertions).
``SKYBOT_DASHBOARD_PORT``           port for the owned instance (default ``8821``).
``SKYBOT_DASHBOARD_RUNTIME_ROOT``   runtime root (default
                                    ``F:\\work\\wechat\\temp\\skybot-dashboard``).
``SKYBOT_DASHBOARD_STARTUP_TIMEOUT`` boot budget in seconds (default ``360``;
                                    a cold runtime root needs ~2 minutes).

Run alone::

    .venv\\Scripts\\python.exe -m pytest tests/test_dashboard.py -q
"""

from __future__ import annotations

import datetime as dt
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from skybot_kit.client import KitApiError
from skybot_kit.clients.dashboard import DashboardClient

PORT = int(os.environ.get('SKYBOT_DASHBOARD_PORT', '8821'))
BASE_URL = f'http://127.0.0.1:{PORT}'
STARTUP_TIMEOUT = float(os.environ.get('SKYBOT_DASHBOARD_STARTUP_TIMEOUT', '360'))
DEFAULT_RUNTIME_ROOT = Path(
    os.environ.get('SKYBOT_DASHBOARD_RUNTIME_ROOT') or r'F:\work\wechat\temp\skybot-dashboard'
)
HEALTH_POLL_SECONDS = 2.0


# --------------------------------------------------------------------------- #
# Owned server process
# --------------------------------------------------------------------------- #
def _healthy(base_url: str) -> bool:
    try:
        with urllib.request.urlopen(f'{base_url}/healthz', timeout=3) as response:
            return response.status == 200
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


def _wait_for_health(base_url: str, proc: subprocess.Popen[bytes], log_path: Path) -> None:
    deadline = time.monotonic() + STARTUP_TIMEOUT
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise AssertionError(
                f'kernel exited with code {proc.returncode} before binding {base_url}\n'
                f'--- tail of {log_path} ---\n{_log_tail(log_path)}'
            )
        if _healthy(base_url):
            return
        time.sleep(HEALTH_POLL_SECONDS)
    raise AssertionError(
        f'kernel did not answer {base_url}/healthz within {STARTUP_TIMEOUT:.0f}s\n'
        f'--- tail of {log_path} ---\n{_log_tail(log_path)}'
    )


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
def dashboard_url() -> str:
    """Base URL of a live instance; the test suite owns it unless told otherwise."""

    override = os.environ.get('SKYBOT_DASHBOARD_BASE_URL', '').strip()
    if override:
        base_url = override.rstrip('/')
        assert _healthy(base_url), f'SKYBOT_DASHBOARD_BASE_URL={base_url} does not answer /healthz'
        yield base_url
        return

    if _healthy(BASE_URL):
        pytest.fail(
            f'another process already serves {BASE_URL}; stop it or point '
            'SKYBOT_DASHBOARD_BASE_URL at an instance with empty monitoring tables'
        )

    runtime_root = DEFAULT_RUNTIME_ROOT
    runtime_root.mkdir(parents=True, exist_ok=True)
    log_path = runtime_root / f'pytest-dashboard-{PORT}.log'
    log_file = log_path.open('w', encoding='utf-8')
    env = os.environ.copy()
    # The dashboard reads monitoring tables only; it never needs the plugin
    # runtime (which this agent sandbox cannot spawn). See
    # markdown/skybot-kit-noauth.md section 2 for the documented override.
    env.setdefault('PLUGIN__ENABLE', 'false')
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
            str(PORT),
        ],
        cwd=str(runtime_root),
        stdout=log_file,
        stderr=subprocess.STDOUT,
        env=env,
        creationflags=creationflags,
    )
    try:
        _wait_for_health(BASE_URL, proc, log_path)
        yield BASE_URL
    finally:
        _terminate(proc)
        log_file.close()


@pytest.fixture()
def client(dashboard_url: str) -> DashboardClient:
    """Zero-credential dashboard client (no token, no API key)."""

    return DashboardClient(dashboard_url)


def _data(payload: dict) -> dict:
    """Assert the upstream success envelope and return its ``data``."""

    assert payload['code'] == 0, payload
    assert payload['msg'] == 'ok', payload
    return payload['data']


def _is_non_negative_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


# --------------------------------------------------------------------------- #
# /api/v1/stats
# --------------------------------------------------------------------------- #
def test_stats_basic_returns_live_runtime_counters(client: DashboardClient) -> None:
    data = _data(client.stats_basic())

    assert set(data) == {'active_session_count', 'conversation_count', 'query_count'}
    for key, value in data.items():
        assert _is_non_negative_int(value), f'{key}={value!r}'
    # A freshly booted runtime root has no sessions and no queries.
    assert data == {'active_session_count': 0, 'conversation_count': 0, 'query_count': 0}


def test_basic_stats_alias_matches_stats_basic(client: DashboardClient) -> None:
    assert _data(client.basic_stats()) == _data(client.stats_basic())


# --------------------------------------------------------------------------- #
# /api/v1/monitoring/overview
# --------------------------------------------------------------------------- #
def test_monitoring_overview_zero_values_on_empty_database(client: DashboardClient) -> None:
    data = _data(client.monitoring_overview())

    assert set(data) == {
        'total_messages',
        'llm_calls',
        'embedding_calls',
        'model_calls',
        'success_rate',
        'active_sessions',
    }
    assert data['total_messages'] == 0
    assert data['llm_calls'] == 0
    assert data['embedding_calls'] == 0
    assert data['model_calls'] == 0
    assert data['active_sessions'] == 0
    # Upstream returns 100 (not 0 / division error) when there were no messages.
    assert data['success_rate'] == 100


def test_monitoring_overview_accepts_datetime_window(client: DashboardClient) -> None:
    end = dt.datetime.now(dt.timezone.utc)
    start = end - dt.timedelta(days=7)

    data = _data(client.monitoring_overview(start_time=start, end_time=end))

    assert data['total_messages'] == 0
    assert data['success_rate'] == 100


def test_monitoring_overview_rejects_invalid_datetime(client: DashboardClient) -> None:
    with pytest.raises(KitApiError) as excinfo:
        client.monitoring_overview(start_time='not-a-datetime')

    assert excinfo.value.status == 400
    assert 'Invalid ISO 8601 datetime' in str(excinfo.value)


def test_monitoring_overview_rejects_inverted_window(client: DashboardClient) -> None:
    with pytest.raises(KitApiError) as excinfo:
        client.monitoring_overview(
            start_time='2026-12-10T00:00:00Z',
            end_time='2026-12-09T00:00:00Z',
        )

    assert excinfo.value.status == 400
    assert 'no longer than 365 days' in str(excinfo.value)


# --------------------------------------------------------------------------- #
# /api/v1/monitoring/data
# --------------------------------------------------------------------------- #
def test_monitoring_data_returns_dashboard_payload(client: DashboardClient) -> None:
    data = _data(client.monitoring_data())

    assert set(data) == {
        'traffic',
        'overview',
        'messages',
        'llmCalls',
        'toolCalls',
        'embeddingCalls',
        'sessions',
        'errors',
        'totalCount',
    }
    for key in ('messages', 'llmCalls', 'toolCalls', 'embeddingCalls', 'sessions', 'errors'):
        assert data[key] == [], f'{key} should be empty on a fresh database'
    assert data['totalCount'] == {
        'messages': 0,
        'llmCalls': 0,
        'toolCalls': 0,
        'embeddingCalls': 0,
        'sessions': 0,
        'errors': 0,
    }
    assert set(data['overview']) == {
        'total_messages',
        'llm_calls',
        'embedding_calls',
        'model_calls',
        'success_rate',
        'active_sessions',
    }
    traffic = data['traffic']
    assert set(traffic) == {'bucket', 'points', 'truncated'}
    assert traffic['bucket'] in ('hour', 'day')
    assert traffic['points'] == []
    assert traffic['truncated'] is False


def test_monitoring_data_window_fills_zero_traffic_points(client: DashboardClient) -> None:
    end = dt.datetime.now(dt.timezone.utc)
    start = end - dt.timedelta(hours=24)

    traffic = client.monitoring_traffic(start_time=start, end_time=end)

    # Windows <= 7 days are bucketed hourly; the series is zero-filled.
    assert traffic['bucket'] == 'hour'
    assert len(traffic['points']) >= 20
    for point in traffic['points']:
        assert set(point) == {'timestamp', 'messages', 'llm_calls'}
        assert point['messages'] == 0
        assert point['llm_calls'] == 0
        assert point['timestamp'].endswith('Z')


# --------------------------------------------------------------------------- #
# /api/v1/monitoring/executions
# --------------------------------------------------------------------------- #
def test_monitoring_executions_empty_list_with_summary(client: DashboardClient) -> None:
    data = _data(client.monitoring_executions(limit=10))

    assert set(data) == {'items', 'total', 'limit', 'offset', 'has_more', 'summary'}
    assert data['items'] == []
    assert data['total'] == 0
    assert data['limit'] == 10
    assert data['offset'] == 0
    assert data['has_more'] is False

    executions = data['summary']['executions']
    assert set(executions) == {
        'total',
        'by_source',
        'by_status',
        'completed',
        'failed',
        'running',
        'queued',
        'cancelled',
        'ignored',
        'waiting',
        'success_rate',
        'denominator',
        'p50_duration_ms',
        'p95_duration_ms',
        'duration_sample',
        'debug',
        'real',
    }
    assert executions['total'] == 0
    assert executions['by_source'] == {'agent': 0, 'pipeline': 0, 'workflow': 0}
    assert executions['by_status'] == {}
    assert executions['success_rate'] is None
    assert executions['p50_duration_ms'] is None
    assert executions['p95_duration_ms'] is None
    assert executions['duration_sample'] == 0
    assert data['summary']['tokens'] == {'total_tokens': 0, 'calls': 0, 'calls_with_usage': 0}


def test_monitoring_executions_summary_can_be_skipped(client: DashboardClient) -> None:
    data = _data(client.monitoring_executions(summary=False))

    assert set(data) == {'items', 'total', 'has_more'}
    assert data['items'] == []
    assert data['total'] == 0


def test_monitoring_execution_detail_missing_raises_api_error(client: DashboardClient) -> None:
    # Upstream answers HTTP 200 + {"code": 404}; KitClient raises on body code.
    with pytest.raises(KitApiError) as excinfo:
        client.monitoring_execution('pipeline', 'does-not-exist')

    assert excinfo.value.status == 200
    assert excinfo.value.code == 404
    assert 'not found' in str(excinfo.value).lower()


# --------------------------------------------------------------------------- #
# /api/v1/monitoring/token-statistics
# --------------------------------------------------------------------------- #
def test_monitoring_token_statistics_zero_values(client: DashboardClient) -> None:
    data = _data(client.monitoring_token_statistics(bucket='day'))

    assert set(data) == {
        'summary',
        'by_model',
        'by_model_truncated',
        'timeseries',
        'timeseries_truncated',
        'bucket',
    }
    assert data['bucket'] == 'day'
    assert data['by_model'] == []
    assert data['timeseries'] == []
    assert data['by_model_truncated'] is False
    assert data['timeseries_truncated'] is False
    assert data['summary'] == {
        'total_calls': 0,
        'success_calls': 0,
        'error_calls': 0,
        'total_input_tokens': 0,
        'total_output_tokens': 0,
        'total_tokens': 0,
        'total_cost': 0.0,
        'avg_tokens_per_call': 0,
        'avg_duration_ms': 0,
        'avg_tokens_per_second': 0,
        'zero_token_success_calls': 0,
    }


# --------------------------------------------------------------------------- #
# Paged record lists
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize(
    ('method_name', 'list_key'),
    [
        ('monitoring_messages', 'messages'),
        ('monitoring_llm_calls', 'llm_calls'),
        ('monitoring_tool_calls', 'tool_calls'),
        ('monitoring_embedding_calls', 'embedding_calls'),
        ('monitoring_sessions', 'sessions'),
        ('monitoring_errors', 'errors'),
        ('monitoring_feedback', 'feedback'),
    ],
)
def test_monitoring_paged_list_is_empty_and_zero_filled(
    client: DashboardClient, method_name: str, list_key: str
) -> None:
    data = _data(getattr(client, method_name)(limit=5))

    assert set(data) == {list_key, 'total', 'limit', 'offset'}
    assert data[list_key] == []
    assert data['total'] == 0
    assert data['limit'] == 5
    assert data['offset'] == 0


# --------------------------------------------------------------------------- #
# Feedback + session analysis
# --------------------------------------------------------------------------- #
def test_monitoring_feedback_stats_zero_values(client: DashboardClient) -> None:
    data = _data(client.monitoring_feedback_stats())

    assert set(data) == {'total_feedback', 'total_likes', 'total_dislikes', 'satisfaction_rate', 'by_bot'}
    assert data['total_feedback'] == 0
    assert data['total_likes'] == 0
    assert data['total_dislikes'] == 0
    assert data['satisfaction_rate'] == 0
    assert data['by_bot'] == []


def test_monitoring_session_analysis_reports_not_found(client: DashboardClient) -> None:
    data = _data(client.monitoring_session_analysis('pytest-missing-session'))

    assert data == {'session_id': 'pytest-missing-session', 'found': False}


def test_monitoring_inflight_stream_first_frame(client: DashboardClient) -> None:
    # Real SSE route: the server pushes one snapshot frame immediately, then
    # keeps the connection open. Read one frame, then close the generator.
    stream = client.monitoring_inflight_stream(max_frames=1)
    try:
        frame = next(stream)
    finally:
        stream.close()

    assert frame['kind'] == 'snapshot'
    assert set(frame['data']) == {'items', 'active_total', 'truncated'}
    assert frame['data']['items'] == []
    assert frame['data']['active_total'] == 0
    assert frame['data']['truncated'] is False



def test_monitoring_message_details_missing_raises_api_error(client: DashboardClient) -> None:
    with pytest.raises(KitApiError) as excinfo:
        client.monitoring_message_details('999999')

    assert excinfo.value.status == 404
    assert excinfo.value.code == 'resource_not_found'


def test_monitoring_reset_context_missing_session_raises_api_error(client: DashboardClient) -> None:
    with pytest.raises(KitApiError) as excinfo:
        client.monitoring_reset_session_context(bot_id='pytest-bot', session_id='pytest-session')

    assert excinfo.value.status == 404
    assert excinfo.value.code == 'resource_not_found'


# --------------------------------------------------------------------------- #
# CSV export
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize(
    ('export_type', 'expected_header'),
    [
        ('messages', 'id,timestamp,bot_id,bot_name'),
        ('llm-calls', 'id,timestamp,model_name,input_tokens'),
        ('errors', 'id,timestamp,error_type,error_message'),
    ],
)
def test_monitoring_export_returns_csv(
    client: DashboardClient, export_type: str, expected_header: str
) -> None:
    text = client.monitoring_export(export_type)

    assert text.startswith('\ufeff'), 'upstream CSV carries a UTF-8 BOM'
    lines = text.splitlines()
    assert lines[0].lstrip('\ufeff').startswith(expected_header)
    assert len(lines) == 1, 'fresh database: header row only'


def test_monitoring_export_rejects_unknown_type(client: DashboardClient) -> None:
    with pytest.raises(KitApiError) as excinfo:
        client.monitoring_export('not-a-type')

    # Upstream answers HTTP 200 with {"code": 400}; the client raises on body code.
    assert excinfo.value.status == 200
    assert 'Invalid export type' in str(excinfo.value)


# --------------------------------------------------------------------------- #
# Zero-credential contract
# --------------------------------------------------------------------------- #
def test_client_sends_no_credentials(dashboard_url: str) -> None:
    client = DashboardClient(dashboard_url)

    assert client.api_key is None
    assert client.user_token is None
    # The real proof: the credential-free request is accepted above; the base
    # client only adds Authorization / X-API-Key when they were configured.
    assert _data(client.stats_basic())['query_count'] >= 0
