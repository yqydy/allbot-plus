"""skybot-kit — standalone, installable extraction of the SkyBot kernel.

Layout of this distribution:

``skybot/``
    The SkyBot kernel, carried over verbatim from upstream (Apache-2.0, see
    ``NOTICE``). Its package name is intentionally unchanged: every internal
    import, plugin-facing module path and runtime assumption keeps working.
    ``skybot/web/dist`` ships the pre-built upstream Web UI.

``skybot_kit/``
    The extraction shell owned by this project:

    * :mod:`skybot_kit.cli` — ``skybot serve``: picks a runtime root, prepares
      ``data/`` + ``web/dist``, chdirs there and hands control to
      ``skybot.__main__:main``.
    * :mod:`skybot_kit.client` — small stdlib-only HTTP client for integrating
      other projects with a running instance.
"""

from importlib.metadata import PackageNotFoundError, version

DISTRIBUTION_NAME = 'skybot-kit'

try:
    __version__ = version(DISTRIBUTION_NAME)
except PackageNotFoundError:  # running from a source tree without an install
    __version__ = '0.0.0+source'

__all__ = ['__version__']
