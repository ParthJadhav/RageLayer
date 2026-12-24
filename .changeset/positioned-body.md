---
"ragelayer": patch
---

A page whose body is positioned, such as a centred `body { position: relative; max-width: 800px; margin: 0 auto }`, no longer jumps sideways with its right side cut off when RageLayer opens. The overlay now covers the whole document wherever the body, or a positioned `target`, sits in it. Live capture also keeps the body's margin, so a page with the browser's default margin no longer moves up and to the left. In snapshot mode, a body moved by a CSS transform is no longer moved a second time in the copy.
