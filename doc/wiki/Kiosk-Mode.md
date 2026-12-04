# Kiosk Mode

Kiosk mode is a full-screen view of one dashboard. It hides the navbar and footer, stays in view mode, and is meant for a wall display that nobody should be editing.

On a dashboard, choose **Kiosk**. The address gains `?kiosk=true`, and **Exit** or the Escape key drops that parameter and returns to the normal view.

![Kiosk](images/kiosk.png)

A public dashboard can sit in kiosk mode with no one signed in. A private dashboard still needs a signed-in browser session, because kiosk mode does not bypass that.

Refresh, screenshots, and history keep working. You just cannot switch to edit mode until you exit.
