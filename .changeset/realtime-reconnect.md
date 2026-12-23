---
"@excalibase/sdk": minor
---

`db.graphql.subscribe` connects and subscribes again, after a random wait, when an accepted subscription's socket drops with 1001, 1006, 1011, 1012 or 1013, for as long as it is subscribed. New handlers: `disconnect`, and `reconnect` once the server has the subscription again (read the data once there: changes made in between are not sent again). It only comes back as the user it was accepted for, and refreshes an expired session first. `error` now means the subscription has ended. A token refresh that fails is tried again instead of being given up.
