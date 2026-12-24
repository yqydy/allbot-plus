"""Zero-credential HTTP client for the skybot-kit test-suite.

Authentication contract of the extracted kit
--------------------------------------------
The kit boots with ``auth.mode: none`` (see ``<runtime-root>/data/config.yaml``)
unless ``SKYBOT_AUTH_MODE=required`` overrides it. In the default mode:

* **no** ``Authorization`` and **no** ``X-API-Key`` header is required for any
  ``/api/v1/*`` route, not even the ``USER_TOKEN`` / ``ACCOUNT_TOKEN`` /
  ``API_KEY`` ones;
* the server resolves a trusted default Account (``admin@skybot.local``) that
  owns the singleton Workspace, so ``/api/v1/user/info`` and all Workspace
  scoped reads/writes work as that owner;
* ``GET /healthz`` stays credential-free in both modes.

With ``auth.mode: required`` the upstream token handshake is enforced again and
every protected route answers ``401`` without a token.

Environment variables
---------------------
``SKYBOT_TEST_PORT``            TCP port of the running kit (default ``8790``).
``SKYBOT_TEST_BASE_URL``        Full base URL; overrides host/port (optional).
``SKYBOT_TEST_HTTP_TIMEOUT``    Per-request timeout in seconds (default ``20``).
``SKYBOT_TEST_STARTUP_TIMEOUT`` Server boot budget used by ``wait_for_health``
                               (default ``360``; a cold runtime root needs
                               roughly two minutes).

Usage
-----
>>> from authhelper import open_client
>>> client = open_client()                       # http://127.0.0.1:8790
>>> response = client.get('/api/v1/schedules')   # no headers, no token
>>> response.status, response.body['code']
(200, 0)
>>> client.post('/api/v1/schedules', {...}).json()['data']['uuid']

The client only uses the standard library so it can be imported from any test
module without extra dependencies. ``pytest``-friendly: nothing at import time
touches the network, and all HTTP failures are returned as status codes instead
of raised exceptions (except transport errors, which raise ``urllib`` errors).
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Mapping

DEFAULT_HOST = '127.0.0.1'
DEFAULT_PORT = int(os.environ.get('SKYBOT_TEST_PORT', '8790'))
DEFAULT_TIMEOUT = float(os.environ.get('SKYBOT_TEST_HTTP_TIMEOUT', '60'))
DEFAULT_STARTUP_TIMEOUT = float(os.environ.get('SKYBOT_TEST_STARTUP_TIMEOUT', '360'))
HEALTH_POLL_INTERVAL = 2.0

#: The six feature-area prefixes every integration task must be able to reach.
AREA_PREFIXES: dict[str, str] = {
    'dashboard': '/api/v1/monitoring/overview',
    'scheduler': '/api/v1/schedules',
    'bots': '/api/v1/platform/bots',
    'pipeline': '/api/v1/pipelines',
    'kb': '/api/v1/knowledge/bases',
    'extensions': '/api/v1/extensions',
}


def default_base_url() -> str:
    """Resolve the kit base URL from ``SKYBOT_TEST_BASE_URL`` or host/port env."""

    override = os.environ.get('SKYBOT_TEST_BASE_URL', '').strip()
    if override:
        return override.rstrip('/')
    host = os.environ.get('SKYBOT_TEST_HOST', DEFAULT_HOST)
    return f'http://{host}:{DEFAULT_PORT}'


@dataclass
class KitResponse:
    """One HTTP answer from the kit, including the headers the client sent."""

    status: int
    raw: bytes
    headers: Mapping[str, str] = field(default_factory=dict)
    sent_header_names: frozenset[str] = frozenset()

    def json(self) -> Any:
        """Decode the body as JSON; empty bodies become ``None``."""

        if not self.raw:
            return None
        return json.loads(self.raw.decode('utf-8', errors='replace'))

    @property
    def body(self) -> Any:
        return self.json()

    @property
    def code(self) -> Any:
        payload = self.json()
        return payload.get('code') if isinstance(payload, dict) else None

    @property
    def data(self) -> Any:
        payload = self.json()
        return payload.get('data') if isinstance(payload, dict) else None

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        return f'<KitResponse {self.status} {self.raw[:120]!r}>'


class KitClient:
    """Tiny synchronous HTTP client that never attaches credentials by default.

    Pass ``headers`` explicitly only when a test intentionally checks the
    ``auth.mode: required`` behaviour with a token or an API key.
    """

    def __init__(self, base_url: str | None = None, timeout: float = DEFAULT_TIMEOUT) -> None:
        self.base_url = (base_url or default_base_url()).rstrip('/')
        self.timeout = timeout
        #: Header names sent by the last request (used to prove "zero credential").
        self.last_sent_header_names: frozenset[str] = frozenset()

    # -- core ---------------------------------------------------------------
    def request(
        self,
        method: str,
        path: str,
        payload: Any = None,
        *,
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
    ) -> KitResponse:
        """Send one request; HTTP error statuses are returned, not raised."""

        url = path if path.startswith('http://') or path.startswith('https://') else f'{self.base_url}{path}'
        data = None
        request_headers: dict[str, str] = dict(headers or {})
        if payload is not None:
            data = json.dumps(payload).encode('utf-8')
            request_headers.setdefault('Content-Type', 'application/json')
        request_headers.setdefault('Accept', 'application/json')

        request = urllib.request.Request(url, data=data, headers=request_headers, method=method.upper())
        self.last_sent_header_names = frozenset(name for name, _value in request.header_items())
        try:
            with urllib.request.urlopen(request, timeout=timeout or self.timeout) as response:
                return KitResponse(
                    status=response.status,
                    raw=response.read(),
                    headers=dict(response.headers.items()),
                    sent_header_names=self.last_sent_header_names,
                )
        except urllib.error.HTTPError as error:
            return KitResponse(
                status=error.code,
                raw=error.read(),
                headers=dict(error.headers.items()) if error.headers else {},
                sent_header_names=self.last_sent_header_names,
            )

    # -- verb helpers -------------------------------------------------------
    def get(self, path: str, **kwargs: Any) -> KitResponse:
        return self.request('GET', path, **kwargs)

    def post(self, path: str, payload: Any = None, **kwargs: Any) -> KitResponse:
        return self.request('POST', path, payload, **kwargs)

    def put(self, path: str, payload: Any = None, **kwargs: Any) -> KitResponse:
        return self.request('PUT', path, payload, **kwargs)

    def delete(self, path: str, payload: Any = None, **kwargs: Any) -> KitResponse:
        return self.request('DELETE', path, payload, **kwargs)

    # -- convenience --------------------------------------------------------
    def health(self) -> KitResponse:
        return self.get('/healthz')

    def get_json(self, path: str, **kwargs: Any) -> tuple[int, Any]:
        """Return ``(status, decoded_body)`` without raising on 4xx/5xx."""

        response = self.get(path, **kwargs)
        return response.status, response.json()

    def has_authorization_header(self) -> bool:
        """Whether the last request carried ``Authorization`` or ``X-API-Key``."""

        lowered = {name.lower() for name in self.last_sent_header_names}
        return 'authorization' in lowered or 'x-api-key' in lowered


def open_client(base_url: str | None = None, timeout: float = DEFAULT_TIMEOUT) -> KitClient:
    """Return a credential-free client for a running kit instance."""

    return KitClient(base_url=base_url, timeout=timeout)


def wait_for_health(
    base_url: str | None = None,
    *,
    timeout: float = DEFAULT_STARTUP_TIMEOUT,
    interval: float = HEALTH_POLL_INTERVAL,
) -> KitResponse:
    """Block until ``GET /healthz`` answers 200, else raise ``AssertionError``."""

    client = KitClient(base_url, timeout=min(5.0, DEFAULT_TIMEOUT))
    deadline = time.monotonic() + timeout
    last_error: BaseException | None = None
    while time.monotonic() < deadline:
        try:
            response = client.health()
            if response.status == 200:
                return response
            last_error = AssertionError(f'/healthz answered {response.status}')
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as error:
            last_error = error
        time.sleep(interval)
    raise AssertionError(
        f'kit did not answer /healthz at {client.base_url} within {timeout:.0f}s '
        f'(last error: {last_error!r})'
    )


__all__ = [
    'AREA_PREFIXES',
    'KitClient',
    'KitResponse',
    'default_base_url',
    'open_client',
    'wait_for_health',
]
