"""Sub-clients for the six skybot-kit feature areas.

Each feature area contributes exactly one module next to this file
(``dashboard.py``, ``scheduler.py``, ...), owned by that area's task. Import the
concrete class from its module::

    from skybot_kit.clients.dashboard import DashboardClient

Every sub-client composes/inherits :class:`skybot_kit.client.KitClient`, so it
shares the transport, timeout, optional credentials and ``KitApiError``. Keep
this package initialiser inert (no imports of the sibling modules): the areas
are delivered independently and a missing sibling must not break the others.
"""

__all__: list[str] = []
