# Alerts

Alerts tell someone when a service goes down, and optionally when it degrades or recovers. Creating a destination requires system management, while attaching one to a dashboard requires dashboard management, so the people who own a board can choose where its notices go.

![Alert destinations](images/admin-alerts.png)

## Destinations

A destination is a place a notice can land:

- webhook
- Slack
- Discord
- Zulip
- email, which needs SMTP configured on the server; the destination itself only stores recipients

Give it a name, turn it on, and fill in the fields for that kind. You can disable a destination without deleting it, and disabling or deleting one cancels deliveries that are still waiting.

## When a notice is sent

Each dashboard has a confirmation count. Stakeout waits for that many down results before it alerts, so a single blip stays quiet. Notices for a degraded service, and for recovery, are separate switches on the board.

Pausing monitoring, or changing a service's target, clears an open alert and does not send a recovery notice.

## Delivery

The event and each destination's delivery are saved with the observation that triggered them. If a delivery fails, Stakeout retries for 24 hours, starting after one minute and then doubling up to one hour, with at most 64 attempts.

Order is kept for each service and destination, and delivery is at-least-once. If a webhook was accepted and the worker then crashed, you may see the same notice again, so use the stable `event_id` to ignore the duplicate.

Administration lists attempts, errors, and the final outcome. A delivery does not wait for a failure screenshot. When a screenshot link is included, it uses only that incident's image, and only while the dashboard stays public.
