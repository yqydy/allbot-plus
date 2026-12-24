"""Bot (机器人) integration client for a running ``skybot-kit`` instance.

This module is the thin, dependency-free client the extraction ships for the
**Bots** feature area. It speaks the upstream SkyBot 4.x REST routes verbatim
(``G2``: no invented endpoints):

===============  ==================================================
Route            What it does
===============  ==================================================
``GET   /api/v1/platform/adapters``          installed adapters (manifests)
``GET   /api/v1/platform/adapters/<name>``   one adapter manifest
``GET   /api/v1/platform/bots``              list bots
``POST  /api/v1/platform/bots``              create a bot
``GET   /api/v1/platform/bots/<uuid>``       bot detail + runtime values
``PUT   /api/v1/platform/bots/<uuid>``       update / **enable** / **disable**
``DELETE /api/v1/platform/bots/<uuid>``      delete a bot
``POST  /api/v1/platform/bots/<uuid>/send_message``  send via the adapter
``POST  /api/v1/platform/bots/<uuid>/logs``          runtime event logs
``POST  /api/v1/platform/bots/<uuid>/event-routes/status``  route diagnostics
``GET/POST   /api/v1/platform/bots/<uuid>/admins``   bot command admins
``DELETE     /api/v1/platform/bots/<uuid>/admins/<id>``
``GET   /healthz``                          process counters (runtime bots)
===============  ==================================================

Authentication
--------------
The kit runs with ``auth.mode: none`` by default, so **no** ``Authorization``
or ``X-API-Key`` header is sent unless the caller passes ``api_key`` /
``user_token`` explicitly (for instances switched to ``auth.mode: required``).
A ``401`` therefore indicates a configuration problem, not a missing
credential in the kit's default mode.

Start / stop semantics (important)
----------------------------------
The upstream HTTP surface has **no** ``/start`` or ``/stop`` route and no
dedicated status route. ``enable`` is a persisted column on ``bots``; setting it
through ``PUT /api/v1/platform/bots/<uuid>`` is what starts or stops the
adapter: the service removes the runtime bot and, when ``enable`` is true,
instantiates the adapter and schedules ``adapter.run_async()``.

Status is observable through two independent signals:

* :meth:`BotsClient.bot_status` — ``runtime_loaded`` (the ``bot_account_id``
  key is only present in ``adapter_runtime_values`` when a :class:`RuntimeBot`
  object is registered for the bot);
* :meth:`BotsClient.health_runtimes` — ``/healthz`` reports
  ``resources.runtimes.bots``, the number of registered runtime bots.

The event-log and event-route endpoints also behave differently for a stopped
bot (empty logs) but the two signals above are the contract this client exposes.

Usage
-----
>>> from skybot_kit.clients.bots import BotsClient
>>> bots = BotsClient('http://127.0.0.1:8823')      # zero credentials
>>> adapters = bots.list_adapters()
>>> page_bot = bots.create_bot('demo', 'web_page_bot', {'title': 'Demo'})
>>> before = bots.health_runtimes()['bots']
>>> bots.start_bot(page_bot)                        # PUT {"enable": true}
>>> assert bots.bot_status(page_bot)['runtime_loaded'] is True
>>> bots.stop_bot(page_bot)                         # PUT {"enable": false}
>>> bots.delete_bot(page_bot)

Every method raises :class:`skybot_kit.client.KitApiError` for a non-2xx
response or a non-zero ``code`` envelope; helpers that probe status never mask
errors. The client is stdlib-only (``urllib``), mirroring
:mod:`skybot_kit.client`.
"""

from __future__ import annotations

from typing import Any

from ..client import DEFAULT_BASE_URL, KitApiError, KitClient

BOTS_PATH = '/api/v1/platform/bots'
ADAPTERS_PATH = '/api/v1/platform/adapters'

#: Fields the upstream ``bot_service`` accepts on create/update
#: (``BotService.BOT_FIELDS`` in ``pkg/api/http/service/bot.py``).
BOT_WRITE_FIELDS = frozenset(
    {
        'uuid',
        'name',
        'description',
        'adapter',
        'adapter_config',
        'enable',
        'event_bindings',
        'plugin_processors',
        'command_settings',
        'message_policy',
    }
)


