"""Thin launcher for the extracted SkyBot kernel.

The kernel is carried over **verbatim** from upstream, so it keeps its own
package name (``skybot``) and its own assumptions:

* runtime state lives in ``./data`` (relative to the current working directory),
* the built web UI is looked up in ``./web/dist`` (or next to the package),
* ``skybot.__main__:main`` parses ``sys.argv`` and runs the full boot chain.

This module adds nothing to the kernel; it only owns the *location* problem:

1. resolve a runtime root (``--runtime-root`` / ``SKYBOT_RUNTIME_ROOT`` /
   ``%LOCALAPPDATA%\\skybot-kit``),
2. make sure ``<root>/data`` exists and seed ``<root>/web/dist`` from the
   packaged copy when it is missing,
3. ``chdir`` into the runtime root and delegate to the kernel entry point.

Because the kernel looks its version up under the ``skybot`` distribution name
while this project is published as ``skybot-kit``, the launcher also installs a
tiny alias for ``importlib.metadata.version`` before the kernel is imported.
Upstream source stays untouched.
"""

from __future__ import annotations

import argparse
import importlib.metadata as importlib_metadata
import os
import shutil
import sys
from pathlib import Path

DISTRIBUTION_NAME = 'skybot-kit'
KERNEL_DISTRIBUTION_NAME = 'skybot'
APP_DIR_NAME = 'skybot-kit'
DEFAULT_PORT = 5300

# <site-packages or checkout>/skybot_kit/cli.py -> <...>
DIST_ROOT = Path(__file__).resolve().parent.parent
BUNDLED_DIST_DIR = DIST_ROOT / 'skybot' / 'web' / 'dist'

# Environment switches the kernel already understands (``pkg/core/stages/
# load_config.py`` applies ``UPPER__NESTED`` overrides to data/config.yaml).
# The Space model catalogue sync has no timeout, so an offline/air-gapped host
# would hang during startup without these.
OFFLINE_ENV_DEFAULTS = {
    'SPACE__DISABLE_MODELS_SERVICE': 'true',
    'SPACE__DISABLE_RELEASE_CHECK': 'true',
    'SPACE__DISABLE_TELEMETRY': 'true',
}

# Answer for `/` (and every non-API path) when the bundled UI is disabled.
NO_UI_RESPONSE = {'code': 0, 'msg': 'UI disabled; use /api/v1/*'}


def get_kit_version() -> str:
    try:
        return importlib_metadata.version(DISTRIBUTION_NAME)
    except importlib_metadata.PackageNotFoundError:
        return '0.0.0+source'


def default_runtime_root() -> Path:
    """``%LOCALAPPDATA%\\skybot-kit`` on Windows, XDG data dir elsewhere."""
    override = os.environ.get('SKYBOT_RUNTIME_ROOT', '').strip()
    if override:
        return Path(override).expanduser()

    if sys.platform == 'win32':
        base = os.environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
        return Path(base) / APP_DIR_NAME

    xdg_data_home = os.environ.get('XDG_DATA_HOME', '').strip()
    base_dir = Path(xdg_data_home) if xdg_data_home else Path.home() / '.local' / 'share'
    return base_dir / APP_DIR_NAME


def prepare_runtime_root(runtime_root: Path, allow_missing_ui: bool = False) -> Path:
    """Create ``<root>/data`` and seed the optional built-in web UI when present.

    The unified console runs the kit with ``--no-ui``; the built-in SkyBot web
    UI build is intentionally not shipped, so a missing UI bundle must not stop
    the API-only service.
    """
    runtime_root = runtime_root.expanduser().resolve()
    (runtime_root / 'data').mkdir(parents=True, exist_ok=True)

    dist_dir = runtime_root / 'web' / 'dist'
    if not (dist_dir / 'index.html').is_file():
        if BUNDLED_DIST_DIR.is_dir():
            dist_dir.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(BUNDLED_DIST_DIR, dist_dir, dirs_exist_ok=True)
        elif not allow_missing_ui:
            raise SystemExit(
                'skybot-kit: bundled web UI not found at '
                f'{BUNDLED_DIST_DIR}; the installation looks incomplete.'
            )

    return runtime_root


