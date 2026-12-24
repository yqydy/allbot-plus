"""Packaging/import smoke checks that do not need a running kernel.

`skybot_kit.clients` is the aggregation package for the six per-area clients.
Every area ships its own module next to it, so the package initialiser must stay
inert while the packaging configuration must still put the subpackage (and its
modules) into the wheel.
"""

from __future__ import annotations

import importlib

import pytest


def test_clients_subpackage_is_a_real_package() -> None:
    package = importlib.import_module('skybot_kit.clients')
    assert package.__file__ is not None and package.__file__.endswith('__init__.py')


def test_dashboard_client_module_imports() -> None:
    module = importlib.import_module('skybot_kit.clients.dashboard')
    assert hasattr(module, 'DashboardClient')
    client = module.DashboardClient('http://127.0.0.1:1')
    assert client.base_url == 'http://127.0.0.1:1'


def test_base_client_instantiates_without_network() -> None:
    from skybot_kit.client import KitClient

    client = KitClient('http://127.0.0.1:1', api_key='example-key', timeout=5)
    assert client.base_url == 'http://127.0.0.1:1'
    assert client.api_key == 'example-key'
    assert client.timeout == 5


def test_clients_package_declares_no_eager_submodule_imports() -> None:
    """The initialiser must stay inert: one area must not break the others."""
    package = importlib.import_module('skybot_kit.clients')
    assert package.__all__ == []


@pytest.mark.parametrize(
    'module_name',
    [
        'skybot_kit.clients.bots',
        'skybot_kit.clients.dashboard',
        'skybot_kit.clients.kb',
        'skybot_kit.clients.pipeline',
        'skybot_kit.clients.scheduler',
    ],
)
def test_delivered_area_client_modules_import(module_name: str) -> None:
    importlib.import_module(module_name)
