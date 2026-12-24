"""Dashboard sub-client: runtime stats + monitoring (observability) routes.

The kernel mounts the dashboard feature under two real upstream route groups:

* ``/api/v1/stats``      - one route,  ``GET /basic``           (``groups/stats.py``)
* ``/api/v1/monitoring`` - 18 routes, see ``groups/monitoring.py``

This module wraps every JSON route of that surface (plus the CSV export) with
methods named after the routes, so an integrator calls the dashboard without
hand-building URLs. It only uses the standard library and inherits the HTTP
plumbing (timeout, credential headers, ``KitApiError``) from
:class:`skybot_kit.client.KitClient`.

Return contract
---------------
Like the base client, methods return the **complete upstream envelope**::

    {"code": 0, "msg": "ok", "data": {...}}

``KitClient`` raises :class:`~skybot_kit.client.KitApiError` on a non-2xx
status **or** a non-zero ``body.code``. Two upstream quirks worth knowing:

* ``GET /monitoring/executions/<source>/<id>`` answers **HTTP 200** with
  ``{"code": 404, "msg": "Execution not found"}`` when the id is unknown.
  The client therefore raises ``KitApiError(status=200, code=404)``.
* ``GET /monitoring/export?type=<bad>`` likewise answers HTTP 200 with
  ``{"code": 400, ...}`` and is raised the same way.

Zero-credential use (the kit default, ``auth.mode: none``)::

    from skybot_kit.clients.dashboard import DashboardClient
    dashboard = DashboardClient('http://127.0.0.1:8821')   # no token, no API key
    envelope = dashboard.monitoring_overview()
    assert envelope['data']['total_messages'] == 0

With ``auth.mode: required`` pass ``api_key=`` or ``user_token=`` to the
constructor exactly like :class:`KitClient`.
"""

from __future__ import annotations

import datetime as _dt
import json
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator, Mapping
from typing import Any

from ..client import DEFAULT_BASE_URL, KitApiError, KitClient

STATS_PREFIX = '/api/v1/stats'
MONITORING_PREFIX = '/api/v1/monitoring'

#: Query parameter names accepted by the upstream routes (camelCase) plus the
#: snake_case spellings this client accepts so callers can stay Pythonic.
_PARAM_ALIASES: dict[str, str] = {
    'bot_id': 'botId',
    'bot_ids': 'botId',
    'botId': 'botId',
    'pipeline_id': 'pipelineId',
    'pipeline_ids': 'pipelineId',
    'pipelineId': 'pipelineId',
    'agent_id': 'agentId',
    'agent_ids': 'agentId',
    'agentId': 'agentId',
    'status': 'status',
    'statuses': 'status',
    'execution_statuses': 'status',
    'session_id': 'sessionId',
    'session_ids': 'sessionId',
    'sessionId': 'sessionId',
    'start_time': 'startTime',
    'startTime': 'startTime',
    'end_time': 'endTime',
    'endTime': 'endTime',
    'knowledge_base_id': 'knowledgeBaseId',
    'knowledgeBaseId': 'knowledgeBaseId',
    'user_query': 'userQuery',
    'userQuery': 'userQuery',
    'launcher_id': 'launcherId',
    'launcherId': 'launcherId',
    'is_active': 'isActive',
    'isActive': 'isActive',
    'feedback_type': 'feedbackType',
    'feedbackType': 'feedbackType',
    'export_type': 'type',
    'type': 'type',
    'limit': 'limit',
    'offset': 'offset',
    'source': 'source',
    'mode': 'mode',
    'handling': 'handling',
    'summary': 'summary',
    'bucket': 'bucket',
    'section': 'section',
}


def _param_value(value: Any) -> Any:
    """Encode one query value the way the upstream parsers expect it."""

    if isinstance(value, _dt.datetime):
        if value.tzinfo is None:  # naive datetimes are treated as UTC by the kernel
            value = value.replace(tzinfo=_dt.timezone.utc)
        return value.astimezone(_dt.timezone.utc).isoformat().replace('+00:00', 'Z')
    if isinstance(value, _dt.date):
        return value.isoformat()
    if isinstance(value, bool):
        return 'true' if value else 'false'
    return value


