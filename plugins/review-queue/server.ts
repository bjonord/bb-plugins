import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MY_PR_STATES, myPrState } from "./my-prs";

const prSchema = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  repo: z.string(),
  author: z.string(),
  authorAvatarUrl: z.string().nullable(),
  isDraft: z.boolean(),
  createdAt: z.string(),
  requestedAt: z.string().nullable(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  excerpt: z.string(),
  updatedAt: z.string(),
  conflicts: z.boolean(),
  approvals: z.number(),
  checks: z.enum(["success", "failure", "pending", "none"]),
  reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", "NONE"]),
  myLastReview: z.string().nullable(),
  newCommitsSinceMyReview: z.boolean(),
  lastCommitAt: z.string().nullable(),
  requestedVia: z.enum(["you", "team", "rereview"]),
  requestedTeams: z.array(z.string()),
  fromTeammate: z.boolean(),
  stampReview: z.string().nullable(),
});
export type PullRequest = z.infer<typeof prSchema>;

const teamSchema = z.object({
  id: z.string(),
  org: z.string(),
  name: z.string(),
  members: z.number(),
});
export type Team = z.infer<typeof teamSchema>;

const teamIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[\w.-]+\/[\w.-]+$/);

const myPrSchema = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  repo: z.string(),
  isDraft: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  excerpt: z.string(),
  checks: z.enum(["success", "failure", "pending", "none"]),
  reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", "NONE"]),
  mergeState: z.string(),
  lastCommitAt: z.string().nullable(),
  approvals: z.number(),
  approvedBy: z.array(z.string()),
  changesRequestedBy: z.array(z.string()),
  pendingReviewers: z.array(z.string()),
  stampReview: z.string().nullable(),
});
export type MyPullRequest = z.infer<typeof myPrSchema>;

const snapshotSchema = z.object({
  login: z.string().nullable(),
  teams: z.array(z.string()),
  availableTeams: z.array(teamSchema),
  teamMaxAgeDays: z.number().nullable(),
  hiddenTeamRequests: z.number(),
  teammateCount: z.number(),
  fetchedAt: z.string().nullable(),
  error: z.string().nullable(),
  refreshing: z.boolean(),
  pullRequests: z.array(prSchema),
  myPullRequests: z.array(myPrSchema),
  stamp: z.object({ login: z.string(), icon: z.string() }).nullable(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const prRefSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
});

const prFileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  patch: z.string().nullable(),
});
export type PrFile = z.infer<typeof prFileSchema>;

const reviewEventSchema = z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]);
export type ReviewEvent = z.infer<typeof reviewEventSchema>;

const prDetailSchema = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  author: z.string(),
  state: z.string(),
  headSha: z.string(),
  baseRef: z.string(),
  headRef: z.string(),
  myReview: z.string().nullable(),
  viewerIsAuthor: z.boolean(),
  createdAt: z.string(),
  lastCommitAt: z.string().nullable(),
  stamp: z.object({ login: z.string(), icon: z.string() }).nullable(),
  stampReview: z.string().nullable(),
  reviewers: z.array(
    z.object({ login: z.string(), state: z.string(), submittedAt: z.string().nullable() }),
  ),
  pendingReviewers: z.array(z.object({ name: z.string(), isTeam: z.boolean() })),
  checks: z.array(
    z.object({
      name: z.string(),
      state: z.enum(["success", "failure", "pending", "skipped", "neutral"]),
      url: z.string().nullable(),
      description: z.string().nullable(),
    }),
  ),
  files: z.array(prFileSchema),
});
export type PrDetail = z.infer<typeof prDetailSchema>;

export const rpcContract = defineRpcContract({
  pr_detail: { input: prRefSchema, output: prDetailSchema },
  pr_review: {
    input: prRefSchema.extend({
      event: reviewEventSchema,
      body: z.string().max(60_000),
      headSha: z.string().regex(/^[0-9a-f]{40}$/),
    }),
    output: z.object({ state: z.string(), url: z.string() }),
  },
  queue_get: { input: z.null(), output: snapshotSchema },
  queue_refresh: { input: z.null(), output: snapshotSchema },
  review_thread_get: {
    input: z.null(),
    output: z.object({ id: z.string(), title: z.string() }).nullable(),
  },
  review_thread_send: {
    input: prRefSchema.extend({ title: z.string().max(500) }),
    output: z.object({ threadId: z.string(), queued: z.boolean() }),
  },
  team_age_set: {
    input: z.object({ days: z.number().int().min(1).max(3650).nullable() }),
    output: snapshotSchema,
  },
  teams_set: {
    input: z.object({ teams: z.array(teamIdSchema).max(20) }),
    output: snapshotSchema,
  },
});

export const QUEUE_CHANGED = "queue-changed";

const DAY_MS = 24 * 60 * 60 * 1000;
const REREVIEW_WINDOW_DAYS = 14;
const STALE_ON_OPEN_MS = 60_000;

