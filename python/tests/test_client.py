"""Runs the client against a small in-process stand-in for the worker."""

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import unquote

import duckdb
import pytest

from datashack import DataShack, DataShackError


class FakeWorker(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _reply(self, status, body=b""):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self):
        state = self.server.state
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        state["requests"].append((self.command, self.path))
        if state["fail_next"]:
            return self._reply(state["fail_next"].pop(0), b"try again")
        proxy = "/api/storage/s3proxy/"
        if self.path.startswith(proxy):
            if "Credential=pxy_test/" not in self.headers["Authorization"]:
                return self._reply(401)
            key = unquote(self.path[len(proxy) :])
            if self.command == "PUT":
                state["files"][key] = body
                return self._reply(200)
            return self._reply(200, state["files"][key]) if key in state["files"] else self._reply(404)
        if self.headers["Authorization"] != "Bearer dsk_test":
            return self._reply(401, b"Unauthorized")
        if self.path == "/catalog/snapshots-all":
            return self._reply(200, json.dumps({"snapshots": state["snapshots"]}).encode())
        if self.path == "/api/storage/proxy-credentials":
            cred = {
                "accessKeyId": "pxy_test",
                "endpoint": f"http://127.0.0.1:{self.server.server_port}{proxy[:-1]}",
                "bucket": json.loads(body)["backend"],
            }
            return self._reply(200, json.dumps(cred).encode())
        if self.path == "/catalog/commit":
            c = json.loads(body)
            n = len(state["snapshots"]) + 1
            state["snapshots"].append(snapshot(c["table"], f"snap_{n}", c["uri"], c["format"], n))
            return self._reply(200, b'{"triggeredJobIds": []}')
        return self._reply(404)

    do_GET = do_POST = do_PUT = _handle


def snapshot(table, id, uri, fmt, created_at):
    return {"table_name": table, "id": id, "uri": uri, "format": fmt, "created_at": created_at}


@pytest.fixture
def state():
    return {"files": {}, "snapshots": [], "requests": [], "fail_next": []}


@pytest.fixture
def shack(state, tmp_path, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setattr("time.sleep", lambda s: None)
    server = HTTPServer(("127.0.0.1", 0), FakeWorker)
    server.state = state
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield DataShack(f"http://127.0.0.1:{server.server_port}", "dsk_test", tmp_path / "cache")
    server.shutdown()


def put_parquet(shack, tmp_path, sql, table, uri):
    path = tmp_path / "out.parquet"
    duckdb.sql(f"COPY ({sql}) TO '{path}' (FORMAT parquet)")
    shack.upload(path, uri)
    shack.commit(table, uri, "parquet")


def test_upload_commit_and_join_across_formats(shack, state, tmp_path):
    put_parquet(shack, tmp_path, "SELECT 1 AS id, 'a' AS name", "people", "r2://main/x y=1/p.parquet")
    state["files"]["sb_1/raw/o.ndjson"] = b'{"id": 1, "n": 2}\n{"id": 1, "n": 3}\n'
    state["snapshots"].append(snapshot("orders", "o1", "r2-s3compat://sb_1/raw/o.ndjson", "ndjson", 9))
    shack.refresh()
    df = shack.sql("SELECT name, sum(n) AS n FROM people JOIN orders USING (id) GROUP BY name")
    assert df.to_dict("records") == [{"name": "a", "n": 5}]
    assert shack.tables() == ["orders", "people"]


def test_files_are_cached_by_snapshot(shack, state, tmp_path):
    put_parquet(shack, tmp_path, "SELECT 1 AS x", "t", "r2://main/t.parquet")
    shack.table("t")
    n = len(state["requests"])
    assert shack.table("t").x.tolist() == [1]
    assert len(state["requests"]) == n


def test_overwritten_snapshot_is_refused_unless_cached(shack, tmp_path):
    uri = "r2://main/t.parquet"
    put_parquet(shack, tmp_path, "SELECT 1 AS x", "t", uri)
    put_parquet(shack, tmp_path, "SELECT 2 AS x", "t", uri)
    assert shack.table("t").x.tolist() == [2]
    first = shack.snapshots("t")[0]
    with pytest.raises(DataShackError, match="overwritten"):
        shack.path("t", first.id)


def test_retries_transient_errors_but_not_commits(shack, state):
    state["fail_next"] = [503, 429]
    assert shack.tables() == []
    state["fail_next"] = [503]
    with pytest.raises(DataShackError, match="503"):
        shack.commit("t", "r2://main/t.parquet", "parquet")
    assert [p for _, p in state["requests"]].count("/catalog/commit") == 1


def test_errors(shack, state, tmp_path, monkeypatch):
    with pytest.raises(DataShackError, match="no table named"):
        shack.table("nope")
    with pytest.raises(DataShackError, match="only r2"):
        shack.download("http-ds://cred/path", tmp_path / "f")
    with pytest.raises(DataShackError, match="404"):
        shack.download("r2://main/missing", tmp_path / "f")
    assert list(tmp_path.iterdir()) == []
    monkeypatch.delenv("DS_TOKEN", raising=False)
    with pytest.raises(DataShackError, match="DS_TOKEN"):
        DataShack("http://x")
