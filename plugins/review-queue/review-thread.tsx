import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type ReviewThread = { id: string; title: string } | null;

// Re-read after a minute so a renamed or archived thread shows up without
// reloading bb.
const CACHE_MS = 60_000;
let cached: { at: number; value: Promise<ReviewThread> } | null = null;

export function useReviewThread(): ReviewThread {
  const rpc = useRpc<typeof rpcContract>();
  const [thread, setThread] = useState<ReviewThread>(null);
  useEffect(() => {
    if (!cached || Date.now() - cached.at > CACHE_MS)
      cached = { at: Date.now(), value: rpc.call("review_thread_get").catch(() => null) };
    let alive = true;
    void cached.value.then((value) => {
      if (alive) setThread(value);
    });
    return () => {
      alive = false;
    };
  }, [rpc]);
  return thread;
}

export function SendToReviewThread({
  repo,
  number,
  title,
  variant = "icon",
}: {
  repo: string;
  number: number;
  title: string;
  variant?: "icon" | "button";
}) {
  const thread = useReviewThread();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [pending, setPending] = useState(false);
  if (!thread) return null;
  const send = (event: { stopPropagation(): void }) => {
    event.stopPropagation();
    if (pending) return;
    setPending(true);
    rpc
      .call("review_thread_send", { repo, number, title })
      .then(
        (result) =>
          toast.success(`Sent ${repo}#${number} for a 4 way review`, {
            description: result.queued
              ? "The review thread is busy; it starts when the current turn ends."
              : "You get a notification when the report is ready.",
            action: { label: "Open thread", onClick: () => navigate.toThread(result.threadId) },
          }),
        (cause: unknown) =>
          toast.error(cause instanceof Error ? cause.message : String(cause)),
      )
      .finally(() => setPending(false));
  };
  const label = `Send to ${thread.title} for a 4 way review`;
  if (variant === "button")
    return (
      <button
        type="button"
        onClick={send}
        disabled={pending}
        title={label}
        className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <Icon name="AiBrain01" className="size-3.5" />
        {pending ? "Sending…" : "Agent review"}
      </button>
    );
  return (
    <button
      type="button"
      onClick={send}
      onKeyDown={(event) => event.stopPropagation()}
      disabled={pending}
      title={label}
      aria-label={label}
      className={cn(
        "-m-1 shrink-0 rounded p-1 opacity-60 hover:bg-accent hover:opacity-100 disabled:opacity-30",
        pending && "animate-pulse",
      )}
    >
      <Icon name="AiBrain01" className="size-3.5" />
    </button>
  );
}
