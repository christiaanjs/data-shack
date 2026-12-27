"""Python client for a data-shack warehouse."""

from .client import DataShack, DataShackError, Snapshot

__all__ = ["DataShack", "DataShackError", "Snapshot"]
