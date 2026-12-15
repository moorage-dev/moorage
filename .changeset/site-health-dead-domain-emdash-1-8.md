---
"@moorage/plugin-site-health": patch
---

On EmDash 1.8, a link to a domain that no longer exists is again reported as a dead domain. EmDash 1.8 checks the domain before the request and words the failure differently, which the scan showed as an unknown error. A link whose address contains "dns" is no longer mistaken for a dead domain when the check fails for another reason, and an address EmDash refuses by rule (such as a wildcard DNS service) is not called dead either. A lookup that fails for a moment is no longer read as a dead domain; the link is checked again at the next scan.
