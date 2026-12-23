---
"@actuate/cli": minor
---

`actuate login` signs in through the browser: it shows a code and opens the dashboard, where you allow it. The page can be open on any computer, so it works over SSH, in containers and from a coding agent. It makes a Full token named after your computer, which you can revoke in Settings.

`--token` works as before. A token piped in is still read. An API without browser sign-in gets the old prompt.
