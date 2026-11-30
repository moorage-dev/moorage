---
"@moorage/plugin-approvals": patch
---

Fix: an AI tool's publish could go live without approval after an approved page was saved again.

Since 0.1.0, with "Others need my OK before publishing" and "Hold what AI tools publish for approval" on, an AI tool using the key of someone who needs no approval could save changes to an approved page and then publish them without anyone approving the new version. EmDash does not tell plugins whether a save came from an AI tool, so that save looked like the admin's own.

Now an AI tool's publish or schedule goes through only for the exact version a person approved or scheduled. Anything changed afterwards is sent for approval again. People publishing from the editor are not affected.

Approvals from earlier releases that are not yet published are held when an AI tool publishes them: approve them again. Posts scheduled before this update by someone who needed no approval may be sent for approval when their time comes: after updating, look at your scheduled posts and schedule any that were refused again. Content Approval also now records a publish it missed when the page is next saved.

What to do: update.