def _patch_distribution_version() -> None:
    """Let ``importlib.metadata.version('skybot')`` resolve to this distribution.

    ``skybot/__init__.py`` does ``version('skybot')`` at import time. The kernel
    is shipped inside the ``skybot-kit`` distribution, so without this alias the
    first ``import skybot`` would raise ``PackageNotFoundError``.
    """
    try:
        importlib_metadata.version(KERNEL_DISTRIBUTION_NAME)
        return  # a real `skybot` distribution is installed; nothing to do
    except importlib_metadata.PackageNotFoundError:
        pass

    kit_version = get_kit_version()
    original_version = importlib_metadata.version

    def version(distribution_name: str) -> str:
        if distribution_name == KERNEL_DISTRIBUTION_NAME:
            return kit_version
        return original_version(distribution_name)

    version.__doc__ = original_version.__doc__
    importlib_metadata.version = version  # type: ignore[assignment]


def _disable_deps_check() -> None:
    """Replace ``deps.check_deps`` with a no-op (``--skip-deps-check``)."""
    _patch_distribution_version()
    from skybot.pkg.core.bootutils import deps

    async def _no_missing_deps() -> list[str]:
        return []

    deps.check_deps = _no_missing_deps  # type: ignore[assignment]


def _apply_offline_env() -> None:
    """Disable every outbound Space call (``--offline``).

    ``setdefault`` on purpose: an operator who explicitly set one of these
    variables keeps their value.
    """
    for key, value in OFFLINE_ENV_DEFAULTS.items():
        os.environ.setdefault(key, value)


def _disable_web_ui() -> None:
    """Stop serving ``skybot/web/dist`` (``--no-ui``).

    The kernel always registers ``/`` (``index``) and ``/<path:path>``
    (``static_file``) against ``paths.get_frontend_path()``. Rather than editing
    upstream code, wrap ``HTTPController.register_routes`` and swap only those
    two view functions once the original registration happened: every
    ``/api/v1/*`` route and ``/healthz`` keeps its real handler.
    """
    from quart import jsonify

    from skybot.pkg.api.http.controller import main as http_controller

    original_register_routes = http_controller.HTTPController.register_routes

    async def register_routes_without_ui(self) -> None:
        await original_register_routes(self)
        view_functions = self.quart_app.view_functions

        async def index():
            return jsonify(NO_UI_RESPONSE), 404

        async def static_file(path: str):
            del path  # route kwarg, unused: there is no static site
            return jsonify(NO_UI_RESPONSE), 404

        missing = [name for name in ('index', 'static_file') if name not in view_functions]
        if missing:
            logger = getattr(getattr(self, 'ap', None), 'logger', None)
            if logger is not None:
                logger.warning(f'--no-ui: expected UI endpoints not found: {missing}')
        else:
            view_functions['index'] = index
            view_functions['static_file'] = static_file
            logger = getattr(getattr(self, 'ap', None), 'logger', None)
            if logger is not None:
                logger.info('Web UI disabled (--no-ui); only /healthz and /api/v1/* are served.')

    http_controller.HTTPController.register_routes = register_routes_without_ui


