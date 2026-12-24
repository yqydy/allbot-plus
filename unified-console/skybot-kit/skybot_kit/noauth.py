"""Headless no-auth mode for the extracted skybot-kit distribution.

skybot-kit extraction note: this module does not exist upstream. It exists so
a kit deployment can be used without any login (``auth.mode: none``, the kit
default) while upstream SkyBot keeps its normal token authentication.

What "no auth" means here
-------------------------
When the effective mode is ``none``:

* every route that upstream protects with ``USER_TOKEN`` / ``ACCOUNT_TOKEN`` /
  ``API_KEY`` / ``USER_TOKEN_OR_API_KEY`` is served instead with a trusted
  synthetic :class:`RequestContext` for one headless default Account, owner of
  the singleton OSS Workspace;
* that Account is created once on first use (or reused when the database was
  already initialized), so ``GET /api/v1/user/info`` also answers with it;
* Workspace permissions are the real owner permissions, so upstream
  ``require_permission`` and service-level membership checks keep working.

Nothing is deleted or disabled: switching to ``required`` restores the upstream
token handshake byte for byte.

Configuration
-------------
``<runtime-root>/data/config.yaml``::

    auth:
      mode: none       # default when the section is absent
      # mode: required # restore the upstream login/token behaviour

Environment variable ``SKYBOT_AUTH_MODE`` overrides the file (useful for tests):

* ``none`` / ``off`` / ``disabled`` / ``false`` / ``0`` / ``no`` -> no-auth
* anything else (including ``required`` and unknown values) -> upstream auth
  (unknown values fail closed, i.e. auth stays required).

The effective mode is logged exactly once at startup.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import time
import typing

DEFAULT_ACCOUNT_EMAIL = 'admin@skybot.local'
"""Headless Account created when no Account exists and no-auth is enabled.

