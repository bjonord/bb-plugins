import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  UrlLink,
  definePluginApp,
  experimental_useAppPanel as useAppPanel,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { PrReviewPage, parsePrSubPath } from "./pr-review";
import type { MyPullRequest, PullRequest, Snapshot, rpcContract } from "./server";
import { MY_PR_STATES, myPrState } from "./my-prs";
import { SendToReviewThread } from "./review-thread";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const DAY_MS = 24 * 60 * 60 * 1000;

function useQueue() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    (method: "queue_get" | "queue_refresh") => {
      rpc.call(method).then(
        (next) => {
          setSnapshot(next);
          setError(null);
        },
        (cause: unknown) =>
          setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );
  useEffect(() => load("queue_get"), [load]);
  useRealtime("queue-changed", () => load("queue_get"));
  const refresh = useCallback(() => load("queue_refresh"), [load]);
  const setTeams = useCallback(
    (teams: string[]) => {
      setSnapshot((current) => (current ? { ...current, teams } : current));
      rpc.call("teams_set", { teams }).then(
        (next) => {
          setSnapshot(next);
          setError(null);
        },
        (cause: unknown) =>
          setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );
  const setTeamAge = useCallback(
    (days: number | null) => {
      setSnapshot((current) => (current ? { ...current, teamMaxAgeDays: days } : current));
      rpc.call("team_age_set", { days }).then(
        (next) => {
          setSnapshot(next);
          setError(null);
        },
        (cause: unknown) =>
          setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );
  return { snapshot, error, refresh, setTeams, setTeamAge };
}

function TeamPicker({
  snapshot,
  onChange,
}: {
  snapshot: Snapshot;
  onChange: (teams: string[]) => void;
}) {
  const selected = new Set(snapshot.teams);
  if (snapshot.availableTeams.length === 0) return null;
  const orgCounts = new Map<string, number>();
  for (const team of snapshot.availableTeams)
    orgCounts.set(team.org, (orgCounts.get(team.org) ?? 0) + 1);
  const primaryOrg = [...orgCounts].sort((a, b) => b[1] - a[1])[0]?.[0];
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="mr-1 text-xs text-muted-foreground">Your team:</span>
      {snapshot.availableTeams.map((team) => {
        const on = selected.has(team.id);
        return (
          <button
            key={team.id}
            type="button"
            aria-pressed={on}
            title={`${team.id}, ${team.members} members`}
            onClick={() =>
              onChange(on ? snapshot.teams.filter((id) => id !== team.id) : [...snapshot.teams, team.id])
            }
            className={cn(
              "rounded-full border px-2 py-px text-[11px] leading-5 transition-colors",
              on
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {team.org !== primaryOrg ? `${team.org}/` : ""}
            {team.name}
            <span className="ml-1 tabular-nums opacity-70">{team.members}</span>
          </button>
        );
      })}
    </div>
  );
}

function waitingSince(pr: PullRequest): string {
  return pr.requestedAt ?? pr.createdAt;
}

function age(iso: string, now: number): string {
  const ms = Math.max(0, now - new Date(iso).getTime());
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function newestFirst(prs: PullRequest[]): PullRequest[] {
  return [...prs].sort((a, b) => waitingSince(b).localeCompare(waitingSince(a)));
}

const AGE_OPTIONS: { label: string; days: number | null }[] = [
  { label: "7d", days: 7 },
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
  { label: "All", days: null },
];

function AgeFilter({
  value,
  onChange,
}: {
  value: number | null;
  onChange: (days: number | null) => void;
}) {
  return (
    <div role="group" aria-label="Hide requests older than" className="ml-auto flex shrink-0 gap-0.5">
      {AGE_OPTIONS.map((option) => {
        const on = option.days === value;
        return (
          <button
            key={option.label}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(option.days)}
            className={cn(
              "rounded px-1.5 py-px text-[11px] transition-colors",
              on
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function sections(snapshot: Snapshot) {
  const prs = snapshot.pullRequests;
  return [
    {
      id: "team",
      title: "From your team",
      hint: "Asks you, or new commits since your review",
      prs: newestFirst(prs.filter((pr) => pr.requestedVia !== "team" && pr.fromTeammate)),
    },
    {
      id: "others",
      title: "From others",
      hint: "Asks you, or new commits since your review",
      prs: newestFirst(prs.filter((pr) => pr.requestedVia !== "team" && !pr.fromTeammate)),
    },
    {
      id: "team-requests",
      title: "Team requests",
      hint:
        snapshot.hiddenTeamRequests > 0
          ? `${snapshot.hiddenTeamRequests} older hidden`
          : "Asks your team, any author",
      prs: newestFirst(prs.filter((pr) => pr.requestedVia === "team")),
    },
  ];
}

const STALE_DAYS = 5;

function sizeLabel(pr: { additions: number; deletions: number }): string {
  const lines = pr.additions + pr.deletions;
  if (lines < 10) return "XS";
  if (lines < 50) return "S";
  if (lines < 250) return "M";
  if (lines < 1000) return "L";
  return "XL";
}

function compact(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(value);
}

type ChipTone = "neutral" | "good" | "bad" | "warn" | "info";

function Chip({
  tone = "neutral",
  icon,
  title,
  solid = false,
  children,
}: {
  tone?: ChipTone;
  icon?: string;
  title?: string;
  solid?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-px text-[11px] leading-4",
        solid && "font-semibold",
        tone === "neutral" && "bg-muted text-muted-foreground",
        tone === "good" &&
          (solid ? "bg-emerald-600 text-white" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"),
        tone === "bad" && (solid ? "bg-destructive text-white" : "bg-destructive/10 text-destructive"),
        tone === "warn" && "bg-amber-500/10 text-amber-700 dark:text-amber-400",
        tone === "info" && "bg-sky-500/10 text-sky-700 dark:text-sky-400",
      )}
    >
      {icon ? <Icon name={icon} className="size-3" /> : null}
      {children}
    </span>
  );
}

function PrChips({ pr, now }: { pr: PullRequest; now: number }) {
  const staleDays = Math.floor((now - new Date(pr.updatedAt ?? pr.createdAt).getTime()) / DAY_MS);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1">
      {pr.requestedVia === "rereview" ? (
        <Chip
          tone="info"
          icon="RotateCcw"
          title={`New commits since your ${pr.myLastReview === "APPROVED" ? "approval" : "review"}`}
        >
          New commits
        </Chip>
      ) : pr.myLastReview ? (
        <Chip tone="info" icon="RotateCcw">
          Re-review
        </Chip>
      ) : null}
      {pr.isDraft ? <Chip>Draft</Chip> : null}
      {pr.conflicts ? (
        <Chip tone="bad" icon="DiffConflict">
          Conflicts
        </Chip>
      ) : null}
      {pr.checks === "success" ? (
        <Chip tone="good" icon="Check">
          CI
        </Chip>
      ) : pr.checks === "failure" ? (
        <Chip tone="bad" icon="X">
          CI
        </Chip>
      ) : pr.checks === "pending" ? (
        <Chip tone="warn" icon="TimeSchedule">
          CI
        </Chip>
      ) : null}
      {pr.reviewDecision === "CHANGES_REQUESTED" ? (
        <Chip tone="bad" icon="X" solid>
          Changes requested
        </Chip>
      ) : (pr.approvals ?? 0) > 0 ? (
        <Chip tone="good" icon="Check" solid>
          {pr.approvals} approved
        </Chip>
      ) : (
        <Chip>No approvals</Chip>
      )}
      {staleDays >= STALE_DAYS ? (
        <Chip icon="Clock">Stale {staleDays}d</Chip>
      ) : null}
    </div>
  );
}

function PrDates({
  createdAt,
  lastCommitAt,
  now,
}: {
  createdAt: string;
  lastCommitAt: string | null;
  now: number;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
      <span className="flex items-center gap-1" title={`Opened ${new Date(createdAt).toLocaleString()}`}>
        <Icon name="Calendar" className="size-3" />
        Opened {age(createdAt, now)} ago
      </span>
      {lastCommitAt ? (
        <span
          className="flex items-center gap-1"
          title={`Latest commit ${new Date(lastCommitAt).toLocaleString()}`}
        >
          <Icon name="ClockArrowUp" className="size-3" />
          Last push {age(lastCommitAt, now)} ago
        </span>
      ) : null}
    </div>
  );
}

type Stamp = { login: string; icon: string } | null;

const STAMP_LOOK: Record<string, { ring: string; label: string }> = {
  APPROVED: { ring: "border-emerald-500 bg-emerald-500/15", label: "approved" },
  CHANGES_REQUESTED: { ring: "border-destructive bg-destructive/15", label: "requested changes" },
  COMMENTED: { ring: "border-muted-foreground/60 bg-muted", label: "commented" },
  DISMISSED: { ring: "border-muted-foreground/60 bg-muted", label: "review was dismissed" },
};

function ReviewStamp({ stamp, state }: { stamp: Stamp; state: string | null | undefined }) {
  if (!stamp) return null;
  const look = state ? STAMP_LOOK[state] : undefined;
  const label = `${stamp.login} ${look?.label ?? "has not reviewed"}`;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "pointer-events-auto absolute -right-2 -top-2 flex size-7 -rotate-12 items-center justify-center rounded-full border-2 text-base leading-none shadow-sm",
        look ? look.ring : "border-dashed border-muted-foreground/40 bg-card opacity-50 grayscale",
      )}
    >
      {stamp.icon}
    </span>
  );
}

function PrRow({
  pr,
  now,
  showVia,
  stamp,
}: {
  pr: PullRequest;
  now: number;
  showVia: boolean;
  stamp: Stamp;
}) {
  const since = waitingSince(pr);
  const stale = now - new Date(since).getTime() > DAY_MS;
  const navigate = useBbNavigate();
  const openInBb = () => navigate.toPluginPanel("queue", { subPath: `pr/${pr.repo}/${pr.number}` });
  const files = pr.changedFiles ?? 0;
  const repoName = pr.repo.split("/")[1];
  const teams = pr.requestedTeams.map((team) => team.split("/")[1]).join(", ");
  return (
    <li>
      <div
        role="link"
        tabIndex={0}
        onClick={openInBb}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openInBb();
          }
        }}
        aria-label={`Review ${pr.repo}#${pr.number}: ${pr.title}`}
        className={cn(
          "group relative cursor-pointer rounded-lg border border-border bg-card p-3 transition-colors",
          "hover:border-foreground/25 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          pr.requestedVia === "rereview" && "border-l-2 border-l-sky-500",
        )}
      >
        <ReviewStamp stamp={stamp} state={pr.stampReview} />
        <div className={cn("flex items-center gap-2 text-[11px] text-muted-foreground", stamp && "pr-4")}>
          <span className="min-w-0 truncate font-mono" title={pr.repo}>
            {repoName} <span className="text-foreground/70">#{pr.number}</span>
          </span>
          <span
            title={`Waiting since ${new Date(since).toLocaleString()}`}
            className={cn(
              "ml-auto shrink-0 tabular-nums",
              stale && "font-medium text-amber-600 dark:text-amber-400",
            )}
          >
            {age(since, now)}
          </span>
          <SendToReviewThread repo={pr.repo} number={pr.number} title={pr.title} />
          <UrlLink
            href={pr.url}
            title="Open on GitHub"
            aria-label={`Open ${pr.repo}#${pr.number} on GitHub`}
            onClick={(event) => event.stopPropagation()}
            className="-m-1 shrink-0 rounded p-1 opacity-60 hover:bg-accent hover:opacity-100"
          >
            <Icon name="ExternalLink" className="size-3.5" />
          </UrlLink>
        </div>
        <h3 className="mt-1 line-clamp-2 text-sm font-medium leading-snug text-foreground group-hover:underline">
          {pr.title}
        </h3>
        {pr.excerpt ? (
          <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {pr.excerpt}
          </p>
        ) : null}
        <PrChips pr={pr} now={now} />
        <PrDates createdAt={pr.createdAt} lastCommitAt={pr.lastCommitAt ?? null} now={now} />
        <div className="mt-2.5 flex items-center gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
          {pr.authorAvatarUrl ? (
            <img src={pr.authorAvatarUrl} alt="" className="size-4 shrink-0 rounded-full" />
          ) : null}
          <span className="min-w-0 truncate" title={pr.author}>
            {pr.author}
          </span>
          {showVia && pr.requestedVia === "team" && teams ? (
            <span className="min-w-0 truncate" title={`Requested from ${teams}`}>
              · via {teams}
            </span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums">
            <span className="rounded border border-border px-1 text-[10px] font-medium leading-4">
              {sizeLabel(pr)}
            </span>
            <span className="text-emerald-600 dark:text-emerald-400">+{compact(pr.additions)}</span>
            <span className="text-destructive">−{compact(pr.deletions)}</span>
            {files > 0 ? <span>· {files === 1 ? "1 file" : `${files} files`}</span> : null}
          </span>
        </div>
      </div>
    </li>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function RefreshButton() {
  const { snapshot, refresh } = useQueue();
  const busy = snapshot?.refreshing ?? false;
  return (
    <Button variant="ghost" size="sm" onClick={refresh} disabled={busy}>
      <Icon name="ArrowReloadHorizontal" className={cn("size-4", busy && "animate-spin")} />
      Refresh
    </Button>
  );
}

function ViewTabs({ active, snapshot }: { active: "review" | "mine"; snapshot: Snapshot | null }) {
  const navigate = useBbNavigate();
  // Only PRs that ask for you by name. Team requests and re-reviews stay in
  // the list but do not count, so the number means "someone is waiting on me".
  const reviewCount = snapshot ? directRequests(snapshot).length : undefined;
  const mineCount = snapshot?.myPullRequests?.length;
  const tab = (id: "review" | "mine", label: string, count: number | undefined) => (
    <button
      type="button"
      role="tab"
      aria-selected={active === id}
      onClick={() => navigate.toPluginPanel("queue", { subPath: id === "mine" ? "mine" : "" })}
      className={cn(
        "-mb-px flex items-center gap-1.5 border-b-2 px-1 pb-2 text-sm transition-colors",
        active === id
          ? "border-foreground font-semibold text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
      {count !== undefined ? (
        <span className="rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums leading-5 text-muted-foreground">
          {count}
        </span>
      ) : null}
    </button>
  );
  return (
    <div role="tablist" className="flex gap-5 border-b border-border">
      {tab("review", "To review", reviewCount)}
      {tab("mine", "My PRs", mineCount)}
    </div>
  );
}

function MyPrCard({ pr, now, stamp }: { pr: MyPullRequest; now: number; stamp: Stamp }) {
  const navigate = useBbNavigate();
  const open = () => navigate.toPluginPanel("queue", { subPath: `pr/${pr.repo}/${pr.number}` });
  const repoName = pr.repo.split("/")[1];
  const blocked = pr.mergeState === "BLOCKED" && pr.reviewDecision === "APPROVED";
  return (
    <li>
      <div
        role="link"
        tabIndex={0}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open();
          }
        }}
        aria-label={`Open ${pr.repo}#${pr.number}: ${pr.title}`}
        className="group relative cursor-pointer rounded-lg border border-border bg-card p-3 transition-colors hover:border-foreground/25 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ReviewStamp stamp={stamp} state={pr.stampReview} />
        <div className={cn("flex items-center gap-2 text-[11px] text-muted-foreground", stamp && "pr-4")}>
          <span className="min-w-0 truncate font-mono" title={pr.repo}>
            {repoName} <span className="text-foreground/70">#{pr.number}</span>
          </span>
          <span className="ml-auto shrink-0 tabular-nums" title={`Updated ${new Date(pr.updatedAt).toLocaleString()}`}>
            {age(pr.updatedAt, now)}
          </span>
          <SendToReviewThread repo={pr.repo} number={pr.number} title={pr.title} />
          <UrlLink
            href={pr.url}
            title="Open on GitHub"
            aria-label={`Open ${pr.repo}#${pr.number} on GitHub`}
            onClick={(event) => event.stopPropagation()}
            className="-m-1 shrink-0 rounded p-1 opacity-60 hover:bg-accent hover:opacity-100"
          >
            <Icon name="ExternalLink" className="size-3.5" />
          </UrlLink>
        </div>
        <h3 className="mt-1 line-clamp-2 text-sm font-medium leading-snug text-foreground group-hover:underline">
          {pr.title}
        </h3>
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {pr.mergeState === "DIRTY" ? (
            <Chip tone="bad" icon="DiffConflict">
              Conflicts
            </Chip>
          ) : null}
          {pr.mergeState === "BEHIND" ? <Chip tone="warn">Behind base</Chip> : null}
          {pr.checks === "success" ? (
            <Chip tone="good" icon="Check">
              CI
            </Chip>
          ) : pr.checks === "failure" ? (
            <Chip tone="bad" icon="X">
              CI
            </Chip>
          ) : pr.checks === "pending" ? (
            <Chip tone="warn" icon="TimeSchedule">
              CI
            </Chip>
          ) : null}
          {pr.changesRequestedBy.length > 0 ? (
            <Chip tone="bad" icon="X" solid title={`Changes requested by ${pr.changesRequestedBy.join(", ")}`}>
              Changes requested
            </Chip>
          ) : null}
          {pr.approvals > 0 ? (
            <Chip tone="good" icon="Check" solid title={`Approved by ${pr.approvedBy.join(", ")}`}>
              {pr.approvals} approved
            </Chip>
          ) : null}
          {blocked ? (
            <Chip tone="warn" title="Approved, but a branch rule still blocks the merge">
              Blocked
            </Chip>
          ) : null}
        </div>
        <PrDates createdAt={pr.createdAt} lastCommitAt={pr.lastCommitAt ?? null} now={now} />
        <div className="mt-2.5 flex items-center gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
          <span
            className="min-w-0 truncate"
            title={pr.pendingReviewers.length > 0 ? pr.pendingReviewers.join(", ") : undefined}
          >
            {pr.pendingReviewers.length > 0
              ? `Waiting on ${pr.pendingReviewers.join(", ")}`
              : pr.isDraft
                ? "Draft"
                : pr.approvals === 0
                  ? "No reviewers"
                  : null}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums">
            <span className="rounded border border-border px-1 text-[10px] font-medium leading-4">
              {sizeLabel(pr)}
            </span>
            <span className="text-emerald-600 dark:text-emerald-400">+{compact(pr.additions)}</span>
            <span className="text-destructive">−{compact(pr.deletions)}</span>
          </span>
        </div>
      </div>
    </li>
  );
}

function MyPrsList() {
  const { snapshot, error } = useQueue();
  const now = useNow();
  const [repo, setRepo] = useState<string | null>(null);
  const mine = snapshot?.myPullRequests ?? [];
  const repoCounts = new Map<string, number>();
  for (const pr of mine) repoCounts.set(pr.repo, (repoCounts.get(pr.repo) ?? 0) + 1);
  const repos = [...repoCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = repo ? mine.filter((pr) => pr.repo === repo) : mine;
  const shownError = error ?? snapshot?.error ?? null;
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-[1600px] space-y-4 p-4 md:p-5">
        <ViewTabs active="mine" snapshot={snapshot} />
        <p className="text-xs text-muted-foreground">
          {snapshot?.login ? `@${snapshot.login}` : "Loading…"}
          {snapshot?.fetchedAt ? ` · updated ${age(snapshot.fetchedAt, now)} ago` : ""}
        </p>
        {repos.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-muted-foreground">Repo:</span>
            {[null, ...repos.map(([name]) => name)].map((name) => {
              const on = repo === name;
              const count = name === null ? mine.length : repoCounts.get(name);
              return (
                <button
                  key={name ?? "all"}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setRepo(name)}
                  className={cn(
                    "rounded-full border px-2 py-px text-[11px] leading-5 transition-colors",
                    on
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  {name === null ? "All" : name.split("/")[1]}
                  <span className="ml-1 tabular-nums opacity-70">{count}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        {shownError ? (
          <p role="alert" className="text-sm text-destructive">
            {shownError}
          </p>
        ) : null}
        {snapshot === null ? (
          <EmptyState>Loading your pull requests…</EmptyState>
        ) : (
          <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
            {MY_PR_STATES.map((state) => {
              const prs = shown
                .filter((pr) => myPrState(pr) === state.id)
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              return (
                <section key={state.id} className="min-w-0">
                  <div className="mb-2.5">
                    <div className="flex items-center gap-2">
                      <h2 className="text-sm font-semibold">{state.title}</h2>
                      <span className="rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums leading-5 text-muted-foreground">
                        {prs.length}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground" title={state.hint}>
                      {state.hint}
                    </p>
                  </div>
                  {prs.length === 0 ? (
                    <EmptyState>None.</EmptyState>
                  ) : (
                    <ul className="space-y-2">
                      {prs.map((pr) => (
                        <MyPrCard key={pr.id} pr={pr} now={now} stamp={snapshot.stamp ?? null} />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function QueuePage({ subPath }: { subPath: string }) {
  if (subPath.replace(/\/+$/, "") === "mine") return <MyPrsList />;
  const pr = parsePrSubPath(subPath);
  if (pr) return <PrReviewPage key={`${pr.repo}#${pr.number}`} repo={pr.repo} number={pr.number} />;
  return <QueueList />;
}

function QueueList() {
  const { snapshot, error, setTeams, setTeamAge } = useQueue();
  const now = useNow();
  const shownError = error ?? snapshot?.error ?? null;
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-[1600px] space-y-4 p-4 md:p-5">
        <ViewTabs active="review" snapshot={snapshot} />
        <p className="text-xs text-muted-foreground">
          {snapshot?.login ? `@${snapshot.login}` : "Loading…"}
          {snapshot && snapshot.teams.length > 0
            ? ` · ${snapshot.teammateCount} teammates`
            : ""}
          {snapshot?.fetchedAt ? ` · updated ${age(snapshot.fetchedAt, now)} ago` : ""}
        </p>
        {snapshot ? <TeamPicker snapshot={snapshot} onChange={setTeams} /> : null}
        {snapshot && snapshot.availableTeams.length > 0 && snapshot.teams.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Pick one or more teams above to fill the team columns.
          </p>
        ) : null}
        {shownError ? (
          <p role="alert" className="text-sm text-destructive">
            {shownError}
          </p>
        ) : null}
        {snapshot === null || (snapshot.fetchedAt === null && snapshot.refreshing) ? (
          <EmptyState>Fetching pull requests from GitHub…</EmptyState>
        ) : (
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-3">
            {sections(snapshot).map((section) => (
              <section key={section.id} className="min-w-0">
                <div className="mb-2.5">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold">{section.title}</h2>
                    <span className="rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums leading-5 text-muted-foreground">
                      {section.prs.length}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2">
                    <p className="min-w-0 truncate text-xs text-muted-foreground" title={section.hint}>
                      {section.hint}
                    </p>
                    {section.id === "team-requests" ? (
                      <AgeFilter value={snapshot.teamMaxAgeDays} onChange={setTeamAge} />
                    ) : null}
                  </div>
                </div>
                {section.prs.length === 0 ? (
                  <EmptyState>Nothing waiting.</EmptyState>
                ) : (
                  <ul className="space-y-2">
                    {section.prs.map((pr) => (
                      <PrRow
                        key={pr.id}
                        pr={pr}
                        now={now}
                        showVia={snapshot.teams.length > 1}
                        stamp={snapshot.stamp ?? null}
                      />
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function directRequests(snapshot: Snapshot) {
  return snapshot.pullRequests.filter((pr) => pr.requestedVia === "you");
}

function useQueueBadge() {
  const { snapshot } = useQueue();
  const now = useNow();
  if (!snapshot) return null;
  const direct = directRequests(snapshot);
  if (direct.length === 0) return null;
  const stale = direct.some((pr) => now - new Date(waitingSince(pr)).getTime() > DAY_MS);
  return {
    count: direct.length,
    tone: stale ? ("warning" as const) : ("neutral" as const),
    label: `${direct.length} PRs waiting for your review`,
  };
}

// Review threads (from the dashboard or the sidebar's review automation) are titled
// "Review: owner/repo#123 ...". That title is the only link from a thread to its PR.
const REVIEW_TITLE = /^Review:\s+([\w.-]+\/[\w.-]+)#(\d+)\b/;

function useReviewPr(threadId: string): { repo: string; number: number } | null {
  const { threads } = useSidebarThreads();
  const title = threads.find((thread) => thread.id === threadId)?.displayTitle ?? "";
  const match = REVIEW_TITLE.exec(title);
  return match ? { repo: match[1], number: Number(match[2]) } : null;
}

const PR_TAB = { id: "pull-request", context: { kind: "thread" }, availability: "fixed" } as const;

function PullRequestTab({ threadId }: { threadId: string }) {
  const pr = useReviewPr(threadId);
  if (pr === null) return null;
  return <PrReviewPage repo={pr.repo} number={pr.number} />;
}

// Opens the PR tab the first time a review thread is shown in this window, so
// opening a review request puts the PR next to the agent's review.
const openedPrTabs = new Set<string>();
function OpenPrTabOnce({ threadId }: { threadId: string }) {
  const pr = useReviewPr(threadId);
  const panel = useAppPanel();
  useEffect(() => {
    if (pr === null || openedPrTabs.has(threadId)) return;
    if (panel.openTab({ tab: PR_TAB })) openedPrTabs.add(threadId);
  }, [pr, threadId, panel]);
  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    ...PR_TAB,
    title: "Pull request",
    icon: "GitPullRequest",
    tooltip: "The PR this thread reviews",
    layout: "flush",
    useVisible: ({ threadId }) => useReviewPr(threadId) !== null,
    component: PullRequestTab,
  });
  app.slots.experimental_threadHeaderRow({ id: "open-pr-tab", component: OpenPrTabOnce });

  app.slots.navPanel({
    id: "queue",
    title: "Review queue",
    icon: "GitPullRequest",
    path: "queue",
    component: QueuePage,
    headerContent: RefreshButton,
    experimental_useBadge: useQueueBadge,
  });
});
