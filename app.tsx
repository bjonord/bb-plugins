// bb-plugin-datadog-dashboard: frontend. A "Stacks" page in the navigation
// rail and a "Stacks" tab for a thread's side panel, both drawing the same
// Datadog dashboard from data the server fetches with pup.
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { definePluginApp, useRpc, UrlLink } from "@get-bb/plugin-sdk/app";
import type { Dashboard, RangeKey, Series, Widget, WidgetData, rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const RANGE_KEYS: RangeKey[] = ["1h", "4h", "1d", "2d", "1w"];
const ROW_PX = 80;
const NOTE_ROW_PX = 28;
const REFRESH_MS = 60_000;
const PALETTE = ["#3b82f6", "#f97316", "#22c55e", "#ef4444", "#a855f7", "#14b8a6", "#eab308", "#ec4899", "#64748b", "#84cc16", "#06b6d4", "#f43f5e"];

// ---------- shared view state (range, refresh tick, collapsed groups) ----------

type ViewState = { range: RangeKey; tick: number; collapsed: string[] };
const STORAGE_KEY = "datadog-dashboard:view";
let state: ViewState = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<ViewState>;
    return {
      range: RANGE_KEYS.includes(saved.range as RangeKey) ? (saved.range as RangeKey) : "4h",
      tick: 0,
      collapsed: Array.isArray(saved.collapsed) ? saved.collapsed.filter((x) => typeof x === "string") : [],
    };
  } catch {
    return { range: "4h", tick: 0, collapsed: [] };
  }
})();
const listeners = new Set<() => void>();
function setState(patch: Partial<ViewState>) {
  state = { ...state, ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ range: state.range, collapsed: state.collapsed }));
  } catch {
    // private mode or quota: the view still works, it just forgets
  }
  listeners.forEach((listener) => listener());
}
function useView(): ViewState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
// One timer for every mounted view: bump the tick once a minute.
let timer: ReturnType<typeof setInterval> | null = null;
let mounted = 0;
function useAutoRefresh() {
  useEffect(() => {
    mounted++;
    if (!timer) timer = setInterval(() => setState({ tick: state.tick + 1 }), REFRESH_MS);
    return () => {
      mounted--;
      if (mounted === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
}

// ---------- formatting ----------

function formatValue(value: number | null, unit: string | null, percent?: boolean): string {
  if (value === null) return "–";
  if (percent || unit === "%") return `${value.toFixed(value < 10 ? 1 : 0)}%`;
  if (unit === "s" || unit === "sec") {
    const abs = Math.abs(value);
    return abs < 1 ? `${(value * 1000).toFixed(0)} ms` : `${value.toFixed(abs < 10 ? 1 : 0)} s`;
  }
  if (unit === "ms") return Math.abs(value) < 1000 ? `${value.toFixed(Math.abs(value) < 10 ? 1 : 0)} ms` : `${(value / 1000).toFixed(1)} s`;
  const abs = Math.abs(value);
  const text =
    abs >= 1e9 ? `${(value / 1e9).toFixed(1)}B`
    : abs >= 1e6 ? `${(value / 1e6).toFixed(1)}M`
    : abs >= 1e3 ? `${(value / 1e3).toFixed(1)}k`
    : abs >= 10 || abs === 0 ? value.toFixed(0)
    : value.toFixed(2);
  return unit && !["error", "err", "hit", "req"].includes(unit) ? `${text} ${unit}` : text;
}

function formatTime(ms: number, rangeMs: number): string {
  const date = new Date(ms);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return rangeMs > 86_400_000 ? `${date.toLocaleDateString([], { weekday: "short" })} ${time}` : time;
}

const RANGE_MS: Record<RangeKey, number> = {
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
  "2d": 172_800_000,
  "1w": 604_800_000,
};

// ---------- hooks ----------

function useSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

/** True once the element has scrolled near the viewport; stays true after. */
function useSeen<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || seen) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: "300px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}

function useDashboard() {
  const rpc = useRpc<typeof rpcContract>();
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    (refresh: boolean) => {
      rpc.call("dashboard_get", { refresh }).then(
        (result) => {
          setDashboard(result);
          setError(null);
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );
  useEffect(() => load(false), [load]);
  return { dashboard, error, reload: () => load(true) };
}

function useWidgetData(widgetId: string, enabled: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const { range, tick } = useView();
  const [data, setData] = useState<WidgetData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setLoading(true);
    rpc.call("widget_data", { widgetId, range }).then(
      (result) => {
        if (!live) return;
        setData(result);
        setError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!live) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, widgetId, range, tick, enabled]);
  return { data, error, loading };
}

// ---------- chart ----------

type Hover = { index: number; x: number; y: number } | null;

function TimeseriesChart({ data, widget }: { data: Extract<WidgetData, { kind: "timeseries" }>; widget: Widget }) {
  const { range } = useView();
  const [ref, { width, height }] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<Hover>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [uncapped, setUncapped] = useState(false);
  const { times } = data;
  const allPlotted = data.series.filter((s) => s.display !== "overlay");
  const plotted = allPlotted.filter((s) => !hidden.has(s.name));
  const overlays = data.series.filter((s) => s.display === "overlay");
  const bars = plotted.filter((s) => s.display === "bars");
  const lines = plotted.filter((s) => s.display !== "bars");
  const unit = plotted.find((s) => s.unit)?.unit ?? null;

  const geometry = useMemo(() => {
    const left = 44;
    const right = 6;
    const top = 6;
    const bottom = 18;
    const plotWidth = Math.max(10, width - left - right);
    const plotHeight = Math.max(10, height - top - bottom);
    // Bars stack per bucket; lines plot raw values.
    const stackTops = times.map((_, i) => bars.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
    const values = [...lines.flatMap((s) => s.values), ...stackTops].filter((v): v is number => v !== null);
    let min = values.length ? Math.min(...values) : 0;
    let max = values.length ? Math.max(...values) : 1;
    if (widget.yaxis?.includeZero !== false || bars.length) min = Math.min(0, min);
    if (widget.yaxis?.min !== null && widget.yaxis?.min !== undefined) min = widget.yaxis.min;
    if (widget.yaxis?.max !== null && widget.yaxis?.max !== undefined) max = widget.yaxis.max;
    // One spiky line (max hitting the 70 s timeout) flattens the rest. Leave out the
    // series with the highest peak and cap the axis just above what the others reach.
    let capped = false;
    if (!uncapped && lines.length > 2 && !bars.length) {
      const peak = (s: Series) => Math.max(0, ...s.values.filter((v): v is number => v !== null));
      const p98 = (s: Series) => {
        const sorted = s.values.filter((v): v is number => v !== null).sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length * 0.98)] ?? 0;
      };
      const tallest = lines.reduce((a, b) => (peak(b) > peak(a) ? b : a));
      const rest = Math.max(0, ...lines.filter((s) => s !== tallest).map(p98));
      if (rest > 0 && max > rest * 3) {
        max = rest * 1.3;
        capped = true;
      }
    }
    if (max === min) max = min + 1;
    const t0 = data.from;
    const t1 = data.to;
    const x = (time: number) => left + ((time - t0) / Math.max(1, t1 - t0)) * plotWidth;
    const y = (value: number) => top + plotHeight - ((value - min) / (max - min)) * plotHeight;
    return { left, top, plotWidth, plotHeight, min, max, x, y, t0, t1, capped };
  }, [width, height, times, bars, lines, widget.yaxis, data.from, data.to, uncapped]);
  const clipId = useId();

  const colorOf = (series: Series) => PALETTE[data.series.indexOf(series) % PALETTE.length]!;
  const { x, y, left, top, plotWidth, plotHeight } = geometry;
  const barWidth = Math.max(1, (plotWidth * data.interval) / Math.max(1, data.to - data.from) * 0.75);

  const linePath = (series: Series) => {
    let d = "";
    let pen = false;
    series.values.forEach((value, i) => {
      if (value === null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(times[i]!).toFixed(1)},${y(value).toFixed(1)}`;
      pen = true;
    });
    return d;
  };

  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (!times.length) return;
    const box = event.currentTarget.getBoundingClientRect();
    const px = event.clientX - box.left;
    const ratio = (px - left) / plotWidth;
    const target = geometry.t0 + ratio * (geometry.t1 - geometry.t0);
    let index = 0;
    for (let i = 1; i < times.length; i++) {
      if (Math.abs(times[i]! - target) < Math.abs(times[index]! - target)) index = i;
    }
    setHover({ index, x: px, y: event.clientY - box.top });
  };

  const ticks = [geometry.min, (geometry.min + geometry.max) / 2, geometry.max];
  const xTicks = [0.1, 0.5, 0.9].map((r) => geometry.t0 + r * (geometry.t1 - geometry.t0));

  const toggle = (name: string) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <div className="flex h-full w-full flex-col">
    <div ref={ref} className="relative min-h-0 w-full flex-1">
      {width > 0 && (
        <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} className="block">
          <defs>
            <clipPath id={clipId}>
              <rect x={left} y={top} width={plotWidth} height={plotHeight} />
            </clipPath>
          </defs>
          {ticks.map((tick, i) => (
            <g key={i}>
              <line x1={left} x2={left + plotWidth} y1={y(tick)} y2={y(tick)} stroke="var(--border)" strokeDasharray={i === 0 ? undefined : "2 3"} />
              <text x={left - 4} y={y(tick)} dy="0.32em" textAnchor="end" fontSize={10} fill="var(--muted-foreground)">
                {tick === 0 ? "0" : formatValue(tick, unit, widget.percent)}
              </text>
            </g>
          ))}
          {xTicks.map((time) => (
            <text key={time} x={x(time)} y={top + plotHeight + 13} textAnchor="middle" fontSize={10} fill="var(--muted-foreground)">
              {formatTime(time, RANGE_MS[range])}
            </text>
          ))}
          {overlays.flatMap((series) =>
            series.values.map((value, i) =>
              value ? (
                <line key={`${series.name}-${i}`} x1={x(times[i]!)} x2={x(times[i]!)} y1={top} y2={top + plotHeight} stroke="#a855f7" strokeOpacity={0.45} strokeDasharray="3 2">
                  <title>{`${value} deploy${value === 1 ? "" : "s"} at ${formatTime(times[i]!, RANGE_MS[range])}`}</title>
                </line>
              ) : null,
            ),
          )}
          {times.map((time, i) => {
            let base = 0;
            return bars.map((series) => {
              const value = series.values[i];
              if (!value) return null;
              const y0 = y(base);
              base += value;
              const y1 = y(base);
              return (
                <rect key={`${series.name}-${i}`} x={x(time) - barWidth / 2} y={Math.min(y0, y1)} width={barWidth} height={Math.max(0.5, Math.abs(y0 - y1))} fill={colorOf(series)} />
              );
            });
          })}
          <g clipPath={`url(#${clipId})`}>
            {lines.map((series) => (
              <path key={series.name} d={linePath(series)} fill="none" stroke={colorOf(series)} strokeWidth={1.4} strokeLinejoin="round" />
            ))}
          </g>
          {hover && (
            <line x1={x(times[hover.index]!)} x2={x(times[hover.index]!)} y1={top} y2={top + plotHeight} stroke="var(--foreground)" strokeOpacity={0.35} />
          )}
        </svg>
      )}
      {hover && <Tooltip data={data} hover={hover} width={width} colorOf={colorOf} widget={widget} hidden={hidden} />}
    </div>
      {(allPlotted.length > 1 || geometry.capped || uncapped) && (
        <div className="flex max-h-8 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 overflow-hidden pt-0.5 text-[10px] leading-tight">
          {allPlotted.length > 1 &&
            allPlotted.map((series) => (
              <button
                key={series.name}
                type="button"
                onClick={() => toggle(series.name)}
                className={cn("flex min-w-0 items-center gap-1", hidden.has(series.name) ? "text-muted-foreground/50 line-through" : "text-muted-foreground hover:text-foreground")}
              >
                <span className="size-2 shrink-0 rounded-sm" style={{ background: colorOf(series), opacity: hidden.has(series.name) ? 0.3 : 1 }} />
                <span className="max-w-32 truncate">{series.name}</span>
              </button>
            ))}
          {(geometry.capped || uncapped) && (
            <button type="button" onClick={() => setUncapped((v) => !v)} className="ml-auto text-primary hover:underline">
              {uncapped ? "Cap spikes" : "Spikes cut off, show all"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Tooltip({ data, hover, width, colorOf, widget, hidden }: { data: Extract<WidgetData, { kind: "timeseries" }>; hover: NonNullable<Hover>; width: number; colorOf: (s: Series) => string; widget: Widget; hidden: Set<string> }) {
  const { range } = useView();
  const rows = data.series
    .filter((s) => s.display !== "overlay" && !hidden.has(s.name))
    .map((series) => ({ series, value: series.values[hover.index] ?? null }))
    .filter((row) => row.value !== null)
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  const shown = rows.slice(0, 8);
  const flip = hover.x > width / 2;
  return (
    <div
      className="pointer-events-none absolute z-10 min-w-40 max-w-72 rounded-md border border-border bg-card px-2 py-1.5 text-[11px] shadow-md"
      style={{ top: 4, ...(flip ? { right: width - hover.x + 10 } : { left: hover.x + 10 }) }}
    >
      <div className="mb-1 text-muted-foreground">{formatTime(data.times[hover.index]!, RANGE_MS[range])}</div>
      {shown.length === 0 && <div className="text-muted-foreground">No data</div>}
      {shown.map(({ series, value }) => (
        <div key={series.name} className="flex items-center gap-1.5">
          <span className="size-2 shrink-0 rounded-sm" style={{ background: colorOf(series) }} />
          <span className="truncate">{series.name}</span>
          <span className="ml-auto pl-2 tabular-nums">{formatValue(value, series.unit, widget.percent)}</span>
        </div>
      ))}
      {rows.length > shown.length && <div className="text-muted-foreground">+{rows.length - shown.length} more</div>}
    </div>
  );
}

function ChangeTable({ data }: { data: Extract<WidgetData, { kind: "scalar" }> }) {
  // Datadog's change widget: formulas are [before, present]; show present and the delta.
  const beforeIndex = data.valueNames.findIndex((name) => /before|ago/.test(name));
  const presentIndex = data.valueNames.findIndex((_, i) => i !== beforeIndex);
  const rows = data.rows
    .map((row) => {
      const present = row.values[presentIndex === -1 ? 0 : presentIndex] ?? null;
      const before = beforeIndex === -1 ? null : row.values[beforeIndex] ?? null;
      return { group: row.group.join(" · "), present, delta: present !== null && before !== null ? present - before : null };
    })
    .sort((a, b) => (b.present ?? 0) - (a.present ?? 0));
  return (
    <div className="h-full overflow-auto text-xs">
      <table className="w-full">
        <tbody>
          {rows.map((row) => (
            <tr key={row.group} className="border-b border-border/50">
              <td className="truncate py-1 pr-2">{row.group}</td>
              <td className="py-1 text-right tabular-nums">{formatValue(row.present, null)}</td>
              <td
                className={cn(
                  "w-20 py-1 text-right tabular-nums",
                  row.delta && row.delta > 0 ? "text-red-500" : row.delta && row.delta < 0 ? "text-green-600" : "text-muted-foreground",
                )}
              >
                {row.delta === null ? "" : `${row.delta > 0 ? "+" : ""}${formatValue(row.delta, null)}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- widgets ----------

function NoteContent({ content }: { content: string }) {
  // Notes are markdown; draw links and bare URLs, drop the rest of the markup.
  const parts: ReactNode[] = [];
  const pattern = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/\S+)/g;
  let last = 0;
  for (const match of content.matchAll(pattern)) {
    parts.push(content.slice(last, match.index).replace(/[*_#`]/g, ""));
    const href = match[2] ?? match[3]!;
    const label = match[1] ?? href.replace(/^https?:\/\/[^/]+/, "").replace(/\/$/, "") ?? href;
    parts.push(
      <UrlLink key={match.index} href={href} className="text-primary underline-offset-4 hover:underline">
        {label}
      </UrlLink>,
    );
    last = match.index + match[0].length;
  }
  parts.push(content.slice(last).replace(/[*_#`]/g, ""));
  return <div className="flex h-full items-center justify-center px-2 text-center text-sm font-medium">{parts}</div>;
}

function WidgetCard({ widget, dashboardUrl, style }: { widget: Widget; dashboardUrl: string; style: React.CSSProperties }) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const queried = widget.supported && widget.type !== "note";
  const { data, error, loading } = useWidgetData(widget.id, queried && seen);
  const errors = error ? [error] : data && data.kind !== "none" ? data.errors : [];
  const empty = data?.kind === "timeseries" && data.series.length === 0 && errors.length === 0;

  if (widget.type === "note") {
    return (
      <div ref={ref} style={style} className="min-w-0 overflow-hidden rounded-md bg-muted/40">
        <NoteContent content={widget.content ?? ""} />
      </div>
    );
  }
  return (
    <div ref={ref} style={style} className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-card p-2">
      <div className="mb-1 flex items-center gap-1.5 text-xs font-medium">
        <span className="truncate">{widget.title || (widget.type === "hostmap" ? "Host map" : widget.type)}</span>
        {loading && <span aria-label="Loading" className="size-2.5 animate-spin rounded-full border border-muted-foreground/40 border-t-muted-foreground" />}
      </div>
      <div className="relative min-h-0 flex-1">
        {!widget.supported ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-xs text-muted-foreground">
            <span>{widget.type === "hostmap" ? "Host maps" : `"${widget.type}" widgets`} are not drawn here.</span>
            <UrlLink href={dashboardUrl} className="text-primary hover:underline">
              Open in Datadog
            </UrlLink>
          </div>
        ) : errors.length > 0 ? (
          <div className="h-full overflow-auto text-xs text-destructive">{errors.join(" ")}</div>
        ) : empty ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">No data in this range</div>
        ) : data?.kind === "timeseries" ? (
          <TimeseriesChart data={data} widget={widget} />
        ) : data?.kind === "scalar" ? (
          <ChangeTable data={data} />
        ) : null}
      </div>
    </div>
  );
}

function WidgetGrid({ widgets, narrow, dashboardUrl }: { widgets: Widget[]; narrow: boolean; dashboardUrl: string }) {
  const ordered = [...widgets].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
  // A row holding only notes (stack name headers) is one line tall, not a full graph row.
  const rowCount = Math.max(0, ...widgets.map((w) => w.layout.y + w.layout.h));
  const rows = Array.from({ length: rowCount }, (_, r) => {
    const covering = widgets.filter((w) => w.layout.y <= r && r < w.layout.y + w.layout.h);
    if (covering.length === 0) return "0px";
    return covering.every((w) => w.type === "note") ? `${NOTE_ROW_PX}px` : `${ROW_PX}px`;
  });
  return (
    <div
      className="grid gap-2"
      style={narrow ? { gridTemplateColumns: "1fr" } : { gridTemplateColumns: "repeat(12, minmax(0, 1fr))", gridTemplateRows: rows.join(" ") }}
    >
      {ordered.map((widget) => {
        const { x, y, w, h } = widget.layout;
        const style: React.CSSProperties = narrow
          ? { height: widget.type === "note" ? NOTE_ROW_PX : Math.max(170, h * ROW_PX) }
          : { gridColumn: `${x + 1} / span ${w}`, gridRow: `${y + 1} / span ${h}` };
        return <WidgetCard key={widget.id} widget={widget} dashboardUrl={dashboardUrl} style={style} />;
      })}
    </div>
  );
}

/** Top level: groups stack in a column; loose widgets between them share a grid. */
function DashboardBody({ widgets, narrow, dashboardUrl }: { widgets: Widget[]; narrow: boolean; dashboardUrl: string }) {
  const ordered = [...widgets].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
  const blocks: Array<Widget | Widget[]> = [];
  for (const widget of ordered) {
    const last = blocks[blocks.length - 1];
    if (widget.type === "group") blocks.push(widget);
    else if (Array.isArray(last)) last.push(widget);
    else blocks.push([widget]);
  }
  return (
    <div className="flex flex-col gap-5">
      {blocks.map((block) =>
        Array.isArray(block) ? (
          <WidgetGrid key={block[0]!.id} widgets={block} narrow={narrow} dashboardUrl={dashboardUrl} />
        ) : (
          <Group key={block.id} widget={block} narrow={narrow} dashboardUrl={dashboardUrl} />
        ),
      )}
    </div>
  );
}

function Group({ widget, narrow, dashboardUrl }: { widget: Widget; narrow: boolean; dashboardUrl: string }) {
  const { collapsed } = useView();
  const closed = collapsed.includes(widget.id);
  const toggle = () =>
    setState({ collapsed: closed ? collapsed.filter((id) => id !== widget.id) : [...collapsed, widget.id] });
  return (
    <section className="min-w-0">
      <button type="button" onClick={toggle} className="mb-2 flex w-full items-center gap-1.5 text-left text-sm font-semibold">
        <Icon name={closed ? "ChevronRight" : "ChevronDown"} className="size-4 text-muted-foreground" />
        {widget.title || "Group"}
      </button>
      {!closed && <WidgetGrid widgets={widget.children ?? []} narrow={narrow} dashboardUrl={dashboardUrl} />}
    </section>
  );
}

function Toolbar({ dashboard, onReload }: { dashboard: Dashboard | null; onReload: () => void }) {
  const { range, tick } = useView();
  return (
    <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 border-b border-border bg-background/95 px-3 py-2 backdrop-blur">
      <div className="min-w-0 truncate text-sm font-semibold">{dashboard?.title ?? "Datadog"}</div>
      <div className="ml-auto flex items-center gap-1">
        {RANGE_KEYS.map((key) => (
          <Button key={key} size="sm" variant="ghost" aria-pressed={key === range} className="h-7 px-2" onClick={() => setState({ range: key })}>
            {key}
          </Button>
        ))}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2"
          aria-label="Refresh now (it also refreshes every minute)"
          onClick={() => {
            onReload();
            setState({ tick: tick + 1 });
          }}
        >
          <Icon name="ArrowReloadHorizontal" fallback="RotateCcw" className="size-3.5" />
        </Button>
        {dashboard && (
          <UrlLink href={dashboard.url} className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-state-hover" title="Open in Datadog">
            <Icon name="ExternalLink" className="size-3.5" />
          </UrlLink>
        )}
      </div>
    </div>
  );
}

function DashboardView() {
  useAutoRefresh();
  const { dashboard, error, reload } = useDashboard();
  const [ref, { width }] = useSize<HTMLDivElement>();
  const narrow = width > 0 && width < 720;
  return (
    <div ref={ref} className="h-full overflow-y-auto">
      <Toolbar dashboard={dashboard} onReload={reload} />
      <div className="p-3">
        {error ? (
          <div className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">{error}</div>
        ) : !dashboard ? (
          <div className="text-sm text-muted-foreground">Loading dashboard…</div>
        ) : (
          <DashboardBody widgets={dashboard.widgets} narrow={narrow} dashboardUrl={dashboard.url} />
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "stacks",
    title: "Stacks",
    icon: "ChartColumn",
    path: "stacks",
    component: DashboardView,
  });
  app.slots.experimental_tab({
    id: "stacks",
    context: { kind: "thread" },
    availability: "action",
    title: "Stacks",
    icon: "ChartColumn",
    layout: "flush",
    component: DashboardView,
  });
});
