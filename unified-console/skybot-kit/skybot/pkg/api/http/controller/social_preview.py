"""Crawler-visible preview for the hosted frontend (disabled for self-hosted SkyBot)."""


def cloud_preview_html(html: str, hostname: str) -> str:
    """Return the page unchanged; hosted preview marketing is not used here."""

    return html