Never a real person: ``.local`` is reserved for local use and the password is a
random throwaway. If the instance was initialized before no-auth was enabled,
the existing Workspace owner is used instead and no extra Account is created.
"""

ENV_AUTH_MODE = 'SKYBOT_AUTH_MODE'
CONFIG_SECTION = 'auth'
CONFIG_KEY = 'mode'
NOAUTH_MODE = 'none'
REQUIRED_MODE = 'required'

_NOAUTH_VALUES = frozenset({'none', 'off', 'disabled', 'false', '0', 'no'})
_NOAUTH_AUTH_TYPE = 'no-auth'

_logged_mode: str | None = None
_identity: '_Identity | None' = None
_identity_lock: asyncio.Lock | None = None
_bootstrap_task: asyncio.Task | None = None
_bootstrap_logged = False
_authorization_value: str | None = None
_authorization_refresh_at: float = 0.0


class _Identity:
    """The headless Account and its resolved Workspace access."""

    __slots__ = ('account', 'access')

    def __init__(self, account: typing.Any, access: typing.Any) -> None:
        self.account = account
        self.access = access

    @property
    def account_uuid(self) -> str:
        return str(self.account.uuid)

    @property
    def user_email(self) -> str:
        return str(self.account.user)


def _config_mode(ap: typing.Any) -> typing.Any:
    data = getattr(getattr(ap, 'instance_config', None), 'data', None)
    if not isinstance(data, dict):
        return None
    section = data.get(CONFIG_SECTION)
    if not isinstance(section, dict):
        return None
    return section.get(CONFIG_KEY)


def resolve_auth_mode(ap: typing.Any) -> str:
    """Return ``'none'`` or ``'required'`` for this application instance.

    ``SKYBOT_AUTH_MODE`` wins over ``auth.mode`` in ``config.yaml``. Absence of
    both means ``'none'`` (the kit default). Unknown values fail closed.
    """

    raw = os.environ.get(ENV_AUTH_MODE)
    if raw is None or not str(raw).strip():
        raw = _config_mode(ap)
    value = str(raw or '').strip().lower()
    if not value:
        return NOAUTH_MODE
    return NOAUTH_MODE if value in _NOAUTH_VALUES else REQUIRED_MODE


def is_noauth_enabled(ap: typing.Any) -> bool:
    """Whether requests may be served without any credential."""

    return resolve_auth_mode(ap) == NOAUTH_MODE


def _log(ap: typing.Any, level: str, message: str) -> None:
    logger = getattr(ap, 'logger', None)
    if logger is not None:
        getattr(logger, level, logger.info)(message)
    else:  # pragma: no cover - only very early boot has no logger
        print(message)


def log_auth_mode_once(ap: typing.Any) -> str:
    """Log the effective auth mode exactly once, at startup."""

    global _logged_mode
    mode = resolve_auth_mode(ap)
    if _logged_mode == mode:
        return mode
    _logged_mode = mode
    if mode == NOAUTH_MODE:
        _log(
            ap,
            'info',
            'skybot-kit auth mode: none (no-credential access is enabled; '
            'set auth.mode: required or SKYBOT_AUTH_MODE=required to restore token auth)',
        )
    else:
        _log(ap, 'info', 'skybot-kit auth mode: required (upstream token authentication is enforced)')
    return mode


def schedule_startup_bootstrap(ap: typing.Any) -> None:
    """Log the mode and kick off the headless identity once, during boot.

    Called from the router-group constructor, which runs inside the application
    build (the event loop is alive and persistence/workspace services are
    already initialized). Failures are logged, never raised: a request can
    retry the bootstrap lazily through :func:`resolve_noauth_request`.
    """

    global _bootstrap_task
    log_auth_mode_once(ap)
    if not is_noauth_enabled(ap):
        return
    if _bootstrap_task is not None and not _bootstrap_task.done():
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:  # pragma: no cover - defensive, boot is async
        return
    _bootstrap_task = loop.create_task(_bootstrap(ap))


async def _bootstrap(ap: typing.Any) -> None:
    global _bootstrap_logged
    try:
        identity = await ensure_default_identity(ap)
    except Exception as exc:  # noqa: BLE001 - boot must not die on no-auth setup
        _log(ap, 'error', f'skybot-kit no-auth bootstrap failed: {type(exc).__name__}: {exc}')
        return
    if not _bootstrap_logged:
        _bootstrap_logged = True
        _log(
            ap,
            'info',
            'skybot-kit no-auth default identity ready: '
            f'account={identity.user_email} workspace={identity.access.workspace.uuid}',
        )


async def ensure_default_identity(ap: typing.Any) -> _Identity:
    """Create (once) and return the headless default Account + Workspace access."""

    global _identity, _identity_lock

    if _identity is not None:
        return _identity
    if _identity_lock is None:
        _identity_lock = asyncio.Lock()

    async with _identity_lock:
        if _identity is not None:
            return _identity

        user_service = getattr(ap, 'user_service', None)
        workspace_service = getattr(ap, 'workspace_service', None)
        collaboration_service = getattr(ap, 'workspace_collaboration_service', None)
        if user_service is None or workspace_service is None or collaboration_service is None:
            raise RuntimeError(
                'no-auth mode requires user_service, workspace_service and '
                'workspace_collaboration_service to be initialized'
            )

        if not await user_service.is_initialized():
            # The first Account is created together with the singleton Workspace
            # and its owner Membership in one transaction (upstream bootstrap).
            await user_service.create_initial_account(DEFAULT_ACCOUNT_EMAIL, secrets.token_urlsafe(32))

        binding = await workspace_service.get_local_execution_binding()
        account = await user_service.get_user_by_email(DEFAULT_ACCOUNT_EMAIL)
        if account is None:
            # The instance was initialized before no-auth was enabled: reuse the
            # real Workspace owner instead of inventing a second Account.
            account = await user_service.get_workspace_owner(binding.workspace_uuid)
        if account is None:
            raise RuntimeError(
                'no-auth mode found no Account to act as; initialize the instance or '
                f'set auth.mode: required (workspace {binding.workspace_uuid})'
            )

        access = await collaboration_service.resolve_account_workspace(account.uuid, binding.workspace_uuid)
        _identity = _Identity(account=account, access=access)
        return _identity


async def build_request_context(ap: typing.Any, request_id: str) -> tuple[typing.Any, typing.Any, str]:
    """Return ``(RequestContext, account, user_email)`` for one no-auth request."""

    # Imported lazily so tests can import this module before the kernel boots.
    from skybot.pkg.api.authz import permissions_for_role
    from skybot.pkg.api.context import PrincipalContext, PrincipalType, RequestContext, WorkspaceContext

    identity = await ensure_default_identity(ap)
    access = identity.access
    role = access.membership.role or 'owner'
    permissions = permissions_for_role(role)
    if permissions_for_role('owner') - permissions:
        # A no-auth caller is the instance operator. Keep the real membership
        # UUID but never let an unusual non-owner bootstrap row downgrade it.
        role = 'owner'
        permissions = permissions_for_role('owner')

    context = RequestContext(
        instance_uuid=access.execution.instance_uuid,
        placement_generation=access.execution.placement_generation,
        request_id=request_id,
        auth_type=_NOAUTH_AUTH_TYPE,
        principal=PrincipalContext(
            principal_type=PrincipalType.ACCOUNT,
            account_uuid=identity.account_uuid,
        ),
        workspace=WorkspaceContext(
            workspace_uuid=access.workspace.uuid,
            membership_uuid=access.membership.uuid,
            role=role,
            permissions=permissions,
            membership_revision=access.membership.projection_revision,
        ),
        entitlement_revision=0,
    )

    # Mirror ``RouterGroup._resolve_account_context``: some controllers read
    # the raw membership row from ``quart.g`` (e.g. ``/api/v1/workspaces/current``).
    try:
        from quart import g

        g.request_context = context
        g.workspace_membership = access.membership
    except Exception:  # pragma: no cover - only when called outside a request
        pass

    return context, identity.account, identity.user_email


async def resolve_noauth_request(ap: typing.Any, request_id: str) -> tuple[typing.Any, typing.Any, str]:
    """Resolve the synthetic request identity, waiting for the startup bootstrap."""

    task = _bootstrap_task
    if task is not None and not task.done():
        try:
            await task
        except Exception:  # noqa: BLE001 - retried below with a real error
            pass
    return await build_request_context(ap, request_id)


def _jwt_ttl_seconds(ap: typing.Any) -> int:
    data = getattr(getattr(ap, 'instance_config', None), 'data', None)
    section = data.get('system') if isinstance(data, dict) else None
    jwt = section.get('jwt') if isinstance(section, dict) else None
    try:
        ttl = int(jwt.get('expire', 604800))
    except (TypeError, ValueError, AttributeError):
        ttl = 604800
    return ttl if ttl > 120 else 604800


async def ensure_authorization_header(ap: typing.Any) -> str:
    """Sign (and cache) the default Account session token as ``Bearer ...``.

    Uses the kernel's own ``UserService.generate_jwt_token`` and the instance
    JWT secret/issuer/audience, so the token is exactly what ``/user/auth``
    would return. Cached until shortly before ``system.jwt.expire``.
    """

    global _authorization_value, _authorization_refresh_at

    now = time.monotonic()
    if _authorization_value is not None and now < _authorization_refresh_at:
        return _authorization_value

    identity = await ensure_default_identity(ap)
    token = await ap.user_service.generate_jwt_token(identity.account)
    if not isinstance(token, str) or not token:
        raise RuntimeError('no-auth mode could not sign a session token for the default Account')
    _authorization_value = f'Bearer {token}'
    ttl = _jwt_ttl_seconds(ap)
    _authorization_refresh_at = now + max(60, ttl - 60)
    return _authorization_value


async def inject_authorization_header(ap: typing.Any) -> bool:
    """Expose the default Account to handlers that read ``Authorization``.

    Some upstream handlers (``GET /api/v1/system/info``, invitation accept,
    embed session checks) bypass the route decorator and parse the header
    themselves. Mutating only ``request.scope`` is not enough: Quart parses the
    ASGI scope into a ``werkzeug.Headers`` object once at request creation, so
    the live ``request.headers`` mapping is updated in place (and the scope is
    kept in sync for any raw-scope reader).

    Returns ``True`` when a header was injected, ``False`` when the request
    already carried one or no request context is available.
    """

    try:
        from quart import request
    except Exception:  # pragma: no cover - quart is a hard dependency at runtime
        return False

    headers = getattr(request, 'headers', None)
    if headers is None:
        return False
    if headers.get('Authorization'):
        return False

    value = await ensure_authorization_header(ap)
    # ``Headers`` is the object Quart built from the ASGI scope; mutating it is
    # what makes ``quart.request.headers.get('Authorization')`` see the token.
    headers.add('Authorization', value)
    scope = getattr(request, 'scope', None)
    if isinstance(scope, dict):
        scope_headers = scope.get('headers')
        if isinstance(scope_headers, list):
            scope_headers.append((b'authorization', value.encode('latin-1')))
    return True


def reset_for_tests() -> None:
    """Drop cached module state (unit tests only; never used by the server)."""

    global _identity, _identity_lock, _bootstrap_task, _bootstrap_logged, _logged_mode
    global _authorization_value, _authorization_refresh_at
    _identity = None
    _identity_lock = None
    _bootstrap_task = None
    _bootstrap_logged = False
    _logged_mode = None
    _authorization_value = None
    _authorization_refresh_at = 0.0


__all__ = [
    'DEFAULT_ACCOUNT_EMAIL',
    'ENV_AUTH_MODE',
    'NOAUTH_MODE',
    'REQUIRED_MODE',
    'build_request_context',
    'ensure_default_identity',
    'ensure_authorization_header',
    'inject_authorization_header',
    'is_noauth_enabled',
    'log_auth_mode_once',
    'reset_for_tests',
    'resolve_auth_mode',
    'resolve_noauth_request',
    'schedule_startup_bootstrap',
]
