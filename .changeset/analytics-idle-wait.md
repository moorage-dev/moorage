---
"@moorage/plugin-analytics": patch
---

Tracking tools now load within two seconds for visitors who are not asked for consent, even on a page that keeps the browser busy (background videos, animation, embedded frames). Before, they waited for the browser to be idle, which on some pages came late or never.
