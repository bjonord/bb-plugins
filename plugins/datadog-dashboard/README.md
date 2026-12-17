Shows a Datadog dashboard inside bb, so you can watch the stacks without leaving your threads.

## What you get

- A **Stacks** page in the navigation rail that draws the dashboard's graphs, change tables and notes.
- A **Stacks** tab you can open in any thread's side panel.
- Time ranges from 1 hour to 1 week, a refresh every minute, and collapsible groups.

## How it works

Datadog does not allow its pages inside a frame, so the plugin reads the dashboard definition and runs each widget's queries itself through the `pup` CLI, which already holds your Datadog login. Host maps are not drawn; they link to Datadog instead.

## Settings

- **Dashboard id**: the id in the dashboard URL (required; nothing shows until you set it).
- **Datadog site**: for the Open in Datadog link (default `app.datadoghq.com`; use `app.datadoghq.eu` on the EU site).
- **pup binary**: path to `pup`. If graphs say the login failed, run `pup auth login`.