class BotsClient(KitClient):
    """HTTP client for the Bots feature area of a running skybot-kit.

    ``BotsClient`` is a :class:`~skybot_kit.client.KitClient` with bot-specific
    methods, so ``get``/``post``/``put``/``delete`` remain available for routes
    this client does not wrap.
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

    # ------------------------------------------------------------- adapters
    def list_adapters(self) -> list[dict[str, Any]]:
        """``GET /api/v1/platform/adapters`` -> the installed adapter manifests.

        Each item is ``{name, label, description, icon, spec}``; ``spec.config``
        is the list of config fields (``name``, ``type``, ``required``,
        ``default``, ``options``, ...) the WebUI renders. The ``websocket``
        adapter is intentionally filtered out by the kernel.
        """
        payload = self.get(ADAPTERS_PATH)
        data = (payload or {}).get('data') or {}
        adapters = data.get('adapters')
        if not isinstance(adapters, list):
            raise KitApiError(f'unexpected adapters payload: {payload!r}')
        return adapters

    def adapter(self, adapter_name: str) -> dict[str, Any]:
        """``GET /api/v1/platform/adapters/<name>`` -> one adapter manifest."""
        payload = self.get(f'{ADAPTERS_PATH}/{adapter_name}')
        data = (payload or {}).get('data') or {}
        adapter = data.get('adapter')
        if not isinstance(adapter, dict):
            raise KitApiError(f'adapter {adapter_name!r} not found: {payload!r}')
        return adapter

    def adapter_names(self) -> list[str]:
        """Installed adapter ids, in manifest discovery order."""
        return [str(item.get('name')) for item in self.list_adapters() if item.get('name')]

    def adapter_config_template(self, adapter_name: str) -> dict[str, Any]:
        """Default config for an adapter, derived from its manifest.

        Useful as a starting point for ``create_bot``. The kernel does not
        validate ``adapter_config`` against the manifest itself: the adapter
        class validates the values it cares about when the bot is enabled, so a
        template with only the ``default`` values is valid for adapters whose
        required fields all have defaults.
        """
        template: dict[str, Any] = {}
        for field in self.adapter(adapter_name).get('spec', {}).get('config', []) or []:
            name = field.get('name')
            if not isinstance(name, str) or not name or name.startswith('__system.'):
                continue
            if 'default' in field:
                template[name] = field['default']
        return template

    def adapter_required_fields(self, adapter_name: str) -> list[str]:
        """Config field names the adapter manifest marks ``required: true``."""
        return [
            str(field['name'])
            for field in self.adapter(adapter_name).get('spec', {}).get('config', []) or []
            if field.get('required') and isinstance(field.get('name'), str) and field.get('default') in (None, '')
        ]

    # ------------------------------------------------------------------ bots
    def list_bots(self) -> list[dict[str, Any]]:
        """``GET /api/v1/platform/bots`` -> bots in the current Workspace.

        ``adapter_config`` is masked unless the caller holds ``RESOURCE_MANAGE``
        (the no-auth default account is the Workspace owner, so it is returned).
        """
        payload = self.get(BOTS_PATH)
        data = (payload or {}).get('data') or {}
        bots = data.get('bots')
        if not isinstance(bots, list):
            raise KitApiError(f'unexpected bots payload: {payload!r}')
        return bots

    def create_bot(
        self,
        name: str | dict[str, Any],
        adapter: str | None = None,
        adapter_config: dict[str, Any] | None = None,
        *,
        description: str = '',
        enable: bool = False,
        **fields: Any,
    ) -> str:
        """``POST /api/v1/platform/bots`` -> the new bot UUID.

        Two call forms are accepted:

        * field form (preferred) — ``create_bot('demo', 'web_page_bot', {...})``;
        * raw-payload form — ``create_bot({...full bot payload...})``, which also
          keeps the inherited :meth:`skybot_kit.client.KitClient.create_bot`
          contract working.

        ``enable=False`` (the default) persists the bot without starting its
        adapter, which is the safe way to validate CRUD without platform
        credentials. Extra keyword arguments are merged after validation
        (``event_bindings``, ``plugin_processors``, ``command_settings``,
        ``message_policy``); unknown keys are dropped by the kernel.
        """
        if isinstance(name, dict):
            if adapter is not None or adapter_config is not None:
                raise TypeError('raw payload form cannot be combined with adapter arguments')
            payload: dict[str, Any] = dict(name)
            payload.update(fields)
        else:
            payload = {
                'name': name,
                'adapter': adapter,
                'adapter_config': dict(adapter_config or {}),
                'description': description,
                'enable': bool(enable),
            }
            payload.update(fields)
        unknown = set(payload) - BOT_WRITE_FIELDS
        if unknown:
            raise ValueError(f'unknown bot fields: {sorted(unknown)}')
        response = self.post(BOTS_PATH, payload)
        data = (response or {}).get('data') or {}
        bot_uuid = data.get('uuid')
        if not bot_uuid:
            raise KitApiError(f'create_bot returned no uuid: {response!r}')
        return str(bot_uuid)

    def get_bot(self, bot_uuid: str) -> dict[str, Any]:
        """``GET /api/v1/platform/bots/<uuid>`` -> the bot record.

        The record carries ``adapter_runtime_values`` (``bot_account_id`` only
        for a loaded runtime, plus ``webhook_url`` / ``webhook_full_url`` for
        webhook adapters) and, for adapters that support it,
        ``platform_command_registration``.
        """
        payload = self.get(f'{BOTS_PATH}/{bot_uuid}')
        data = (payload or {}).get('data') or {}
        bot = data.get('bot')
        if not isinstance(bot, dict):
            raise KitApiError(f'bot {bot_uuid!r} not found: {payload!r}')
        return bot

    def update_bot(self, bot_uuid: str, payload: dict[str, Any], **fields: Any) -> None:
        """``PUT /api/v1/platform/bots/<uuid>`` — partial update.

        Only the supplied keys change. Adding ``enable`` (or changing
        ``adapter``/``adapter_config``/``event_bindings``) restarts the adapter:
        the service tears the runtime bot down and, when ``enable`` is true,
        loads and runs it again.
        """
        body = dict(payload)
        body.update(fields)
        unknown = set(body) - BOT_WRITE_FIELDS
        if unknown:
            raise ValueError(f'unknown bot fields: {sorted(unknown)}')
        self.put(f'{BOTS_PATH}/{bot_uuid}', body)

    def delete_bot(self, bot_uuid: str) -> None:
        """``DELETE /api/v1/platform/bots/<uuid>`` — deletes and stops the bot."""
        self.delete(f'{BOTS_PATH}/{bot_uuid}')

    # --------------------------------------------------- start / stop / status
    def start_bot(self, bot_uuid: str) -> None:
        """Start the bot adapter: ``PUT {"enable": true}``.

        The kernel has no ``/start`` route; enabling is the start operation. A
        failure here (``HTTP 400`` with ``code: bot_apply_failed``) means the
        adapter refused to initialise — missing platform credentials, a port
        already in use, etc. The bot row keeps ``enable: true`` only when the
        whole apply step succeeded.
        """
        self.update_bot(bot_uuid, {'enable': True})

    def stop_bot(self, bot_uuid: str) -> None:
        """Stop the bot adapter: ``PUT {"enable": false}`` (idempotent)."""
        self.update_bot(bot_uuid, {'enable': False})

    def bot_status(self, bot_uuid: str) -> dict[str, Any]:
        """Normalised status: persisted ``enable`` plus the runtime signal."""
        bot = self.get_bot(bot_uuid)
        runtime = bot.get('adapter_runtime_values')
        runtime = runtime if isinstance(runtime, dict) else {}
        return {
            'uuid': bot.get('uuid', bot_uuid),
            'name': bot.get('name'),
            'adapter': bot.get('adapter'),
            'enable': bool(bot.get('enable')),
            # The key exists only when platform_mgr.get_bot_by_uuid() returned
            # a RuntimeBot, i.e. the adapter is instantiated in this process.
            'runtime_loaded': 'bot_account_id' in runtime,
            'bot_account_id': runtime.get('bot_account_id'),
            'webhook_full_url': runtime.get('webhook_full_url'),
            'platform_command_registration': bot.get('platform_command_registration'),
        }

    def is_running(self, bot_uuid: str) -> bool:
        """Whether a runtime bot object is currently registered for ``bot_uuid``."""
        return bool(self.bot_status(bot_uuid)['runtime_loaded'])

    def health_runtimes(self) -> dict[str, Any]:
        """``GET /healthz`` -> ``resources.runtimes`` (``bots`` is the count
        of registered runtime bots, ``pipelines``/``knowledge_bases`` sibling
        counters). Use it as a process-wide start/stop signal."""
        payload = self.healthz()
        resources = (payload or {}).get('resources') or {}
        runtimes = resources.get('runtimes') or {}
        if not isinstance(runtimes, dict):
            raise KitApiError(f'unexpected /healthz runtimes payload: {payload!r}')
        return runtimes

    # --------------------------------------------------------------- actions
    def send_message(
        self,
        bot_uuid: str,
        target_type: str,
        target_id: str,
        message_chain: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """``POST /api/v1/platform/bots/<uuid>/send_message``.

        ``target_type`` is ``person`` or ``group``; ``message_chain`` is the
        standard SkyBot message chain (``[{"type": "Plain", "text": "hi"}]``).
        Requires a **running** bot that supports ``send_message``; a stopped bot
        raises ``400``/``500`` from the adapter (no credentials required for
        the HTTP call itself, but a real platform send needs a real adapter).
        """
        payload = self.post(
            f'{BOTS_PATH}/{bot_uuid}/send_message',
            {
                'target_type': target_type,
                'target_id': target_id,
                'message_chain': message_chain,
            },
        )
        return (payload or {}).get('data') or {}

    def logs(self, bot_uuid: str, from_index: int = -1, max_count: int = 10) -> dict[str, Any]:
        """``POST /api/v1/platform/bots/<uuid>/logs`` -> ``{logs, total_count}``.

        A bot that was never started (or has no adapter runtime) answers with
        ``logs: []`` and ``total_count: 0`` instead of an error.
        """
        payload = self.post(
            f'{BOTS_PATH}/{bot_uuid}/logs',
            {'from_index': from_index, 'max_count': max_count},
        )
        return (payload or {}).get('data') or {}

    def event_route_status(self, bot_uuid: str) -> dict[str, Any]:
        """``GET /api/v1/platform/bots/<uuid>/event-routes/status``.

        Returns the persisted event bindings merged with the latest in-memory
        route outcome (``last_status``, ``failure_code``, 24h counts). Works for
        stopped bots too (runtime-only fields stay empty)."""
        payload = self.get(f'{BOTS_PATH}/{bot_uuid}/event-routes/status')
        return (payload or {}).get('data') or {}

    # ---------------------------------------------------------------- admins
    def list_admins(self, bot_uuid: str) -> list[dict[str, Any]]:
        """``GET /api/v1/platform/bots/<uuid>/admins``."""
        payload = self.get(f'{BOTS_PATH}/{bot_uuid}/admins')
        return ((payload or {}).get('data') or {}).get('admins') or []

    def add_admin(self, bot_uuid: str, launcher_type: str, launcher_id: str) -> int:
        """``POST /api/v1/platform/bots/<uuid>/admins`` -> admin row id."""
        payload = self.post(
            f'{BOTS_PATH}/{bot_uuid}/admins',
            {'launcher_type': launcher_type, 'launcher_id': str(launcher_id)},
        )
        admin_id = ((payload or {}).get('data') or {}).get('id')
        if admin_id is None:
            raise KitApiError(f'add_admin returned no id: {payload!r}')
        return int(admin_id)

    def delete_admin(self, bot_uuid: str, admin_id: int) -> None:
        """``DELETE /api/v1/platform/bots/<uuid>/admins/<id>``."""
        self.delete(f'{BOTS_PATH}/{bot_uuid}/admins/{admin_id}')


__all__ = ['ADAPTERS_PATH', 'BOTS_PATH', 'BOT_WRITE_FIELDS', 'BotsClient']
