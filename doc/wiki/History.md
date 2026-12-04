# History

Every dashboard has four history views: **Overview**, **Timeline**, **Services**, and **Events**. Filters and the current selection live in the URL, so a link you copy opens the same view later.

![Timeline](images/history-timeline.png)

## What the numbers mean

**Uptime** is time-weighted: time spent Up, divided by time spent Up, Degraded, or Down. Unknown and paused time are left out, so a paused board does not look healthier than it is.

**Coverage** is how much of the selected range actually has data. A short gap is normal right after you add a service, while a long gap usually means the worker was not running.

**Observed disruption** is the time spent degraded or down in that range.

## The four views

- **Overview** sits above the service cards and summarizes the range. If nothing has been checked yet, it says so.
- **Timeline** draws one bar per service. Dotted stretches have no retained history, and selecting a stretch opens that service.
- **Services** is a sortable table of status, uptime, coverage, disruption, outages, the latest check, and the average response time for HTTP and HTTPS.
- **Events** is the log of status changes. Open an event when you want the detail behind it.

**Period** covers the last 24 hours, 7 days, 30 days, 90 days, or a custom range. You can narrow the view by service name, a single service, or status, and export the current services or events view as CSV.

History is recorded only while the worker is up. Each dashboard's own settings control how often checks run, whether monitoring is paused, and how long summaries are kept. Those settings are described in [Dashboards and Services](Dashboards-and-Services).
