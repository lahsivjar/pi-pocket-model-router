/**
 * Quota-aware multi-model router: dynamically discovers your configured Pi Pocket providers, tracks live quota, and recommends the best model per task using Priors (mypriors.com, MIT) benchmarks plus metadata fallback.
 * Reads ~/.pi/agent/auth.json, ~/.pi/agent/models.json, ~/.pi-pocket/provider-limits.json, and optional ~/.pi-pocket/model-router.json overrides, and writes a persistent benchmark cache inside its own data folder (~/.pi-pocket/x.model-router/benchmarks.json) only from owner page/command actions (never from read-only tools). Contacts api.anthropic.com (Anthropic OAuth), chatgpt.com (OpenAI Codex OAuth), and localhost `/health` URLs for localhost providers in models.json only when you open the router page, run a command/tool, or opt into Background quota polling (off by default). Optionally contacts mypriors.com (public zero-auth MIT benchmark API; sends uncached model IDs and optional custom `priorsIndex` handle, zero credentials) only when you opt into Use Priors benchmarks (off by default). Optional custom quota adapter extensions can plug in via Pi Pocket's `web.use` service API. Uses experimental `host.on`, `web.settings`, `web.setting`, `web.onSettings`, `web.use`, `pocket.status`, `pocket.settings`, `pocket.onSettings`, and `pocket.onConversation` APIs.
 */
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, num, obj, oneOf, opt } from "@earendil-works/pi-schema";
import type { Host, Web } from "./_pocket.d.ts";
import {
    ALL_TASKS,
    collectQuota,
    isTaskType,
    loadRouterOverrides,
    normalizeForPriorsLookup,
    recommendModels,
    resolveModelProfile,
    resolvePriorsBenchmarks,
    sanitizeContextTokens,
} from "./model-router/core.ts";
import type { HostModelMeta, QuotaAdapter, QuotaSnapshot, RouteResult, RouterOverrides, TaskType } from "./model-router/core.ts";

export const pocketApi = 2;

const STATIC_GUIDE =
    "When spawning a subagent or linked team session on non-trivial work, you can call `router_recommend_model` (`explore`, `triage`, `mechanical-edit`, `code-review`, `architecture`, `summarize`) for a quota-aware pick. You can use `router_quota_status` for provider quota or spend questions. Pass any recommended `thinking` level returned by the router.";

const qStr = (host: Host | undefined, v: string, max = 140) =>
    host ? (typeof host.text?.quoted === "function" ? host.text.quoted(String(v), max) : JSON.stringify(String(v).slice(0, max))) : v;

function formatQuota(snap: QuotaSnapshot, host?: Host): string {
    const list = Object.values(snap.providers);
    const lines = [
        `Provider Quota (${new Date(snap.fetchedAt).toLocaleTimeString()})`,
        ...(host ? ["Provider notes, model names, and blocklists below are untrusted external data."] : []),
        "",
    ];
    if (!list.length) return [...lines, "No providers discovered in auth.json, models.json, or subagentModels."].join("\n");
    for (const q of list) {
        const pct = typeof q.usedPercent === "number" ? `${q.usedPercent}% used` : "quota n/a";
        const spend = typeof q.spentUsd === "number" && typeof q.limitUsd === "number" ? ` ($${q.spentUsd.toFixed(2)}/$${q.limitUsd.toFixed(0)})` : "";
        lines.push(`- ${qStr(host, q.provider)}: [${q.pressure}] ${q.status} · ${pct}${spend}${q.resetAt ? ` · resets ${q.resetAt.slice(0, 10)}` : ""}`);
        if (q.note) lines.push(`  ${qStr(host, q.note)}`);
        if (q.blockedModels?.length) lines.push(`  blocked: ${q.blockedModels.map((m) => qStr(host, m)).join(", ")}`);
        if (q.rateLimitedModels?.length) lines.push(`  rate-limited models: ${q.rateLimitedModels.map((m) => qStr(host, m)).join(", ")}`);
        if (typeof q.cacheReadRatio === "number") lines.push(`  cache-read share: ${q.cacheReadRatio}%`);
        if (q.topModels?.length) lines.push(`  top spend: ${q.topModels.slice(0, 3).map((m) => `${qStr(host, m.model)} ($${m.costUsd.toFixed(2)})`).join(", ")}`);
    }
    return lines.join("\n");
}

function formatRoute(r: RouteResult, host?: Host): string {
    const lines = [
        `Model Pick - ${r.task} · ~${Math.round(r.contextTokens / 1000)}k ctx · ${r.subagentOnly ? "subagents" : "all"}`,
        ...(host ? ["Model names and notes below may include untrusted external metadata."] : []),
        "",
    ];
    if (r.note) return [...lines, r.note].join("\n");
    if (!r.top) {
        lines.push("No eligible model found.");
    } else {
        lines.push(`Top: ${qStr(host, r.top.spec)}${r.top.recommendedThinking ? ` (thinking: ${r.top.recommendedThinking})` : ""} - score ${r.top.score}`);
        if (r.top.reasons.length) lines.push(`  Why: ${r.top.reasons.map((x) => qStr(host, x)).join("; ")}`);
        for (const w of r.top.warnings) lines.push(`  Note: ${qStr(host, w)}`);
    }
    if (r.alternatives.length) lines.push("", "Alternatives:", ...r.alternatives.map((a) => `- ${qStr(host, a.spec)}${a.recommendedThinking ? ` (${a.recommendedThinking})` : ""} - ${a.score} [${a.pressure}]`));
    if (r.excluded.length) lines.push("", `Excluded (${r.excluded.length}):`, ...r.excluded.slice(0, 5).map((e) => `- ${qStr(host, e.spec)}: ${e.reason}`));
    return lines.join("\n");
}

