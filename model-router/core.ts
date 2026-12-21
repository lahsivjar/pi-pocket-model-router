/**
 * Model router core: dynamic provider/model discovery, pluggable async quota collection,
 * persistent mypriors.com (MIT) benchmark cache, authoritative metadata fallback,
 * and quality-first deterministic scoring. Erasable TypeScript only.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ALL_TASKS = [
    "explore",
    "triage",
    "mechanical-edit",
    "code-review",
    "architecture",
    "summarize",
] as const;

export type TaskType = (typeof ALL_TASKS)[number];
export type QuotaPressure = "normal" | "conserve" | "critical" | "unavailable" | "unknown";
export type ProviderStatus = "ok" | "degraded" | "rate-limited" | "auth-expired" | "offline" | "unknown";
export type ModelTier = "local" | "economy" | "standard" | "flagship";
export type CostSource = "local" | "provider-price" | "priors-estimate" | "override" | "unknown";

const VALID_STATUSES = new Set<string>(["ok", "degraded", "rate-limited", "auth-expired", "offline", "unknown"]);
const VALID_PRESSURES = new Set<string>(["normal", "conserve", "critical", "unavailable", "unknown"]);
const VALID_TIERS = new Set<string>(["local", "economy", "standard", "flagship"]);
const MAX_FETCH_BYTES = 256 * 1024;
const MAX_CONTEXT_TOKENS = 10_000_000;
const PARTIAL_BENCH_RETRY_MS = 7 * 86_400_000;
const OAUTH_MIN_POLL_MS = 5 * 60_000;
const OAUTH_FORCE_COOLDOWN_MS = 30_000;
const OAUTH_429_BASE_BACKOFF_MS = 5 * 60_000;
const OAUTH_429_MAX_BACKOFF_MS = 30 * 60_000;

export const DEFAULT_PRIORS_INDEX = {
    strictness: 0,
    releasedAfter: "",
    weights: {
        "aa-frontiercode-2-0": 35,
        "aa-terminalbench-v4-1": 35,
        "aa-automationbench-aa": 15,
        "aa-artificial-analysis-long-context-reasoning": 15,
    },
} as const;

export interface ProviderQuota {
    readonly provider: string;
    readonly status: ProviderStatus;
    readonly pressure: QuotaPressure;
    readonly usedPercent?: number;
    readonly spentUsd?: number;
    readonly limitUsd?: number;
    readonly resetAt?: string;
    readonly windows?: readonly { readonly label: string; readonly usedPercent: number; readonly resetAt?: string }[];
    readonly topModels?: readonly { readonly model: string; readonly costUsd: number }[];
    readonly cacheReadRatio?: number;
    readonly blockedModels?: readonly string[];
    readonly rateLimitedModels?: readonly string[];
    readonly note?: string;
    readonly fetchedAt: number;
}

export interface HostModelMeta {
    readonly thinkingLevels?: readonly string[];
    readonly contextWindow?: number;
    readonly cost?: { readonly input: number; readonly output: number };
}

export interface BenchmarkRecord {
    readonly indexScore?: number;
    readonly measuredPct?: number;
    readonly costPerTaskUsd?: number;
    readonly outputSpeedTps?: number;
    readonly effort?: string;
    readonly matchedModel?: string;
    readonly fetchedAt: number;
    readonly missing?: boolean;
}

export interface QuotaAdapter {
    readonly name?: string;
    collect(opts: { readonly force?: boolean; readonly signal?: AbortSignal }): Promise<Record<string, ProviderQuota>>;
}

export interface QuotaSnapshot {
    readonly providers: Record<string, ProviderQuota>;
    readonly discoveredModels: readonly string[];
    readonly discoveredModelMeta: Record<string, HostModelMeta>;
    readonly localProviders: readonly string[];
    readonly fetchedAt: number;
}

export interface ModelProfile {
    readonly spec: string;
    readonly provider: string;
    readonly modelId: string;
    readonly tier: ModelTier;
    readonly contextWindow: number;
    readonly costScore: number;
    readonly costSource: CostSource;
    readonly speedScore: number;
    readonly thinkingLevels: readonly string[];
    readonly taskScores: Record<TaskType, number>;
    readonly benchmark?: BenchmarkRecord;
    readonly notes?: string;
}

export interface RouterOverrides {
    readonly cacheTtlMs?: number;
    readonly providerSoftBudgetsUsd?: Record<string, number>;
    readonly preferProviders?: readonly string[];
    readonly models?: Record<string, Partial<ModelProfile>>;
}

export interface ModelRecommendation {
    readonly spec: string;
    readonly provider: string;
    readonly tier: ModelTier;
    readonly costSource: CostSource;
    readonly score: number;
    readonly contextWindow: number;
    readonly recommendedThinking?: string;
    readonly pressure: QuotaPressure;
    readonly usedPercent?: number;
    readonly reasons: readonly string[];
    readonly warnings: readonly string[];
}

export interface RouteResult {
    readonly task: TaskType;
    readonly contextTokens: number;
    readonly subagentOnly: boolean;
    readonly top: ModelRecommendation | null;
    readonly alternatives: readonly ModelRecommendation[];
    readonly excluded: readonly { readonly spec: string; readonly reason: string }[];
    readonly note?: string;
    readonly quotaFetchedAt: number;
}

export const isTaskType = (v: string): v is TaskType => (ALL_TASKS as readonly string[]).includes(v);

export const sanitizeContextTokens = (raw: unknown, fallback = 32_000): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), MAX_CONTEXT_TOKENS) : fallback;
};

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const clampPct = (n: number) => clamp(Math.round(n * 10) / 10, 0, 100);
const finiteNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const cleanStr = (v: unknown, max = 200): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
const isPlainObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isSafeKey = (k: string) => k !== "__proto__" && k !== "constructor" && k !== "prototype";
const safeEntries = (v: unknown): [string, unknown][] =>
    isPlainObj(v) ? Object.entries(v).filter(([k]) => isSafeKey(k)) : [];

const cleanStrList = (v: unknown, maxItems = 50, maxLen = 120): string[] | undefined =>
    Array.isArray(v)
        ? v.flatMap((x) => {
              const s = cleanStr(x, maxLen);
              return s ? [s] : [];
          }).slice(0, maxItems)
        : undefined;

export const toIso = (v: unknown): string | undefined => {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d{10,13}$/.test(v) ? Number(v) : NaN;
    const ms = Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : typeof v === "string" ? Date.parse(v) : NaN;
    if (!Number.isFinite(ms)) return undefined;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

// ── Priors (mypriors.com, MIT) Persistent Benchmark Cache ────────────────────

export function normalizeForPriorsLookup(modelId: string): string {
    const tail = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
    return tail
        .replace(/(?:-(?:[2-8]bit|q[2-8]_[a-z0-9_]+|fp16|bf16|gguf|mlx|mtp|text|instruct|it))+$/gi, "")
        .replace(/(\d)p(\d)/gi, "$1.$2")
        .trim();
}

const canonicalKey = (s: string) =>
    s.toLowerCase().replace(/^(?:claude|openai|google|meta|anthropic|alibaba|zhipu|moonshot)[-_ ]+/i, "").replace(/[^a-z0-9]+/g, "");

const tokensOf = (s: string) =>
    s.toLowerCase().replace(/(\d+)\.(\d+)/g, "$1 $2").replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((t) => t && t !== "claude" && t !== "chat" && t !== "preview");

export function matchPriorsRow(queryName: string, rows: readonly Record<string, unknown>[]): BenchmarkRecord | null {
    const qCanon = canonicalKey(queryName);
    const qTokens = tokensOf(queryName);
    if (!qCanon || !qTokens.length) return null;

    let bestRow: Record<string, unknown> | null = null;
    let bestScore = 0;

    for (const row of rows) {
        if (!isPlainObj(row)) continue;
        const model = cleanStr(row.model, 120);
        if (!model) continue;
        let score = 0;
        if (canonicalKey(model) === qCanon) {
            score = 100;
        } else {
            const rTokens = tokensOf(model);
            const rSet = new Set(rTokens);
            const matched = qTokens.filter((t) => rSet.has(t)).length;
            const diff = Math.abs(rTokens.length - qTokens.length);
            if (matched === qTokens.length && diff === 0) score = 95;
            else if (matched === qTokens.length && matched >= 2) score = 80 - diff * 5;
            else if (matched === rTokens.length && matched >= 2) score = 75 - diff * 5;
        }
        if (score > bestScore) {
            bestScore = score;
            bestRow = row;
        }
    }

    const indexScore = bestRow && bestScore >= 70 ? finiteNum(bestRow["Index score"]) : undefined;
    if (!bestRow || indexScore === undefined) return null;
    return {
        indexScore: Math.round(indexScore * 100) / 100,
        measuredPct: finiteNum(bestRow.measuredPct),
        costPerTaskUsd: finiteNum(bestRow["Cost per task"]),
        outputSpeedTps: finiteNum(bestRow["Output speed"]),
        effort: cleanStr(bestRow.effort, 20),
        matchedModel: cleanStr(bestRow.model, 100),
        fetchedAt: Date.now(),
    };
}

const benchCachePath = (dataDir: string) => join(dataDir, "x.model-router", "benchmarks.json");

async function readBenchCache(dataDir: string, indexKey: string): Promise<Record<string, BenchmarkRecord>> {
    const out: Record<string, BenchmarkRecord> = Object.create(null);
    const raw = await readJson(benchCachePath(dataDir));
    if (raw?.version !== 1 || raw.indexKey !== indexKey) return out;
    for (const [k, v] of safeEntries(raw.entries)) {
        if (!isPlainObj(v)) continue;
        const fetchedAt = finiteNum(v.fetchedAt);
        if (fetchedAt === undefined) continue;
        out[k] = {
            ...(finiteNum(v.indexScore) !== undefined ? { indexScore: finiteNum(v.indexScore) } : {}),
            ...(finiteNum(v.measuredPct) !== undefined ? { measuredPct: finiteNum(v.measuredPct) } : {}),
            ...(finiteNum(v.costPerTaskUsd) !== undefined ? { costPerTaskUsd: finiteNum(v.costPerTaskUsd) } : {}),
            ...(finiteNum(v.outputSpeedTps) !== undefined ? { outputSpeedTps: finiteNum(v.outputSpeedTps) } : {}),
            ...(cleanStr(v.effort, 20) ? { effort: cleanStr(v.effort, 20) } : {}),
            ...(cleanStr(v.matchedModel, 100) ? { matchedModel: cleanStr(v.matchedModel, 100) } : {}),
            ...(v.missing === true ? { missing: true } : {}),
            fetchedAt,
        };
    }
    return out;
}

let memBenchKey = "";
let memBenchEntries: Record<string, BenchmarkRecord> | null = null;

export async function resolvePriorsBenchmarks(opts: {
    dataDir: string;
    modelIds: readonly string[];
    priorsIndex?: string;
    enabled?: boolean;
    persist?: boolean;
    force?: boolean;
    signal?: AbortSignal;
}): Promise<Record<string, BenchmarkRecord>> {
    if (opts.enabled === false) return {};
    const now = Date.now();
    const customIndex = cleanStr(opts.priorsIndex, 160);
    const indexKey = customIndex || "coding-default-v1";
    const fullCacheKey = `${opts.dataDir}|${indexKey}`;

    if (!memBenchEntries || memBenchKey !== fullCacheKey) {
        memBenchEntries = await readBenchCache(opts.dataDir, indexKey);
        memBenchKey = fullCacheKey;
    }

    const entries = memBenchEntries;
    const isFresh = (e?: BenchmarkRecord) =>
        Boolean(e && ((!e.missing && (e.measuredPct ?? 0) >= 100 && e.indexScore !== undefined) || now - e.fetchedAt < PARTIAL_BENCH_RETRY_MS));
    const toFetch = [...new Set(opts.modelIds.map(normalizeForPriorsLookup).filter((s) => s.length >= 2 && isSafeKey(s)))].filter((id) =>
        opts.force ? !entries[id] || entries[id].missing || (entries[id].measuredPct ?? 0) < 100 : !isFresh(entries[id]),
    );
    if (!toFetch.length) return entries;

    const res = await fetchJson(
        "https://mypriors.com/api/tools/query_data",
        {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ metrics: ["index", "cost", "speed"], models: toFetch.slice(0, 100), efforts: "best", index: customIndex || DEFAULT_PRIORS_INDEX }),
        },
        6000,
        opts.signal,
    );
    if (!res.ok || !Array.isArray(res.data?.rows) || opts.signal?.aborted) return entries;

    const rows = res.data.rows.filter(isPlainObj).slice(0, 500);
    let changed = false;
    for (const id of toFetch.slice(0, 100)) {
        const matched = matchPriorsRow(id, rows);
        if (matched) {
            entries[id] = { ...matched, fetchedAt: now };
            changed = true;
        } else if (!entries[id] || entries[id].missing) {
            entries[id] = { missing: true, fetchedAt: now };
            changed = true;
        }
    }
    if (changed && opts.persist !== false) {
        try {
            const file = benchCachePath(opts.dataDir);
            const tmp = `${file}.${process.pid}.${now}.tmp`;
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            await writeFile(tmp, JSON.stringify({ version: 1, indexKey, entries }, null, 2) + "\n", { mode: 0o600 });
            await rename(tmp, file);
        } catch {}
    }
    return entries;
}

// ── Quality-First Authoritative Model Profiling ──────────────────────────────

function costScoreFromSignals(isLocal: boolean, cost?: { readonly input: number; readonly output: number }, costPerTask?: number): { tier: ModelTier; costScore: number; costSource: CostSource } {
    const inp = cost ? finiteNum(cost.input) : undefined;
    const out = cost ? finiteNum(cost.output) : undefined;
    const blended = inp !== undefined && out !== undefined && inp >= 0 && out >= 0 ? inp + out * 0.25 : undefined;
    if (isLocal) return { tier: "local", costScore: 0, costSource: "local" };
    if (blended !== undefined) {
        return {
            ...(blended === 0 ? { tier: "economy" as const, costScore: 0 } : blended <= 3 ? { tier: "economy" as const, costScore: 2 } : blended <= 8.5 ? { tier: "standard" as const, costScore: 5 } : { tier: "flagship" as const, costScore: blended > 14 ? 9 : 8.2 }),
            costSource: "provider-price",
        };
    }
    if (costPerTask !== undefined && costPerTask >= 0) {
        return {
            ...(costPerTask === 0 ? { tier: "economy" as const, costScore: 0 } : costPerTask <= 0.01 ? { tier: "economy" as const, costScore: 2 } : costPerTask <= 0.065 ? { tier: "standard" as const, costScore: 5 } : { tier: "flagship" as const, costScore: costPerTask > 0.12 ? 9 : 7.8 }),
            costSource: "priors-estimate",
        };
    }
    return { tier: "standard", costScore: 6.5, costSource: "unknown" };
}

const activeThinkingLevels = (levels?: readonly string[]) =>
    Array.isArray(levels) ? levels.filter((l): l is string => typeof l === "string" && l.length > 0 && l !== "off") : [];

const pickRecommendedThinking = (task: TaskType, levels: readonly string[]) =>
    levels.length
        ? (task === "architecture" || task === "code-review"
              ? ["high", "medium", "xhigh", "max", "low", "minimal"]
              : ["low", "minimal", "medium", "high", "xhigh", "max"]
          ).find((l) => levels.includes(l)) ?? levels[0]
        : undefined;

export function sanitizeRouterOverrides(raw: unknown): RouterOverrides {
    if (!isPlainObj(raw)) return {};
    const ttl = finiteNum(raw.cacheTtlMs);
    const preferProviders = cleanStrList(raw.preferProviders, 30, 80);

    const budgets: Record<string, number> = {};
    for (const [k, v] of safeEntries(raw.providerSoftBudgetsUsd)) {
        const n = finiteNum(v);
        if (n !== undefined && n > 0) budgets[k] = n;
    }

    const models: Record<string, Partial<ModelProfile>> = {};
    for (const [spec, val] of safeEntries(raw.models)) {
        if (!isPlainObj(val)) continue;
        const entry: Record<string, unknown> = {};
        if (typeof val.tier === "string" && VALID_TIERS.has(val.tier)) entry.tier = val.tier;
        const ctx = finiteNum(val.contextWindow);
        if (ctx !== undefined && ctx > 0) entry.contextWindow = Math.min(Math.round(ctx), MAX_CONTEXT_TOKENS);
        const cost = finiteNum(val.costScore);
        if (cost !== undefined && cost >= 0 && cost <= 10) entry.costScore = cost;
        const speed = finiteNum(val.speedScore);
        if (speed !== undefined && speed >= 0 && speed <= 10) entry.speedScore = speed;
        const think = cleanStrList(val.thinkingLevels, 10, 20);
        if (think) entry.thinkingLevels = think;
        const notes = cleanStr(val.notes, 200);
        if (notes) entry.notes = notes;
        if (isPlainObj(val.taskScores)) {
            const ts: Partial<Record<TaskType, number>> = {};
            for (const t of ALL_TASKS) {
                const s = finiteNum(val.taskScores[t]);
                if (s !== undefined && s >= 0 && s <= 10) ts[t] = s;
            }
            if (Object.keys(ts).length) entry.taskScores = ts;
        }
        models[spec] = entry as Partial<ModelProfile>;
    }

    return {
        ...(ttl !== undefined && ttl >= 1000 && ttl <= 3_600_000 ? { cacheTtlMs: ttl } : {}),
        ...(Object.keys(budgets).length ? { providerSoftBudgetsUsd: budgets } : {}),
        ...(preferProviders ? { preferProviders } : {}),
        ...(Object.keys(models).length ? { models } : {}),
    };
}

export const loadRouterOverrides = async (dataDir: string): Promise<RouterOverrides> =>
    sanitizeRouterOverrides(await readJson(join(dataDir, "model-router.json")));

// [explore, triage, mechanical-edit, code-review, architecture, summarize]
const FALLBACK_TIERS: Record<ModelTier, readonly [number, number, number, number, number, number]> = {
    local: [8.0, 7.2, 7.5, 6.4, 5.8, 8.2],
    economy: [8.2, 7.6, 7.8, 7.0, 6.5, 8.5],
    standard: [8.5, 8.6, 8.8, 8.7, 8.6, 8.7],
    flagship: [8.6, 9.1, 9.2, 9.5, 9.6, 8.8],
};

export function resolveModelProfile(
    spec: string,
    meta?: HostModelMeta,
    overrides?: RouterOverrides,
    isLocalProvider = false,
    benchmark?: BenchmarkRecord,
): ModelProfile {
    const slash = spec.indexOf("/");
    const provider = slash > 0 ? spec.slice(0, slash) : "unknown";
    const modelId = slash > 0 ? spec.slice(slash + 1) : spec;

    const thinkingLevels = activeThinkingLevels(meta?.thinkingLevels);
    const contextWindow =
        meta?.contextWindow && Number.isFinite(meta.contextWindow) && meta.contextWindow > 0
            ? Math.min(Math.round(meta.contextWindow), MAX_CONTEXT_TOKENS)
            : 128_000;

    const validBench = benchmark && !benchmark.missing && benchmark.indexScore !== undefined ? benchmark : undefined;
    const { tier, costScore, costSource } = costScoreFromSignals(isLocalProvider, meta?.cost, validBench?.costPerTaskUsd);

    const speedScore =
        tier === "local"
            ? 9.0
            : validBench?.outputSpeedTps && validBench.outputSpeedTps > 0
              ? Math.round(clamp(4 + (validBench.outputSpeedTps / 200) * 6, 4, 10) * 10) / 10
              : tier === "economy" ? 9.0 : tier === "flagship" ? 6.5 : 7.8;

    let taskScores: Record<TaskType, number>;
    if (validBench?.indexScore !== undefined) {
        const norm = clamp(validBench.indexScore / 70, 0, 1);
        const hard = Math.round((3.5 + norm * 6.5) * 10) / 10;
        const mid = Math.round((4.8 + norm * 5.0) * 10) / 10;
        const light = Math.round((6.0 + norm * 3.8) * 10) / 10;
        taskScores = { explore: light, summarize: light, "mechanical-edit": mid, triage: mid, "code-review": hard, architecture: hard };
    } else {
        const thinkBonus = thinkingLevels.some((l) => l === "xhigh" || l === "max") ? 0.5 : thinkingLevels.length ? 0.25 : 0;
        const ctxBonus = tier === "standard" || tier === "flagship" ? (contextWindow >= 500_000 ? 0.25 : 0) : 0;
        const [ex, tr, ed, rv, ar, su] = FALLBACK_TIERS[tier];
        taskScores = { explore: ex + ctxBonus, triage: tr + thinkBonus * 0.5, "mechanical-edit": ed, "code-review": rv + thinkBonus, architecture: ar + thinkBonus, summarize: su + ctxBonus };
    }

    const base: ModelProfile = { spec, provider, modelId, tier, contextWindow, costScore, costSource, speedScore, thinkingLevels, taskScores, ...(validBench ? { benchmark: validBench } : {}) };
    const custom = overrides?.models?.[spec] ? sanitizeRouterOverrides({ models: { [spec]: overrides.models[spec] } }).models?.[spec] : undefined;
    if (!custom) return base;

    return {
        ...base,
        ...(custom.tier ? { tier: custom.tier } : {}),
        ...(custom.contextWindow ? { contextWindow: custom.contextWindow } : {}),
        ...(custom.costScore !== undefined ? { costScore: custom.costScore, costSource: "override" as const } : {}),
        ...(custom.speedScore !== undefined ? { speedScore: custom.speedScore } : {}),
        ...(custom.thinkingLevels ? { thinkingLevels: activeThinkingLevels(custom.thinkingLevels) } : {}),
        ...(custom.notes ? { notes: custom.notes } : {}),
        taskScores: { ...base.taskScores, ...(custom.taskScores ?? {}) },
    };
}

// ── Dynamic Provider & Model Discovery ───────────────────────────────────────

export interface DiscoveredProvider {
    readonly provider: string;
    readonly baseUrl?: string;
    readonly isLocal: boolean;
    readonly models: readonly string[];
    readonly modelMeta: Record<string, HostModelMeta>;
}

export function isLocalhostUrl(url: string): boolean {
    try {
        const u = new URL(url);
        return (u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
    } catch {
        return false;
    }
}

const originOf = (url: string) => {
    try {
        return new URL(url).origin;
    } catch {
        return undefined;
    }
};

export function discoverConfiguredProviders(input: {
    authDoc: Record<string, unknown> | null;
    modelsDoc: Record<string, unknown> | null;
    subagentModels?: readonly string[];
}): DiscoveredProvider[] {
    const byName = new Map<string, { baseUrl?: string; models: Set<string>; modelMeta: Record<string, HostModelMeta> }>();
    const ensure = (name: string) => {
        let rec = byName.get(name);
        if (!rec) byName.set(name, (rec = { models: new Set(), modelMeta: {} }));
        return rec;
    };

    for (const [name, val] of safeEntries(input.authDoc)) {
        if (isPlainObj(val)) ensure(name);
    }

    for (const [name, cfg] of safeEntries(input.modelsDoc?.providers)) {
        if (!isPlainObj(cfg)) continue;
        const rec = ensure(name);
        if (typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()) rec.baseUrl = cfg.baseUrl.trim();
        if (Array.isArray(cfg.models)) {
            for (const raw of cfg.models) {
                if (!isPlainObj(raw) || typeof raw.id !== "string" || !raw.id) continue;
                const spec = `${name}/${raw.id}`;
                rec.models.add(spec);
                const cost = isPlainObj(raw.cost) ? raw.cost : undefined;
                rec.modelMeta[spec] = {
                    ...(typeof raw.contextWindow === "number" && raw.contextWindow > 0 ? { contextWindow: raw.contextWindow } : {}),
                    ...(raw.reasoning === true ? { thinkingLevels: ["low", "medium", "high"] } : {}),
                    ...(typeof cost?.input === "number" && typeof cost?.output === "number" ? { cost: { input: cost.input, output: cost.output } } : {}),
                };
            }
        }
    }

    for (const spec of input.subagentModels ?? []) {
        const slash = spec.indexOf("/");
        if (slash > 0) ensure(spec.slice(0, slash)).models.add(spec);
    }

    return [...byName.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([provider, v]) => ({ provider, baseUrl: v.baseUrl, isLocal: Boolean(v.baseUrl) && isLocalhostUrl(v.baseUrl!), models: [...v.models], modelMeta: v.modelMeta }));
}

// ── Quota Parsing, Validation & Collection ───────────────────────────────────

export const computePressure = (usedPercent: number | undefined, status: ProviderStatus): QuotaPressure =>
    status === "offline" || status === "rate-limited"
        ? "unavailable"
        : usedPercent === undefined || !Number.isFinite(usedPercent)
          ? "unknown"
          : usedPercent >= 90 ? "critical" : usedPercent >= 70 ? "conserve" : "normal";

export function sanitizeAdapterQuota(key: string, raw: unknown, now = Date.now()): ProviderQuota | null {
    if (!isPlainObj(raw) || raw.provider !== key) return null;
    if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status)) return null;
    if (typeof raw.pressure !== "string" || !VALID_PRESSURES.has(raw.pressure)) return null;

    const usedPercent = finiteNum(raw.usedPercent);
    const spentUsd = finiteNum(raw.spentUsd);
    const limitUsd = finiteNum(raw.limitUsd);
    const cacheReadRatio = finiteNum(raw.cacheReadRatio);
    const resetAt = toIso(raw.resetAt);
    const blockedModels = cleanStrList(raw.blockedModels, 50, 100);
    const rateLimitedModels = cleanStrList(raw.rateLimitedModels, 50, 100);
    const note = cleanStr(raw.note, 200);
    const topModels = Array.isArray(raw.topModels)
        ? raw.topModels.flatMap((x) => {
              if (!isPlainObj(x)) return [];
              const model = cleanStr(x.model, 100);
              const costUsd = finiteNum(x.costUsd);
              return model && costUsd !== undefined && costUsd >= 0 ? [{ model, costUsd }] : [];
          }).slice(0, 10)
        : undefined;
    const windows = Array.isArray(raw.windows)
        ? raw.windows.flatMap((x) => {
              if (!isPlainObj(x)) return [];
              const label = cleanStr(x.label, 40);
              const pct = finiteNum(x.usedPercent);
              return label && pct !== undefined ? [{ label, usedPercent: clampPct(pct), resetAt: toIso(x.resetAt) }] : [];
          }).slice(0, 10)
        : undefined;

    return {
        provider: key,
        status: raw.status as ProviderStatus,
        pressure: raw.pressure as QuotaPressure,
        ...(usedPercent !== undefined ? { usedPercent: clampPct(usedPercent) } : {}),
        ...(spentUsd !== undefined && spentUsd >= 0 ? { spentUsd } : {}),
        ...(limitUsd !== undefined && limitUsd > 0 ? { limitUsd } : {}),
        ...(resetAt ? { resetAt } : {}),
        ...(windows?.length ? { windows } : {}),
        ...(topModels?.length ? { topModels } : {}),
        ...(cacheReadRatio !== undefined ? { cacheReadRatio: clampPct(cacheReadRatio) } : {}),
        ...(blockedModels?.length ? { blockedModels } : {}),
        ...(rateLimitedModels?.length ? { rateLimitedModels } : {}),
        ...(note ? { note } : {}),
        fetchedAt: finiteNum(raw.fetchedAt) ?? now,
    };
}

function parseWindowedUsage(provider: string, root: Record<string, unknown> | null, keys: readonly [string, string][], limitReached = false, now = Date.now()): ProviderQuota {
    const windows = keys.flatMap(([k, label]) => {
        const o = isPlainObj(root?.[k]) ? (root![k] as Record<string, unknown>) : undefined;
        const util = Number(o?.utilization ?? o?.used_percent ?? NaN);
        return Number.isFinite(util) ? [{ label, usedPercent: clampPct(util), resetAt: toIso(o?.resets_at ?? o?.reset_at) }] : [];
    });
    const worst = windows.reduce<(typeof windows)[number] | undefined>((b, w) => (!b || w.usedPercent > b.usedPercent ? w : b), undefined);
    const status: ProviderStatus = limitReached || (worst && worst.usedPercent >= 100) ? "rate-limited" : windows.length ? "ok" : "unknown";
    return {
        provider,
        status,
        pressure: computePressure(worst?.usedPercent, status),
        usedPercent: worst?.usedPercent,
        resetAt: worst?.resetAt,
        windows,
        note: windows.length ? windows.map((w) => `${w.label}: ${w.usedPercent}%`).join(" · ") : "No usage window fields returned.",
        fetchedAt: now,
    };
}

export function parseAnthropicUsage(payload: Record<string, unknown> | null, now = Date.now()): ProviderQuota {
    const base = parseWindowedUsage("anthropic", payload, [["five_hour", "5h"], ["seven_day", "7d"], ["seven_day_opus", "7d Opus"], ["seven_day_sonnet", "7d Sonnet"]], false, now);
    if (base.usedPercent !== undefined) return base;

    const extra = isPlainObj(payload?.extra_usage) ? payload!.extra_usage : undefined;
    const spend = isPlainObj(payload?.spend) ? payload!.spend : undefined;
    const sUsed = isPlainObj(spend?.used) ? spend!.used : undefined;
    const sLim = isPlainObj(spend?.limit) ? spend!.limit : undefined;
    const exp = Number(extra?.decimal_places ?? sUsed?.exponent ?? 2);
    const scale = 10 ** (Number.isFinite(exp) && exp >= 0 && exp <= 6 ? exp : 2);
    const usedRaw = Number(extra?.used_credits ?? sUsed?.amount_minor ?? NaN);
    const limRaw = Number(extra?.monthly_limit ?? sLim?.amount_minor ?? NaN);
    const spentUsd = Number.isFinite(usedRaw) ? Math.round((usedRaw / scale) * 100) / 100 : undefined;
    const limitUsd = Number.isFinite(limRaw) && limRaw > 0 ? Math.round((limRaw / scale) * 100) / 100 : undefined;
    const utilRaw = Number(extra?.utilization ?? spend?.percent ?? (spentUsd !== undefined && limitUsd ? (spentUsd / limitUsd) * 100 : NaN));
    if (!Number.isFinite(utilRaw)) return base;

    const usedPercent = clampPct(utilRaw);
    const status: ProviderStatus = Boolean(extra?.spend_limit_reached) || usedPercent >= 100 ? "rate-limited" : "ok";
    return {
        provider: "anthropic",
        status,
        pressure: computePressure(usedPercent, status),
        usedPercent,
        spentUsd,
        limitUsd,
        note: limitUsd ? `Enterprise/extra usage ($${spentUsd?.toFixed(2)} / $${limitUsd.toFixed(0)}).` : `Utilization ${usedPercent}%.`,
        fetchedAt: now,
    };
}

export function parseCodexUsage(payload: Record<string, unknown> | null, now = Date.now()): ProviderQuota {
    const rl = isPlainObj(payload?.rate_limit) ? payload!.rate_limit : null;
    const rlReached = Boolean(rl?.limit_reached);
    const base = parseWindowedUsage("openai-codex", rl, [["primary_window", "Primary"], ["secondary_window", "Secondary"]], rlReached, now);
    const blockedModels = safeEntries(payload?.model_usage)
        .filter(([, v]) => isPlainObj(v) && v.available === false)
        .map(([k]) => k.toLowerCase());
    const extraBlocked = blockedModels.length ? { blockedModels } : {};
    if (base.usedPercent !== undefined) return { ...base, ...extraBlocked };

    const sc = isPlainObj(payload?.spend_control) ? payload!.spend_control : undefined;
    const ind = isPlainObj(sc?.individual_limit) ? sc!.individual_limit : undefined;
    const usedRaw = Number(ind?.used ?? NaN);
    const limRaw = Number(ind?.limit ?? NaN);
    const pctRaw = Number(ind?.used_percent ?? (Number.isFinite(usedRaw) && limRaw > 0 ? (usedRaw / limRaw) * 100 : NaN));
    if (!Number.isFinite(pctRaw)) {
        return { ...base, ...(rlReached ? { status: "rate-limited" as const, pressure: "unavailable" as const } : {}), ...extraBlocked };
    }

    const usedPercent = clampPct(pctRaw);
    const spentUsd = Number.isFinite(usedRaw) ? Math.round(usedRaw * 100) / 100 : undefined;
    const limitUsd = Number.isFinite(limRaw) && limRaw > 0 ? Math.round(limRaw * 100) / 100 : undefined;
    const reached = rlReached || Boolean(sc?.reached) || usedPercent >= 100;
    const status: ProviderStatus = reached ? "rate-limited" : "ok";
    const upsell = isPlainObj(payload?.rate_limit_upsell) ? payload!.rate_limit_upsell : undefined;
    return {
        provider: "openai-codex",
        status,
        pressure: computePressure(usedPercent, status),
        usedPercent,
        spentUsd,
        limitUsd,
        resetAt: toIso(ind?.reset_at ?? upsell?.reset_at),
        ...extraBlocked,
        note: limitUsd ? `Enterprise limit ($${spentUsd?.toFixed(2)} / $${limitUsd.toFixed(0)})${reached ? " - reached" : ""}.` : `Enterprise spend ${usedPercent}%.`,
        fetchedAt: now,
    };
}

export interface ProviderLimitState {
    providerGate?: { until: number; reason?: string };
    modelGates: Map<string, { until: number; reason?: string }>;
}

export function parseProviderLimitGates(raw: unknown, now = Date.now()): Map<string, ProviderLimitState> {
    const out = new Map<string, ProviderLimitState>();
    const gatesArr = isPlainObj(raw) && Array.isArray(raw.gates) ? raw.gates : [];
    for (const g of gatesArr) {
        if (!isPlainObj(g)) continue;
        const provider = cleanStr(g.provider, 80);
        const until = Number(g.until ?? g.resetAt ?? NaN);
        if (!provider || !Number.isFinite(until) || until <= now) continue;
        let state = out.get(provider);
        if (!state) out.set(provider, (state = { modelGates: new Map() }));
        const rec = { until, reason: cleanStr(g.reason, 160) };
        const modelId = cleanStr(g.modelId, 120);
        if (modelId) {
            if (until > (state.modelGates.get(modelId)?.until ?? 0)) state.modelGates.set(modelId, rec);
        } else if (until > (state.providerGate?.until ?? 0)) {
            state.providerGate = rec;
        }
    }
    return out;
}

export function parseRetryAfterMs(headerVal: string | null, now = Date.now()): number | undefined {
    if (!headerVal) return undefined;
    const secs = Number(headerVal.trim());
    if (Number.isFinite(secs) && secs > 0) return clamp(secs * 1000, 60_000, OAUTH_429_MAX_BACKOFF_MS);
    const ts = Date.parse(headerVal);
    if (!Number.isNaN(ts) && ts > now) return clamp(ts - now, 60_000, OAUTH_429_MAX_BACKOFF_MS);
    return undefined;
}

export async function fetchJson(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal, retries = 0) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        try {
            const res = await fetch(url, { ...init, redirect: "error", signal: sig });
            const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined;
            const len = Number(res.headers.get("content-length") ?? NaN);
            if ((Number.isFinite(len) && len > MAX_FETCH_BYTES) || !res.body) {
                await res.body?.cancel().catch(() => {});
                return { ok: res.ok, status: res.status, data: null, retryAfterMs };
            }
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                total += value.byteLength;
                if (total > MAX_FETCH_BYTES) {
                    await reader.cancel().catch(() => {});
                    return { ok: false, status: res.status, data: null, retryAfterMs };
                }
                chunks.push(value);
            }
            let data: Record<string, unknown> | null = null;
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                if (isPlainObj(parsed)) data = parsed;
            } catch {}
            return { ok: res.ok, status: res.status, data, retryAfterMs };
        } catch {
            if (signal?.aborted || attempt >= retries) return { ok: false, status: 0, data: null, retryAfterMs: undefined };
        }
    }
    return { ok: false, status: 0, data: null, retryAfterMs: undefined };
}

const readJson = (p: string) =>
    readFile(p, "utf8").then((s) => {
        const v = JSON.parse(s);
        return isPlainObj(v) ? v : null;
    }).catch(() => null);

// ponytail: short read-through cache in memory (recomputes cleanly on restart).
let cachedSnapshot: QuotaSnapshot | null = null;
let cachedKey = "";
const oauthProbeState = new Map<string, { lastAttemptAt: number; backoffUntil: number; consecutive429: number; tokenTail?: string; lastGood?: ProviderQuota }>();

export async function collectQuota(opts: {
    agentDir: string;
    dataDir: string;
    subagentModels?: readonly string[];
    overrides?: RouterOverrides;
    adapters?: readonly QuotaAdapter[];
    adapterNames?: readonly string[];
    force?: boolean;
    signal?: AbortSignal;
}): Promise<QuotaSnapshot> {
    const now = Date.now();
    const safeOverrides = opts.overrides ? sanitizeRouterOverrides(opts.overrides) : undefined;
    const ttl = safeOverrides?.cacheTtlMs ?? 60_000;
    const adapterSig = (opts.adapterNames ?? opts.adapters?.map((a, i) => a.name ?? String(i)) ?? []).join(",");
    const cacheKey = `${opts.agentDir}|${opts.dataDir}|${(opts.subagentModels ?? []).join(",")}|${adapterSig}|${JSON.stringify(safeOverrides?.providerSoftBudgetsUsd ?? {})}`;

    if (!opts.force && cachedSnapshot && cachedKey === cacheKey && now - cachedSnapshot.fetchedAt < ttl) {
        return cachedSnapshot;
    }

    const [authDoc, modelsDoc, limitsDoc] = await Promise.all([
        readJson(join(opts.agentDir, "auth.json")),
        readJson(join(opts.agentDir, "models.json")),
        readJson(join(opts.dataDir, "provider-limits.json")),
    ]);
    const gates = parseProviderLimitGates(limitsDoc, now);
    const discovered = discoverConfiguredProviders({ authDoc, modelsDoc, subagentModels: opts.subagentModels });

    const mergeGates = (q: ProviderQuota): ProviderQuota => {
        const state = gates.get(q.provider);
        if (!state) return q;
        const limited = [...state.modelGates.keys()];
        if (!state.providerGate) return limited.length ? { ...q, rateLimitedModels: limited } : q;
        const resetAt = toIso(state.providerGate.until);
        return { ...q, status: "rate-limited", pressure: "unavailable", usedPercent: 100, ...(resetAt ? { resetAt } : {}), note: state.providerGate.reason ?? q.note ?? "Rate-limited in provider-limits.", ...(limited.length ? { rateLimitedModels: limited } : {}) };
    };

    const collectOAuth = async (provider: "anthropic" | "openai-codex", url: string, extraHeaders: (e: Record<string, unknown>) => Record<string, string>, parse: (d: Record<string, unknown> | null, t: number) => ProviderQuota): Promise<ProviderQuota> => {
        if (gates.get(provider)?.providerGate) return mergeGates({ provider, status: "rate-limited", pressure: "unavailable", usedPercent: 100, fetchedAt: now });
        const entry = isPlainObj(authDoc?.[provider]) ? (authDoc![provider] as Record<string, unknown>) : undefined;
        if (entry?.type === "api_key" || (typeof entry?.key === "string" && !entry?.access)) {
            return mergeGates({ provider, status: "ok", pressure: "normal", limitUsd: safeOverrides?.providerSoftBudgetsUsd?.[provider], note: "API key configured; rate-limit gates tracked via provider-limits.json.", fetchedAt: now });
        }
        const access = typeof entry?.access === "string" ? entry.access : undefined;
        if (!access) return mergeGates({ provider, status: "unknown", pressure: "unknown", note: `No ${provider} OAuth token.`, fetchedAt: now });
        if (Number(entry?.expires ?? 0) > 0 && Number(entry?.expires) <= now + 30_000) {
            return mergeGates({ provider, status: "auth-expired", pressure: "unknown", note: "Cached OAuth token expired; refreshes on next turn.", fetchedAt: now });
        }

        // Good-citizen rate limiting for remote OAuth usage APIs: max once per 5m (30s on manual refresh) + 429 backoff.
        const probeKey = `${opts.agentDir}:${provider}`;
        const tokenTail = access.slice(-8);
        let st = oauthProbeState.get(probeKey);
        if (!st || (st.tokenTail && st.tokenTail !== tokenTail)) {
            st = { lastAttemptAt: 0, backoffUntil: 0, consecutive429: 0, tokenTail };
        }
        if (st.backoffUntil > now) {
            const untilStr = new Date(st.backoffUntil).toLocaleTimeString();
            if (st.lastGood) return mergeGates({ ...st.lastGood, note: `${st.lastGood.note ?? "Cached"} (usage probe 429 backoff until ${untilStr})` });
            return mergeGates({ provider, status: "degraded", pressure: "unknown", note: `Usage probe rate-limited (HTTP 429); retrying after ${untilStr}.`, fetchedAt: now });
        }
        const minGap = opts.force ? OAUTH_FORCE_COOLDOWN_MS : OAUTH_MIN_POLL_MS;
        if (st.lastGood && now - st.lastAttemptAt < minGap) {
            return mergeGates(st.lastGood);
        }

        st.lastAttemptAt = now;
        oauthProbeState.set(probeKey, st);
        const res = await fetchJson(url, { method: "GET", headers: { Authorization: `Bearer ${access}`, Accept: "application/json", ...extraHeaders(entry ?? {}) } }, 5000, opts.signal, 1);
        if (res.status === 401) {
            st.consecutive429 = 0;
            return mergeGates({ provider, status: "auth-expired", pressure: "unknown", note: "OAuth token expired; refreshes on next turn.", fetchedAt: now });
        }
        if (res.status === 429) {
            st.consecutive429 += 1;
            const waitMs = res.retryAfterMs ?? Math.min(OAUTH_429_MAX_BACKOFF_MS, OAUTH_429_BASE_BACKOFF_MS * 2 ** (st.consecutive429 - 1));
            st.backoffUntil = now + waitMs;
            const untilStr = new Date(st.backoffUntil).toLocaleTimeString();
            if (st.lastGood) return mergeGates({ ...st.lastGood, note: `${st.lastGood.note ?? "Cached"} (usage probe 429 backoff until ${untilStr})` });
            return mergeGates({ provider, status: "degraded", pressure: "unknown", note: `Usage probe rate-limited (HTTP 429); backing off until ${untilStr}.`, fetchedAt: now });
        }
        if (!res.ok) {
            if (res.status === 0 && st.lastGood && now - st.lastGood.fetchedAt < 900_000) {
                return mergeGates({ ...st.lastGood, note: `${st.lastGood.note ?? "Cached"} (last probe timed out)` });
            }
            return mergeGates({ provider, status: "degraded", pressure: "unknown", note: res.status ? `Usage probe HTTP ${res.status}.` : "Usage probe timed out / network error.", fetchedAt: now });
        }
        st.consecutive429 = 0;
        st.backoffUntil = 0;
        const parsed = parse(res.data, now);
        if (parsed.status === "ok" || parsed.status === "rate-limited") st.lastGood = parsed;
        return mergeGates(parsed);
    };

    const localSet = new Set<string>();
    const [builtInEntries, adapterResults] = await Promise.all([
        Promise.all(
            discovered.map(async (d): Promise<[string, ProviderQuota]> => {
                if (d.provider === "anthropic") return [d.provider, await collectOAuth("anthropic", "https://api.anthropic.com/api/oauth/usage", () => ({ "anthropic-beta": "oauth-2025-04-20" }), parseAnthropicUsage)];
                if (d.provider === "openai-codex") return [d.provider, await collectOAuth("openai-codex", "https://chatgpt.com/backend-api/wham/usage", (e) => ({ "User-Agent": "codex-cli", ...(typeof e.accountId === "string" ? { "ChatGPT-Account-Id": e.accountId } : {}) }), parseCodexUsage)];
                if (d.isLocal && d.baseUrl) {
                    const origin = originOf(d.baseUrl);
                    if (!origin || !isLocalhostUrl(origin)) return [d.provider, { provider: d.provider, status: "offline", pressure: "unavailable", note: "Local server URL must be localhost.", fetchedAt: now }];
                    const h = await fetchJson(`${origin}/health`, { method: "GET" }, 1500, opts.signal);
                    const loaded = cleanStr(h.data?.model_name, 100);
                    const zeroCost = d.models.length > 0 && d.models.every((s) => d.modelMeta[s]?.cost?.input === 0 && d.modelMeta[s]?.cost?.output === 0);
                    const isFree = Boolean(loaded) || zeroCost;
                    if (isFree) localSet.add(d.provider);
                    return [
                        d.provider,
                        mergeGates(
                            h.ok
                                ? { provider: d.provider, status: "ok", pressure: "normal", ...(isFree ? { usedPercent: 0, spentUsd: 0 } : {}), note: loaded ? `Healthy (${loaded}, $0 quota).` : isFree ? `Healthy at ${origin} ($0 quota).` : `Localhost endpoint healthy at ${origin} (no live quota API).`, fetchedAt: now }
                                : { provider: d.provider, status: "offline", pressure: "unavailable", note: `No local server responding at ${origin}.`, fetchedAt: now },
                        ),
                    ];
                }
                const limitUsd = safeOverrides?.providerSoftBudgetsUsd?.[d.provider];
                return [d.provider, mergeGates({ provider: d.provider, status: "ok", pressure: "normal", ...(limitUsd ? { limitUsd } : {}), note: "Configured; rate-limit gates tracked via provider-limits.json (no live quota API).", fetchedAt: now })];
            }),
        ),
        Promise.all((opts.adapters ?? []).map((a) => a.collect({ force: opts.force, signal: opts.signal }).catch(() => ({} as Record<string, ProviderQuota>)))),
    ]);

    const providers: Record<string, ProviderQuota> = Object.fromEntries(builtInEntries);
    for (const res of adapterResults) {
        for (const [k, rawQ] of safeEntries(res)) {
            const valid = sanitizeAdapterQuota(k, rawQ, now);
            if (!valid) continue;
            providers[k] = mergeGates(valid);
            if (valid.limitUsd !== undefined && valid.limitUsd > 0) localSet.delete(k);
        }
    }

    const discoveredModelMeta: Record<string, HostModelMeta> = {};
    for (const d of discovered) Object.assign(discoveredModelMeta, d.modelMeta);
    const snapshot: QuotaSnapshot = {
        providers,
        discoveredModels: [...new Set(discovered.flatMap((d) => d.models))],
        discoveredModelMeta,
        localProviders: [...localSet],
        fetchedAt: now,
    };

    if (!opts.signal?.aborted && (!cachedSnapshot || cacheKey !== cachedKey || now >= cachedSnapshot.fetchedAt)) {
        cachedSnapshot = snapshot;
        cachedKey = cacheKey;
    }
    return snapshot;
}

// ── Quality-First Matrix Scoring ─────────────────────────────────────────────

// [capability, costEfficiency, speed]
const WEIGHTS: Record<TaskType, readonly [number, number, number]> = {
    explore: [0.58, 0.27, 0.15],
    triage: [0.72, 0.18, 0.1],
    "mechanical-edit": [0.68, 0.2, 0.12],
    "code-review": [0.84, 0.1, 0.06],
    architecture: [0.88, 0.08, 0.04],
    summarize: [0.52, 0.32, 0.16],
};

export function recommendModels(input: {
    task: TaskType;
    contextTokens?: number;
    requireThinking?: boolean;
    subagentOnly?: boolean;
    profiles: readonly ModelProfile[];
    quota: QuotaSnapshot;
    allowedSubagentModels?: readonly string[];
    preferProviders?: readonly string[];
}): RouteResult {
    const { task, profiles, quota } = input;
    const contextTokens = sanitizeContextTokens(input.contextTokens, 32_000);
    const subagentOnly = Boolean(input.subagentOnly);

    if (subagentOnly && !input.allowedSubagentModels?.length) {
        return { task, contextTokens, subagentOnly, top: null, alternatives: [], excluded: [], note: "Subagent allowlist is empty: Pi Pocket restricts subagents to the current session's model until models are enabled in Providers.", quotaFetchedAt: quota.fetchedAt };
    }

    const allowed = subagentOnly ? new Set(input.allowedSubagentModels) : null;
    const prefer = new Set(Array.isArray(input.preferProviders) ? input.preferProviders : []);
    const [wCap, wCost, wSpeed] = WEIGHTS[task];

    const excluded: { spec: string; reason: string }[] = [];
    const scored: ModelRecommendation[] = [];

    for (const p of profiles) {
        const pq = quota.providers[p.provider];
        const pressure: QuotaPressure = pq?.pressure ?? "unknown";

        if (allowed && !allowed.has(p.spec)) { excluded.push({ spec: p.spec, reason: "not in subagentModels" }); continue; }
        if (pq?.blockedModels?.some((b) => typeof b === "string" && b && p.modelId.toLowerCase().includes(b.toLowerCase()))) { excluded.push({ spec: p.spec, reason: "blocked by org policy" }); continue; }
        if (pq?.rateLimitedModels?.includes(p.modelId)) { excluded.push({ spec: p.spec, reason: "model rate-limited in provider-limits" }); continue; }
        if (pq?.status === "offline" || pq?.status === "rate-limited" || pressure === "unavailable") { excluded.push({ spec: p.spec, reason: pq?.status === "rate-limited" ? "provider rate-limited" : "provider offline" }); continue; }

        const usable = Math.floor(p.contextWindow * 0.85);
        if (contextTokens > usable) { excluded.push({ spec: p.spec, reason: `needs ${Math.round(contextTokens / 1000)}k > ${Math.round(usable / 1000)}k usable` }); continue; }

        const activeThinking = activeThinkingLevels(p.thinkingLevels);
        if (input.requireThinking && !activeThinking.length) { excluded.push({ spec: p.spec, reason: "no thinking support" }); continue; }

        const cap = finiteNum(p.taskScores[task]) ?? 7.5;
        const costEff = clamp(10 - (finiteNum(p.costScore) ?? 6.5), 0, 10);
        const spd = finiteNum(p.speedScore) ?? 7.5;
        let score = (cap * wCap + costEff * wCost + spd * wSpeed) * 10;
        const reasons: string[] = [];
        const warnings: string[] = [];

        if (p.benchmark?.indexScore !== undefined) reasons.push(`Priors ${p.benchmark.indexScore}${p.benchmark.measuredPct !== undefined ? `, ${p.benchmark.measuredPct}% measured` : ""}`);
        else if (cap >= 9) reasons.push(`strong ${task} (${cap.toFixed(1)}/10)`);

        if (p.tier === "local") reasons.push("$0 local");
        else if (costEff >= 8) reasons.push("low quota burn");
        if (contextTokens > 120_000 && p.contextWindow >= 1_000_000) { score += 6; reasons.push("1M ctx headroom"); }
        if (prefer.has(p.provider) && pressure !== "conserve" && pressure !== "critical") { score += 4; reasons.push(`preferred provider (${p.provider})`); }

        if (pressure === "conserve") { const pen = p.costScore >= 6 ? 18 : 8; score -= pen; warnings.push(`${p.provider} conserving (${pq?.usedPercent ?? "70+"}% used, -${pen})`); }
        else if (pressure === "critical") { const pen = p.costScore >= 6 ? 45 : 30; score -= pen; warnings.push(`${p.provider} near limit (${pq?.usedPercent ?? "90+"}% used, -${pen})`); }
        else if (pq?.status === "auth-expired") { score -= 5; warnings.push(`${p.provider} OAuth token expired (refreshes on next turn)`); }
        else if (pressure === "normal" && pq?.usedPercent !== undefined) reasons.push(`${p.provider} healthy (${pq.usedPercent}% used)`);
        if (p.notes) warnings.push(p.notes);

        scored.push({
            spec: p.spec,
            provider: p.provider,
            tier: p.tier,
            costSource: p.costSource,
            score: clamp(Math.round(score * 10) / 10, 0, 100),
            contextWindow: p.contextWindow,
            recommendedThinking: pickRecommendedThinking(task, activeThinking),
            pressure,
            usedPercent: pq?.usedPercent,
            reasons,
            warnings,
        });
    }

    scored.sort((a, b) => b.score - a.score || b.contextWindow - a.contextWindow || a.spec.localeCompare(b.spec));
    return { task, contextTokens, subagentOnly, top: scored[0] ?? null, alternatives: scored.slice(1, 5), excluded, quotaFetchedAt: quota.fetchedAt };
}
