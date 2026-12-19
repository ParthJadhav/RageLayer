---
"ragelayer": minor
---

Use `await engine.whenReady()` to wait for page capture without polling. It returns the active capture mode or `"idle"` for overlay-only mode and supports cancellation with an AbortSignal.
