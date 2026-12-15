---
"@moorage/plugin-site-health": patch
---

On EmDash 1.8, a link to a domain that no longer exists is again reported as a dead domain. EmDash 1.8 checks the domain before the request and words the failure differently, which the scan showed as an unknown error.
