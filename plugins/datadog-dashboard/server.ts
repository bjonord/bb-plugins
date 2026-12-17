// bb-plugin-datadog-dashboard: draws a Datadog dashboard inside bb.
//
// Datadog refuses to be framed (x-frame-options: SAMEORIGIN), so instead of an
// iframe the server reads the dashboard definition and runs each widget's
// queries through the `pup` CLI, which already holds the user's Datadog login.
// The frontend only ever names a widget id; the queries themselves come from
// the dashboard definition, never from the browser.
import { execFile } from "node:child_process";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const RANGES = {
  "1h": 3_600_000,
  "4h": 4 * 3_600_000,
  "1d": 86_400_000,
  "2d": 2 * 86_400_000,
  "1w": 7 * 86_400_000,
} as const;
export type RangeKey = keyof typeof RANGES;
const rangeSchema = z.enum(Object.keys(RANGES) as [RangeKey, ...RangeKey[]]);

const layoutSchema = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
type WidgetNode = {
  id: string;
  type: string;
  title: string;
  layout: z.infer<typeof layoutSchema>;
  /** Drawn by this plugin; otherwise a placeholder that links to Datadog. */
  supported: boolean;
  content?: string;
  yaxis?: { min: number | null; max: number | null; includeZero: boolean };
  percent?: boolean;
  children?: WidgetNode[];
};
const widgetSchema: z.ZodType<WidgetNode> = z.lazy(() =>
  z.object({
    id: z.string(),
    type: z.string(),
    title: z.string(),
    layout: layoutSchema,
    supported: z.boolean(),
    content: z.string().optional(),
    yaxis: z
      .object({ min: z.number().nullable(), max: z.number().nullable(), includeZero: z.boolean() })
      .optional(),
    percent: z.boolean().optional(),
    children: z.array(widgetSchema).optional(),
  }),
);
export type Widget = WidgetNode;

const dashboardSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  widgets: z.array(widgetSchema),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

const seriesSchema = z.object({
  name: z.string(),
  display: z.enum(["line", "bars", "area", "overlay"]),
  values: z.array(z.number().nullable()),
  unit: z.string().nullable(),
});
const widgetDataSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("timeseries"),
    from: z.number(),
    to: z.number(),
    interval: z.number(),
    times: z.array(z.number()),
    series: z.array(seriesSchema),
    errors: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("scalar"),
    groupNames: z.array(z.string()),
    valueNames: z.array(z.string()),
    rows: z.array(z.object({ group: z.array(z.string()), values: z.array(z.number().nullable()) })),
    errors: z.array(z.string()),
  }),
  z.object({ kind: z.literal("none") }),
]);
export type WidgetData = z.infer<typeof widgetDataSchema>;
export type Series = z.infer<typeof seriesSchema>;

export const rpcContract = defineRpcContract({
  dashboard_get: {
    input: z.object({ refresh: z.boolean().default(false) }),
    output: dashboardSchema,
  },
  widget_data: {
    input: z.object({ widgetId: z.string().max(40), range: rangeSchema }),
    output: widgetDataSchema,
  },
});

// Raw Datadog shapes, parsed loosely: only the fields we read.
type RawQuery = Record<string, unknown> & { name?: string };
type RawFormula = { formula: string; alias?: string; number_format?: { unit?: { unit_name?: string } } };
type RawRequest = {
  queries?: RawQuery[];
  formulas?: RawFormula[];
  display_type?: string;
};
type RawWidget = {
  id: number | string;
  layout?: { x: number; y: number; width: number; height: number };
  definition: Record<string, unknown> & {
    type: string;
    title?: string;
    widgets?: RawWidget[];
    requests?: RawRequest[] | Record<string, unknown>;
  };
};
type RawSeries = {
  group_tags?: string[];
  query_index?: number;
  unit?: Array<{ short_name?: string } | null> | null;
};
type TimeseriesResponse = {
  data?: { attributes?: { times?: number[]; values?: (number | null)[][]; series?: RawSeries[] } };
  errors?: string[];
};
type ScalarResponse = {
  data?: { attributes?: { columns?: Array<{ name: string; type: string; values: unknown[] }> } };
  errors?: string[];
};