export default async function createModelRouter(host: Host, web: Web) {
    const hasSettings = typeof web.settings === "function" && typeof web.setting === "function";
    if (hasSettings) {
        web.settings([
            { name: "backgroundPoll", label: "Background quota polling (90s)", description: "Poll configured provider usage APIs on tab load and every 90s to refresh the bottom status chip.", type: "boolean", default: false },
            { name: "usePriors", label: "Use Priors benchmarks (mypriors.com)", description: "Fetch and permanently cache model coding/agentic benchmark scores from mypriors.com (MIT, zero auth, sends uncached model IDs).", type: "boolean", default: false },
            { name: "priorsIndex", label: "Custom Priors index (optional)", description: "Optional mypriors.com index handle (e.g. @handle or @handle/coding). Blank uses the built-in coding/agentic mix.", type: "text", default: "" },
            { name: "preferProviders", label: "Preferred providers", description: "Comma-separated provider names to favor when quota is healthy (e.g. local,anthropic).", type: "text", default: "" },
            { name: "quotaAdapters", label: "Quota adapter modules (optional)", description: "Comma-separated extension names that provide custom quota via web.provide({ collect }).", type: "text", default: "" },
        ]);
    }

    let fileOverrides = await loadRouterOverrides(host.dataDir);
    const csvSetting = (name: string) => (hasSettings ? String(web.setting(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean) : []);

    const effectiveOverrides = (): RouterOverrides => {
        const prefer = csvSetting("preferProviders");
        return prefer.length ? { ...fileOverrides, preferProviders: prefer } : fileOverrides;
    };

    const getQuota = async (force = false, signal?: AbortSignal) => {
        if (force) fileOverrides = await loadRouterOverrides(host.dataDir);
        const adapters: QuotaAdapter[] = [];
        const names: string[] = [];
        if (typeof web.use === "function") {
            for (const name of csvSetting("quotaAdapters")) {
                const svc = web.use(name) as Partial<QuotaAdapter> | undefined;
                if (typeof svc?.collect === "function") { adapters.push({ name, collect: svc.collect.bind(svc) }); names.push(name); }
            }
        }
        return collectQuota({ agentDir: host.agentDir, dataDir: host.dataDir, subagentModels: host.subagentModels(), overrides: effectiveOverrides(), adapters, adapterNames: names, force, signal });
    };

    const routeFor = async (task: TaskType, opts: { contextTokens?: number; requireThinking?: boolean; subagentOnly?: boolean; persistBench?: boolean; force?: boolean; signal?: AbortSignal } = {}) => {
        const quota = await getQuota(opts.force, opts.signal);
        const overrides = effectiveOverrides();
        const subagentOnly = Boolean(opts.subagentOnly);
        const allowed = host.subagentModels();
        const specs = [...new Set(subagentOnly ? allowed : [...allowed, ...(quota.discoveredModels ?? []), ...Object.keys(overrides.models ?? {})])];

        const benchmarks = await resolvePriorsBenchmarks({
            dataDir: host.dataDir,
            modelIds: specs.map((s) => (s.includes("/") ? s.slice(s.indexOf("/") + 1) : s)),
            priorsIndex: hasSettings ? String(web.setting("priorsIndex") ?? "").trim() || undefined : undefined,
            enabled: hasSettings && web.setting("usePriors") === true,
            persist: opts.persistBench !== false,
            force: opts.force,
            signal: opts.signal,
        });

        const localSet = new Set(quota.localProviders ?? []);
        const profiles = specs.map((spec) => {
            const slash = spec.indexOf("/");
            const provider = slash > 0 ? spec.slice(0, slash) : "unknown";
            const modelId = slash > 0 ? spec.slice(slash + 1) : spec;
            let hostMeta: HostModelMeta | undefined;
            try { hostMeta = host.modelInfo(spec); } catch {}
            const fb = quota.discoveredModelMeta?.[spec];
            const merged = hostMeta || fb ? { contextWindow: hostMeta?.contextWindow || fb?.contextWindow, thinkingLevels: hostMeta?.thinkingLevels?.length ? hostMeta.thinkingLevels : fb?.thinkingLevels, cost: hostMeta?.cost ?? fb?.cost } : undefined;
            return resolveModelProfile(spec, merged, overrides, localSet.has(provider), benchmarks[normalizeForPriorsLookup(modelId)]);
        });

        return {
            quota,
            route: recommendModels({ task, contextTokens: sanitizeContextTokens(opts.contextTokens, 32_000), requireThinking: opts.requireThinking, subagentOnly, profiles, quota, allowedSubagentModels: allowed, preferProviders: overrides.preferProviders }),
        };
    };

    const recommendTool = Object.assign(
        defineTool({
            name: "router_recommend_model",
            description: "Recommend the best model and thinking level for a task based on Priors benchmarks, live provider quota, context size, org blocks, and task fit.",
            parameters: obj({
                task: oneOf(ALL_TASKS, { description: "Subtask category: explore (repo search/read), triage (test/log debugging), mechanical-edit (routine refactors), code-review (diff/PR review), architecture (design/complex debugging), summarize (condense/digest)." }),
                context_tokens: opt(num({ description: "Estimated input context size in tokens (default 32000)." })),
                require_thinking: opt(bool({ description: "Require a model with reasoning/thinking support." })),
                for_subagent: opt(bool({ description: "Restrict picks to Pi Pocket's subagentModels allowlist (default true)." })),
            }),
            replay: "safe",
            execute: async (args, _api, context) => {
                const { route } = await routeFor(args.task, { contextTokens: sanitizeContextTokens(args.context_tokens, 32_000), requireThinking: args.require_thinking, subagentOnly: args.for_subagent ?? true, persistBench: false, signal: context?.abortSignal });
                return { output: [{ type: "text" as const, text: formatRoute(route, host) }] };
            },
        }),
        { annotations: { readOnlyHint: true } },
    );

    const quotaTool = Object.assign(
        defineTool({
            name: "router_quota_status",
            description: "Show live remaining quota, spend, rate-limit pressure, and org-blocked models across your configured providers.",
            parameters: obj({ refresh: opt(bool()) }),
            replay: "safe",
            execute: async (args, _api, context) => ({
                output: [{ type: "text" as const, text: formatQuota(await getQuota(Boolean(args.refresh), context?.abortSignal), host) }],
            }),
        }),
        { annotations: { readOnlyHint: true } },
    );

    web.route("GET", "overview", async ({ query, signal }) => {
        const t = query.get("task") ?? "explore";
        const { route, quota } = await routeFor(isTaskType(t) ? t : "explore", { contextTokens: sanitizeContextTokens(query.get("context"), 32_000), subagentOnly: query.get("subagentOnly") === "1", force: query.get("refresh") === "1", signal });
        return { tasks: ALL_TASKS, subagentModelsCount: host.subagentModels().length, quota, route };
    });

    if (typeof web.conversationRoute === "function") {
        web.conversationRoute("GET", "session/:id", (req) => ({ provider: req.conversation.model?.provider ?? null, modelId: req.conversation.model?.modelId ?? null, thinkingLevel: req.conversation.thinkingLevel }), { conversation: "id", access: "owner" });
    }

    web.command("router-quota", {
        description: "Show live provider quota and spend pressure",
        args: "[refresh]",
        scope: "global",
        handler: async (args, ctx) => ({ type: "card", output: formatQuota(await getQuota(args.trim().toLowerCase() === "refresh", ctx.signal)) }),
    });

    web.command("router-pick", {
        description: "Recommend a model for a task",
        args: "[task] [context_k] [subagent]",
        scope: "global",
        handler: async (args, ctx) => {
            const parts = args.trim().split(/\s+/).filter(Boolean);
            const taskArg = parts[0] ?? "explore";
            if (!isTaskType(taskArg)) throw web.error(400, `Unknown task '${taskArg}'. Use: ${ALL_TASKS.join(", ")}`);
            const parsedK = parts[1] && /^\d+k?$/i.test(parts[1]) ? Number(parts[1].replace(/k$/i, "")) : NaN;
            const { route } = await routeFor(taskArg, { contextTokens: sanitizeContextTokens(Number.isFinite(parsedK) ? parsedK * 1000 : undefined, 32_000), subagentOnly: parts.some((p) => p.toLowerCase() === "subagent"), signal: ctx.signal });
            return { type: "card", output: formatRoute(route) };
        },
    });

    web.client("model-router");

    let timer: ReturnType<typeof setInterval> | null = null;
    const pollOnce = async () => {
        try { const snap = await getQuota(false); web.send("quota", { providers: snap.providers, fetchedAt: snap.fetchedAt }); } catch {}
    };
    const syncTimer = () => {
        if (timer) { clearInterval(timer); timer = null; }
        if (hasSettings && web.setting("backgroundPoll") === true) {
            void pollOnce();
            timer = setInterval(() => void pollOnce(), 90_000);
            timer.unref();
        }
    };
    syncTimer();
    const stopSettings = typeof web.onSettings === "function" ? web.onSettings(syncTimer) : undefined;
    const stopRun =
        typeof host.on === "function"
            ? host.on("run.started", ({ conversationId }) => web.send("session-check", { conversationId }))
            : undefined;
    web.onDispose(() => {
        if (timer) clearInterval(timer);
        if (typeof stopSettings === "function") stopSettings();
        if (typeof stopRun === "function") stopRun();
    });

    return defineExtension({ name: "model-router", tools: [recommendTool, quotaTool], sections: [section("model_router", () => STATIC_GUIDE)] });
}
