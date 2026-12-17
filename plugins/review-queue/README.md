# bb-plugin-review-queue

A [bb](https://getbb.app) plugin that shows the open GitHub pull requests waiting for your review, in three columns:

1. **From your team:** review requested from you by name, author is in one of your configured teams.
2. **From others:** review requested from you by name, any other author.
3. **Team review requests:** review requested from one of your selected teams (not you by name), any author.

Each card shows the repo, author and wait time, a size label (XS to XL) with +/- lines and file count, the first lines of the description, chips for CI, approvals, conflicts and staleness (no activity for 5 days or more), and when the PR was opened and last pushed. "Last push" is the date of the newest commit, since GitHub no longer reports push times.

**Re-review tracking:** PRs where you commented or requested changes come back to the first two columns, marked in blue, when the author pushed new commits in the last 14 days. A PR you approved only comes back if GitHub dismissed your approval or your review is requested again. A PR where your review was requested again gets a "Re-review" chip. The sidebar badge counts the PRs that ask for you by name and turns yellow when one has waited more than a day.

## Requirements

The GitHub CLI, signed in: `gh auth login`. The plugin uses your `gh` session and stores no tokens.

## Install

```
git clone git@github.com:bjonord/bb-plugin-review-queue.git
cd bb-plugin-review-queue
npm install
bb plugin install .
```

## My PRs

The **My PRs** tab lists your own open PRs in four columns: **Needs your action** (changes requested, failing CI, conflicts, or behind the base branch), **Waiting for review**, **Ready to merge** (GitHub says it can merge) and **Drafts**. Each card shows the repo, CI, approvals and who it waits on. Filter by repo at the top. `bb review-queue mine` prints the same groups.

## Review in bb

Click a PR title or its **Review** button to open it inside bb: who has reviewed it and whose review is still awaited, the state of every check and automation on the latest commit (failing and running ones first, each linked to its run), the description, every changed file in bb's diff viewer (unified or split), and a review box with **Approve**, **Request changes** and **Comment**. The review is sent with your `gh` login and recorded against the commit you were looking at. If new commits arrived in the meantime, GitHub shows your review as being on that older commit. The arrow icon opens the PR on GitHub instead.

## Your team

The page lists your GitHub teams as toggles. Click the ones that count as your team; the choice is saved and applied at once. From a terminal:

```
bb review-queue teams
bb review-queue teams set my-org/backend,my-org/infra
```

## Old team requests

The third column hides team requests that have waited more than 30 days. Use the 7d / 30d / 90d / All toggles in the column header, or:

```
bb review-queue team-age 90
bb review-queue team-age all
```

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `includeTeamRequests` | `true` | Show the third column. |
| `includeDrafts` | `false` | Include draft PRs. |
| `refreshMinutes` | `5` | Longest time between two full refreshes. A new PR notification on GitHub triggers one sooner (checked once a minute), and so does opening the page when the data is over a minute old. |
| `extraTeammates` | empty | GitHub logins that count as your team besides your team's members, comma separated. Bots work too: `agent-pippi`, `agent-pippi[bot]` and `app/agent-pippi` all match the same account. |
| `stampReviewer` | empty | GitHub login (a review bot, say) whose review shows as a round stamp on each card: green ring for approved, red for changes requested, grey for commented, faded and dashed for not reviewed yet. |
| `stampIcon` | 🤖 | Emoji drawn in the stamp. |
| `reviewThreadId` | empty | A bb thread id (`thr_...`). When set and the thread exists, each PR gets an **Agent review** button that asks that thread to run a 4 way review and send you a notification when it is done. |

```
bb plugin config review-queue set includeDrafts true
bb plugin reload review-queue
```

## CLI

```
bb review-queue list [--json]
bb review-queue refresh [--json]
bb review-queue teams [set <org/slug>[,<org/slug>...]] [--json]
bb review-queue team-age <days|all> [--json]
```

## Develop

```
bb plugin dev
```
