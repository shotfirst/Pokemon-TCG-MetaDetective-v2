---
name: Object Storage client init
description: How to correctly initialize replit.object_storage.Client in gunicorn workers
---

`replit.object_storage.Client()` with no arguments tries to discover the default bucket via a sidecar URL (`REPLIT_DEFAULT_BUCKET_URL`) that is not reachable inside gunicorn workers, resulting in "no default bucket was specified" at runtime.

**Why:** The sidecar URL is only reachable from the primary process in dev; gunicorn workers are forked and do not inherit the sidecar socket.

**How to apply:** Always pass `bucket_id` explicitly:

```python
from replit.object_storage import Client
import os

def _client():
    return Client(bucket_id=os.environ.get("DEFAULT_OBJECT_STORAGE_BUCKET_ID"))
```

The bucket ID is injected by `setupObjectStorage()` into `DEFAULT_OBJECT_STORAGE_BUCKET_ID`.
