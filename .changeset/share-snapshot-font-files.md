---
"ragelayer": patch
---

Snapshot captures combine simultaneous requests for the same web font file. Later stylesheet imports fetch the file again, and each face handles redirects, no-store responses, HTTP 206 responses and empty files separately.
