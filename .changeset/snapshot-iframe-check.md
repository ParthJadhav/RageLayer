---
"ragelayer": patch
---

Snapshot capture starts faster on large pages by checking for inline frames only when copying the display property. It still copies every computed style.