def _route_params(params: Mapping[str, Any]) -> dict[str, Any]:
    """Translate ``snake_case`` kwargs to real route names and drop ``None``.

    Lists/tuples become repeated query parameters (``?botId=a&botId=b``), which
    is what ``quart.request.args.getlist(...)`` reads upstream.
    """

    translated: dict[str, Any] = {}
    for key, value in params.items():
        if value is None:
            continue
        target = _PARAM_ALIASES.get(key, key)
        if isinstance(value, (list, tuple, set, frozenset)):
            values = [_param_value(item) for item in value if item is not None]
            if values:
                translated[target] = values
        else:
            translated[target] = _param_value(value)
    return translated


class DashboardClient(KitClient):
    """Credential-optional client for the dashboard (stats + monitoring) routes.

    Construct it with the instance URL only; the kit boots with
    ``auth.mode: none`` so no credential is needed. The client shares the
    transport of :class:`KitClient` and can be combined with the other
    sub-clients in the same process.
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

    # ------------------------------------------------------------------ stats
    def stats_basic(self) -> Any:
        """``GET /api/v1/stats/basic``.

        ``data`` = ``{"active_session_count": int, "conversation_count": int,
        "query_count": int}`` - live runtime counters of the current Workspace,
        not historical monitoring rows.
        """

        return self.get(f'{STATS_PREFIX}/basic')

    def basic_stats(self) -> Any:
        """Alias of :meth:`stats_basic` (task-board naming)."""

        return self.stats_basic()

    # ------------------------------------------------------------- monitoring
    def monitoring_overview(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/overview``.

        Params: ``bot_ids`` / ``pipeline_ids`` (repeatable), ``start_time`` /
        ``end_time`` (datetime or ISO 8601 string). ``data`` = message/traffic
        rollup: ``total_messages``, ``llm_calls``, ``embedding_calls``,
        ``model_calls``, ``success_rate``, ``active_sessions``.
        """

        return self.get(f'{MONITORING_PREFIX}/overview', **_route_params(params))

    def overview(self, **params: Any) -> Any:
        """Alias of :meth:`monitoring_overview`."""

        return self.monitoring_overview(**params)

    def monitoring_data(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/data`` - the dashboard page payload.

        ``data`` keys: ``traffic`` (bucket/points/truncated), ``overview``,
        ``messages``, ``llmCalls``, ``toolCalls``, ``embeddingCalls``,
        ``sessions``, ``errors``, ``totalCount``.
        """

        return self.get(f'{MONITORING_PREFIX}/data', **_route_params(params))

    def data(self, **params: Any) -> Any:
        """Alias of :meth:`monitoring_data`."""

        return self.monitoring_data(**params)

    def monitoring_traffic(self, **params: Any) -> dict[str, Any]:
        """Convenience reader for ``/monitoring/data``'s ``traffic`` block.

        There is no standalone ``/monitoring/traffic`` route upstream; the
        series is embedded in ``/monitoring/data`` (or streamed via
        ``/monitoring/in-flight/stream``).
        """

        return self.monitoring_data(**params)['data']['traffic']

    def monitoring_executions(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/executions`` - unified execution list.

        Params: ``bot_ids``, ``pipeline_ids``, ``agent_ids``, ``statuses``
        (repeatable), ``source`` (all/agent/pipeline/workflow/event), ``mode``
        (all/real/debug), ``handling`` (all/ai/command/plugin/policy),
        ``start_time``/``end_time``, ``limit``, ``offset`` and
        ``summary=False`` to skip the aggregate block.
        """

        return self.get(f'{MONITORING_PREFIX}/executions', **_route_params(params))

    def monitoring_execution(self, source: str, execution_id: str, **params: Any) -> Any:
        """``GET /api/v1/monitoring/executions/<source>/<execution_id>``.

        ``source`` is ``agent``, ``pipeline``, ``workflow`` or ``event``.
        ``params.section`` selects ``overview`` / ``trace`` / a paginated
        section; ``offset``/``limit`` page it.

        Unknown ids answer HTTP 200 + ``{"code": 404, "msg": "Execution not
        found"}`` upstream, so this raises ``KitApiError(status=200, code=404)``.
        """

        source_path = urllib.parse.quote(str(source), safe='')
        id_path = urllib.parse.quote(str(execution_id), safe='')
        return self.get(
            f'{MONITORING_PREFIX}/executions/{source_path}/{id_path}',
            **_route_params(params),
        )

    def monitoring_token_statistics(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/token-statistics``.

        Params: ``bucket`` (``hour``/``day``), ``statuses``, ``mode``,
        ``bot_ids``, ``pipeline_ids``, window. ``data`` = ``summary``,
        ``by_model``, ``by_model_truncated``, ``timeseries``,
        ``timeseries_truncated``, ``bucket``.
        """

        return self.get(f'{MONITORING_PREFIX}/token-statistics', **_route_params(params))

    def token_statistics(self, **params: Any) -> Any:
        """Alias of :meth:`monitoring_token_statistics`."""

        return self.monitoring_token_statistics(**params)

    def monitoring_messages(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/messages`` -> ``messages``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/messages', **_route_params(params))

    def monitoring_llm_calls(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/llm-calls`` -> ``llm_calls``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/llm-calls', **_route_params(params))

    def monitoring_tool_calls(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/tool-calls`` -> ``tool_calls``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/tool-calls', **_route_params(params))

    def monitoring_embedding_calls(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/embedding-calls`` -> ``embedding_calls``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/embedding-calls', **_route_params(params))

    def monitoring_sessions(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/sessions`` -> ``sessions``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/sessions', **_route_params(params))

    def monitoring_errors(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/errors`` -> ``errors``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/errors', **_route_params(params))

    def monitoring_feedback_stats(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/feedback/stats``.

        ``data`` = ``total_feedback``, ``total_likes``, ``total_dislikes``,
        ``satisfaction_rate``, ``by_bot``.
        """

        return self.get(f'{MONITORING_PREFIX}/feedback/stats', **_route_params(params))

    def monitoring_feedback(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/feedback`` -> ``feedback``/``total``/``limit``/``offset``."""

        return self.get(f'{MONITORING_PREFIX}/feedback', **_route_params(params))

    def monitoring_session_analysis(self, session_id: str, **params: Any) -> Any:
        """``GET /api/v1/monitoring/sessions/<session_id>/analysis``.

        Returns ``{"session_id": ..., "found": bool}`` for unknown sessions
        (HTTP 200 + ``code=0``); a found session adds the full statistics.
        """

        path_id = urllib.parse.quote(str(session_id), safe='')
        return self.get(f'{MONITORING_PREFIX}/sessions/{path_id}/analysis', **_route_params(params))

    def monitoring_message_details(self, message_id: str, **params: Any) -> Any:
        """``GET /api/v1/monitoring/messages/<message_id>/details``.

        Unknown ids answer HTTP 404 ``{"code": "resource_not_found"}`` and raise
        :class:`KitApiError`.
        """

        path_id = urllib.parse.quote(str(message_id), safe='')
        return self.get(f'{MONITORING_PREFIX}/messages/{path_id}/details', **_route_params(params))

    def monitoring_reset_session_context(
        self,
        *,
        bot_id: str | None = None,
        session_id: str | None = None,
        payload: Mapping[str, Any] | None = None,
    ) -> Any:
        """``POST /api/v1/monitoring/sessions/reset-context``.

        Body: ``{"bot_id": ..., "session_id": ...}``. Missing sessions answer
        HTTP 404 ``resource_not_found``.
        """

        body: dict[str, Any] = dict(payload or {})
        if bot_id is not None:
            body['bot_id'] = bot_id
        if session_id is not None:
            body['session_id'] = session_id
        return self.post(f'{MONITORING_PREFIX}/sessions/reset-context', body)

    def monitoring_export(self, export_type: str = 'messages', **params: Any) -> str:
        """``GET /api/v1/monitoring/export`` - CSV download as text.

        Unlike the JSON methods this returns the raw CSV (UTF-8 with BOM), not
        an envelope. ``export_type`` is one of ``messages``, ``llm-calls``,
        ``embedding-calls``, ``errors``, ``sessions``, ``feedback``. Upstream
        answers HTTP 200 + ``{"code": 400}`` for an invalid type, which raises
        :class:`KitApiError`.
        """

        query = _route_params({**params, 'type': export_type})
        return self._request_text(f'{MONITORING_PREFIX}/export', query)

    def monitoring_inflight_stream(self, *, max_frames: int | None = None) -> Iterator[dict[str, Any]]:
        """Iterate the ``GET /api/v1/monitoring/in-flight/stream`` SSE feed.

        This is a **blocking** generator: it yields one decoded ``data:`` frame
        per loop and stops when the server closes the stream or
        ``max_frames`` frames were read. Close the generator to disconnect.
        There is no JSON envelope because the route is ``text/event-stream``.
        """

        url = self.base_url + f'{MONITORING_PREFIX}/in-flight/stream'
        request = urllib.request.Request(url, headers=self._raw_headers(), method='GET')
        try:
            response = urllib.request.urlopen(request, timeout=self.timeout)
        except urllib.error.HTTPError as error:
            raise self._error_from_response(error.code, error.read()) from error
        except urllib.error.URLError as error:
            raise KitApiError(f'cannot reach {self.base_url}: {error.reason}') from error

        yielded = 0
        try:
            for raw_line in response:
                line = raw_line.decode('utf-8', errors='replace').strip()
                if not line.startswith('data:'):
                    continue
                payload = line[len('data:') :].strip()
                if not payload:
                    continue
                try:
                    frame = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                yield frame
                yielded += 1
                if max_frames is not None and yielded >= max_frames:
                    break
        finally:
            response.close()

    # ---------------------------------------------------------------- helpers
    def _raw_headers(self) -> dict[str, str]:
        headers = {'Accept': 'application/json, text/csv, text/event-stream'}
        if self.api_key:
            headers['X-API-Key'] = self.api_key
        if self.user_token:
            headers['Authorization'] = f'Bearer {self.user_token}'
        return headers

    def _request_text(self, path: str, query: Mapping[str, Any]) -> str:
        url = self.base_url + path
        encoded = urllib.parse.urlencode(query, doseq=True)
        if encoded:
            url += '?' + encoded
        request = urllib.request.Request(url, headers=self._raw_headers(), method='GET')
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read()
                content_type = response.headers.get('Content-Type', '')
        except urllib.error.HTTPError as error:
            raise self._error_from_response(error.code, error.read()) from error
        except urllib.error.URLError as error:
            raise KitApiError(f'cannot reach {self.base_url}: {error.reason}') from error

        text = raw.decode('utf-8', errors='replace')
        if 'json' in content_type.lower():
            try:
                payload = json.loads(text)
            except json.JSONDecodeError:
                return text
            if isinstance(payload, dict) and payload.get('code') not in (None, 0, 'ok'):
                raise self._error_from_response(200, raw, payload=payload)
            return text
        return text

    @staticmethod
    def _error_from_response(status: int, raw: bytes, *, payload: Any = None) -> KitApiError:
        if payload is None:
            text = raw.decode('utf-8', errors='replace') if raw else ''
            try:
                payload = json.loads(text) if text else None
            except json.JSONDecodeError:
                payload = None
        message = ''
        code: Any = None
        if isinstance(payload, dict):
            message = str(payload.get('msg') or payload.get('message') or '')
            code = payload.get('code')
        return KitApiError(message or f'HTTP {status}', status=status, code=code, payload=payload)


__all__ = [
    'DashboardClient',
    'MONITORING_PREFIX',
    'STATS_PREFIX',
]
