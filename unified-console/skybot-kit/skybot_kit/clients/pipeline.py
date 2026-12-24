"""Client for the `Pipeline` (processor) feature area of a skybot-kit instance.

The kernel exposes the pipeline CRUD/run surface at ``/api/v1/pipelines``
(``skybot/pkg/api/http/controller/groups/pipelines/pipelines.py``). A Pipeline
is the unit that receives a platform message, runs it through the fixed stage
chain (``legacy_pipelines.stages``) and answers through an Agent **Runner** that
is supplied by a plugin.

Everything here is plain REST; no WebSocket is involved. The one upstream route
this client deliberately does not wrap is the duplex dashboard socket
(``/api/v1/pipelines/<uuid>/chat``) because it belongs to the WebUI chat lane,
not to the processor API.

Run records are not exposed by the pipelines router. The kernel records every
execution as a ``MonitoringMessage`` row; the supported read path is the
monitoring API, wrapped by :meth:`PipelineClient.executions` and
:meth:`PipelineClient.execution` (``/api/v1/monitoring/executions``).

The client reuses :class:`skybot_kit.client.KitClient`, so in the kit's default
``auth.mode: none`` it sends **no** credential headers at all::

    >>> from skybot_kit.clients.pipeline import PipelineClient
    >>> pipelines = PipelineClient('http://127.0.0.1:8824')
    >>> uuid = pipelines.create('smoke pipeline')
    >>> pipelines.run(uuid, 'hello')
    {'pipeline_uuid': '...', 'query_id': '...', 'status': 'failed', ...}

A non-2xx answer or a non-zero ``code`` raises
:class:`skybot_kit.client.KitApiError`; callers that need the raw status (for
example to assert a 404 after deletion) should use :meth:`raw_get`.
"""

from __future__ import annotations

import time
import typing

from ..client import DEFAULT_BASE_URL, KitApiError, KitClient

PIPELINES_PREFIX = '/api/v1/pipelines'
MONITORING_EXECUTIONS_PREFIX = '/api/v1/monitoring/executions'


def minimal_config(
    *,
    runner_id: str = '',
    group_context: str = 'member',
    exception_handling: str | None = None,
) -> dict[str, typing.Any]:
    """Build the smallest valid pipeline config (the two core sections).

    ``ai`` selects the Agent Runner and ``output`` carries the response
    settings. When ``runner_id`` is empty the pipeline is valid but cannot
    answer: the execution fails at the processor stage with
    ``no runner selected``. Select a plugin Runner ID
    (``plugin:<author>/<plugin>/<runner>``) to make it answer, which requires a
    connected plugin runtime that ships such a Runner.
    """

    config: dict[str, typing.Any] = {
        'ai': {
            'runner': {'id': runner_id, 'group-context': group_context, 'expire-time': 0},
            'runner_config': {},
        },
        'output': {'misc': {'track-function-calls': False}},
    }
    if exception_handling:
        config['output']['misc']['exception-handling'] = exception_handling
    return config


