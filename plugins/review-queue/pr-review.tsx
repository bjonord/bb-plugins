import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Markdown,
  UrlLink,
  experimental_Diff as Diff,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PrDetail, PrFile, ReviewEvent, rpcContract } from "./server";
import { SendToReviewThread } from "./review-thread";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

function timeAgo(iso: string): string {
  const minutes = Math.floor(Math.max(0, Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const COLLAPSE_ALL_ABOVE = 25;

const MY_REVIEW_BADGE: Record<string, { label: string; icon: string; className: string }> = {
  APPROVED: { label: "You approved", icon: "Check", className: "bg-emerald-600 text-white" },
  CHANGES_REQUESTED: { label: "You requested changes", icon: "X", className: "bg-destructive text-white" },
  DISMISSED: {
    label: "Your review was dismissed",
    icon: "RotateCcw",
    className: "border border-border bg-muted text-foreground",
  },
};

function FileDiff({
  file,
  view,
  initiallyOpen,
}: {
  file: PrFile;
  view: "unified" | "split";
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-accent"
      >
        <Icon
          name="ChevronDown"
          className={cn("size-3.5 shrink-0 transition-transform", !open && "-rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate font-mono">
          {file.previousPath && file.previousPath !== file.path
            ? `${file.previousPath} → ${file.path}`
            : file.path}
        </span>
        {file.status !== "modified" ? (
          <span className="shrink-0 text-muted-foreground">{file.status}</span>
        ) : null}
        <span className="shrink-0 tabular-nums">
          <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>{" "}
          <span className="text-destructive">−{file.deletions}</span>
        </span>
      </button>
      {open ? (
        <div className="border-t border-border">
          {file.patch ? (
            <Diff patch={file.patch} path={file.path} view={view} />
          ) : (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              GitHub shows no diff for this file (binary, or too large).
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}

function ReviewBox({
  detail,
  onDone,
}: {
  detail: PrDetail;
  onDone: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [body, setBody] = useState("");
  const [pending, setPending] = useState<ReviewEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ state: string; url: string } | null>(null);
  const navigate = useBbNavigate();
  const submit = (event: ReviewEvent) => {
    if (pending) return;
    setPending(event);
    setError(null);
    setSent(null);
    rpc
      .call("pr_review", {
        repo: detail.repo,
        number: detail.number,
        event,
        body,
        headSha: detail.headSha,
      })
      .then(
        (result) => {
          setBody("");
          if (event === "APPROVE") {
            // Inline styles, because the toast renders in bb's portal where this
            // plugin's Tailwind classes do not apply.
            toast.success(`Approved ${detail.repo}#${detail.number}`, {
              richColors: true,
              style: { background: "#15803d", borderColor: "#15803d", color: "#ffffff" },
              actionButtonStyle: { background: "#ffffff", color: "#15803d" },
              action: { label: "View", onClick: () => navigate.openUrl(result.url) },
            });
            navigate.toPluginPanel("queue");
            return;
          }
          setSent(result);
          onDone();
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      )
      .finally(() => setPending(null));
  };
  const needsBody = body.trim() === "";
  return (
    <div className="sticky bottom-0 border-t border-border bg-background/95 px-4 py-3 backdrop-blur md:px-5">
      <div className="mx-auto max-w-[1600px] space-y-2">
        <textarea
          value={body}
          onChange={(event) => setBody(event.target.value)}
          placeholder={
            detail.viewerIsAuthor
              ? "Leave a comment on your PR"
              : "Leave a comment (needed for Request changes and Comment)"
          }
          aria-label="Review comment"
          rows={2}
          className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
        <div className="flex flex-wrap items-center gap-2">
          {detail.viewerIsAuthor ? null : (
          <>
          <Button
            size="sm"
            onClick={() => submit("APPROVE")}
            disabled={pending !== null || sent?.state === "APPROVED"}
            className="bg-emerald-600 text-white hover:bg-emerald-700"
          >
            <Icon name="Check" className="size-4" />
            {pending === "APPROVE" ? "Approving…" : sent?.state === "APPROVED" ? "Approved" : "Approve"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => submit("REQUEST_CHANGES")}
            disabled={pending !== null || needsBody}
            className="text-destructive"
          >
            <Icon name="EditFile" className="size-4" />
            {pending === "REQUEST_CHANGES" ? "Sending…" : "Request changes"}
          </Button>
          </>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => submit("COMMENT")}
            disabled={pending !== null || needsBody}
          >
            <Icon name="MessageSquare" className="size-4" />
            {pending === "COMMENT" ? "Sending…" : "Comment"}
          </Button>
          <span className="ml-auto font-mono text-[11px] text-muted-foreground">
            on {detail.headSha.slice(0, 7)}
          </span>
        </div>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {sent ? (
          <p
            role="status"
            className="flex flex-wrap items-center gap-2 rounded-md bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-400"
          >
            <Icon name="Check" className="size-4" />
            {sent.state === "APPROVED"
              ? "Approved on GitHub."
              : sent.state === "CHANGES_REQUESTED"
                ? "Changes requested on GitHub."
                : "Comment posted on GitHub."}
            <UrlLink href={sent.url} className="underline">
              View review
            </UrlLink>
            <button
              type="button"
              onClick={() => navigate.toPluginPanel("queue")}
              className="ml-auto text-xs underline"
            >
              Back to queue
            </button>
          </p>
        ) : null}
      </div>
    </div>
  );
}

const STAMP_LOOK: Record<string, { ring: string; text: string; label: string }> = {
  APPROVED: {
    ring: "border-emerald-500 bg-emerald-500/15",
    text: "text-emerald-600 dark:text-emerald-400",
    label: "approved",
  },
  CHANGES_REQUESTED: {
    ring: "border-destructive bg-destructive/15",
    text: "text-destructive",
    label: "requested changes",
  },
  COMMENTED: { ring: "border-muted-foreground/60 bg-muted", text: "text-muted-foreground", label: "commented" },
  DISMISSED: {
    ring: "border-muted-foreground/60 bg-muted",
    text: "text-muted-foreground",
    label: "review was dismissed",
  },
};

function DetailStamp({
  stamp,
  state,
}: {
  stamp: PrDetail["stamp"];
  state: string | null;
}) {
  if (!stamp) return null;
  const look = state ? STAMP_LOOK[state] : undefined;
  const label = `${stamp.login} ${look?.label ?? "has not reviewed"}`;
  return (
    <div className="flex shrink-0 items-center gap-2" title={label}>
      <span className={cn("text-xs font-medium", look ? look.text : "text-muted-foreground")}>
        {label}
      </span>
      <span
        role="img"
        aria-label={label}
        className={cn(
          "flex size-10 -rotate-12 items-center justify-center rounded-full border-2 text-xl leading-none shadow-sm",
          look ? look.ring : "border-dashed border-muted-foreground/40 opacity-50 grayscale",
        )}
      >
        {stamp.icon}
      </span>
    </div>
  );
}

const REVIEWER_LOOK: Record<string, { label: string; className: string; icon: string }> = {
  APPROVED: { label: "Approved", className: "bg-emerald-600 text-white", icon: "Check" },
  CHANGES_REQUESTED: { label: "Changes requested", className: "bg-destructive text-white", icon: "X" },
  COMMENTED: { label: "Commented", className: "bg-muted text-muted-foreground", icon: "MessageSquare" },
  DISMISSED: {
    label: "Dismissed",
    className: "border border-dashed border-border text-muted-foreground",
    icon: "RotateCcw",
  },
};

function ReviewersPanel({ detail }: { detail: PrDetail }) {
  const { reviewers, pendingReviewers } = detail;
  return (
    <section className="rounded-lg border border-border bg-card px-4 py-3">
      <h2 className="text-xs font-medium text-muted-foreground">Reviews</h2>
      {reviewers.length === 0 && pendingReviewers.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No reviews or review requests yet.</p>
      ) : (
        <ul className="mt-2 space-y-1.5 text-sm">
          {reviewers.map((reviewer) => {
            const look = REVIEWER_LOOK[reviewer.state] ?? REVIEWER_LOOK.COMMENTED;
            return (
              <li key={reviewer.login} className="flex items-center gap-2">
                <span
                  className={cn(
                    "inline-flex w-[9.5rem] shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-semibold",
                    look.className,
                  )}
                >
                  <Icon name={look.icon} className="size-3.5 shrink-0" />
                  {look.label}
                </span>
                <span className="min-w-0 truncate font-medium">{reviewer.login}</span>
                {reviewer.submittedAt ? (
                  <span
                    className="ml-auto shrink-0 text-xs text-muted-foreground"
                    title={new Date(reviewer.submittedAt).toLocaleString()}
                  >
                    {timeAgo(reviewer.submittedAt)} ago
                  </span>
                ) : null}
              </li>
            );
          })}
          {pendingReviewers.map((pending) => (
            <li key={`${pending.isTeam}:${pending.name}`} className="flex items-center gap-2">
              <span className="inline-flex w-[9.5rem] shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
                <Icon name="Clock" className="size-3.5 shrink-0" />
                Awaiting review
              </span>
              <span className="min-w-0 truncate font-medium">
                {pending.name}
                {pending.isTeam ? <span className="font-normal text-muted-foreground"> (team)</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

type CheckState = PrDetail["checks"][number]["state"];

const CHECK_LOOK: Record<CheckState, { label: string; className: string; icon: string }> = {
  failure: { label: "failing", className: "text-destructive", icon: "X" },
  pending: { label: "running", className: "text-amber-600 dark:text-amber-400", icon: "TimeSchedule" },
  success: { label: "passed", className: "text-emerald-600 dark:text-emerald-400", icon: "Check" },
  neutral: { label: "neutral", className: "text-muted-foreground", icon: "RotateCcw" },
  skipped: { label: "skipped", className: "text-muted-foreground", icon: "ArrowReloadHorizontal" },
};

function CheckRow({ check }: { check: PrDetail["checks"][number] }) {
  const look = CHECK_LOOK[check.state];
  const content = (
    <>
      <Icon name={look.icon} className={cn("size-3.5 shrink-0", look.className)} />
      <span className="min-w-0 truncate">{check.name}</span>
      {check.description ? (
        <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground md:inline">
          {check.description}
        </span>
      ) : null}
      {check.url ? <Icon name="ExternalLink" className="ml-auto size-3 shrink-0 text-muted-foreground" /> : null}
    </>
  );
  return (
    <li>
      {check.url ? (
        <UrlLink href={check.url} className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-accent">
          {content}
        </UrlLink>
      ) : (
        <div className="flex items-center gap-2 px-1 py-0.5">{content}</div>
      )}
    </li>
  );
}

function ChecksPanel({ checks }: { checks: PrDetail["checks"] }) {
  const counts = (Object.keys(CHECK_LOOK) as CheckState[])
    .map((state) => ({ state, count: checks.filter((check) => check.state === state).length }))
    .filter(({ count }) => count > 0);
  const urgent = checks.filter((check) => check.state === "failure" || check.state === "pending");
  const rest = checks.filter((check) => check.state !== "failure" && check.state !== "pending");
  return (
    <section className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-xs font-medium text-muted-foreground">Checks</h2>
        {counts.map(({ state, count }) => (
          <span key={state} className={cn("text-xs font-medium", CHECK_LOOK[state].className)}>
            {count} {CHECK_LOOK[state].label}
          </span>
        ))}
      </div>
      {checks.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No checks reported on the latest commit.</p>
      ) : (
        <>
          {urgent.length > 0 ? (
            <ul className="mt-2 space-y-0.5 text-sm">
              {urgent.map((check) => (
                <CheckRow key={check.name} check={check} />
              ))}
            </ul>
          ) : null}
          {rest.length > 0 ? (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                {urgent.length === 0 ? `All ${rest.length} checks` : `${rest.length} other checks`}
              </summary>
              <ul className="mt-1 space-y-0.5 text-sm">
                {rest.map((check) => (
                  <CheckRow key={check.name} check={check} />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </section>
  );
}

export function PrReviewPage({ repo, number }: { repo: string; number: number }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [detail, setDetail] = useState<PrDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"unified" | "split">("unified");

  const load = useCallback(() => {
    rpc.call("pr_detail", { repo, number }).then(
      (next) => {
        setDetail(next);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, repo, number]);
  useEffect(() => {
    setDetail(null);
    load();
  }, [load]);

  const back = () =>
    navigate.toPluginPanel("queue", { subPath: detail?.viewerIsAuthor ? "mine" : "" });

  const additions = detail?.files.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = detail?.files.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  const myBadge = detail?.myReview ? MY_REVIEW_BADGE[detail.myReview] : undefined;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border bg-background px-4 py-2 md:px-5">
        <div className="mx-auto flex max-w-[1600px] items-center gap-3 text-xs">
          <button
            type="button"
            onClick={back}
            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Icon name="ArrowLeft" className="size-3.5" />
            {detail?.viewerIsAuthor ? "My PRs" : "Review queue"}
          </button>
          {detail ? (
            <span className="min-w-0 truncate text-muted-foreground" title={detail.title}>
              <span className="font-mono">
                {detail.repo.split("/")[1]} #{detail.number}
              </span>{" "}
              · {detail.title}
            </span>
          ) : null}
          {detail ? (
            <div className="ml-auto">
              <SendToReviewThread
                repo={detail.repo}
                number={detail.number}
                title={detail.title}
                variant="button"
              />
            </div>
          ) : null}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto box-border w-full max-w-[1600px] space-y-4 p-4 md:p-5">
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {detail === null ? (
            error ? null : (
              <p role="status" className="text-sm text-muted-foreground">
                Loading {repo}#{number}…
              </p>
            )
          ) : (
            <>
              <header className="space-y-1">
                <div className="flex items-start gap-4">
                  <h1 className="min-w-0 flex-1 text-lg font-semibold leading-snug">{detail.title}</h1>
                  <DetailStamp stamp={detail.stamp} state={detail.stampReview} />
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
                  <span className="font-mono">
                    {detail.repo}#{detail.number}
                  </span>
                  <span>@{detail.author}</span>
                  <span
                    className="max-w-[28rem] truncate rounded bg-muted px-1.5 py-px font-mono text-[11px]"
                    title={`${detail.headRef} → ${detail.baseRef}`}
                  >
                    {detail.headRef} → {detail.baseRef}
                  </span>
                  <span title={new Date(detail.createdAt).toLocaleString()}>
                    Opened {timeAgo(detail.createdAt)} ago
                  </span>
                  {detail.lastCommitAt ? (
                    <span title={`Latest commit ${new Date(detail.lastCommitAt).toLocaleString()}`}>
                      Last push {timeAgo(detail.lastCommitAt)} ago
                    </span>
                  ) : null}
                  <span>
                    {detail.files.length} files{" "}
                    <span className="text-emerald-600 dark:text-emerald-400">+{additions}</span>{" "}
                    <span className="text-destructive">−{deletions}</span>
                  </span>
                  {myBadge ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold",
                        myBadge.className,
                      )}
                    >
                      <Icon name={myBadge.icon} className="size-3.5" />
                      {myBadge.label}
                    </span>
                  ) : null}
                  {detail.state !== "open" ? (
                    <span className="rounded border border-border px-1.5 py-px">{detail.state}</span>
                  ) : null}
                  <UrlLink href={detail.url} className="ml-auto flex items-center gap-1 hover:text-foreground">
                    Open on GitHub
                    <Icon name="ExternalLink" className="size-3" />
                  </UrlLink>
                </div>
              </header>
              <div className="grid gap-4 md:grid-cols-2">
                <ReviewersPanel detail={detail} />
                <ChecksPanel checks={detail.checks} />
              </div>
              {detail.body.trim() !== "" ? (
                <details open className="rounded-lg border border-border bg-card px-4 py-3">
                  <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                    Description
                  </summary>
                  <Markdown content={detail.body} className="mt-2 text-sm" />
                </details>
              ) : null}
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold">Changes</h2>
                <div role="group" aria-label="Diff layout" className="ml-auto flex gap-0.5">
                  {(["unified", "split"] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      aria-pressed={view === option}
                      onClick={() => setView(option)}
                      className={cn(
                        "rounded px-2 py-0.5 text-xs capitalize",
                        view === option
                          ? "bg-accent font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-3">
                {detail.files.map((file) => (
                  <FileDiff
                    key={file.path}
                    file={file}
                    view={view}
                    initiallyOpen={detail.files.length <= COLLAPSE_ALL_ABOVE}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
      {detail && detail.state === "open" ? (
        <ReviewBox
          detail={detail}
          onDone={load}
        />
      ) : null}
    </div>
  );
}

export function parsePrSubPath(subPath: string): { repo: string; number: number } | null {
  const parts = subPath.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length !== 4 || parts[0] !== "pr") return null;
  const [, owner, name, num] = parts;
  const number = Number(num);
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name) || !Number.isInteger(number) || number < 1)
    return null;
  return { repo: `${owner}/${name}`, number };
}
