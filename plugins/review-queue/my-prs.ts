// Shared by server.ts (CLI output) and app.tsx (page), so keep it free of
// Node and browser imports.

export type MyPrState = "action" | "waiting" | "ready" | "draft";

export type MyPrStateInput = {
  isDraft: boolean;
  checks: "success" | "failure" | "pending" | "none";
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";
  mergeState: string;
};

export const MY_PR_STATES: { id: MyPrState; title: string; hint: string }[] = [
  { id: "action", title: "Needs your action", hint: "Changes requested, failing CI, conflicts or behind" },
  { id: "waiting", title: "Waiting for review", hint: "Reviews or checks still to come" },
  { id: "ready", title: "Ready to merge", hint: "GitHub says it can merge" },
  { id: "draft", title: "Drafts", hint: "Not ready for review yet" },
];

export function myPrState(pr: MyPrStateInput): MyPrState {
  if (pr.isDraft) return "draft";
  if (
    pr.reviewDecision === "CHANGES_REQUESTED" ||
    pr.checks === "failure" ||
    pr.mergeState === "DIRTY" ||
    pr.mergeState === "BEHIND" ||
    pr.mergeState === "UNSTABLE"
  )
    return "action";
  if (pr.mergeState === "CLEAN" || pr.mergeState === "HAS_HOOKS") return "ready";
  return "waiting";
}
