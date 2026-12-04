# Dashboards and Services

A dashboard is a named set of services. The sidebar lists the boards you can see, and choosing one opens its status, history, and screenshots.

![A dashboard](images/dashboard-overview.png)

## View and edit

**View** is the default. **Edit** unlocks renaming, adding, and deleting, and you only get that switch when your role includes dashboard management.

In edit mode you can add a dashboard from the sidebar, or rename and delete the ones already there. On the board itself, **Add Service** creates a check, and each service card can be edited in place.

While you are editing, open **Dashboard monitoring settings** for the switches that apply to the whole board:

- **Public** lets anyone open the board without signing in. Turn it off and the board, including its screenshots, stays hidden until someone is signed in.
- **Monitor availability** pauses checks without deleting the board. Pausing also clears an open alert, and it does not send a recovery notice.
- The remaining fields set the check interval, screenshot capture, the confirmation count, and whether to alert when a service is degraded or when it recovers.
- Retention for hourly summaries, daily summaries, and availability intervals is optional. Leave a field blank to keep that data indefinitely.

![Editing a dashboard](images/dashboard-edit.png)

## What a service checks

A service targets a host, an optional port, and a path over HTTP, HTTPS, or both. An invalid or expired TLS certificate counts as down, and certificate checks stay on.

You can also require something in the response body: a case-sensitive text match, a JSONPath with an optional expected value, or an XPath 1.0 expression over XML. In the API, the XPath kind is labeled `xquery`.

The toolbar above the board controls how you look at it, including the refresh interval, **Show Screenshots**, **Overlay** or **Wide**, and **Kiosk**. Live screenshots are taken only while someone is viewing Overview with previews and auto-refresh turned on. A confirmed failure can store its own image without replacing the last good preview.

**Request Refresh** asks for a new look right now, without changing the schedule.
