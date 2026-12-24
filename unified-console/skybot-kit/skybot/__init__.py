"""SkyBot - Production-grade platform for building agentic IM bots"""

from importlib.metadata import PackageNotFoundError, version

try:
    __version__ = version('skybot')
except PackageNotFoundError:
    # skybot-kit extraction: the kernel ships inside the `skybot-kit`
    # distribution, so the `skybot` distribution metadata does not exist.
    # Keep the package importable from any entry point (tests, tools, the
    # `skybot_kit.cli` launcher) instead of raising at import time.
    __version__ = version('skybot-kit')
