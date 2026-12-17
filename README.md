# bb plugins

Björn's bb plugins, one folder each under `plugins/`.

| Plugin | What it does |
| --- | --- |
| `project-sidebar` | Sidebar grouped by project, with review requests, snoozing and auto-archive |
| `review-queue` | PR tab: pull requests waiting for your review, and your own open PRs |
| `datadog-dashboard` | The Datadog "Stacks" dashboard drawn inside bb |

## Install

Add the whole set as a marketplace:

    bb marketplace add git:https://github.com/bjonord/bb-plugins.git

Or install one plugin straight from the repository:

    bb plugin install git:https://github.com/bjonord/bb-plugins.git --subdirectory plugins/project-sidebar

## Develop

    cd plugins/<name>
    npm install
    bb plugin build
    bb plugin install .   # once, then `bb plugin reload <id>` after each build
