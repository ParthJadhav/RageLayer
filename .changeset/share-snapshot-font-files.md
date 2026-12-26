---
"ragelayer": patch
---

Snapshot captures combine simultaneous requests for the same cross-origin web font file. Same-origin requests stay independent so a response cannot change the cookies used by another face. Later stylesheet imports fetch the file again, and each face handles redirects, no-store responses, HTTP 206 responses and empty files separately.