class PipelineClient:
    """Typed wrapper around the Pipeline REST surface.

    ``client`` allows an already configured :class:`KitClient` (for example one
    that carries a token when ``auth.mode: required``) to be reused; otherwise a
    fresh credential-free client is created for ``base_url``.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        *,
        client: KitClient | None = None,
        timeout: float = 120.0,
    ) -> None:
        self.client = client or KitClient(base_url, timeout=timeout)
        #: Reason of the last execution, filled by :meth:`run` from ``error``.
        self.last_run: dict[str, typing.Any] | None = None

    # ------------------------------------------------------------------ core
    @property
    def base_url(self) -> str:
        return self.client.base_url

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: typing.Any = None,
        params: dict[str, typing.Any] | None = None,
    ) -> typing.Any:
        """Raw request against ``/api/v1/pipelines...`` with the kit envelope."""

        return self.client.request(method, path, params=params, json_body=json_body)

    def raw_get(self, path: str, **params: typing.Any) -> tuple[int, dict[str, typing.Any]]:
        """GET returning ``(status, body)`` including 4xx/5xx instead of raising."""

        try:
            return 200, self.client.get(path, **params)
        except KitApiError as error:
            if error.status:
                payload = error.payload if isinstance(error.payload, dict) else {'code': error.code, 'msg': str(error)}
                return error.status, payload
            raise

    # ------------------------------------------------------------- pipelines
    def list(  # noqa: A003 - matches the HTTP verb-oriented API
        self,
        *,
        sort_by: str = 'created_at',
        sort_order: str = 'DESC',
    ) -> list[dict[str, typing.Any]]:
        """``GET /api/v1/pipelines`` -> the Workspace's pipelines."""

        payload = self.client.get(
            PIPELINES_PREFIX,
            sort_by=sort_by,
            sort_order=sort_order,
        )
        data = payload.get('data') or {}
        pipelines = data.get('pipelines') or []
        return list(pipelines)

    def create(
        self,
        name: str,
        *,
        description: str = '',
        config: dict[str, typing.Any] | None = None,
        extensions_preferences: dict[str, typing.Any] | None = None,
        is_default: bool = False,
    ) -> str:
        """``POST /api/v1/pipelines`` -> the new ``uuid``.

        Omitting ``config`` lets the kernel write its default template (empty
        Runner). The response also carries ``ignored_keys`` (config keys the
        kernel does not know), which is logged at debug level here.
        """

        body: dict[str, typing.Any] = {
            'name': name,
            'description': description,
            'is_default': is_default,
        }
        if config is not None:
            body['config'] = config
        if extensions_preferences is not None:
            body['extensions_preferences'] = extensions_preferences
        payload = self.client.post(PIPELINES_PREFIX, body)
        return typing.cast(str, (payload.get('data') or {})['uuid'])

    def metadata(self) -> list[dict[str, typing.Any]]:
        """``GET /api/v1/pipelines/_/metadata`` -> config schema sections.

        Returns the three sections ``ai`` / ``speech`` / ``output``; the Runner
        option list is filled from the live plugin runtime when one is
        connected.
        """

        payload = self.client.get(f'{PIPELINES_PREFIX}/_/metadata')
        return list((payload.get('data') or {}).get('configs') or [])

    def get(self, pipeline_uuid: str) -> dict[str, typing.Any] | None:
        """``GET /api/v1/pipelines/<uuid>``; ``None`` when the id does not exist."""

        status, payload = self.raw_get(f'{PIPELINES_PREFIX}/{pipeline_uuid}')
        if status == 404:
            return None
        if status != 200:
            raise KitApiError(
                str(payload.get('msg') or f'HTTP {status}'),
                status=status,
                code=payload.get('code'),
                payload=payload,
            )
        return (payload.get('data') or {}).get('pipeline')

    def update(self, pipeline_uuid: str, **fields: typing.Any) -> list[str]:
        """``PUT /api/v1/pipelines/<uuid>``; returns the ``ignored_keys`` list.

        A partial update is accepted: the kernel merges ``config`` sections with
        the stored ones and refuses to change ``uuid`` / ``workspace_uuid`` /
        ``for_version`` / ``stages`` / ``is_default`` (they are dropped silently).
        """

        payload = self.client.put(f'{PIPELINES_PREFIX}/{pipeline_uuid}', dict(fields))
        return list((payload.get('data') or {}).get('ignored_keys') or [])

    def delete(self, pipeline_uuid: str) -> bool:
        """``DELETE /api/v1/pipelines/<uuid>``; ``False`` when it was already gone."""

        try:
            self.client.delete(f'{PIPELINES_PREFIX}/{pipeline_uuid}')
        except KitApiError as error:
            if error.status == 404:
                return False
            raise
        return True

    def copy(self, pipeline_uuid: str) -> dict[str, typing.Any]:
        """``POST /api/v1/pipelines/<uuid>/copy`` -> ``{uuid, ignored_keys}``."""

        payload = self.client.post(f'{PIPELINES_PREFIX}/{pipeline_uuid}/copy', {})
        return dict(payload.get('data') or {})

    # ------------------------------------------------------------ extensions
    def get_extensions(self, pipeline_uuid: str) -> dict[str, typing.Any]:
        """``GET /api/v1/pipelines/<uuid>/extensions``.

        Returns bound plugins / MCP servers / skills and the available plugin
        list. On a kit whose plugin runtime is not connected this route answers
        ``503 plugin_runtime_not_connected`` (a dependency answer, not auth).
        """

        payload = self.client.get(f'{PIPELINES_PREFIX}/{pipeline_uuid}/extensions')
        return dict(payload.get('data') or {})

    def update_extensions(self, pipeline_uuid: str, **fields: typing.Any) -> None:
        """``PUT /api/v1/pipelines/<uuid>/extensions``.

        Accepted keys are ``bound_plugins`` / ``bound_mcp_servers`` /
        ``bound_skills`` / ``bound_mcp_resources`` / ``enable_all_plugins`` /
        ``enable_all_mcp_servers`` / ``enable_all_skills`` /
        ``mcp_resource_agent_read_enabled``. Only the keys passed here are sent;
        the route fills the omitted ones with its defaults (``[]`` / ``True``),
        so pass a complete preference set when the others must be preserved.
        """

        allowed = {
            'bound_plugins',
            'bound_mcp_servers',
            'bound_skills',
            'bound_mcp_resources',
            'enable_all_plugins',
            'enable_all_mcp_servers',
            'enable_all_skills',
            'mcp_resource_agent_read_enabled',
            'workspace_operations',
            'allowed_platform_tools',
            'allow_reminders',
        }
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError(f'unknown extension preference keys: {sorted(unknown)}')
        self.client.put(f'{PIPELINES_PREFIX}/{pipeline_uuid}/extensions', dict(fields))

    # ------------------------------------------------------------------- run
    def run(self, pipeline_uuid: str, message: str) -> dict[str, typing.Any]:
        """``POST /api/v1/pipelines/<uuid>/run`` (debug run, synchronous).

        The kernel enqueues one query against the websocket-proxy bot and waits
        up to 60 s for it to drain. The answer is the execution summary::

            {'pipeline_uuid': ..., 'session_id': ..., 'query_id': ...,
             'status': 'completed' | 'failed' | 'unknown',
             'replies': [...], 'reply': '...', 'message_id': ...,
             'error': '...'   # present when status != 'completed'
            }

        A request that times out upstream returns ``status='unknown'``; it is
        never retried automatically.
        """

        payload = self.client.post(f'{PIPELINES_PREFIX}/{pipeline_uuid}/run', {'message': message})
        data = dict(payload.get('data') or {})
        self.last_run = data
        return data

    # ------------------------------------------------------------ run records
    def executions(
        self,
        *,
        pipeline_uuid: str | None = None,
        source: str = 'pipeline',
        status: typing.Iterable[str] | None = None,
        limit: int = 50,
        offset: int = 0,
        summary: bool = False,
    ) -> dict[str, typing.Any]:
        """``GET /api/v1/monitoring/executions`` filtered to pipeline runs.

        Returns ``{items, total, summary?}``; each item is the unified execution
        row (``status``, ``pipeline_id``, ``handled_by``, previews). This is the
        REST read path for "run records" of the processor feature.
        """

        params: dict[str, typing.Any] = {
            'source': source,
            'limit': limit,
            'offset': offset,
            'summary': 'false' if not summary else 'true',
        }
        if pipeline_uuid:
            params['pipelineId'] = pipeline_uuid
        if status:
            params['status'] = list(status)
        payload = self.client.request('GET', MONITORING_EXECUTIONS_PREFIX, params=params)
        return dict(payload.get('data') or {})

    def execution(
        self,
        execution_id: str,
        *,
        source: str = 'pipeline',
        section: str | None = None,
    ) -> dict[str, typing.Any]:
        """``GET /api/v1/monitoring/executions/<source>/<id>`` -> full trace.

        ``section`` may be ``overview`` / ``inputs`` / ``outputs`` /
        ``deliveries`` / ``conversation`` / ``related`` / ``events`` /
        ``llm_calls`` / ``tool_calls`` / ``errors``.
        """

        params = {'section': section} if section else None
        payload = self.client.request(
            'GET',
            f'{MONITORING_EXECUTIONS_PREFIX}/{source}/{execution_id}',
            params=params,
        )
        return dict(payload.get('data') or {})

    def wait_for_execution(
        self,
        pipeline_uuid: str,
        *,
        execution_id: str | None = None,
        timeout: float = 30.0,
        interval: float = 1.0,
    ) -> dict[str, typing.Any] | None:
        """Poll the execution list until this run shows up (or ``timeout``).

        A debug run records its ``MonitoringMessage`` on the same request that
        produced it, so the first poll usually succeeds; the helper exists for
        slower disks. Pass ``execution_id`` (``message_id`` of :meth:`run`) to
        wait for that exact record; otherwise the newest record is returned.
        """

        deadline = time.monotonic() + timeout
        latest: dict[str, typing.Any] | None = None
        while True:
            page = self.executions(pipeline_uuid=pipeline_uuid, limit=20)
            items = page.get('items') or []
            if items:
                latest = items[0]
                if execution_id is None or latest.get('id') == execution_id:
                    return latest
                latest = next((item for item in items if item.get('id') == execution_id), latest)
            if time.monotonic() >= deadline:
                return latest
            time.sleep(interval)


__all__ = ['MONITORING_EXECUTIONS_PREFIX', 'PIPELINES_PREFIX', 'PipelineClient', 'minimal_config']