const DRAWN = new Set(["timeseries", "change", "query_value", "note", "group"]);
const num = (value: unknown): number | null => {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

function normalize(raw: RawWidget, index: number): Widget {
  const def = raw.definition;
  const requests = Array.isArray(def.requests) ? def.requests : [];
  const yaxis = def.yaxis as { min?: string; max?: string; include_zero?: boolean } | undefined;
  return {
    id: String(raw.id),
    type: def.type,
    title: def.title ?? "",
    layout: raw.layout
      ? { x: raw.layout.x, y: raw.layout.y, w: raw.layout.width, h: raw.layout.height }
      : { x: 0, y: index, w: 12, h: 2 },
    supported: DRAWN.has(def.type),
    content: typeof def.content === "string" ? def.content : undefined,
    yaxis: yaxis
      ? { min: num(yaxis.min), max: num(yaxis.max), includeZero: yaxis.include_zero ?? true }
      : undefined,
    percent: requests.some((r) =>
      (r.formulas ?? []).some((f) => f.number_format?.unit?.unit_name === "percent"),
    ),
    children: def.widgets?.map(normalize),
  };
}

function findWidget(widgets: RawWidget[], id: string): RawWidget | null {
  for (const widget of widgets) {
    if (String(widget.id) === id) return widget;
    const inner = widget.definition.widgets ? findWidget(widget.definition.widgets, id) : null;
    if (inner) return inner;
  }
  return null;
}

/** Pick a bucket size giving at most about 150 points, never under a minute. */
function intervalFor(rangeMs: number): number {
  const steps = [60, 120, 300, 600, 1200, 1800, 3600, 7200, 14400].map((s) => s * 1000);
  return steps.find((step) => rangeMs / step <= 150) ?? steps[steps.length - 1]!;
}

function seriesDisplay(raw: string | undefined): Series["display"] {
  return raw === "bars" || raw === "area" || raw === "overlay" ? raw : "line";
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    dashboardId: {
      type: "string",
      label: "Dashboard id",
      description: "The id in the dashboard URL (app.datadoghq.com/dashboard/<id>/...), such as abc-123-xyz.",
      default: "",
    },
    site: {
      type: "string",
      label: "Datadog site",
      description: "Used for the Open in Datadog link, such as app.datadoghq.eu for the EU site.",
      default: "app.datadoghq.com",
    },
    pupPath: {
      type: "string",
      label: "pup binary",
      description: "Path to the pup CLI, which holds the Datadog login.",
      default: "/opt/homebrew/bin/pup",
    },
  });
  const { dashboardId, site, pupPath } = await settings.get();

  // At most three pup processes at a time; the dashboard has about 40
  // widgets, and Datadog rate-limits bursts of metric queries.
  let running = 0;
  const waiting: Array<() => void> = [];
  function runPup(args: string[], input?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        pupPath,
        args,
        {
          timeout: 30_000,
          maxBuffer: 20 * 1024 * 1024,
          env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH ?? ""}` },
        },
        (error, stdout, stderr) => {
          if (error) {
            const code = (error as { code?: unknown }).code;
            const detail = [stderr, stdout]
              .map((text) => text.trim())
              .filter(Boolean)
              .join(" ")
              .split("\n")
              .slice(0, 4)
              .join(" ")
              .slice(0, 400);
            reject(Object.assign(new Error(detail || `pup exited with ${String(code)}`), { exitCode: code }));
            return;
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error(`pup returned non-JSON output: ${stdout.slice(0, 200)}`));
          }
        },
      );
      if (input !== undefined) child.stdin?.end(input);
    });
  }
  const isAuth = (message: string) => /\b401\b|\b403\b|unauthori|not logged in|expired/i.test(message);
  async function pup(args: string[], input?: string): Promise<unknown> {
    while (running >= 3) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await runPup(args, input);
        } catch (cause) {
          const message = errorText(cause);
          bb.log.warn(`pup ${args.slice(0, 4).join(" ")} failed (attempt ${attempt + 1}): ${message}`);
          if (isAuth(message)) throw new Error(`Datadog login failed. Run \`pup auth login\`. (${message})`);
          if (attempt >= 2) throw new Error(message);
          await new Promise((resolve) => setTimeout(resolve, 800 * 3 ** attempt + Math.random() * 400));
        }
      }
    } finally {
      running--;
      waiting.shift()?.();
    }
  }

  let definition: { at: number; raw: RawWidget[]; dashboard: Dashboard } | null = null;
  async function loadDashboard(refresh: boolean) {
    if (!refresh && definition && Date.now() - definition.at < 10 * 60_000) return definition;
    if (dashboardId.trim() === "") {
      throw new Error("No dashboard chosen yet. Set Dashboard id in this plugin's settings (bb plugin config datadog-dashboard set dashboardId <id>).");
    }
    const response = (await pup(["dashboards", "get", dashboardId])) as Record<string, unknown>;
    const body = (response.data ?? response) as { title?: string; widgets?: RawWidget[] };
    const raw = body.widgets ?? [];
    definition = {
      at: Date.now(),
      raw,
      dashboard: {
        id: dashboardId,
        title: body.title ?? dashboardId,
        url: `https://${site}/dashboard/${dashboardId}`,
        // RPC results must be plain JSON: drop the optional fields left undefined.
        widgets: JSON.parse(JSON.stringify(raw.map(normalize))) as Widget[],
      },
    };
    return definition;
  }

  async function timeseries(raw: RawWidget, rangeMs: number): Promise<WidgetData> {
    const to = Date.now();
    const from = to - rangeMs;
    const interval = intervalFor(rangeMs);
    const requests = (raw.definition.requests as RawRequest[]).filter((r) => r.queries?.length);
    const errors: string[] = [];
    type Collected = Omit<Series, "values"> & { points: Map<number, number | null> };
    // Several requests with one formula each (p50, p75, ... max) need the formula
    // text as their name, or every line is called after the widget title.
    const formulaCount = requests
      .filter((r) => r.display_type !== "overlay")
      .reduce((sum, r) => sum + (r.formulas?.length || r.queries!.length), 0);
    const perRequest: Collected[][] = await Promise.all(
      requests.map(async (request) => {
        const formulas = request.formulas?.length
          ? request.formulas.map((f) => ({ formula: f.formula }))
          : request.queries!.map((q) => ({ formula: q.name ?? "query1" }));
        try {
          const response = (await pup(
            ["api", "-X", "POST", "v2/query/timeseries", "--input", "-"],
            JSON.stringify({
              data: {
                type: "timeseries_request",
                attributes: { from, to, interval, queries: request.queries, formulas },
              },
            }),
          )) as TimeseriesResponse;
          if (response.errors?.length) throw new Error(response.errors.join("; "));
          const attributes = response.data?.attributes ?? {};
          const times = attributes.times ?? [];
          return (attributes.series ?? []).map((series, index) => {
            const formula = request.formulas?.[series.query_index ?? 0];
            const tags = (series.group_tags ?? []).map((tag) => tag.replace(/^[^:]+:/, "")).join(", ");
            // Alias wins; the formula text only names a series when it is the
            // sole way to tell several ungrouped formulas apart.
            const label =
              formula?.alias ??
              (formula && !tags && formulaCount > 1 ? formula.formula : undefined);
            const values = attributes.values?.[index] ?? [];
            return {
              name: [label, tags].filter(Boolean).join(" ") || raw.definition.title || "value",
              display: seriesDisplay(request.display_type),
              unit: series.unit?.[0]?.short_name ?? null,
              points: new Map(times.map((time, i) => [time, values[i] ?? null])),
            };
          });
        } catch (cause) {
          errors.push(errorText(cause));
          return [];
        }
      }),
    );
    const collected = perRequest.flat();
    const times = [...new Set(collected.flatMap((s) => [...s.points.keys()]))].sort((a, b) => a - b);
    return {
      kind: "timeseries",
      from,
      to,
      interval,
      times,
      series: collected.map(({ points, ...rest }) => ({
        ...rest,
        values: times.map((time) => points.get(time) ?? null),
      })),
      errors,
    };
  }

  async function scalar(raw: RawWidget, rangeMs: number): Promise<WidgetData> {
    const to = Date.now();
    const request = (raw.definition.requests as RawRequest[])[0];
    if (!request?.queries?.length) return { kind: "none" };
    try {
      const response = (await pup(
        ["api", "-X", "POST", "v2/query/scalar", "--input", "-"],
        JSON.stringify({
          data: {
            type: "scalar_request",
            attributes: { from: to - rangeMs, to, queries: request.queries, formulas: request.formulas },
          },
        }),
      )) as ScalarResponse;
      if (response.errors?.length) throw new Error(response.errors.join("; "));
      const columns = response.data?.attributes?.columns ?? [];
      const groups = columns.filter((c) => c.type === "group");
      const numbers = columns.filter((c) => c.type === "number");
      const count = Math.max(0, ...columns.map((c) => c.values.length));
      return {
        kind: "scalar",
        groupNames: groups.map((c) => c.name),
        valueNames: numbers.map((c) => c.name),
        rows: Array.from({ length: count }, (_, i) => ({
          group: groups.map((c) => {
            const value = c.values[i];
            return Array.isArray(value) ? value.join(",") : String(value ?? "");
          }),
          values: numbers.map((c) => num(c.values[i])),
        })),
        errors: [],
      };
    } catch (cause) {
      return { kind: "scalar", groupNames: [], valueNames: [], rows: [], errors: [errorText(cause)] };
    }
  }

  // Short cache so several open views and quick range flips share one query.
  const cache = new Map<string, { at: number; data: Promise<WidgetData> }>();
  async function widgetData(widgetId: string, range: RangeKey): Promise<WidgetData> {
    const key = `${widgetId}|${range}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.data;
    const { raw } = await loadDashboard(false);
    const widget = findWidget(raw, widgetId);
    if (!widget || !Array.isArray(widget.definition.requests)) return { kind: "none" };
    const rangeMs = RANGES[range];
    const type = widget.definition.type;
    const data =
      type === "timeseries"
        ? timeseries(widget, rangeMs)
        : type === "change" || type === "query_value"
          ? scalar(widget, rangeMs)
          : Promise.resolve<WidgetData>({ kind: "none" });
    cache.set(key, { at: Date.now(), data });
    data.catch(() => cache.delete(key));
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return data;
  }

  bb.rpc.register(rpcContract, {
    dashboard_get: async ({ refresh }) => (await loadDashboard(refresh)).dashboard,
    widget_data: ({ widgetId, range }) => widgetData(widgetId, range),
  });
}
