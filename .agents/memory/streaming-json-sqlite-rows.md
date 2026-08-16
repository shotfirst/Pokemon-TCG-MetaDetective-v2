---
name: Streaming JSON generators with sqlite3.Row
description: sqlite3.Row pitfalls in Flask stream_with_context generators
---

`sqlite3.Row` objects support subscript access (`row["col"]`) but NOT `.get()`. Calling `(row or {}).get("col")` on a Row throws `AttributeError`, which silently kills a `stream_with_context` generator — the response body is cut off at the point of failure with no error status code returned to the client.

**Why:** Flask/Werkzeug swallows generator exceptions after headers are sent; the response just ends prematurely.

**How to apply:**
- Never use `.get()` on a sqlite3.Row; use `row["col"]` or `dict(row)["col"]`.
- For optional rows: `row = cur.fetchone(); value = row["col"] if row else default`.
- Wrap the entire generator body in a `try/except` that yields an error sentinel if you need visibility into failures.
