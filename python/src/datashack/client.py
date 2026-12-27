"""Read (and commit) data-shack tables without a browser tab or container session.

Files are downloaded through the worker's S3 proxy into a local cache keyed by snapshot id,
then queried with an in-process DuckDB. Only the standard library and DuckDB are needed.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import duckdb

_READERS = {
    "parquet": "read_parquet({path})",
    "csv": "read_csv({path})",
    "json": "read_json({path})",
    "ndjson": "read_json({path}, format = 'newline_delimited')",
}
_SCHEMES = ("r2", "r2-s3compat")
_RETRY_STATUS = {429, 502, 503, 504}


class DataShackError(RuntimeError):
    """A request to data-shack failed, or a table can't be read from here."""


@dataclass(frozen=True)
class Snapshot:
    table: str
    id: str
    uri: str
    format: str
    created_at: int
    """Unix milliseconds."""


def _default_cache_dir() -> Path:
    if override := os.environ.get("DATASHACK_CACHE_DIR"):
        return Path(override)
    return Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "datashack"


def _parse_uri(uri: str) -> tuple[str, str]:
    """`r2://backend/some/key` -> `("backend", "some/key")`."""
    scheme, _, rest = uri.partition("://")
    backend, _, key = rest.partition("/")
    if scheme not in _SCHEMES or not backend or not key:
        raise DataShackError(f"can't read {uri!r}: only {' and '.join(_SCHEMES)} URIs are supported")
    if "*" in key:
        raise DataShackError(f"can't read {uri!r}: multi-file tables are not supported")
    return backend, key


