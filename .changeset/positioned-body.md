---
"ragelayer": patch
---

A page whose body is positioned, such as a centred `body { position: relative; max-width: 800px; margin: 0 auto }`, no longer jumps sideways with its right side cut off when RageLayer opens. The overlay now covers the whole document wherever that body sits in it. A body with a CSS transform, a body that scrolls itself because `<html>` sets an overflow too, and every page whose body is not positioned, behave as before.
