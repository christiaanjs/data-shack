# datashack (Python)

Reads data-shack tables from Python. It downloads files through the worker's storage proxy and queries them with a local DuckDB, so it doesn't need a browser tab or a container session.

```bash
uv add "datashack[pandas] @ git+https://github.com/christiaanjs/data-shack#subdirectory=python"
```

```python
from datashack import DataShack

shack = DataShack()  # DS_WORKER_URL and DS_TOKEN, as for the dshack CLI
shack.tables()
shack.table("my_table")                               # pandas DataFrame
shack.sql("SELECT * FROM a JOIN b USING (id)")        # catalog tables by name, run locally
con = shack.connect("a", "b")                         # DuckDB connection with those views

shack.upload("out.parquet", "r2://my-backend/analysis/out.parquet")
shack.commit("out", "r2://my-backend/analysis/out.parquet", "parquet")  # fires triggers
```

- Files are cached by snapshot id in `~/.cache/datashack` (`DATASHACK_CACHE_DIR` or `cache_dir=` to change). Call `refresh()` to see commits made since the client first read the catalog.
- `path(table, snapshot_id)` fetches an older snapshot. Transforms overwrite their output file, so their older snapshots are gone and this raises an error. To keep data for a reproducible analysis, upload a copy to a key of its own.
- Tables on `r2://` and `r2-s3compat://` storage can be read; `http-ds://` and multi-file tables can't.

Tests: `cd python && uv run pytest`.
