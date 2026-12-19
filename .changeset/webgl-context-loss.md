---
"ragelayer": patch
---

Keep the page and effects visible when the browser loses a WebGL context: the page falls back to its 2D surface, effects skip post-processing, and both shaders come back with the current damage once the context is restored.

Keep camera shake inside the overlay so a strike cannot add scrollbars and trigger a fresh page capture that clears the damage.
