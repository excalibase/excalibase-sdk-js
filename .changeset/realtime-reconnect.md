---
"@excalibase/sdk": minor
---

`db.graphql.subscribe` connects and subscribes again, after a random wait, when an accepted subscription's socket drops with 1001, 1006, 1011, 1012 or 1013, and calls the new `reconnect` handler. Changes made while disconnected are not sent again, so read the data once there. `error` is now called for these closes only after ten failed attempts in a row.
