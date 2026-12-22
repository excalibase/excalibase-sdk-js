---
"@excalibase/sdk": minor
---

`db.storage.uploadFile` sends a blob over 64 MiB in 8 MiB parts through the platform's resumable route, picks up where the server left off after a dropped part, and makes no confirm call. Smaller blobs keep the single-link upload.