def _quote(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


class DataShack:
    """A connection to one data-shack worker.

    `url` and `token` default to the `DS_WORKER_URL` and `DS_TOKEN` environment variables, the
    same ones the `dshack` CLI uses.
    """

    def __init__(
        self,
        url: str | None = None,
        token: str | None = None,
        cache_dir: str | Path | None = None,
        timeout: float = 120,
    ) -> None:
        self._url = (url or os.environ.get("DS_WORKER_URL", "")).rstrip("/")
        self._token = token or os.environ.get("DS_TOKEN", "")
        if not self._url or not self._token:
            raise DataShackError("set DS_WORKER_URL and DS_TOKEN, or pass url= and token=")
        self.cache_dir = Path(cache_dir) if cache_dir else _default_cache_dir()
        self._timeout = timeout
        self._creds: dict[tuple[str, str], tuple[dict[str, str], float]] = {}
        self._history: dict[str, list[Snapshot]] | None = None

    # ── Catalog ──────────────────────────────────────────────────────────────

    def refresh(self) -> None:
        """Forget the catalog, so the next read sees new commits."""
        self._history = None

    def _catalog(self) -> dict[str, list[Snapshot]]:
        if self._history is None:
            body = self._api("GET", "/catalog/snapshots-all")
            rows = body if isinstance(body, list) else body["snapshots"]
            history: dict[str, list[Snapshot]] = {}
            for r in rows:
                uri = r["uri"]
                fmt = r.get("format") or uri.rsplit(".", 1)[-1]
                snap = Snapshot(r["table_name"], r["id"], uri, fmt, r["created_at"])
                history.setdefault(snap.table, []).append(snap)
            for snaps in history.values():
                snaps.sort(key=lambda s: s.created_at)
            self._history = history
        return self._history

    def tables(self) -> list[str]:
        return sorted(self._catalog())

    def snapshots(self, table: str) -> list[Snapshot]:
        """Every snapshot of a table, oldest first."""
        try:
            return self._catalog()[table]
        except KeyError:
            raise DataShackError(f"no table named {table!r}") from None

    # ── Reading ──────────────────────────────────────────────────────────────

    def path(self, table: str, snapshot_id: str | None = None) -> Path:
        """Download a table's file (its latest snapshot by default) and return the local path.

        Transforms overwrite their output file, so an older snapshot of one no longer exists.
        Asking for it raises instead of returning newer data under the old id.
        """
        snaps = self.snapshots(table)
        snap = snaps[-1]
        if snapshot_id is not None:
            found = [s for s in snaps if s.id == snapshot_id]
            if not found:
                raise DataShackError(f"{table!r} has no snapshot {snapshot_id!r}")
            snap = found[0]
        dest = self.cache_dir / self._namespace() / table / f"{snap.id}.{snap.format}"
        if dest.exists():
            return dest
        if any(s.uri == snap.uri and s.created_at > snap.created_at for s in snaps):
            raise DataShackError(f"snapshot {snap.id} of {table!r} has been overwritten by a later one")
        return self.download(snap.uri, dest)

    def connect(self, *tables: str) -> duckdb.DuckDBPyConnection:
        """An in-memory DuckDB connection with a view for each named table."""
        con = duckdb.connect()
        con.execute("SET TimeZone = 'UTC'")
        for table in tables:
            path = self.path(table)
            fmt = path.suffix[1:]
            if fmt not in _READERS:
                raise DataShackError(f"can't read {table!r}: unsupported format {fmt!r}")
            reader = _READERS[fmt].format(path=_quote(str(path)))
            con.execute(f'CREATE VIEW "{table}" AS SELECT * FROM {reader}')
        return con

    def sql(self, query: str) -> Any:
        """Run DuckDB SQL locally and return a pandas DataFrame.

        Any catalog table whose name appears in the query is downloaded first.
        """
        words = set(re.findall(r"\w+", query))
        with self.connect(*sorted(words & set(self._catalog()))) as con:
            return con.execute(query).df()

    def table(self, name: str) -> Any:
        self.snapshots(name)  # a clear error for an unknown name
        return self.sql(f'SELECT * FROM "{name}"')

    # ── Files ────────────────────────────────────────────────────────────────

    def download(self, uri: str, dest: str | Path) -> Path:
        backend, key = _parse_uri(uri)
        dest = Path(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        # Write beside the target then rename, so an interrupted download is never cached.
        fd, tmp = tempfile.mkstemp(dir=dest.parent)
        try:
            with os.fdopen(fd, "wb") as out, self._storage("GET", backend, key) as res:
                shutil.copyfileobj(res, out)
            os.replace(tmp, dest)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
        return dest

    def upload(self, path: str | Path, uri: str) -> None:
        """Write a local file to storage. Replaces anything already at `uri`."""
        backend, key = _parse_uri(uri)
        self._storage("PUT", backend, key, Path(path).read_bytes()).close()

    def commit(self, table: str, uri: str, fmt: str, message: str | None = None) -> dict[str, Any]:
        """Make an uploaded file the latest snapshot of a table, creating the table if needed.

        This fires any triggers that watch the table.
        """
        backend, _ = _parse_uri(uri)
        body = {"table": table, "uri": uri, "storageBackend": backend, "format": fmt}
        if message:
            body["message"] = message
        result = self._api("POST", "/catalog/commit", body)
        self.refresh()
        return result

    # ── HTTP ─────────────────────────────────────────────────────────────────

    def _namespace(self) -> str:
        """Keeps two deployments, or two users of one, apart in the cache."""
        return hashlib.sha256(f"{self._url}\n{self._token}".encode()).hexdigest()[:12]

    def _api(self, method: str, path: str, body: Any = None) -> Any:
        headers = {"Authorization": f"Bearer {self._token}"}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        with self._request(method, self._url + path, headers, data) as res:
            return json.loads(res.read() or b"{}")

    def _storage(self, method: str, backend: str, key: str, data: bytes | None = None) -> Any:
        cred = self._credential(backend, key)
        # The proxy identifies the caller by access key id and doesn't check the signature.
        headers = {
            "Authorization": f"AWS4-HMAC-SHA256 Credential={cred['accessKeyId']}/x/auto/s3/"
            "aws4_request, SignedHeaders=host, Signature=x"
        }
        url = f"{cred['endpoint']}/{urllib.parse.quote(cred['bucket'])}/{urllib.parse.quote(key)}"
        return self._request(method, url, headers, data)

    def _credential(self, backend: str, key: str) -> dict[str, str]:
        prefix = key.rpartition("/")[0]
        cached = self._creds.get((backend, prefix))
        if cached and cached[1] > time.monotonic():
            return cached[0]
        body = {"backend": backend, "pathPrefix": prefix, "ttlSeconds": 3600}
        cred = self._api("POST", "/api/storage/proxy-credentials", body)
        self._creds[backend, prefix] = (cred, time.monotonic() + 3000)
        return cred

    def _request(self, method: str, url: str, headers: dict[str, str], data: bytes | None) -> Any:
        # Commits aren't retried: a lost reply would otherwise commit twice.
        attempts = 1 if url.endswith("/catalog/commit") else 4
        for attempt in range(attempts):
            req = urllib.request.Request(
                url, data, {"User-Agent": "datashack-python", **headers}, method=method
            )
            try:
                return urllib.request.urlopen(req, timeout=self._timeout)
            except urllib.error.HTTPError as e:
                if e.code not in _RETRY_STATUS or attempt == attempts - 1:
                    detail = e.read(500).decode(errors="replace")
                    path = urllib.parse.urlsplit(url).path
                    raise DataShackError(f"{method} {path} failed ({e.code}): {detail}") from None
            except urllib.error.URLError as e:
                if attempt == attempts - 1:
                    raise DataShackError(f"can't reach data-shack: {e.reason}") from None
            time.sleep(2**attempt)
        raise AssertionError("unreachable")
