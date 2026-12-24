"""Extensions sub-client: install / enable / execute / uninstall plugins.

The kernel exposes the extension feature through **three** real upstream route
groups, and this module wraps all of them for an integrator:

===========================  ==============================================  =========================
surface                      upstream routes                                 used for
===========================  ==============================================  =========================
``/api/v1/extensions``       ``GET`` (aggregate plugins + MCP + skills)      listing
``/api/v1/plugins``          30 routes (``groups/plugins.py:74``)            install/enable/execute
``/api/v1/system``           ``status/plugin-system``, ``tasks/<id>``        runtime + task polling
===========================  ==============================================  =========================

Two upstream facts this client encodes instead of hiding:

1. **The plugin runtime must be connected** before any install/list call can
   succeed. Without it ``GET /api/v1/extensions`` and ``GET /api/v1/plugins``
   answer ``503 plugin_runtime_not_connected`` (``group.py:360``). Use
   :meth:`ExtensionsClient.runtime_status` / :meth:`wait_for_runtime` first.
2. **There is no HTTP route to disable an installed plugin** in SkyBot 4.12.1.
   ``plugin_settings.enabled`` only ever flips to true (permission
   confirmation, ``plugin_permissions.py:337``); removing a plugin is
   :meth:`uninstall`. :meth:`disable_plugin` therefore raises
   :class:`PluginToggleUnsupportedError` instead of inventing a fake endpoint.

Marketplace installs go through the kernel itself (``POST
/api/v1/plugins/install/marketplace`` -> ``connector.py _download_marketplace_package``
-> ``{space.url}/api/v1/marketplace/plugins/download/<author>/<name>/<version>``),
and are asynchronous: the POST returns a ``task_id`` and
:meth:`wait_for_task` follows it to a terminal state.

Zero-credential usage (the kit default, ``auth.mode: none``)::

    from skybot_kit.clients.extensions import ExtensionsClient

    ext = ExtensionsClient('http://127.0.0.1:8826')       # no token, no API key
    assert ext.wait_for_runtime()['is_connected'] is True
    plugins = ext.list_plugins()                           # [] when none installed
    task = ext.install_local('HelloPlugin-0.1.6.lbpkg')    # .lbpkg direct upload
    ext.wait_for_task(task['task_id'])
    ext.enable_plugin('RockChinQ', 'HelloPlugin')          # confirm permissions
    ext.page_api('langbot-team', 'StickerHub', 'hub', '/stats')

With ``auth.mode: required`` pass ``api_key=`` / ``user_token=`` exactly like
:class:`skybot_kit.client.KitClient`.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ..client import KitApiError, KitClient

EXTENSIONS_PATH = '/api/v1/extensions'
PLUGINS_PATH = '/api/v1/plugins'
SYSTEM_PATH = '/api/v1/system'
OPERATIONS_PATH = '/api/v1/operations'

#: Task states reported by ``task_mgr``; anything else means "still running".
TERMINAL_TASK_STATES = frozenset({'FINISHED', 'FAILED', 'CANCELLED'})

#: Extension kinds the aggregate list may return.
EXTENSION_TYPES = ('plugin', 'mcp', 'skill')

#: Upstream has no route that sets ``plugin_settings.enabled`` back to false.
DISABLE_UNSUPPORTED = (
    'SkyBot 4.12.1 exposes no HTTP route to disable an installed plugin: '
    'plugin_settings.enabled only flips to true on permission confirmation '
    '(skybot/pkg/api/application/plugin_permissions.py:337). '
    'Uninstall it, or remove it from the bound plugins of a pipeline.'
)


class KitTaskFailedError(RuntimeError):
    """Raised when an asynchronous kernel task finishes with an exception."""

    def __init__(self, message: str, *, task: Mapping[str, Any] | None = None) -> None:
        super().__init__(message)
        self.task = dict(task or {})


class PluginToggleUnsupportedError(RuntimeError):
    """Raised by :meth:`ExtensionsClient.disable_plugin`; see module docstring."""


def _unwrap(payload: Any) -> Any:
    """Return ``payload['data']`` for the kernel envelope, else ``payload``."""
    if isinstance(payload, Mapping) and 'data' in payload:
        return payload['data']
    return payload


def plugin_identity(plugin: Mapping[str, Any] | None) -> str:
    """Return ``author/name`` for one plugin descriptor.

    Upstream is inconsistent: a *locally* installed plugin descriptor carries an
    ``owner`` field, while a *marketplace* installation of the same code only
    carries the identity inside ``manifest.manifest.metadata`` (measured on
    4.12.1). Integrations should therefore never key on ``owner`` alone.
    """

    if not isinstance(plugin, Mapping):
        return ''
    owner = str(plugin.get('owner') or '').strip()
    if owner:
        return owner
    metadata = ((plugin.get('manifest') or {}).get('manifest') or {}).get('metadata') or {}
    author = str(metadata.get('author') or '').strip()
    name = str(metadata.get('name') or '').strip()
    if author and name:
        return f'{author}/{name}'
    return ''


def _multipart(
    fields: Mapping[str, str],
    files: Mapping[str, tuple[str, bytes, str]],
) -> tuple[bytes, str]:
    """Encode one ``multipart/form-data`` body (no third-party dependency)."""

    boundary = '----skybotkit' + uuid.uuid4().hex
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode('utf-8')
        )
    for name, (filename, content, content_type) in files.items():
        chunks.append(
            (
                f'--{boundary}\r\n'
                f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
                f'Content-Type: {content_type}\r\n\r\n'
            ).encode('utf-8')
        )
        chunks.append(content)
        chunks.append(b'\r\n')
    chunks.append(f'--{boundary}--\r\n'.encode('utf-8'))
    return b''.join(chunks), f'multipart/form-data; boundary={boundary}'


def _execute_command_payload(
    command_text: str,
    *,
    session: Mapping[str, Any] | None = None,
    privilege: int = 1,
    query_id: int = 1,
) -> dict[str, Any]:
    """Build the ``ExecuteContext`` wire body a command action expects.

    Mirrors ``langbot_plugin.api.entities.builtin.command.context.ExecuteContext``
    (``query_id``, ``session``, ``command``/``crt_command``, ``params`` ...).
    Used only by the operator debug action route; ordinary integrations should
    call :meth:`ExtensionsClient.page_api`.
    """

    tokens = command_text.split()
    if not tokens:
        raise ValueError('command_text must not be empty')
    session_payload = {
        'launcher_type': 'person',
        'launcher_id': 'skybot-kit',
        'sender_id': 'skybot-kit',
        **dict(session or {}),
    }
    return {
        'query_id': int(query_id),
        'session': session_payload,
        'command_text': command_text,
        'full_command_text': '!' + command_text,
        'command': tokens[0],
        'crt_command': tokens[0],
        'params': tokens[1:],
        'crt_params': tokens[1:],
        'privilege': int(privilege),
    }


class ExtensionsClient(KitClient):
    """Plugins / extensions API client for a running ``skybot-kit`` instance.

    Inherits transport, timeout, optional credentials and error mapping from
    :class:`~skybot_kit.client.KitClient`; methods return unwrapped payloads.
    """

    # ------------------------------------------------------------- operations
    def _request_multipart(
        self,
        method: str,
        path: str,
        *,
        fields: Mapping[str, str],
        files: Mapping[str, tuple[str, bytes, str]],
        params: Mapping[str, Any] | None = None,
    ) -> Any:
        """POST one multipart body; the base client only speaks JSON."""

        url = self.base_url + path
        if params:
            query = '&'.join(f'{key}={urllib.parse.quote(str(value))}' for key, value in params.items())
            url += '?' + query
        body, content_type = _multipart(fields, files)
        headers = {'Accept': 'application/json', 'Content-Type': content_type}
        if self.api_key:
            headers['X-API-Key'] = self.api_key
        if self.user_token:
            headers['Authorization'] = f'Bearer {self.user_token}'
        request = urllib.request.Request(url, data=body, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read().decode('utf-8', errors='replace')
        except urllib.error.HTTPError as error:
            raw = error.read().decode('utf-8', errors='replace')
            payload = _json_or_text(raw)
            message = payload.get('msg') if isinstance(payload, dict) else ''
            raise KitApiError(
                str(message or f'HTTP {error.code} for {method.upper()} {path}'),
                status=error.code,
                code=payload.get('code') if isinstance(payload, dict) else None,
                payload=payload,
            ) from error
        except urllib.error.URLError as error:
            raise KitApiError(f'cannot reach {self.base_url}: {error.reason}') from error
        payload = _json_or_text(raw)
        if isinstance(payload, dict) and payload.get('code') not in (None, 0, 'ok'):
            raise KitApiError(
                str(payload.get('msg') or 'request failed'),
                code=payload.get('code'),
                payload=payload,
            )
        return payload

    # ---------------------------------------------------------------- runtime
    def runtime_status(self) -> dict[str, Any]:
        """``GET /api/v1/system/status/plugin-system`` -> runtime connector state.

        Returns ``{'is_enable': bool, 'is_connected': bool,
        'plugin_connector_error': 'ok' | <error>}``. This route answers 200 even
        when the runtime is down, so it is the cheap probe for readiness.
        """
        return dict(_unwrap(self.request('GET', f'{SYSTEM_PATH}/status/plugin-system')) or {})

    def is_runtime_connected(self) -> bool:
        """``True`` when the kernel holds a live plugin-runtime connection."""
        try:
            return bool(self.runtime_status().get('is_connected'))
        except KitApiError:
            return False

    def wait_for_runtime(self, timeout: float = 120.0, interval: float = 2.0) -> dict[str, Any]:
        """Poll :meth:`runtime_status` until connected or ``timeout`` elapsed."""

        deadline = time.monotonic() + max(float(timeout), 0.0)
        status: dict[str, Any] = {}
        while True:
            status = self.runtime_status()
            if status.get('is_connected'):
                return status
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    'plugin runtime did not connect within '
                    f'{timeout:g}s (last status: {status.get("plugin_connector_error")!r})'
                )
            time.sleep(max(float(interval), 0.2))

    # ------------------------------------------------------------- extensions
    def list_extensions(self, *, kind: str | None = None) -> list[dict[str, Any]]:
        """``GET /api/v1/extensions`` -> aggregate list of plugins/MCP/skills.

        ``kind`` filters client-side on the upstream ``type`` field
        (``'plugin'`` / ``'mcp'`` / ``'skill'``).
        """

        data = _unwrap(self.request('GET', EXTENSIONS_PATH)) or {}
        items = list(data.get('extensions') or [])
        if kind is not None:
            if kind not in EXTENSION_TYPES:
                raise ValueError(f'kind must be one of {EXTENSION_TYPES}')
            items = [item for item in items if item.get('type') == kind]
        return items

    def list_plugins(self) -> list[dict[str, Any]]:
        """``GET /api/v1/plugins`` -> installed plugin descriptors.

        Each entry carries ``manifest``, ``components``, ``enabled``,
        ``status`` and ``install_source``. The ``owner`` (``author/name``)
        field exists for locally installed plugins only; use
        :func:`plugin_identity` for a stable identity.
        """

        data = _unwrap(self.request('GET', PLUGINS_PATH)) or {}
        return list(data.get('plugins') or [])

    def find_plugin(self, author: str, plugin_name: str) -> dict[str, Any] | None:
        """Return one installed plugin from the list, or ``None``."""

        owner = f'{author}/{plugin_name}'
        for plugin in self.list_plugins():
            if plugin_identity(plugin) == owner:
                return plugin
        return None

    def get_plugin(self, author: str, plugin_name: str) -> dict[str, Any] | None:
        """``GET /api/v1/plugins/<author>/<name>`` -> descriptor or ``None``."""

        try:
            data = _unwrap(self.request('GET', f'{PLUGINS_PATH}/{author}/{plugin_name}')) or {}
        except KitApiError as error:
            if error.status == 404:
                return None
            raise
        return data.get('plugin')

    def list_commands(self) -> list[dict[str, Any]]:
        """``GET /api/v1/plugins/commands`` -> commands registered by plugins."""

        data = _unwrap(self.request('GET', f'{PLUGINS_PATH}/commands')) or {}
        return list(data.get('commands') or [])

    def list_tools(self) -> list[dict[str, Any]]:
        """Tools are not exposed as their own route; read them from the manifests."""

        tools: list[dict[str, Any]] = []
        for plugin in self.list_plugins():
            for component in plugin.get('components') or []:
                if (component.get('manifest') or {}).get('kind') == 'Tool':
                    tools.append({'owner': plugin_identity(plugin), 'component': component})
        return tools

    def get_config(self, author: str, plugin_name: str) -> dict[str, Any]:
        """``GET /api/v1/plugins/<a>/<n>/config`` -> the stored plugin config."""

        data = _unwrap(self.request('GET', f'{PLUGINS_PATH}/{author}/{plugin_name}/config')) or {}
        return dict(data.get('config') or {})

    def update_config(self, author: str, plugin_name: str, config: Mapping[str, Any]) -> dict[str, Any]:
        """``PUT /api/v1/plugins/<a>/<n>/config`` -> store new configuration."""

        return dict(
            _unwrap(
                self.request(
                    'PUT',
                    f'{PLUGINS_PATH}/{author}/{plugin_name}/config',
                    json_body=dict(config),
                )
            )
            or {}
        )

    def readme(self, author: str, plugin_name: str, *, language: str = 'en') -> str:
        """``GET /api/v1/plugins/<a>/<n>/readme`` -> Markdown readme text."""

        data = (
            _unwrap(self.request('GET', f'{PLUGINS_PATH}/{author}/{plugin_name}/readme', params={'language': language}))
            or {}
        )
        return str(data.get('readme') or '')

    def logs(self, author: str, plugin_name: str, *, limit: int = 200, level: str | None = None) -> dict[str, Any]:
        """``GET /api/v1/plugins/<a>/<n>/logs`` -> runtime log snapshot."""

        return dict(
            _unwrap(
                self.request(
                    'GET',
                    f'{PLUGINS_PATH}/{author}/{plugin_name}/logs',
                    params={'limit': limit, 'level': level},
                )
            )
            or {}
        )

    # ----------------------------------------------------------- permissions
    def get_permissions(self, author: str, plugin_name: str) -> dict[str, Any]:
        """``GET /api/v1/plugins/<a>/<n>/permissions`` -> declaration/grants."""

        return dict(
            _unwrap(self.request('GET', f'{PLUGINS_PATH}/{author}/{plugin_name}/permissions')) or {}
        )

    def enable_plugin(self, author: str, plugin_name: str) -> dict[str, Any]:
        """Enable an installed plugin by confirming its declared permissions.

        This is the **only** upstream path that sets ``enabled=true`` (fresh
        installs of a plugin without a ``spec.permissions`` declaration stay in
        ``status='pending_confirmation'`` / ``enabled=false`` until this call).
        The declaration is read back from the kernel, so legacy plugin
        packages get their whole compatibility grant set confirmed.
        """

        current = self.get_permissions(author, plugin_name)
        capabilities = [item['id'] for item in current.get('permissions') or []]
        if current.get('compatibility_mode'):
            workspace_operations: list[str] = []
        else:
            workspace_operations = [
                item['id']
                for item in current.get('permissions') or []
                if item.get('category') == 'workspace_operations'
            ]
            capabilities = [
                item['id']
                for item in current.get('permissions') or []
                if item.get('category', 'capabilities') == 'capabilities'
            ]
        return dict(
            _unwrap(
                self.request(
                    'PUT',
                    f'{PLUGINS_PATH}/{author}/{plugin_name}/permissions',
                    json_body={
                        'workspace_operations': workspace_operations,
                        'capabilities': capabilities,
                        'confirm': True,
                    },
                )
            )
            or {}
        )

    def disable_plugin(self, author: str, plugin_name: str) -> None:
        """Unsupported by upstream SkyBot 4.12.1: see :data:`DISABLE_UNSUPPORTED`."""

        del author, plugin_name
        raise PluginToggleUnsupportedError(DISABLE_UNSUPPORTED)

    # ------------------------------------------------------------- marketplace
    def marketplace_search(
        self,
        query: str = '',
        *,
        page: int = 1,
        page_size: int = 10,
        sort_by: str = 'install_count',
        sort_order: str = 'DESC',
        component_filter: str | None = None,
    ) -> dict[str, Any]:
        """Search the configured marketplace through the kernel.

        The WebUI talks to Space directly; the kernel exposes the same search as
        the application operation ``plugin.marketplace.search`` (routed by
        ``GET/POST /api/v1/operations/<operation_id>``), which honours
        ``space.url`` and needs no extra credential. Returns
        ``{'plugins': [...], 'total': int, 'page': int, 'page_size': int}``.
        A 502 ``marketplace_unavailable`` means Space itself is unreachable.
        """

        body = {
            'query': query,
            'page': int(page),
            'page_size': int(page_size),
            'sort_by': sort_by,
            'sort_order': sort_order,
        }
        if component_filter:
            body['component_filter'] = component_filter
        return dict(
            _unwrap(self.request('POST', f'{OPERATIONS_PATH}/plugin.marketplace.search', json_body=body)) or {}
        )

    def marketplace_readme(
        self,
        author: str,
        plugin_name: str,
        *,
        language: str = 'en_US',
        start: int = 0,
    ) -> dict[str, Any]:
        """Marketplace README through the ``plugin.marketplace.readme`` operation."""

        return dict(
            _unwrap(
                self.request(
                    'POST',
                    f'{OPERATIONS_PATH}/plugin.marketplace.readme',
                    json_body={
                        'author': author,
                        'plugin_name': plugin_name,
                        'language': language,
                        'start': int(start),
                    },
                )
            )
            or {}
        )

    # ---------------------------------------------------------------- install
    def install_marketplace(
        self,
        author: str,
        plugin_name: str,
        *,
        version: str | None = None,
        auto_confirm_permissions: bool = False,
    ) -> dict[str, Any]:
        """``POST /api/v1/plugins/install/marketplace`` -> ``{'task_id': int}``.

        The kernel downloads ``{space.url}/api/v1/marketplace/plugins/download/
        <author>/<name>/<version>`` (version resolved from Space when omitted),
        verifies the certificate/admission policy, persists the ``.lbpkg`` in
        BinaryStorage, applies the installation to the runtime and (with
        ``auto_confirm_permissions``) confirms its declared permissions.
        """

        body: dict[str, Any] = {'plugin_author': author, 'plugin_name': plugin_name}
        if version:
            body['plugin_version'] = version
        if auto_confirm_permissions:
            body['auto_confirm_permissions'] = True
        return dict(
            _unwrap(self.request('POST', f'{PLUGINS_PATH}/install/marketplace', json_body=body)) or {}
        )

    def install_marketplace_and_wait(
        self,
        author: str,
        plugin_name: str,
        *,
        version: str | None = None,
        auto_confirm_permissions: bool = False,
        timeout: float = 600.0,
    ) -> dict[str, Any]:
        """:meth:`install_marketplace` + :meth:`wait_for_task`."""

        task = self.install_marketplace(
            author,
            plugin_name,
            version=version,
            auto_confirm_permissions=auto_confirm_permissions,
        )
        return self.wait_for_task(task['task_id'], timeout=timeout)

    def install_local(
        self,
        package: str | os.PathLike[str] | bytes,
        *,
        filename: str | None = None,
        allow_incompatible: bool = False,
        administrator_force: bool = False,
    ) -> dict[str, Any]:
        """``POST /api/v1/plugins/install/local`` (multipart) -> ``{'task_id': int}``.

        ``package`` is either a path to a ``.lbpkg`` file or its bytes. This is
        the offline counterpart of :meth:`install_marketplace`: it runs the same
        verification/admission/storage/apply pipeline without touching Space,
        which is the working path when the marketplace is unreachable.
        """

        content, resolved_name = _read_package(package, filename)
        return dict(
            _unwrap(
                self._request_multipart(
                    'POST',
                    f'{PLUGINS_PATH}/install/local',
                    fields={
                        'allow_incompatible': 'true' if allow_incompatible else 'false',
                        'administrator_force': 'true' if administrator_force else 'false',
                    },
                    files={'file': (resolved_name, content, 'application/zip')},
                )
            )
            or {}
        )

    def preview_local(self, package: str | os.PathLike[str] | bytes, *, filename: str | None = None) -> dict[str, Any]:
        """``POST /api/v1/plugins/install/local/preview`` -> manifest metadata."""

        content, resolved_name = _read_package(package, filename)
        return dict(
            _unwrap(
                self._request_multipart(
                    'POST',
                    f'{PLUGINS_PATH}/install/local/preview',
                    fields={},
                    files={'file': (resolved_name, content, 'application/zip')},
                )
            )
            or {}
        )

    def upgrade(self, author: str, plugin_name: str) -> dict[str, Any]:
        """``POST /api/v1/plugins/<a>/<n>/upgrade`` -> ``{'task_id': int}``."""

        return dict(_unwrap(self.request('POST', f'{PLUGINS_PATH}/{author}/{plugin_name}/upgrade')) or {})

    def uninstall(self, author: str, plugin_name: str, *, delete_data: bool = False) -> dict[str, Any]:
        """``DELETE /api/v1/plugins/<a>/<n>`` -> ``{'task_id': int}``.

        ``delete_data=True`` also drops the installation's own data directory;
        the runtime's content-addressed artifact cache is not garbage collected
        immediately either way.
        """

        return dict(
            _unwrap(
                self.request(
                    'DELETE',
                    f'{PLUGINS_PATH}/{author}/{plugin_name}',
                    params={'delete_data': 'true' if delete_data else 'false'},
                )
            )
            or {}
        )

    def uninstall_and_wait(
        self,
        author: str,
        plugin_name: str,
        *,
        delete_data: bool = False,
        timeout: float = 300.0,
    ) -> dict[str, Any]:
        """:meth:`uninstall` + :meth:`wait_for_task`."""

        task = self.uninstall(author, plugin_name, delete_data=delete_data)
        return self.wait_for_task(task['task_id'], timeout=timeout)

    # ------------------------------------------------------------------ tasks
    def get_task(self, task_id: int | str) -> dict[str, Any] | None:
        """``GET /api/v1/system/tasks/<id>`` -> task record (``None`` if gone)."""

        try:
            return _unwrap(self.request('GET', f'{SYSTEM_PATH}/tasks/{task_id}'))
        except KitApiError as error:
            if error.status == 404:
                return None
            raise

    def wait_for_task(self, task_id: int | str, *, timeout: float = 600.0, interval: float = 1.5) -> dict[str, Any]:
        """Follow one async kernel task until it is done.

        Returns the final task record. Raises :class:`KitTaskFailedError` when
        the task ended with an exception (the kernel keeps the full traceback in
        ``runtime.exception_traceback``, which is attached to the error).
        """

        deadline = time.monotonic() + max(float(timeout), 0.0)
        task: dict[str, Any] = {}
        while True:
            task = self.get_task(task_id) or {}
            runtime = task.get('runtime') or {}
            if runtime.get('done'):
                # The kernel publishes ``done`` and the failure details in the
                # same update; one extra read keeps callers from racing it.
                task = self.get_task(task_id) or task
                runtime = task.get('runtime') or {}
                exception = runtime.get('exception') or ''
                # ``exception`` is sometimes left empty while the traceback is
                # populated (measured for marketplace transport failures), so a
                # non-empty traceback must count as failure too.
                traceback_text = runtime.get('exception_traceback') or ''
                if exception or traceback_text:
                    detail = exception or _traceback_error_line(traceback_text)
                    raise KitTaskFailedError(
                        f'task {task_id} failed: {detail.splitlines()[0]}',
                        task=task,
                    )
                state = str(runtime.get('state') or '').upper()
                if state in {'FAILED', 'CANCELLED'}:
                    raise KitTaskFailedError(f'task {task_id} ended in state {state}', task=task)
                return task
            if time.monotonic() >= deadline:
                raise TimeoutError(f'task {task_id} did not finish within {timeout:g}s')
            time.sleep(max(float(interval), 0.2))

    # -------------------------------------------------------------- execution
    def page_api(
        self,
        author: str,
        plugin_name: str,
        page_id: str,
        endpoint: str,
        *,
        method: str = 'GET',
        body: Any = None,
    ) -> Any:
        """Execute one call into a plugin's ``Page`` component via ``page-api``.

        ``POST /api/v1/plugins/<a>/<n>/page-api`` forwards the request to the
        plugin's ``Page.handle_api`` in the runtime and returns its JSON result.
        This is the supported way to **run** plugin code without a bot or an
        Agent; a plugin page that answers ``/stats`` is enough to prove the
        runtime executes the installed artifact.
        """

        if not endpoint.startswith('/') or '..' in endpoint:
            raise ValueError('endpoint must start with "/" and must not contain ".."')
        data = _unwrap(
            self.request(
                'POST',
                f'{PLUGINS_PATH}/{author}/{plugin_name}/page-api',
                json_body={
                    'page_id': page_id,
                    'endpoint': endpoint,
                    'method': method.upper(),
                    'body': body if body is not None else {},
                },
            )
        )
        return data

    def webhooks(self, author: str, plugin_name: str) -> list[dict[str, Any]]:
        """``GET /api/v1/plugins/<a>/<n>/webhooks`` -> public webhook URLs."""

        data = _unwrap(self.request('GET', f'{PLUGINS_PATH}/{author}/{plugin_name}/webhooks')) or {}
        return list(data.get('webhooks') or [])

    def call_action(self, action: str, data: Mapping[str, Any], *, timeout: float = 30.0) -> Any:
        """Call one raw runtime action: ``POST /api/v1/system/debug/plugin/action``.

        Operator-only surface: enabled by ``skybot serve --debug``
        (``system.py:474`` requires ``constants.debug_mode``). It also requires a
        Workspace-bound runtime handler; the OSS standalone profile answers
        ``500 ValueError: Plugin Runtime is not bound to a Workspace`` (measured,
        see ``markdown/skybot-kit-extensions.md``), so prefer
        :meth:`page_api` for execution.
        """

        return _unwrap(
            self.request(
                'POST',
                f'{SYSTEM_PATH}/debug/plugin/action',
                json_body={'action': action, 'data': dict(data), 'timeout': float(timeout)},
            )
        )

    def execute_command(
        self,
        author: str,
        plugin_name: str,
        command_text: str,
        *,
        session: Mapping[str, Any] | None = None,
        privilege: int = 1,
        query_id: int = 1,
        timeout: float = 30.0,
    ) -> Any:
        """Run one plugin ``Command`` through the operator debug action route.

        Wraps :meth:`call_action` with ``action='execute_command'`` and a valid
        ``ExecuteContext`` body restricted to ``author/name``. Same prerequisites
        and same OSS-standalone limitation as :meth:`call_action`.
        """

        return self.call_action(
            'execute_command',
            {
                'command_context': _execute_command_payload(
                    command_text,
                    session=session,
                    privilege=privilege,
                    query_id=query_id,
                ),
                'include_plugins': [f'{author}/{plugin_name}'],
            },
            timeout=timeout,
        )


def _json_or_text(raw: str) -> Any:
    try:
        return json.loads(raw) if raw else None
    except json.JSONDecodeError:
        return raw


def _traceback_error_line(traceback_text: str) -> str:
    """Return the most specific line of a kernel task traceback."""

    lines = [line.strip() for line in str(traceback_text or '').splitlines() if line.strip()]
    return lines[-1] if lines else 'unknown task failure'


def _read_package(package: str | os.PathLike[str] | bytes, filename: str | None) -> tuple[bytes, str]:
    if isinstance(package, bytes):
        return package, filename or 'plugin.lbpkg'
    path = Path(package)
    return path.read_bytes(), filename or path.name


__all__ = [
    'DISABLE_UNSUPPORTED',
    'EXTENSION_TYPES',
    'EXTENSIONS_PATH',
    'ExtensionsClient',
    'OPERATIONS_PATH',
    'PLUGINS_PATH',
    'PluginToggleUnsupportedError',
    'SYSTEM_PATH',
    'TERMINAL_TASK_STATES',
    'KitTaskFailedError',
    'plugin_identity',
]