// mergeStateStatus is costly for GitHub to compute: 50 PRs per page answered
// 502, 25 per page takes about 7 seconds.
const MY_PRS_PAGE = 25;
const MY_PRS_MAX_PAGES = 4;
const MY_PRS_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: ${MY_PRS_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url isDraft createdAt updatedAt additions deletions changedFiles
        reviewDecision mergeStateStatus bodyText
        repository { nameWithOwner }
        commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
        latestOpinionatedReviews(first: 30) { nodes { state author { login } } }
        latestReviews(first: 30) { nodes { state author { login } } }
        reviewRequests(first: 30) {
          nodes { requestedReviewer {
            __typename
            ... on User { login }
            ... on Team { slug }
          } }
        }
      }
    }
  }
}`;

// 50 PRs with timeline fields took GitHub about 7 seconds and sometimes hit
// its 10 second limit (HTTP 502/504), so search in smaller pages.
const SEARCH_PAGE = 25;
const SEARCH_MAX_PAGES = 2;
const PR_STATUS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewRequests(first: 30) {
        nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } ... on Bot { login } ... on Mannequin { login } } }
      }
      commits(last: 1) {
        nodes {
          commit {
            committedDate
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl title checkSuite { workflowRun { workflow { name } } } }
                  ... on StatusContext { context state targetUrl description }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

type RawStatusPr = {
  reviewRequests: {
    nodes: { requestedReviewer: { __typename: string; login?: string; name?: string } | null }[];
  };
  commits: {
    nodes: {
      commit: {
        committedDate: string;
        statusCheckRollup: {
          contexts: {
            nodes: {
              __typename: string;
              name?: string;
              status?: string;
              conclusion?: string | null;
              detailsUrl?: string | null;
              title?: string | null;
              checkSuite?: { workflowRun: { workflow: { name: string } } | null } | null;
              context?: string;
              state?: string;
              targetUrl?: string | null;
              description?: string | null;
            }[];
          };
        } | null;
      };
    }[];
  };
};

type CheckItem = PrDetail["checks"][number];

const CHECK_ORDER: Record<CheckItem["state"], number> = {
  failure: 0,
  pending: 1,
  success: 2,
  neutral: 3,
  skipped: 4,
};

function checkItems(raw: RawStatusPr | null): CheckItem[] {
  const nodes = raw?.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const byName = new Map<string, CheckItem>();
  for (const node of nodes) {
    let item: CheckItem;
    if (node.__typename === "CheckRun") {
      const workflow = node.checkSuite?.workflowRun?.workflow.name;
      const conclusion = node.conclusion ?? "";
      const state: CheckItem["state"] =
        node.status !== "COMPLETED"
          ? "pending"
          : conclusion === "SUCCESS"
            ? "success"
            : conclusion === "SKIPPED"
              ? "skipped"
              : ["NEUTRAL", "CANCELLED", "STALE"].includes(conclusion)
                ? "neutral"
                : "failure";
      item = {
        name: workflow ? `${workflow} / ${node.name}` : (node.name ?? "check"),
        state,
        url: node.detailsUrl ?? null,
        description: node.title ?? null,
      };
    } else {
      const state: CheckItem["state"] =
        node.state === "SUCCESS"
          ? "success"
          : node.state === "PENDING" || node.state === "EXPECTED"
            ? "pending"
            : "failure";
      item = {
        name: node.context ?? "status",
        state,
        url: node.targetUrl ?? null,
        description: node.description ?? null,
      };
    }
    // A workflow that ran for several events lists the same job twice; keep the most telling one.
    const seen = byName.get(item.name);
    if (!seen || CHECK_ORDER[item.state] < CHECK_ORDER[seen.state]) byName.set(item.name, item);
  }
  return [...byName.values()].sort(
    (a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state] || a.name.localeCompare(b.name),
  );
}

const SEARCH_QUERY = `
query($q: String!, $me: String!, $after: String) {
  search(query: $q, type: ISSUE, first: ${SEARCH_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url isDraft createdAt updatedAt additions deletions changedFiles
        reviewDecision mergeable bodyText
        repository { nameWithOwner }
        author { login avatarUrl }
        commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state } } } }
        latestOpinionatedReviews(first: 30) { nodes { state author { login } } }
        latestReviews(first: 30) { nodes { state author { login } } }
        myReviews: reviews(author: $me, last: 1) { nodes { state submittedAt commit { oid } } }
        reviewRequests(first: 30) {
          nodes { requestedReviewer {
            __typename
            ... on User { login }
            ... on Team { slug organization { login } }
          } }
        }
        timelineItems(itemTypes: REVIEW_REQUESTED_EVENT, last: 15) {
          nodes { ... on ReviewRequestedEvent {
            createdAt
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Team { slug organization { login } }
            }
          } }
        }
      }
    }
  }
}`;

type Reviewer =
  | { __typename: "User"; login: string }
  | { __typename: "Team"; slug: string; organization: { login: string } }
  | { __typename: string };

type RawPr = {
  id: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: string | null;
  mergeable: string;
  bodyText: string;
  repository: { nameWithOwner: string };
  author: { login: string; avatarUrl: string } | null;
  commits: {
    nodes: {
      commit: { oid: string; committedDate: string; statusCheckRollup: { state: string } | null };
    }[];
  };
  latestOpinionatedReviews: { nodes: { state: string; author: { login: string } | null }[] };
  latestReviews: { nodes: { state: string; author: { login: string } | null }[] };
  myReviews: {
    nodes: { state: string; submittedAt: string | null; commit: { oid: string } | null }[];
  };
  reviewRequests: { nodes: { requestedReviewer: Reviewer | null }[] };
  timelineItems: { nodes: { createdAt?: string; requestedReviewer?: Reviewer | null }[] };
};

function reviewerKey(reviewer: Reviewer | null | undefined): string | null {
  if (!reviewer) return null;
  if ("login" in reviewer) return `user:${reviewer.login.toLowerCase()}`;
  if ("slug" in reviewer)
    return `team:${reviewer.organization.login.toLowerCase()}/${reviewer.slug.toLowerCase()}`;
  return null;
}

function checksState(raw: RawPr): PullRequest["checks"] {
  const state = raw.commits.nodes[0]?.commit.statusCheckRollup?.state;
  if (state === undefined || state === null) return "none";
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  return "pending";
}

// The bb server can start without a login shell PATH, so look in the usual
// install locations before falling back to plain "gh".
function resolveGh(): string {
  for (const candidate of ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "gh";
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    includeTeamRequests: {
      type: "boolean",
      label: "Show team requests from teammates",
      description:
        "Also list PRs where review was requested from one of your selected teams, not from you by name.",
      default: true,
    },
    includeDrafts: {
      type: "boolean",
      label: "Include draft PRs",
      default: false,
    },
    refreshMinutes: {
      type: "number",
      label: "Refresh interval (minutes)",
      default: 5,
    },
    extraTeammates: {
      type: "string",
      label: "Extra teammates",
      description:
        "GitHub logins that count as your team besides your team's members, comma separated. Bots work too, for example agent-pippi.",
      default: "",
    },
    stampReviewer: {
      type: "string",
      label: "Stamp reviewer",
      description:
        "GitHub login whose review shows as a stamp on every PR card, for example a review bot. Leave empty for no stamp.",
      default: "",
    },
    stampIcon: {
      type: "string",
      label: "Stamp icon",
      description: "Emoji drawn in the stamp.",
      default: "🤖",
    },
    reviewThreadId: {
      type: "string",
      label: "Review thread",
      description:
        "bb thread id (thr_...) that runs a review when you press Send to review thread. Leave empty to hide the button.",
      default: "",
    },
  });
  const config = await settings.get();
  // GitHub lists a bot author as "agent-pippi" while its account is
  // "agent-pippi[bot]" and search calls it "app/agent-pippi".
  function normalizeLogin(login: string): string {
    const clean = login.trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
    return /^[a-z0-9-]+$/.test(clean) ? clean : "";
  }
  const extraTeammates = String(config.extraTeammates ?? "")
    .split(/[\s,]+/)
    .map(normalizeLogin)
    .filter(Boolean);
  const stampReviewer = normalizeLogin(String(config.stampReviewer ?? ""));
  const stamp = stampReviewer
    ? { login: stampReviewer, icon: String(config.stampIcon ?? "").trim() || "🤖" }
    : null;

  // An approval or change request outranks a later plain comment, which
  // latestReviews would otherwise report as the reviewer's state.
  function stampState(raw: {
    latestOpinionatedReviews: { nodes: { state: string; author: { login: string } | null }[] };
    latestReviews: { nodes: { state: string; author: { login: string } | null }[] };
  }): string | null {
    if (!stampReviewer) return null;
    const byReviewer = (nodes: { state: string; author: { login: string } | null }[]) =>
      nodes.find((review) => review.author?.login.toLowerCase() === stampReviewer)?.state;
    return (
      byReviewer(raw.latestOpinionatedReviews.nodes) ?? byReviewer(raw.latestReviews.nodes) ?? null
    );
  }

  let teams: string[] = (await bb.storage.kv.get<string[]>("teams")) ?? [];
  const storedAge = await bb.storage.kv.get<number | null>("teamMaxAgeDays");
  let teamMaxAgeDays: number | null = storedAge === undefined ? 30 : storedAge;
  const refreshMs = Math.max(1, Number(config.refreshMinutes) || 5) * 60_000;
  const ghPath = resolveGh();

  const RETRY_DELAYS_MS = [2_000, 5_000];

  async function gh(args: string[]): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await ghOnce(args);
      } catch (error) {
        const timedOut = /HTTP 50[234]/.test(String(error));
        if (!timedOut || attempt >= RETRY_DELAYS_MS.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  function ghOnce(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        ghPath,
        args,
        { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
        (error, stdout, stderr) => {
          if (error) {
            const detail = stderr.trim() || error.message;
            reject(new Error(`gh ${args[0]} failed: ${detail}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
  }

  async function searchPrs(query: string, me: string): Promise<RawPr[]> {
    const results: RawPr[] = [];
    let after: string | null = null;
    for (let page = 0; page < SEARCH_MAX_PAGES; page++) {
      const args = ["api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", `q=${query}`, "-f", `me=${me}`];
      if (after) args.push("-f", `after=${after}`);
      const parsed = JSON.parse(await gh(args)) as {
        data: {
          search: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Partial<RawPr>[];
          };
        };
      };
      const { pageInfo, nodes } = parsed.data.search;
      results.push(...nodes.filter((node): node is RawPr => typeof node.id === "string"));
      if (!pageInfo.hasNextPage || !pageInfo.endCursor) break;
      after = pageInfo.endCursor;
    }
    return results;
  }

  async function prDetail(repo: string, number: number): Promise<PrDetail> {
    const base = `repos/${repo}/pulls/${number}`;
    const [owner, name] = repo.split("/");
    const [prOut, filesOut, reviewsOut, loginOut, statusOut] = await Promise.all([
      gh([
        "api",
        base,
        "--jq",
        "{title, body, url: .html_url, author: .user.login, state, headSha: .head.sha, baseRef: .base.ref, headRef: .head.ref, createdAt: .created_at}",
      ]),
      gh([
        "api",
        "--paginate",
        `${base}/files?per_page=100`,
        "--jq",
        ".[] | {path: .filename, previousPath: .previous_filename, status, additions, deletions, patch}",
      ]),
      gh([
        "api",
        "--paginate",
        `${base}/reviews?per_page=100`,
        "--jq",
        ".[] | {user: .user.login, state, submittedAt: .submitted_at}",
      ]),
      snapshot.login ? Promise.resolve(snapshot.login) : gh(["api", "user", "--jq", ".login"]),
      // Reviewers and checks are extras: the page still loads if this query fails.
      gh([
        "api",
        "graphql",
        "-f",
        `query=${PR_STATUS_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ]).catch((error) => {
        bb.log.warn(`PR status query failed: ${String(error)}`);
        return "";
      }),
    ]);
    const pr = JSON.parse(prOut) as Omit<
      PrDetail,
      | "repo"
      | "number"
      | "files"
      | "myReview"
      | "viewerIsAuthor"
      | "lastCommitAt"
      | "reviewers"
      | "pendingReviewers"
      | "checks"
    > & {
      body: string | null;
    };
    const statusPr = statusOut
      ? ((JSON.parse(statusOut) as { data?: { repository?: { pullRequest?: RawStatusPr } } }).data
          ?.repository?.pullRequest ?? null)
      : null;
    const lastCommitAt = statusPr?.commits.nodes[0]?.commit.committedDate ?? null;
    const jsonLines = <T>(out: string): T[] =>
      out
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as T);
    const files = jsonLines<Partial<PrFile>>(filesOut).map((file) => ({
      path: file.path ?? "",
      previousPath: file.previousPath ?? null,
      status: file.status ?? "modified",
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
      patch: file.patch ?? null,
    }));
    const me = loginOut.trim().toLowerCase();
    const allReviews = jsonLines<{ user: string | null; state: string; submittedAt: string | null }>(
      reviewsOut,
    );
    const mine = allReviews.filter(
      (review) => review.user?.toLowerCase() === me && review.state !== "COMMENTED",
    );
    // REST returns reviews oldest first and names a bot "agent-pippi[bot]".
    const stampReviews = stamp
      ? allReviews.filter((review) => normalizeLogin(review.user ?? "") === stamp.login)
      : [];
    const stampReview =
      stampReviews.filter((review) => review.state !== "COMMENTED").at(-1)?.state ??
      stampReviews.at(-1)?.state ??
      null;
    // One row per reviewer: their latest approve or request changes, else their latest comment.
    const author = normalizeLogin(pr.author);
    const latestByReviewer = new Map<string, PrDetail["reviewers"][number]>();
    for (const review of allReviews) {
      const login = normalizeLogin(review.user ?? "");
      if (!login || login === author || review.state === "PENDING") continue;
      const seen = latestByReviewer.get(login);
      if (seen && seen.state !== "COMMENTED" && review.state === "COMMENTED") continue;
      latestByReviewer.set(login, { login, state: review.state, submittedAt: review.submittedAt });
    }
    const reviewers = [...latestByReviewer.values()].sort((a, b) =>
      (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""),
    );
    const pendingReviewers = (statusPr?.reviewRequests.nodes ?? []).flatMap(({ requestedReviewer }) => {
      if (!requestedReviewer) return [];
      const isTeam = requestedReviewer.__typename === "Team";
      const label = isTeam ? requestedReviewer.name : requestedReviewer.login;
      return label ? [{ name: isTeam ? label : normalizeLogin(label), isTeam }] : [];
    });
    return {
      ...pr,
      body: pr.body ?? "",
      repo,
      number,
      myReview: mine.at(-1)?.state ?? null,
      viewerIsAuthor: pr.author.toLowerCase() === me,
      lastCommitAt,
      stamp,
      stampReview,
      reviewers,
      pendingReviewers,
      checks: checkItems(statusPr),
      files,
    };
  }

  async function submitReview(input: {
    repo: string;
    number: number;
    event: ReviewEvent;
    body: string;
    headSha: string;
  }): Promise<{ state: string; url: string }> {
    const body = input.body.trim();
    if (input.event !== "APPROVE" && body === "")
      throw new Error("Write a comment first: GitHub needs one for this review type.");
    const args = [
      "api",
      "-X",
      "POST",
      `repos/${input.repo}/pulls/${input.number}/reviews`,
      "-f",
      `event=${input.event}`,
      "-f",
      `commit_id=${input.headSha}`,
    ];
    if (body !== "") args.push("-f", `body=${body}`);
    const out = await gh([...args, "--jq", "{state, url: .html_url}"]);
    bb.log.info(`review ${input.event} on ${input.repo}#${input.number}`);
    if (input.event === "APPROVE")
      publish({
        ...snapshot,
        pullRequests: snapshot.pullRequests.filter(
          (pr) => !(pr.repo === input.repo && pr.number === input.number),
        ),
      });
    void refresh();
    return JSON.parse(out) as { state: string; url: string };
  }

  type RawMyPr = {
    id: string;
    number: number;
    title: string;
    url: string;
    isDraft: boolean;
    createdAt: string;
    updatedAt: string;
    additions: number;
    deletions: number;
    changedFiles: number;
    reviewDecision: string | null;
    mergeStateStatus: string;
    bodyText: string;
    repository: { nameWithOwner: string };
    commits: {
      nodes: { commit: { committedDate: string; statusCheckRollup: { state: string } | null } }[];
    };
    latestOpinionatedReviews: { nodes: { state: string; author: { login: string } | null }[] };
    latestReviews: { nodes: { state: string; author: { login: string } | null }[] };
    reviewRequests: {
      nodes: { requestedReviewer: { login?: string; slug?: string } | null }[];
    };
  };

  async function fetchMyPrs(): Promise<MyPullRequest[]> {
    const q = "is:pr is:open archived:false author:@me sort:updated-desc";
    const raws: RawMyPr[] = [];
    let after: string | null = null;
    for (let page = 0; page < MY_PRS_MAX_PAGES; page++) {
      const args = ["api", "graphql", "-f", `query=${MY_PRS_QUERY}`, "-f", `q=${q}`];
      if (after) args.push("-f", `after=${after}`);
      const parsed = JSON.parse(await gh(args)) as {
        data: {
          search: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Partial<RawMyPr>[];
          };
        };
      };
      const { pageInfo, nodes } = parsed.data.search;
      raws.push(...nodes.filter((node): node is RawMyPr => typeof node.id === "string"));
      if (!pageInfo.hasNextPage || !pageInfo.endCursor) break;
      after = pageInfo.endCursor;
    }
    return raws.map((raw) => {
      const reviews = raw.latestOpinionatedReviews.nodes;
      const by = (state: string) =>
        reviews
          .filter((review) => review.state === state && review.author)
          .map((review) => review.author!.login);
      const decision = raw.reviewDecision ?? "NONE";
      const checkState = raw.commits.nodes[0]?.commit.statusCheckRollup?.state;
      return {
        id: raw.id,
        number: raw.number,
        title: raw.title,
        url: raw.url,
        repo: raw.repository.nameWithOwner,
        isDraft: raw.isDraft,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        additions: raw.additions,
        deletions: raw.deletions,
        changedFiles: raw.changedFiles,
        excerpt: raw.bodyText.replace(/\s+/g, " ").trim().slice(0, 240),
        checks:
          checkState === undefined || checkState === null
            ? "none"
            : checkState === "SUCCESS"
              ? "success"
              : checkState === "FAILURE" || checkState === "ERROR"
                ? "failure"
                : "pending",
        reviewDecision: (["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(decision)
          ? decision
          : "NONE") as MyPullRequest["reviewDecision"],
        mergeState: raw.mergeStateStatus,
        lastCommitAt: raw.commits.nodes[0]?.commit.committedDate ?? null,
        approvals: by("APPROVED").length,
        stampReview: stampState(raw),
        approvedBy: by("APPROVED"),
        changesRequestedBy: by("CHANGES_REQUESTED"),
        pendingReviewers: raw.reviewRequests.nodes
          .map((node) => node.requestedReviewer?.login ?? node.requestedReviewer?.slug ?? null)
          .filter((name): name is string => name !== null),
      } satisfies MyPullRequest;
    });
  }

  async function teamMembers(team: string): Promise<string[]> {
    const [org, slug] = team.split("/");
    const out = await gh([
      "api",
      "--paginate",
      `orgs/${org}/teams/${slug}/members`,
      "--jq",
      ".[].login",
    ]);
    return out
      .split("\n")
      .map((login) => login.trim().toLowerCase())
      .filter(Boolean);
  }

  async function myTeams(): Promise<Team[]> {
    const out = await gh([
      "api",
      "--paginate",
      "user/teams",
      "--jq",
      ".[] | {org: .organization.login, slug, name, members: .members_count}",
    ]);
    return out
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const raw = JSON.parse(line) as { org: string; slug: string; name: string; members: number };
        return {
          id: `${raw.org}/${raw.slug}`.toLowerCase(),
          org: raw.org,
          name: raw.name,
          members: raw.members,
        };
      })
      .sort((a, b) => a.members - b.members || a.id.localeCompare(b.id));
  }

  // A snapshot cached by an older version can miss fields the RPC schema now
  // requires, so its PR list is dropped until the next fetch.
  async function loadCachedSnapshot(): Promise<Partial<Snapshot>> {
    const cached = await bb.storage.kv.get<Snapshot>("snapshot");
    if (!cached) return {};
    const validPrs = z.array(prSchema).safeParse(cached.pullRequests).success;
    const validMine = z.array(myPrSchema).safeParse(cached.myPullRequests).success;
    return {
      ...cached,
      pullRequests: validPrs ? cached.pullRequests : [],
      myPullRequests: validMine ? cached.myPullRequests : [],
    };
  }

  let snapshot: Snapshot = {
    login: null,
    availableTeams: [],
    hiddenTeamRequests: 0,
    teammateCount: 0,
    fetchedAt: null,
    error: null,
    pullRequests: [],
    myPullRequests: [],
    ...(await loadCachedSnapshot()),
    teams,
    teamMaxAgeDays,
    stamp,
    refreshing: false,
  };

  function publish(next: Snapshot) {
    snapshot = next;
    bb.realtime.publish(QUEUE_CHANGED, { count: next.pullRequests.length });
  }

  async function fetchQueue(): Promise<Snapshot> {
    const login = (await gh(["api", "user", "--jq", ".login"])).trim();
    const me = login.toLowerCase();
    const myKey = `user:${me}`;
    const draft = config.includeDrafts ? "" : " draft:false";
    const base = `is:pr is:open archived:false -author:@me${draft}`;

    const availableTeams = await myTeams().catch((error: unknown) => {
      bb.log.warn(`team list lookup failed: ${String(error)}`);
      return snapshot.availableTeams;
    });
    const memberLists = await Promise.all(
      teams.map((team) =>
        teamMembers(team).catch((error: unknown) => {
          bb.log.warn(`team members lookup failed for ${team}: ${String(error)}`);
          return [] as string[];
        }),
      ),
    );
    const teammates = new Set(memberLists.flat());
    for (const login of extraTeammates) teammates.add(login);
    teammates.delete(me);

    // A PR is updated when review is requested, so this only skips requests
    // the age filter would hide anyway.
    const updatedSince =
      teamMaxAgeDays === null
        ? ""
        : ` updated:>=${new Date(Date.now() - teamMaxAgeDays * DAY_MS).toISOString().slice(0, 10)}`;
    // Search per selected team: review-requested:@me also matches every team
    // you belong to, including org-wide teams, and makes GitHub answer 502.
    const myPrsPromise = fetchMyPrs().catch((error: unknown) => {
      bb.log.warn(`my PRs lookup failed, keeping the last list: ${String(error)}`);
      return snapshot.myPullRequests;
    });
    const [direct, teamResults, reviewedByMe] = await Promise.all([
      searchPrs(`${base} user-review-requested:@me`, login),
      config.includeTeamRequests
        ? Promise.all(
            teams.map((team) =>
              searchPrs(`${base} team-review-requested:${team}${updatedSince} sort:updated-desc`, login),
            ),
          )
        : Promise.resolve([]),
      searchPrs(`${base} reviewed-by:@me sort:updated-desc`, login),
    ]);

    const directIds = new Set(direct.map((pr) => pr.id));
    const teamKeys = new Set(teams.map((team) => `team:${team}`));
    const anyRequest = [...new Map(teamResults.flat().map((pr) => [pr.id, pr])).values()];

    function toPr(raw: RawPr, requestedVia: PullRequest["requestedVia"]): PullRequest {
      const author = raw.author?.login ?? "ghost";
      const head = raw.commits.nodes[0]?.commit;
      const myReview = raw.myReviews.nodes.at(-1);
      const newCommitsSinceMyReview =
        myReview?.commit != null && head !== undefined && myReview.commit.oid !== head.oid;
      const requested = raw.reviewRequests.nodes
        .map((node) => reviewerKey(node.requestedReviewer))
        .filter((key): key is string => key !== null);
      const requestedTeams = [
        ...new Set(
          requested
            .filter((key) => key.startsWith("team:"))
            .map((key) => key.slice("team:".length)),
        ),
      ];
      const relevant =
        requestedVia === "you"
          ? new Set([myKey])
          : teamKeys;
      const events = raw.timelineItems.nodes.filter(
        (event) =>
          event.createdAt !== undefined &&
          relevant.has(reviewerKey(event.requestedReviewer) ?? ""),
      );
      const decision = raw.reviewDecision ?? "NONE";
      return {
        id: raw.id,
        number: raw.number,
        title: raw.title,
        url: raw.url,
        repo: raw.repository.nameWithOwner,
        author,
        authorAvatarUrl: raw.author?.avatarUrl ?? null,
        isDraft: raw.isDraft,
        createdAt: raw.createdAt,
        requestedAt:
          requestedVia === "rereview"
            ? (head?.committedDate ?? null)
            : (events.at(-1)?.createdAt ?? null),
        updatedAt: raw.updatedAt,
        changedFiles: raw.changedFiles,
        excerpt: raw.bodyText.replace(/\s+/g, " ").trim().slice(0, 240),
        conflicts: raw.mergeable === "CONFLICTING",
        approvals: raw.latestOpinionatedReviews.nodes.filter((review) => review.state === "APPROVED")
          .length,
        myLastReview: myReview?.state ?? null,
        newCommitsSinceMyReview,
        lastCommitAt: head?.committedDate ?? null,
        additions: raw.additions,
        deletions: raw.deletions,
        checks: checksState(raw),
        reviewDecision: (["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(decision)
          ? decision
          : "NONE") as PullRequest["reviewDecision"],
        requestedVia,
        requestedTeams,
        fromTeammate: teammates.has(author.toLowerCase()),
        stampReview: stampState(raw),
      };
    }

    // GitHub's search index lags a review by a minute or more, so a PR I just
    // approved still matches review-requested searches. The PR's own reviews
    // are live, so drop it when my approval or change request is newer than
    // the latest request.
    function handledByMe(raw: RawPr, pr: PullRequest): boolean {
      const review = raw.myReviews.nodes.at(-1);
      if (!review?.submittedAt) return false;
      if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED") return false;
      return pr.requestedAt === null || review.submittedAt >= pr.requestedAt;
    }
    const directPrs = direct
      .map((raw) => ({ raw, pr: toPr(raw, "you") }))
      .filter(({ raw, pr }) => !handledByMe(raw, pr))
      .map(({ pr }) => pr);
    const teamOnly = anyRequest
      .filter((raw) => !directIds.has(raw.id))
      .map((raw) => ({ raw, pr: toPr(raw, "team") }))
      .filter(({ raw, pr }) => !handledByMe(raw, pr))
      .map(({ pr }) => pr)
      .filter((pr) => pr.requestedTeams.some((team) => teamKeys.has(`team:${team}`)));
    const cutoff =
      teamMaxAgeDays === null ? null : Date.now() - teamMaxAgeDays * 24 * 60 * 60 * 1000;
    const recentTeamOnly =
      cutoff === null
        ? teamOnly
        : teamOnly.filter((pr) => new Date(pr.requestedAt ?? pr.createdAt).getTime() >= cutoff);
    const listedIds = new Set([...directPrs, ...teamOnly].map((pr) => pr.id));
    const rereviews = reviewedByMe
      .filter((raw) => !listedIds.has(raw.id))
      .map((raw) => toPr(raw, "rereview"))
      .filter(
        (pr) =>
          pr.newCommitsSinceMyReview &&
          // An approval that GitHub did not dismiss still counts, so a push
          // after it does not need me. A dismissed one reads DISMISSED here.
          pr.myLastReview !== "APPROVED" &&
          new Date(pr.requestedAt ?? 0).getTime() >= Date.now() - REREVIEW_WINDOW_DAYS * DAY_MS,
      );

    return {
      login,
      teams,
      availableTeams,
      teamMaxAgeDays,
      hiddenTeamRequests: teamOnly.length - recentTeamOnly.length,
      teammateCount: teammates.size,
      fetchedAt: new Date().toISOString(),
      error: null,
      refreshing: false,
      pullRequests: [...directPrs, ...rereviews, ...recentTeamOnly],
      myPullRequests: await myPrsPromise,
      stamp,
    };
  }

  let inFlight: Promise<Snapshot> | null = null;
  let lastRefreshAttempt = 0;

  function refresh(): Promise<Snapshot> {
    if (inFlight) return inFlight;
    lastRefreshAttempt = Date.now();
    publish({ ...snapshot, refreshing: true });
    inFlight = fetchQueue()
      .catch((error: unknown): Snapshot => {
        bb.log.error(`refresh failed: ${String(error)}`);
        return {
          ...snapshot,
          refreshing: false,
          error: /HTTP 50[234]/.test(String(error))
            ? `GitHub timed out (${String(error).match(/HTTP 50[234]/)?.[0]}). Showing the last good list; it tries again within a minute.`
            : error instanceof Error
              ? error.message
              : String(error),
        };
      })
      .then(async (next) => {
        await bb.storage.kv.set("snapshot", next);
        publish(next);
        return next;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  async function setTeams(next: string[]): Promise<Snapshot> {
    teams = [...new Set(next)];
    await bb.storage.kv.set("teams", teams);
    publish({ ...snapshot, teams });
    if (inFlight) await inFlight;
    return refresh();
  }

  async function setTeamAge(days: number | null): Promise<Snapshot> {
    teamMaxAgeDays = days;
    await bb.storage.kv.set("teamMaxAgeDays", days);
    publish({ ...snapshot, teamMaxAgeDays: days });
    if (inFlight) await inFlight;
    return refresh();
  }

  const reviewThreadId = String(config.reviewThreadId ?? "").trim();

  async function reviewThread(): Promise<{ id: string; title: string } | null> {
    if (!/^thr_[a-z0-9]+$/i.test(reviewThreadId)) return null;
    try {
      const thread = (await bb.sdk.threads.get({ threadId: reviewThreadId })) as {
        id: string;
        title?: string | null;
        archivedAt?: string | null;
        deletedAt?: string | null;
      };
      if (thread.archivedAt || thread.deletedAt) return null;
      return { id: thread.id, title: thread.title ?? "Review thread" };
    } catch {
      return null;
    }
  }

  async function sendToReviewThread(input: {
    repo: string;
    number: number;
    title: string;
  }): Promise<{ threadId: string; queued: boolean }> {
    const thread = await reviewThread();
    if (!thread) throw new Error("The review thread is not set, or it was archived or deleted.");
    const url = `https://github.com/${input.repo}/pull/${input.number}`;
    const ref = `${input.repo}#${input.number}`;
    const text = [
      `Run a 4 way review of ${url} (${input.title}).`,
      "Read the existing reviews on the PR first, then review it from four angles in parallel: readability, quality, security and functionality. Merge them into one verified report here.",
      "Do not post anything to GitHub.",
      `When the report is done, ping me with: bb push-notifications send --title "Review ready: ${ref}" --body "<one-line verdict>" --thread ${thread.id}`,
    ].join("\n\n");
    const result = (await bb.sdk.threads.send({
      threadId: thread.id,
      mode: "queue-if-active",
      input: [{ type: "text", text }],
    } as Parameters<typeof bb.sdk.threads.send>[0])) as { delivery?: string };
    bb.log.info(`sent ${ref} to review thread ${thread.id} (${result.delivery ?? "?"})`);
    return { threadId: thread.id, queued: result.delivery !== "sent" };
  }

  bb.rpc.register(rpcContract, {
    queue_get: async () => {
      if (Date.now() - lastRefreshAttempt > STALE_ON_OPEN_MS) void refresh();
      return snapshot;
    },
    queue_refresh: () => refresh(),
    teams_set: ({ teams: next }) => setTeams(next),
    team_age_set: ({ days }) => setTeamAge(days),
    review_thread_get: () => reviewThread(),
    review_thread_send: (input) => sendToReviewThread(input),
    pr_detail: ({ repo, number }) => prDetail(repo, number),
    pr_review: (input) => submitReview(input),
  });

  // GitHub asks clients to poll notifications at most once a minute
  // (X-Poll-Interval: 60). A new PR notification triggers a full refresh;
  // otherwise the full refresh runs every refreshMinutes as a backstop.
  const WATCH_MS = 60_000;
  let lastNotificationCheck = new Date().toISOString();
  let notificationsBroken = false;

  async function prActivitySince(since: string): Promise<boolean> {
    const out = await gh([
      "api",
      `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`,
      "--jq",
      '[.[] | select(.subject.type == "PullRequest")] | length',
    ]);
    return Number(out.trim()) > 0;
  }

  async function tick() {
    if (Date.now() - lastRefreshAttempt >= refreshMs) {
      lastNotificationCheck = new Date().toISOString();
      await refresh();
      return;
    }
    if (notificationsBroken) return;
    const checkStartedAt = new Date().toISOString();
    try {
      const changed = await prActivitySince(lastNotificationCheck);
      lastNotificationCheck = checkStartedAt;
      if (changed) await refresh();
    } catch (error) {
      notificationsBroken = true;
      bb.log.warn(`notifications check failed, using the full refresh only: ${String(error)}`);
    }
  }

  bb.background.service("poll", {
    async start(signal) {
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      while (!signal.aborted) {
        // A GitHub fetch can outlast bb's stop window, so never block the stop on it.
        await Promise.race([tick(), aborted]);
        if (signal.aborted) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, WATCH_MS);
          }),
          aborted,
        ]);
        clearTimeout(timer);
      }
    },
  });

  const usage = [
    "Usage:",
    "  bb review-queue [list] [--json]   Show open PRs waiting for your review",
    "  bb review-queue refresh [--json]  Fetch from GitHub now, then show the queue",
    "  bb review-queue mine [--json]     Show your own open PRs, grouped by state",
    "  bb review-queue teams [--json]    List your GitHub teams; [x] marks your team",
    "  bb review-queue teams set <org/slug>[,<org/slug>...]  Choose your team (use \"\" to clear)",
    "  bb review-queue team-age <days|all>  Hide team review requests older than <days>",
  ].join("\n");

  function formatPr(pr: PullRequest): string {
    const via =
      pr.requestedVia === "team"
        ? ` (via ${pr.requestedTeams.join(", ")})`
        : pr.requestedVia === "rereview"
          ? " [new commits since your review]"
          : pr.myLastReview
            ? " [re-review]"
            : "";
    return `${pr.repo}#${pr.number}  ${pr.title}  by @${pr.author}${via}  ${pr.url}`;
  }

  function formatSnapshot(snap: Snapshot): string {
    const groups: [string, PullRequest[]][] = [
      [
        "From your team",
        snap.pullRequests.filter((pr) => pr.requestedVia !== "team" && pr.fromTeammate),
      ],
      [
        "From others",
        snap.pullRequests.filter((pr) => pr.requestedVia !== "team" && !pr.fromTeammate),
      ],
      [
        "Team review requests",
        snap.pullRequests.filter((pr) => pr.requestedVia === "team"),
      ],
    ];
    const lines = [`Fetched ${snap.fetchedAt ?? "never"} for @${snap.login ?? "?"}`];
    if (snap.error) lines.push(`Error: ${snap.error}`);
    for (const [title, prs] of groups) {
      lines.push("", `${title} (${prs.length})`);
      const newestFirst = [...prs].sort((a, b) =>
        (b.requestedAt ?? b.createdAt).localeCompare(a.requestedAt ?? a.createdAt),
      );
      for (const pr of newestFirst.slice(0, 50)) lines.push(`  ${formatPr(pr)}`);
    }
    if (snap.hiddenTeamRequests > 0)
      lines.push(
        `  (${snap.hiddenTeamRequests} older than ${snap.teamMaxAgeDays} days hidden; bb review-queue team-age all shows them)`,
      );
    return lines.join("\n");
  }

  bb.cli.register({
    name: "review-queue",
    summary: "List open GitHub PRs waiting for your review",
    commands: [
      {
        name: "list",
        summary: "Show the cached review queue",
        usage: "bb review-queue list [--json]",
      },
      {
        name: "mine",
        summary: "Show your own open PRs, grouped by state",
        usage: "bb review-queue mine [--json]",
      },
      {
        name: "team-age",
        summary: "Hide team review requests waiting longer than <days>, or show all",
        usage: "bb review-queue team-age <days|all> [--json]",
      },
      {
        name: "teams",
        summary: "List your GitHub teams, or choose which count as your team",
        usage: "bb review-queue teams [set <org/slug>[,<org/slug>...]] [--json]",
      },
      {
        name: "refresh",
        summary: "Fetch from GitHub now, then show the queue",
        usage: "bb review-queue refresh [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command, ...args] = argv.filter((arg) => arg !== "--json");
      if (command === "help" || command === "--help") return { exitCode: 0, stdout: usage };
      if (command === "mine") {
        const mine = snapshot.myPullRequests;
        if (json) return { exitCode: 0, stdout: JSON.stringify(mine) };
        const lines = [`Fetched ${snapshot.fetchedAt ?? "never"} for @${snapshot.login ?? "?"}`];
        for (const state of MY_PR_STATES) {
          const prs = mine.filter((pr) => myPrState(pr) === state.id);
          lines.push("", `${state.title} (${prs.length})`);
          for (const pr of prs.slice(0, 50)) {
            const notes = [
              pr.mergeState === "DIRTY" ? "conflicts" : null,
              pr.mergeState === "BEHIND" ? "behind base" : null,
              pr.checks === "failure" ? "CI failing" : null,
              pr.changesRequestedBy.length > 0
                ? `changes requested by ${pr.changesRequestedBy.join(", ")}`
                : null,
              pr.approvals > 0 ? `${pr.approvals} approved` : null,
              pr.pendingReviewers.length > 0 ? `waiting on ${pr.pendingReviewers.join(", ")}` : null,
            ].filter(Boolean);
            lines.push(`  ${pr.repo}#${pr.number}  ${pr.title}${notes.length ? `  [${notes.join("; ")}]` : ""}`);
          }
        }
        return { exitCode: 0, stdout: lines.join("\n") };
      }
      if (command === "team-age") {
        const value = args[0];
        const days = value === "all" ? null : Number(value);
        if (args.length !== 1 || (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)))
          return { exitCode: 1, stderr: usage };
        const snap = await setTeamAge(days);
        return {
          exitCode: 0,
          stdout: json ? JSON.stringify(snap) : formatSnapshot(snap),
        };
      }
      if (command === "teams") {
        let snap = snapshot;
        if (args[0] === "set") {
          const parsed = z
            .array(teamIdSchema)
            .safeParse(args.slice(1).join(",").split(/[\s,]+/).filter(Boolean));
          if (!parsed.success) return { exitCode: 1, stderr: usage };
          snap = await setTeams(parsed.data);
        } else if (args.length > 0) {
          return { exitCode: 1, stderr: usage };
        } else if (snap.availableTeams.length === 0) {
          snap = await refresh();
        }
        const selected = new Set(snap.teams);
        const text = snap.availableTeams
          .map((team) => `[${selected.has(team.id) ? "x" : " "}] ${team.id}  ${team.name} (${team.members})`)
          .join("\n");
        return {
          exitCode: 0,
          stdout: json
            ? JSON.stringify({ teams: snap.teams, availableTeams: snap.availableTeams })
            : text || "No GitHub teams found.",
        };
      }
      if (command !== undefined && command !== "list" && command !== "refresh")
        return { exitCode: 1, stderr: usage };
      const snap = command === "refresh" ? await refresh() : snapshot;
      return {
        exitCode: snap.error !== null && snap.fetchedAt === null ? 1 : 0,
        stdout: json ? JSON.stringify(snap) : formatSnapshot(snap),
      };
    },
  });
}
