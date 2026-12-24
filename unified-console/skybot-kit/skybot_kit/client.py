"""Stdlib-only HTTP client for a running skybot-kit instance.

Other projects can vendor/copy this module (or import it from the installed
``skybot-kit`` distribution) to talk to the six feature areas without pulling
in ``requests`` or the kernel itself.

Authentication mirrors the kernel's HTTP layer:

* ``X-API-Key: <api.global_api_key>`` for API-key routes, or
* ``Authorization: Bearer <user token>`` for Workspace routes.

The upstream envelope is ``{"code": 0, "msg": "ok", "data": ...}`` on success;
``/healthz`` is the one exception and returns ``{"code": 0, "msg": "ok",
"resources": {...}}`` directly. Methods return the decoded JSON object as-is so
callers never lose fields; :meth:`KitClient.request` raises
:class:`KitApiError` for non-2xx responses or a non-zero ``code``.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

DEFAULT_BASE_URL = 'http://127.0.0.1:5300'


class KitApiError(RuntimeError):
    """Raised when the instance answers with an error envelope or HTTP status."""

    def __init__(self, message: str, *, status: int = 0, code: Any = None, payload: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.payload = payload


def _clean_params(params: dict[str, Any] | None) -> dict[str, Any]:
    if not params:
        return {}
    cleaned: dict[str, Any] = {}
    for key, value in params.items():
        if value is None:
            continue
        if isinstance(value, bool):
            cleaned[key] = 'true' if value else 'false'
        else:
            cleaned[key] = value
    return cleaned


class KitClient:
    """Minimal client for the SkyBot kernel HTTP API (six feature areas)."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        *,
        api_key: str | None = None,
        user_token: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = base_url.rstrip('/')
        self.api_key = api_key
        self.user_token = user_token
        self.timeout = timeout

    # ------------------------------------------------------------------ core
    def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: Any = None,
    ) -> Any:
        """Perform one request and return the decoded JSON payload."""
        url = self.base_url + path
        query = _clean_params(params)
        if query:
            url += '?' + urllib.parse.urlencode(query, doseq=True)

        data = None
        headers = {'Accept': 'application/json'}
        if json_body is not None:
            data = json.dumps(json_body, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        if self.api_key:
            headers['X-API-Key'] = self.api_key
        if self.user_token:
            headers['Authorization'] = f'Bearer {self.user_token}'

        request = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read().decode('utf-8', errors='replace')
                status = response.status
        except urllib.error.HTTPError as error:
            raw = error.read().decode('utf-8', errors='replace')
            try:
                payload = json.loads(raw) if raw else None
            except json.JSONDecodeError:
                payload = raw
            message = ''
            if isinstance(payload, dict):
                message = str(payload.get('msg') or payload.get('message') or '')
            raise KitApiError(
                message or f'HTTP {error.code} for {method.upper()} {path}',
                status=error.code,
                code=payload.get('code') if isinstance(payload, dict) else None,
                payload=payload,
            ) from error
        except urllib.error.URLError as error:
            raise KitApiError(f'cannot reach {self.base_url}: {error.reason}') from error

        if not raw:
            return None
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as error:
            raise KitApiError(f'non-JSON response from {path}: {raw[:200]!r}', status=status) from error

        if isinstance(payload, dict) and payload.get('code') not in (None, 0, 'ok'):
            raise KitApiError(
                str(payload.get('msg') or 'request failed'),
                status=status,
                code=payload.get('code'),
                payload=payload,
            )
        return payload

    def get(self, path: str, **params: Any) -> Any:
        return self.request('GET', path, params=params)

    def post(self, path: str, json_body: Any = None, **params: Any) -> Any:
        return self.request('POST', path, params=params, json_body=json_body)

    def put(self, path: str, json_body: Any = None, **params: Any) -> Any:
        return self.request('PUT', path, params=params, json_body=json_body)

    def delete(self, path: str, **params: Any) -> Any:
        return self.request('DELETE', path, params=params)

    # -------------------------------------------------------------- platform
    def healthz(self) -> dict[str, Any]:
        """``GET /healthz`` -> ``{code, msg, resources}`` (process/db/runtime stats)."""
        return self.request('GET', '/healthz')

    # ------------------------------------------------------------- dashboard
    def monitoring_overview(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/overview`` (botId/pipelineId/startTime/endTime)."""
        return self.get('/api/v1/monitoring/overview', **params)

    def monitoring_data(self, **params: Any) -> Any:
        """``GET /api/v1/monitoring/data``."""
        return self.get('/api/v1/monitoring/data', **params)

    # ------------------------------------------------------------- scheduler
    def schedules(self) -> Any:
        return self.get('/api/v1/schedules')

    def create_schedule(self, payload: dict[str, Any]) -> Any:
        return self.post('/api/v1/schedules', payload)

    def schedule(self, schedule_uuid: str) -> Any:
        return self.get(f'/api/v1/schedules/{schedule_uuid}')

    def update_schedule(self, schedule_uuid: str, payload: dict[str, Any]) -> Any:
        return self.put(f'/api/v1/schedules/{schedule_uuid}', payload)

    def delete_schedule(self, schedule_uuid: str) -> Any:
        return self.delete(f'/api/v1/schedules/{schedule_uuid}')

    def schedule_runs(self, schedule_uuid: str) -> Any:
        return self.get(f'/api/v1/schedules/{schedule_uuid}/runs')

    # ------------------------------------------------------------------ bots
    def bots(self) -> Any:
        return self.get('/api/v1/platform/bots')

    def create_bot(self, payload: dict[str, Any]) -> Any:
        return self.post('/api/v1/platform/bots', payload)

    def bot(self, bot_uuid: str) -> Any:
        return self.get(f'/api/v1/platform/bots/{bot_uuid}')

    def update_bot(self, bot_uuid: str, payload: dict[str, Any]) -> Any:
        return self.put(f'/api/v1/platform/bots/{bot_uuid}', payload)

    def delete_bot(self, bot_uuid: str) -> Any:
        return self.delete(f'/api/v1/platform/bots/{bot_uuid}')

    def send_bot_message(self, bot_uuid: str, payload: dict[str, Any]) -> Any:
        return self.post(f'/api/v1/platform/bots/{bot_uuid}/send_message', payload)

    def platforms(self) -> Any:
        """``GET /api/v1/platform/adapters`` (installed platform adapters)."""
        return self.get('/api/v1/platform/adapters')

    # ------------------------------------------------------------- pipelines
    def pipelines(self) -> Any:
        return self.get('/api/v1/pipelines')

    def create_pipeline(self, payload: dict[str, Any]) -> Any:
        return self.post('/api/v1/pipelines', payload)

    def pipeline(self, pipeline_uuid: str) -> Any:
        return self.get(f'/api/v1/pipelines/{pipeline_uuid}')

    def update_pipeline(self, pipeline_uuid: str, payload: dict[str, Any]) -> Any:
        return self.put(f'/api/v1/pipelines/{pipeline_uuid}', payload)

    def delete_pipeline(self, pipeline_uuid: str) -> Any:
        return self.delete(f'/api/v1/pipelines/{pipeline_uuid}')

    def run_pipeline(self, pipeline_uuid: str, payload: dict[str, Any]) -> Any:
        return self.post(f'/api/v1/pipelines/{pipeline_uuid}/run', payload)

    # ----------------------------------------------------------- knowledge
    def knowledge_bases(self) -> Any:
        return self.get('/api/v1/knowledge/bases')

    def create_knowledge_base(self, payload: dict[str, Any]) -> Any:
        return self.post('/api/v1/knowledge/bases', payload)

    def knowledge_base(self, kb_uuid: str) -> Any:
        return self.get(f'/api/v1/knowledge/bases/{kb_uuid}')

    def delete_knowledge_base(self, kb_uuid: str) -> Any:
        return self.delete(f'/api/v1/knowledge/bases/{kb_uuid}')

    def knowledge_files(self, kb_uuid: str) -> Any:
        return self.get(f'/api/v1/knowledge/bases/{kb_uuid}/files')

    def retrieve(self, kb_uuid: str, payload: dict[str, Any]) -> Any:
        return self.post(f'/api/v1/knowledge/bases/{kb_uuid}/retrieve', payload)

    # ------------------------------------------------------------ extensions
    def extensions(self) -> Any:
        return self.get('/api/v1/extensions')

    # --------------------------------------------------------------- generic
    def api_prefixes(self) -> dict[str, str]:
        """The six area prefixes, handy for health probes."""
        return {
            'dashboard': '/api/v1/monitoring/overview',
            'scheduler': '/api/v1/schedules',
            'bots': '/api/v1/platform/bots',
            'pipeline': '/api/v1/pipelines',
            'kb': '/api/v1/knowledge/bases',
            'extensions': '/api/v1/extensions',
        }


__all__ = ['DEFAULT_BASE_URL', 'KitApiError', 'KitClient']