def _configure_stdio() -> None:
    """Make the kernel's UTF-8 banner safe on legacy Windows code pages.

    The kernel prints ASCII art containing emoji. On a GBK console (or a pipe
    created by a parent shell) that raises ``UnicodeEncodeError`` and kills the
    start-up before the HTTP server binds. Re-encoding with ``errors='replace'``
    keeps the log readable instead of fatal; child processes get ``PYTHONUTF8``.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding='utf-8', errors='replace')
        except (OSError, ValueError):
            pass
    os.environ.setdefault('PYTHONUTF8', '1')
    os.environ.setdefault('PYTHONIOENCODING', 'utf-8')


def _serve(args: argparse.Namespace) -> int:
    _configure_stdio()
    runtime_root = prepare_runtime_root(
        Path(args.runtime_root) if args.runtime_root else default_runtime_root(),
        allow_missing_ui=bool(args.no_ui),
    )

    os.chdir(runtime_root)
    # The kernel honours SKYBOT_DATA_ROOT in utils.paths; the rest of the code
    # uses `data/...` literals, which the chdir above already points here.
    os.environ['SKYBOT_DATA_ROOT'] = str(runtime_root / 'data')
    os.environ['API__PORT'] = str(args.port)
    if args.host:
        os.environ['API__HOST'] = args.host
    if args.debug:
        os.environ['DEBUG'] = 'true'
    if args.offline:
        _apply_offline_env()

    if args.skip_deps_check:
        _disable_deps_check()

    _patch_distribution_version()
    if args.no_ui:
        _disable_web_ui()

    print(f'skybot-kit {get_kit_version()}')
    print(f'runtime root: {runtime_root}')
    print(f'data dir:     {runtime_root / "data"}')
    print(f'web ui:       {runtime_root / "web" / "dist"}')
    print(f'listening on: http://{args.host or "0.0.0.0"}:{args.port}')
    if args.offline:
        print('space sync:   disabled (--offline)')
    if args.no_ui:
        print('web ui:       disabled (--no-ui); only /healthz and /api/v1/* are served')
    sys.stdout.flush()

    # The kernel builds its own argument parser over sys.argv, so the flags it
    # understands have to be re-serialised here (our own parser consumed them).
    kernel_argv = [sys.argv[0]]
    if args.debug:
        kernel_argv.append('--debug')
    sys.argv = kernel_argv
    from skybot.__main__ import main as kernel_main

    kernel_main()
    return 0


def _version_command(_args: argparse.Namespace) -> int:
    print(f'skybot-kit {get_kit_version()}')
    _patch_distribution_version()
    try:
        import skybot

        print(f'skybot kernel {getattr(skybot, "__version__", "unknown")}')
        print(f'kernel package: {skybot.__file__}')
    except Exception as error:  # pragma: no cover - diagnostics only
        print(f'skybot kernel: unavailable ({error})')
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog='skybot', description='skybot-kit launcher / 启动器')
    parser.add_argument('--version', action='version', version=f'skybot-kit {get_kit_version()}')
    subparsers = parser.add_subparsers(dest='command')

    serve_parser = subparsers.add_parser('serve', help='Start the SkyBot kernel (API + web UI)')
    serve_parser.add_argument('--host', default=None, help='Bind host (overrides api.host, default 0.0.0.0)')
    serve_parser.add_argument(
        '--port', type=int, default=DEFAULT_PORT, help=f'Bind port (overrides api.port, default {DEFAULT_PORT})'
    )
    serve_parser.add_argument(
        '--runtime-root',
        default=None,
        help='Runtime root holding data/ and web/dist (default %%LOCALAPPDATA%%\\skybot-kit)',
    )
    serve_parser.add_argument('--debug', action='store_true', help='Enable kernel debug mode')
    serve_parser.add_argument(
        '--skip-deps-check',
        action='store_true',
        help='Do not refuse to boot when a declared dependency is missing',
    )
    serve_parser.add_argument(
        '--offline',
        action='store_true',
        help=(
            'Disable outbound SkyBot Space calls (model catalogue, release check, '
            'telemetry). Use on offline/air-gapped hosts, where the model catalogue '
            'sync has no timeout and can stall startup'
        ),
    )
    serve_parser.add_argument(
        '--no-ui',
        action='store_true',
        help=(
            'Do not serve the bundled web UI (skybot/web/dist). `/` and every non-API '
            'path answer 404 with a short JSON envelope; /healthz and /api/v1/* are unaffected'
        ),
    )
    serve_parser.set_defaults(func=_serve)

    version_parser = subparsers.add_parser('version', help='Print skybot-kit and kernel versions')
    version_parser.set_defaults(func=_version_command)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, 'func', None):
        parser.print_help()
        return 2
    try:
        return args.func(args)
    except KeyboardInterrupt:
        print('\ninterrupted, exiting')
        return 130


__all__ = [
    'BUNDLED_DIST_DIR',
    'DEFAULT_PORT',
    'build_parser',
    'default_runtime_root',
    'get_kit_version',
    'main',
    'prepare_runtime_root',
]


if __name__ == '__main__':
    sys.exit(main())
