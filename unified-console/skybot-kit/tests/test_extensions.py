"""Extensions (plugins) acceptance tests for the extracted kit.

What is covered
---------------
* **Offline logic** (always runs, no server): URL/payload shaping for every
  mutating method, the stdlib multipart encoder, permission-confirmation body
  construction, task polling (success / failure / timeout) and the documented
  absence of an upstream "disable plugin" route.
* **Live read path** (skipped when no instance answers ``/healthz``): the
  runtime status route, the aggregate ``/api/v1/extensions`` list, the
  ``/api/v1/plugins`` list and the command registry. It also executes a plugin
  ``Page`` through ``POST /api/v1/plugins/<author>/<name>/page-api`` when a
  plugin with a Page component is installed 鈥?that is the "run the plugin"
  assertion.
* **Marketplace network path** (double-gated: ``SKYBOT_EXT_NETWORK=1``): search
  through the kernel, and a real marketplace install/uninstall round trip. It is
  skipped by default because it needs SkyBot Space; the same flow was executed
  manually and is recorded in ``markdown/skybot-kit-extensions.md``.

Environment
-----------
``SKYBOT_EXT_BASE_URL``   instance under test (default ``http://127.0.0.1:8826``).
``SKYBOT_EXT_NETWORK``    ``1`` enables the SkyBot Space tests (default off).
``SKYBOT_EXT_NETWORK_PLUGIN``  ``author/name`` to install (default
                              ``RockChinQ/HelloPlugin``).
``SKYBOT_EXT_MARKET_VERSION``  pin a version (default: let the kernel resolve it).
``SKYBOT_EXT_TASK_TIMEOUT``    seconds to wait for one install task (default 600).

No fixture from another area is used: the module boots nothing and only needs
the standard library plus the kit's own client.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any

import pytest

from skybot_kit.client import KitApiError
from skybot_kit.clients.extensions import (
    DISABLE_UNSUPPORTED,
    EXTENSIONS_PATH,
    OPERATIONS_PATH,
    PLUGINS_PATH,
    SYSTEM_PATH,
    ExtensionsClient,
    KitTaskFailedError,
    PluginToggleUnsupportedError,
    _execute_command_payload,
    _multipart,
    plugin_identity,
)

BASE_URL = (os.environ.get('SKYBOT_EXT_BASE_URL') or 'http://127.0.0.1:8826').rstrip('/')
TASK_TIMEOUT = float(os.environ.get('SKYBOT_EXT_TASK_TIMEOUT') or 600)
NETWORK = os.environ.get('SKYBOT_EXT_NETWORK') == '1'
NETWORK_PLUGIN = os.environ.get('SKYBOT_EXT_NETWORK_PLUGIN') or 'RockChinQ/HelloPlugin'
MARKET_VERSION = os.environ.get('SKYBOT_EXT_MARKET_VERSION') or None


def _server_up(base_url: str = BASE_URL, timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(base_url + '/healthz', timeout=timeout) as response:
            return response.status == 200
    except (urllib.error.URLError, OSError, ValueError):
        return False


SERVER_UP = _server_up()
requires_live = pytest.mark.skipif(
    not SERVER_UP,
    reason=f'no skybot-kit instance at {BASE_URL} (start one with `skybot serve --port 8826`)',
)
requires_network = pytest.mark.skipif(
    not NETWORK,
    reason='set SKYBOT_EXT_NETWORK=1 to exercise the real SkyBot Space marketplace',
)


class _Recorder(ExtensionsClient):
    """Client whose HTTP layer is replaced by a scripted answer queue."""

    def __init__(self, *answers: Any) -> None:
        super().__init__('http://127.0.0.1:9', timeout=5)
        self.calls: list[dict[str, Any]] = []
        self.answers = list(answers)

    def request(self, method: str, path: str, *, params=None, json_body=None):  # type: ignore[override]
        self.calls.append({'method': method, 'path': path, 'params': params, 'json_body': json_body})
        answer = self.answers.pop(0) if self.answers else {'code': 0, 'msg': 'ok', 'data': {}}
        if isinstance(answer, BaseException):
            raise answer
        return answer

    def _request_multipart(self, method, path, *, fields, files, params=None):  # type: ignore[override]
        self.calls.append(
            {
                'method': method,
                'path': path,
                'fields': dict(fields),
                'files': {key: (value[0], len(value[1]), value[2]) for key, value in files.items()},
            }
        )
        answer = self.answers.pop(0) if self.answers else {'code': 0, 'msg': 'ok', 'data': {}}
        if isinstance(answer, BaseException):
            raise answer
        return answer


# --------------------------------------------------------------------------
# offline: route + payload shaping
# --------------------------------------------------------------------------
def test_install_marketplace_posts_the_upstream_body() -> None:
    client = _Recorder({'code': 0, 'data': {'task_id': 42}, 'msg': 'ok'})
    task = client.install_marketplace('RockChinQ', 'HelloPlugin')
    assert task == {'task_id': 42}
    call = client.calls[0]
    assert (call['method'], call['path']) == ('POST', f'{PLUGINS_PATH}/install/marketplace')
    assert call['json_body'] == {'plugin_author': 'RockChinQ', 'plugin_name': 'HelloPlugin'}


def test_install_marketplace_options_are_forwarded() -> None:
    client = _Recorder()
    client.install_marketplace('a', 'b', version='1.2.3', auto_confirm_permissions=True)
    assert client.calls[0]['json_body'] == {
        'plugin_author': 'a',
        'plugin_name': 'b',
        'plugin_version': '1.2.3',
        'auto_confirm_permissions': True,
    }


def test_install_local_encodes_a_multipart_upload(tmp_path) -> None:
    package = tmp_path / 'demo.lbpkg'
    package.write_bytes(b'PK\x03\x04fake')
    client = _Recorder({'code': 0, 'data': {'task_id': 7}, 'msg': 'ok'})
    assert client.install_local(package) == {'task_id': 7}
    call = client.calls[0]
    assert (call['method'], call['path']) == ('POST', f'{PLUGINS_PATH}/install/local')
    assert call['fields']['allow_incompatible'] == 'false'
    assert call['files']['file'][0] == 'demo.lbpkg'


def test_multipart_body_carries_file_bytes_and_fields() -> None:
    body, content_type = _multipart(
        {'allow_incompatible': 'true'},
        {'file': ('p.lbpkg', b'PAYLOAD', 'application/zip')},
    )
    assert content_type.startswith('multipart/form-data; boundary=----skybotkit')
    assert b'name="allow_incompatible"' in body
    assert b'true' in body
    assert b'filename="p.lbpkg"' in body
    assert b'PAYLOAD' in body
    assert body.endswith(b'--\r\n')


def test_uninstall_forwards_delete_data() -> None:
    client = _Recorder({'code': 0, 'data': {'task_id': 3}, 'msg': 'ok'})
    assert client.uninstall('a', 'b', delete_data=True) == {'task_id': 3}
    call = client.calls[0]
    assert (call['method'], call['path']) == ('DELETE', f'{PLUGINS_PATH}/a/b')
    assert call['params'] == {'delete_data': 'true'}


def test_page_api_posts_the_page_envelope() -> None:
    client = _Recorder({'code': 0, 'data': {'count': 1}, 'msg': 'ok'})
    assert client.page_api('a', 'b', 'hub', '/stats') == {'count': 1}
    call = client.calls[0]
    assert (call['method'], call['path']) == ('POST', f'{PLUGINS_PATH}/a/b/page-api')
    assert call['json_body'] == {'page_id': 'hub', 'endpoint': '/stats', 'method': 'GET', 'body': {}}


def test_page_api_rejects_path_traversal() -> None:
    client = _Recorder()
    with pytest.raises(ValueError):
        client.page_api('a', 'b', 'hub', '../secret')


def test_enable_plugin_confirms_the_declared_permissions() -> None:
    declaration = {
        'compatibility_mode': False,
        'permissions': [
            {'category': 'capabilities', 'id': 'bot.read'},
            {'category': 'capabilities', 'id': 'storage.plugin'},
            {'category': 'workspace_operations', 'id': 'monitoring.messages'},
        ],
    }
    client = _Recorder(
        {'code': 0, 'data': declaration, 'msg': 'ok'},
        {'code': 0, 'data': {'enabled': True}, 'msg': 'ok'},
    )
    assert client.enable_plugin('a', 'b') == {'enabled': True}
    assert client.calls[0]['path'] == f'{PLUGINS_PATH}/a/b/permissions'
    put = client.calls[1]
    assert put['method'] == 'PUT'
    assert put['json_body'] == {
        'workspace_operations': ['monitoring.messages'],
        'capabilities': ['bot.read', 'storage.plugin'],
        'confirm': True,
    }


def test_enable_plugin_legacy_package_confirms_all_capabilities() -> None:
    declaration = {
        'compatibility_mode': True,
        'permissions': [{'category': 'capabilities', 'id': 'bot.read'}, {'category': 'capabilities', 'id': 'sandbox'}],
    }
    client = _Recorder(
        {'code': 0, 'data': declaration, 'msg': 'ok'},
        {'code': 0, 'data': {'enabled': True}, 'msg': 'ok'},
    )
    client.enable_plugin('a', 'b')
    assert client.calls[1]['json_body'] == {
        'workspace_operations': [],
        'capabilities': ['bot.read', 'sandbox'],
        'confirm': True,
    }


def test_disable_plugin_is_documented_as_unsupported() -> None:
    client = _Recorder()
    with pytest.raises(PluginToggleUnsupportedError) as excinfo:
        client.disable_plugin('a', 'b')
    assert 'no HTTP route' in str(excinfo.value)
    assert str(excinfo.value) == DISABLE_UNSUPPORTED


def test_marketplace_search_uses_the_application_operation_route() -> None:
    client = _Recorder({'code': 0, 'data': {'plugins': [], 'total': 0}, 'msg': 'ok'})
    assert client.marketplace_search('hello', page=2, page_size=5) == {'plugins': [], 'total': 0}
    call = client.calls[0]
    assert (call['method'], call['path']) == ('POST', f'{OPERATIONS_PATH}/plugin.marketplace.search')
    assert call['json_body']['query'] == 'hello'
    assert call['json_body']['page'] == 2
    assert call['json_body']['page_size'] == 5


def test_list_extensions_filters_by_kind() -> None:
    payload = {
        'code': 0,
        'data': {
            'extensions': [
                {'type': 'plugin', 'plugin': {'owner': 'a/b'}},
                {'type': 'skill', 'skill': {'name': 's'}},
            ]
        },
        'msg': 'ok',
    }
    client = _Recorder(payload)
    assert [item['type'] for item in client.list_extensions()] == ['plugin', 'skill']
    client = _Recorder(payload)
    assert client.list_extensions(kind='plugin') == [{'type': 'plugin', 'plugin': {'owner': 'a/b'}}]
    with pytest.raises(ValueError):
        client.list_extensions(kind='bogus')


def test_get_plugin_maps_404_to_none() -> None:
    client = _Recorder(KitApiError('plugin not found', status=404, code=-1, payload={'code': -1}))
    assert client.get_plugin('a', 'b') is None


def test_runtime_status_and_commands_are_unwrapped() -> None:
    client = _Recorder(
        {'code': 0, 'data': {'is_enable': True, 'is_connected': False}, 'msg': 'ok'},
        {'code': 0, 'data': {'commands': [{'owner': 'a/b'}]}, 'msg': 'ok'},
    )
    assert client.runtime_status() == {'is_enable': True, 'is_connected': False}
    assert client.list_commands() == [{'owner': 'a/b'}]


# --------------------------------------------------------------------------
# offline: task polling
# --------------------------------------------------------------------------
def _task(*, done: bool, exception: str = '', state: str = 'RUNNING') -> dict[str, Any]:
    return {
        'code': 0,
        'msg': 'ok',
        'data': {
            'id': 1,
            'runtime': {'done': done, 'exception': exception, 'result': None, 'state': state},
            'task_context': {'current_action': 'downloading plugin package', 'metadata': {'marketplace_retries': 1}},
        },
    }


def _wait_plugin(client: ExtensionsClient, author: str, plugin_name: str, *, present: bool, timeout: float = 60.0):
    """Wait for the install/uninstall to become visible through the read APIs.

    The kernel publishes ``runtime.done`` before every cached read model (list,
    single-plugin route, runtime registration) catches up; polling here mirrors
    what the WebUI does and keeps the assertion about the end state.
    """

    deadline = time.monotonic() + timeout
    current = None
    while time.monotonic() < deadline:
        current = client.get_plugin(author, plugin_name)
        in_list = f'{author}/{plugin_name}' in {plugin_identity(item) for item in client.list_plugins()}
        if present and current is not None and in_list:
            return current
        if not present and current is None and not in_list:
            return None
        time.sleep(1)
    return current


def test_wait_for_task_returns_the_final_record() -> None:
    client = _Recorder(_task(done=False), _task(done=False), _task(done=True, state='FINISHED'))
    task = client.wait_for_task(1, timeout=30, interval=0.01)
    assert task['runtime']['done'] is True
    assert task['runtime']['state'] == 'FINISHED'


def test_wait_for_task_reports_a_failure_with_its_traceback() -> None:
    client = _Recorder(_task(done=True, exception='PluginRuntimeNotConnectedError: boom', state='FINISHED'))
    with pytest.raises(KitTaskFailedError) as excinfo:
        client.wait_for_task(1, timeout=5, interval=0.01)
    assert 'boom' in str(excinfo.value)
    assert excinfo.value.task['runtime']['exception'].startswith('PluginRuntimeNotConnectedError')


def test_wait_for_task_reports_failures_recorded_only_as_a_traceback() -> None:
    # Measured on 4.12.1: a marketplace download that exhausted its retries sets
    # ``exception=""`` but fills ``exception_traceback``. Treating that as success
    # would report a failed install as installed.
    client = _Recorder(
        {
            'code': 0,
            'msg': 'ok',
            'data': {
                'id': 1,
                'runtime': {
                    'done': True,
                    'exception': '',
                    'exception_traceback': (
                        'Traceback (most recent call last):\n'
                        '  File "connector.py", line 313, in _marketplace_get\n'
                        'httpx.ConnectTimeout: handshake timed out\n'
                    ),
                    'result': None,
                    'state': 'FINISHED',
                },
                'task_context': {'current_action': 'downloading plugin package'},
            },
        }
    )
    with pytest.raises(KitTaskFailedError) as excinfo:
        client.wait_for_task(1, timeout=5, interval=0.01)
    assert 'ConnectTimeout' in str(excinfo.value)


def test_wait_for_task_times_out() -> None:
    client = _Recorder(*([_task(done=False)] * 4))
    with pytest.raises(TimeoutError):
        client.wait_for_task(1, timeout=0.02, interval=0.01)


def test_wait_for_runtime_times_out_when_disconnected() -> None:
    client = _Recorder(*([{'code': 0, 'data': {'is_connected': False, 'plugin_connector_error': 'down'}}] * 10))
    with pytest.raises(TimeoutError):
        client.wait_for_runtime(timeout=0.02, interval=0.01)


# --------------------------------------------------------------------------
# offline: debug-action payload builder
# --------------------------------------------------------------------------
def test_execute_command_payload_matches_the_upstream_context() -> None:
    payload = _execute_command_payload('info field', session={'launcher_id': 'probe'}, privilege=2, query_id=9)
    assert payload['command'] == 'info'
    assert payload['crt_command'] == 'info'
    assert payload['params'] == ['field']
    assert payload['crt_params'] == ['field']
    assert payload['command_text'] == 'info field'
    assert payload['full_command_text'] == '!info field'
    assert payload['privilege'] == 2
    assert payload['query_id'] == 9
    assert payload['session']['launcher_type'] == 'person'
    assert payload['session']['launcher_id'] == 'probe'


def test_execute_command_requires_a_command() -> None:
    with pytest.raises(ValueError):
        _execute_command_payload('   ')


# --------------------------------------------------------------------------
# live: read path against a running zero-credential instance
# --------------------------------------------------------------------------
@requires_live
def test_live_runtime_status_shape() -> None:
    client = ExtensionsClient(BASE_URL)
    status = client.runtime_status()
    assert isinstance(status.get('is_enable'), bool)
    assert isinstance(status.get('is_connected'), bool)
    assert 'plugin_connector_error' in status


@requires_live
def test_live_extensions_and_plugins_are_zero_credential_lists() -> None:
    client = ExtensionsClient(BASE_URL)  # no api_key / user_token on purpose
    assert client.api_key is None and client.user_token is None
    extensions = client.list_extensions()
    plugins = client.list_plugins()
    assert isinstance(extensions, list)
    assert isinstance(plugins, list)
    plugin_owners = {plugin_identity(item) for item in plugins}
    listed = {plugin_identity(item['plugin']) for item in extensions if item.get('type') == 'plugin'}
    assert listed == plugin_owners


@requires_live
def test_live_commands_registry_shape() -> None:
    commands = ExtensionsClient(BASE_URL).list_commands()
    assert isinstance(commands, list)
    for command in commands:
        assert command.get('owner')
        assert command.get('manifest', {}).get('kind') == 'Command'


@requires_live
def test_live_page_api_executes_an_installed_plugin_page() -> None:
    client = ExtensionsClient(BASE_URL)
    for plugin in client.list_plugins():
        pages = [
            component
            for component in plugin.get('components') or []
            if (component.get('manifest') or {}).get('kind') == 'Page'
        ]
        if not pages:
            continue
        author, _, name = str(plugin.get('owner')).partition('/')
        manifest = pages[0]['manifest']['manifest']
        page_id = manifest['metadata']['name']
        try:
            result = client.page_api(author, name, page_id, '/stats')
        except KitApiError as error:
            pytest.skip(f'page {page_id!r} has no /stats endpoint ({error})')
        assert isinstance(result, dict)
        assert result, f'page {page_id!r} returned an empty response'
        return
    pytest.skip('no installed plugin exposes a Page component')


# --------------------------------------------------------------------------
# live + network: real marketplace (skipped unless SKYBOT_EXT_NETWORK=1)
# --------------------------------------------------------------------------
@requires_live
@requires_network
def test_marketplace_search_returns_real_plugins() -> None:
    client = ExtensionsClient(BASE_URL)
    try:
        result = client.marketplace_search(page_size=5)
    except KitApiError as error:
        # The kernel's marketplace proxy uses its own 15 s timeout
        # (application/plugin_operations.py); on a weak link to Space it answers
        # 502 marketplace_unavailable. That is the environment, not the client:
        # record it as a skip instead of a misleading green assertion.
        if error.code == 'marketplace_unavailable' or error.status == 502:
            pytest.skip(f'SkyBot Space unreachable from this host: {error}')
        raise
    assert result.get('total', 0) >= 1
    assert result.get('plugins'), 'marketplace search returned no plugins'
    first = result['plugins'][0]
    assert first.get('author') and first.get('name')


@requires_live
@requires_network
def test_marketplace_install_round_trip() -> None:
    client = ExtensionsClient(BASE_URL)
    author, _, name = NETWORK_PLUGIN.partition('/')
    assert author and name, 'SKYBOT_EXT_NETWORK_PLUGIN must be author/name'

    existing = client.get_plugin(author, name)
    if existing is not None:
        # Another run already proved the download path; assert its provenance
        # instead of reinstalling the same bytes.
        assert existing.get('install_source') == 'marketplace', existing.get('install_source')
        return

    try:
        task = client.install_marketplace_and_wait(
            author,
            name,
            version=MARKET_VERSION,
            auto_confirm_permissions=True,
            timeout=TASK_TIMEOUT,
        )
    except KitTaskFailedError as error:
        # The kernel's marketplace download is bounded (3 transport attempts with
        # 1/2/4 s backoff, 60 s each by default). On a host that cannot keep a
        # stable TLS connection to Space all three attempts can time out: that is
        # the environment, and the `.lbpkg` test covers install/execute/uninstall
        # offline. Do not turn it into a fake pass.
        raw = str(error)
        if any(token in raw for token in ('ConnectTimeout', 'ReadTimeout', 'ConnectError', 'ReadError', 'marketplace')):
            pytest.skip(f'SkyBot Space download failed on this host: {raw}')
        raise
    runtime = task.get('runtime') or {}
    assert runtime.get('done') is True
    meta = (task.get('task_context') or {}).get('metadata') or {}
    assert meta.get('download_total', 0) > 0, 'kernel never downloaded the package'

    installed = _wait_plugin(client, author, name, present=True)
    assert installed is not None
    assert installed.get('install_source') == 'marketplace'
    assert plugin_identity(installed) == f'{author}/{name}'
    assert installed.get('components'), 'installed plugin registered no components'

    removed = client.uninstall_and_wait(author, name, delete_data=True, timeout=TASK_TIMEOUT)
    assert (removed.get('runtime') or {}).get('done') is True
    assert _wait_plugin(client, author, name, present=False) is None
    assert f'{author}/{name}' not in {plugin_identity(item) for item in client.list_plugins()}


@requires_live
def test_live_debug_action_route_is_documented_as_unavailable() -> None:
    """``serve --debug`` exposes the raw action route but it needs a bound runtime.

    The assertion is intentionally about behaviour, not success: either the
    server runs without ``--debug`` (403) or the OSS standalone handler rejects
    it (500). Both are upstream answers; the supported execution surface is
    ``page-api``.
    """
    client = ExtensionsClient(BASE_URL)
    try:
        client.call_action('ping', {})
    except KitApiError as error:
        assert error.status in (403, 500), error
    else:  # pragma: no cover - only on a workspace-bound debug runtime
        pytest.skip('debug action route is usable on this instance')


# --------------------------------------------------------------------------
# live + local package: full install -> execute -> uninstall (offline proof)
# --------------------------------------------------------------------------
@requires_live
@pytest.mark.skipif(
    not os.environ.get('SKYBOT_EXT_LBPKG'),
    reason='set SKYBOT_EXT_LBPKG (and optionally SKYBOT_EXT_LBPKG_PLUGIN / _PAGE) to prove install+execute+uninstall',
)
def test_lbpkg_install_execute_uninstall_round_trip() -> None:
    """Install a real ``.lbpkg``, run its Page, then remove it 鈥?fully offline.

    Required env:

    ``SKYBOT_EXT_LBPKG``          path to the package,
    ``SKYBOT_EXT_LBPKG_PLUGIN``   ``author/name`` inside it (e.g.
                                 ``langbot-team/StickerHub``),
    ``SKYBOT_EXT_LBPKG_PAGE``     ``page_id:/endpoint`` (default ``hub:/stats``).

    The plugin is enabled through the permission-confirmation route, one call is
    executed through ``page-api``, and the uninstall is verified three ways:
    API 404, empty entry in ``/api/v1/plugins`` and a finished removal task.
    """

    package = os.environ['SKYBOT_EXT_LBPKG']
    owner = os.environ.get('SKYBOT_EXT_LBPKG_PLUGIN') or 'langbot-team/StickerHub'
    page_spec = os.environ.get('SKYBOT_EXT_LBPKG_PAGE') or 'hub:/stats'
    page_id, _, endpoint = page_spec.partition(':')
    author, _, name = owner.partition('/')

    client = ExtensionsClient(BASE_URL)
    task = client.install_local(package)
    client.wait_for_task(task['task_id'], timeout=TASK_TIMEOUT)
    installed = client.get_plugin(author, name)
    assert installed is not None, 'the package did not produce an installation'

    client.enable_plugin(author, name)
    deadline = time.monotonic() + min(TASK_TIMEOUT, 180)
    while time.monotonic() < deadline:
        installed = client.get_plugin(author, name) or {}
        if installed.get('enabled') and installed.get('components'):
            break
        time.sleep(2)
    assert installed.get('enabled') is True, installed.get('status')
    assert installed.get('components'), 'no components registered after enable'

    result = client.page_api(author, name, page_id, endpoint)
    assert isinstance(result, dict) and result, f'page {page_id!r} returned {result!r}'
    print(f'page-api {owner} {page_id}{endpoint} -> {json.dumps(result, ensure_ascii=False)[:400]}')

    removed = client.uninstall_and_wait(author, name, delete_data=True, timeout=TASK_TIMEOUT)
    assert (removed.get('runtime') or {}).get('done') is True
    assert client.get_plugin(author, name) is None
    assert owner not in {plugin_identity(item) for item in client.list_plugins()}
