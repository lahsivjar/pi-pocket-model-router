import assert from "node:assert/strict";
import test from "node:test";
import {
    collectQuota,
    computePressure,
    discoverConfiguredProviders,
    fetchJson,
    matchPriorsRow,
    normalizeForPriorsLookup,
    parseAnthropicUsage,
    parseCodexUsage,
    parseProviderLimitGates,
    parseRetryAfterMs,
    recommendModels,
    resolveModelProfile,
    sanitizeAdapterQuota,
    sanitizeContextTokens,
    sanitizeRouterOverrides,
    toIso,
    type QuotaSnapshot,
} from "../model-router/core.ts";

const NOW = 1_797_338_000_000;

const quota = (patch: Partial<QuotaSnapshot["providers"]> = {}): QuotaSnapshot => ({
    fetchedAt: NOW,
    discoveredModels: [],
    discoveredModelMeta: {},
    localProviders: ["my-mac-llm"],
    providers: {
        anthropic: { provider: "anthropic", status: "ok", pressure: "normal", usedPercent: 30, fetchedAt: NOW },
        "openai-codex": { provider: "openai-codex", status: "ok", pressure: "normal", usedPercent: 25, fetchedAt: NOW },
        google: { provider: "google", status: "ok", pressure: "normal", fetchedAt: NOW },
        gateway: { provider: "gateway", status: "ok", pressure: "normal", usedPercent: 20, blockedModels: ["banned-family"], fetchedAt: NOW },
        "my-mac-llm": { provider: "my-mac-llm", status: "offline", pressure: "unavailable", fetchedAt: NOW },
        ...patch,
    },
});

const SAMPLE_PROFILES = [
    resolveModelProfile("anthropic/flagship", { contextWindow: 1_000_000, thinkingLevels: ["low", "high", "max"], cost: { input: 8, output: 40 } }),
    resolveModelProfile("anthropic/economy", { contextWindow: 200_000, thinkingLevels: ["low", "high"], cost: { input: 1, output: 5 } }),
    resolveModelProfile("google/standard", { contextWindow: 1_000_000, thinkingLevels: ["low", "high", "xhigh"], cost: { input: 3, output: 15 } }),
    resolveModelProfile("gateway/banned-family-1", { contextWindow: 200_000, cost: { input: 1.0, output: 2.0 } }),
    resolveModelProfile("my-mac-llm/small-9b", { contextWindow: 131_072, thinkingLevels: ["low", "high"], cost: { input: 0, output: 0 } }, undefined, true),
];

test("discoverConfiguredProviders uses localhost baseUrl strictly (zero provider-name regexes)", () => {
    assert.deepEqual(discoverConfiguredProviders({ authDoc: null, modelsDoc: null }), []);

    const custom = discoverConfiguredProviders({
        authDoc: { anthropic: { type: "oauth" }, openrouter: { type: "api_key" } },
        modelsDoc: {
            providers: {
                "my-arbitrary-name": { baseUrl: "http://127.0.0.1:9999/v1", models: [{ id: "m1", contextWindow: 131_072, reasoning: true }] },
                "remote-local-named": { baseUrl: "https://api.example.com/v1", models: [{ id: "m2" }] },
            },
        },
        subagentModels: ["vertex/model-a"],
    });
    assert.deepEqual(
        custom.map((d) => d.provider),
        ["anthropic", "my-arbitrary-name", "openrouter", "remote-local-named", "vertex"],
    );
    assert.equal(custom.find((d) => d.provider === "my-arbitrary-name")?.isLocal, true);
    assert.equal(custom.find((d) => d.provider === "remote-local-named")?.isLocal, false);
});

test("Priors lookup normalization and row matching work for frontier and local quantized IDs", () => {
    assert.equal(normalizeForPriorsLookup("mlx-community/Qwen3.5-9B-4bit"), "Qwen3.5-9B");
    assert.equal(normalizeForPriorsLookup("rapid-mlx/Qwen3.8-27B-4bit-MTP-MLX"), "Qwen3.8-27B");
    assert.equal(normalizeForPriorsLookup("glm-5p3-flash"), "glm-5.3-flash");

    const rows = [
        { model: "Fable 5.2", "Index score": 63.33, measuredPct: 100, "Cost per task": 0.276, "Output speed": 110, effort: "max" },
        { model: "Qwen 4 35B-A3B", "Index score": 32.15, measuredPct: 85, "Output speed": 101.6, effort: "xhigh" },
        { model: "Qwen 3.5 9B", "Index score": 12.01, measuredPct: 50, "Output speed": 80.7, effort: "default" },
    ];
    assert.equal(matchPriorsRow("claude-fable-5-2", rows)?.indexScore, 63.33);
    assert.equal(matchPriorsRow(normalizeForPriorsLookup("mlx-community/Qwen3.5-9B-4bit"), rows)?.indexScore, 12.01);
    assert.equal(matchPriorsRow("qwen-4-35b-a3b", rows)?.indexScore, 32.15);
    assert.equal(matchPriorsRow("nonexistent-private-model", rows), null);
    // Crafted null / non-object rows must never throw
    assert.equal(matchPriorsRow("qwen-4-35b-a3b", [null as unknown as Record<string, unknown>, 42 as unknown as Record<string, unknown>, rows[1]])?.indexScore, 32.15);
});

test("resolveModelProfile uses Priors benchmarks to distinguish strong vs weak local models and respects real pricing tiers", () => {
    // Haiku ($1/$5) -> economy; Sonnet ($3/$15) -> standard; Flagship ($8/$40) -> flagship
    const pEcon = resolveModelProfile("a/m1", { cost: { input: 1, output: 5 } });
    assert.equal(pEcon.tier, "economy");
    assert.equal(pEcon.costSource, "provider-price");
    assert.equal(resolveModelProfile("a/m2", { cost: { input: 3, output: 15 } }).tier, "standard");
    assert.equal(resolveModelProfile("a/m3", { cost: { input: 8, output: 40 } }).tier, "flagship");
    assert.equal(resolveModelProfile("a/m4", undefined, undefined, false, { indexScore: 50, costPerTaskUsd: 0.03, fetchedAt: NOW }).costSource, "priors-estimate");
    // Hosted $0 model (e.g. promo/free Priors costPerTaskUsd=0) must stay economy/priors-estimate, NEVER "local"
    const freeHosted = resolveModelProfile("cloud/free-promo", undefined, undefined, false, { indexScore: 50, costPerTaskUsd: 0, fetchedAt: NOW });
    assert.equal(freeHosted.tier, "economy");
    assert.equal(freeHosted.costSource, "priors-estimate");
    assert.equal(resolveModelProfile("a/m5").costSource, "unknown");

    // Local frontier-class model with high Priors score outranks local 9B model significantly
    const local9b = resolveModelProfile(
        "local/small-9b",
        { contextWindow: 262_144, thinkingLevels: ["off", "low", "high"], cost: { input: 0, output: 0 } },
        undefined,
        true,
        { indexScore: 12.0, measuredPct: 100, fetchedAt: NOW },
    );
    const localBig = resolveModelProfile(
        "local/frontier-open",
        { contextWindow: 262_144, thinkingLevels: ["off", "low", "high"], cost: { input: 0, output: 0 } },
        undefined,
        true,
        { indexScore: 58.0, measuredPct: 100, fetchedAt: NOW },
    );
    assert.ok(localBig.taskScores.architecture > local9b.taskScores.architecture + 3.5);
    assert.deepEqual(resolveModelProfile("a/no-think", { thinkingLevels: ["off"] }).thinkingLevels, []);

    // Malformed overrides cannot throw or inject NaN
    const bad = sanitizeRouterOverrides({
        preferProviders: 123,
        models: { "a/m1": { thinkingLevels: null, contextWindow: "huge", costScore: "free", notes: 42, taskScores: { explore: "nan" } } },
    });
    const safe = resolveModelProfile("a/m1", { contextWindow: 200_000 }, bad);
    assert.equal(safe.contextWindow, 200_000);
    assert.equal(Number.isFinite(safe.taskScores.explore), true);
    assert.equal(safe.notes, undefined);
});

test("quality-first weights: flagship wins architecture/code-review when healthy; local wins summarize/explore", () => {
    const qHealthy = quota({ "my-mac-llm": { provider: "my-mac-llm", status: "ok", pressure: "normal", usedPercent: 0, fetchedAt: NOW } });

    const arch = recommendModels({ task: "architecture", contextTokens: 32_000, profiles: SAMPLE_PROFILES, quota: qHealthy });
    assert.equal(arch.top?.spec, "anthropic/flagship");

    const rev = recommendModels({ task: "code-review", contextTokens: 32_000, profiles: SAMPLE_PROFILES, quota: qHealthy });
    assert.equal(rev.top?.spec, "anthropic/flagship");

    const sum = recommendModels({ task: "summarize", contextTokens: 32_000, profiles: SAMPLE_PROFILES, quota: qHealthy });
    assert.equal(sum.top?.provider, "my-mac-llm");
});

test("pressure thresholds and contextTokens sanitization", () => {
    assert.equal(computePressure(69.9, "ok"), "normal");
    assert.equal(computePressure(70, "ok"), "conserve");
    assert.equal(computePressure(90, "ok"), "critical");
    assert.equal(computePressure(10, "offline"), "unavailable");
    assert.equal(computePressure(undefined, "ok"), "unknown");

    assert.equal(sanitizeContextTokens(NaN), 32_000);
    assert.equal(sanitizeContextTokens(-500), 32_000);
    assert.equal(sanitizeContextTokens(99_999_999), 10_000_000);

    assert.equal(parseRetryAfterMs("120", NOW), 120_000);
    assert.equal(parseRetryAfterMs("5", NOW), 60_000); // clamped to >= 60s minimum
    assert.equal(parseRetryAfterMs("99999", NOW), 30 * 60_000); // clamped to <= 30m max
    assert.equal(parseRetryAfterMs(null, NOW), undefined);

    // Out-of-range Date timestamps (> 8.64e15) must return undefined, never throw RangeError
    assert.equal(toIso(1e20), undefined);
    assert.equal(toIso(NOW), new Date(NOW).toISOString());
});

test("fetchJson preserves status and Retry-After on plain-text 429 and plain-text 200 /health", async () => {
    const http = await import("node:http");
    const srv = http.createServer((req, res) => {
        if (req.url === "/health") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
            return;
        }
        res.writeHead(429, { "content-type": "text/plain", "retry-after": "120" });
        res.end("Too Many Requests");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
        const h = await fetchJson(`http://127.0.0.1:${port}/health`, { method: "GET" }, 2000);
        assert.equal(h.ok, true);
        assert.equal(h.status, 200);
        assert.equal(h.data, null);

        const lim = await fetchJson(`http://127.0.0.1:${port}/usage`, { method: "GET" }, 2000);
        assert.equal(lim.ok, false);
        assert.equal(lim.status, 429);
        assert.equal(lim.retryAfterMs, 120_000);
    } finally {
        srv.close();
    }
});

test("provider parsers: anthropic, codex (limit_reached preservation), and real pi-pocket limit-gate array format", () => {
    const a = parseAnthropicUsage({ five_hour: { utilization: 78 }, seven_day: { utilization: 40 } }, NOW);
    assert.equal(a.pressure, "conserve");
    assert.equal(a.usedPercent, 78);

    const aEnt = parseAnthropicUsage({ five_hour: null, extra_usage: { monthly_limit: 100000, used_credits: 91234, utilization: 91.234, decimal_places: 2 } }, NOW);
    assert.equal(aEnt.pressure, "critical");
    assert.equal(aEnt.spentUsd, 912.34);

    const xLimited = parseCodexUsage({
        rate_limit: { limit_reached: true },
        spend_control: { reached: false, individual_limit: { limit: "200.00", used: "50.0", used_percent: 25 } },
    }, NOW);
    assert.equal(xLimited.status, "rate-limited");
    assert.equal(xLimited.pressure, "unavailable");

    const gates = parseProviderLimitGates(
        {
            version: 2,
            gates: [
                { state: "waiting", key: "anthropic:acct", scope: "account", provider: "anthropic", until: NOW + 60_000, reason: "429 window" },
                { state: "waiting", key: "google:m1", scope: "model", provider: "google", modelId: "standard", until: NOW + 60_000, reason: "model quota" },
                { state: "waiting", key: "old", scope: "account", provider: "old-prov", until: NOW - 1000, reason: "expired" },
            ],
        },
        NOW,
    );
    assert.ok(gates.get("anthropic")?.providerGate);
    assert.equal(gates.get("google")?.providerGate, undefined);
    assert.ok(gates.get("google")?.modelGates.has("standard"));
    assert.equal(gates.has("old-prov"), false);
});

test("sanitizeAdapterQuota rejects mismatched provider keys, invalid enums, and non-numeric fields", () => {
    assert.equal(sanitizeAdapterQuota("p1", { provider: "other", status: "ok", pressure: "normal" }), null);
    assert.equal(sanitizeAdapterQuota("p1", { provider: "p1", status: "hacked", pressure: "normal" }), null);

    const clean = sanitizeAdapterQuota("p1", {
        provider: "p1",
        status: "ok",
        pressure: "normal",
        usedPercent: "99",
        spentUsd: "bad",
        blockedModels: ["ok-model", 123],
        topModels: [{ model: "m1", costUsd: 12.5 }, { model: "m2", costUsd: "bad" }],
    }, NOW);
    assert.ok(clean);
    assert.equal(clean.usedPercent, undefined);
    assert.deepEqual(clean.blockedModels, ["ok-model"]);
    assert.deepEqual(clean.topModels, [{ model: "m1", costUsd: 12.5 }]);
});

test("collectQuota merges valid QuotaAdapter results and keys cache by adapter names", async () => {
    const s1 = await collectQuota({
        agentDir: "/tmp/nonexistent-model-router-test-agent",
        dataDir: "/tmp/nonexistent-model-router-test-data",
        adapterNames: ["a1"],
        adapters: [
            { name: "a1", collect: async () => ({ gw: { provider: "gw", status: "ok", pressure: "conserve", usedPercent: 77, fetchedAt: NOW } }) },
        ],
    });
    assert.equal(s1.providers.gw?.usedPercent, 77);

    const s2 = await collectQuota({
        agentDir: "/tmp/nonexistent-model-router-test-agent",
        dataDir: "/tmp/nonexistent-model-router-test-data",
        adapterNames: ["a2"],
        adapters: [
            { name: "a2", collect: async () => ({ gw: { provider: "gw", status: "ok", pressure: "normal", usedPercent: 12, fetchedAt: NOW + 1 } }) },
        ],
    });
    assert.equal(s2.providers.gw?.usedPercent, 12);
});

test("matrix: empty allowlist, model-scoped rate limits, thinking level matching, score clamping 0..100", () => {
    const emptySub = recommendModels({
        task: "explore",
        subagentOnly: true,
        allowedSubagentModels: [],
        profiles: SAMPLE_PROFILES,
        quota: quota(),
    });
    assert.equal(emptySub.top, null);
    assert.ok(emptySub.note?.includes("allowlist is empty"));

    const modelLim = recommendModels({
        task: "code-review",
        profiles: SAMPLE_PROFILES,
        quota: quota({ google: { provider: "google", status: "ok", pressure: "normal", rateLimitedModels: ["standard"], fetchedAt: NOW } }),
    });
    assert.ok(modelLim.excluded.some((e) => e.spec === "google/standard" && e.reason.includes("rate-limited")));

    const offOnly = resolveModelProfile("google/no-think", { contextWindow: 200_000, thinkingLevels: ["off"] });
    const medOnly = resolveModelProfile("google/med-only", { contextWindow: 200_000, thinkingLevels: ["off", "medium"] });
    const thinkRes = recommendModels({
        task: "architecture",
        requireThinking: true,
        profiles: [offOnly, medOnly],
        quota: quota(),
    });
    assert.equal(thinkRes.top?.spec, "google/med-only");
    assert.equal(thinkRes.top?.recommendedThinking, "medium");

    const clamped = recommendModels({
        task: "summarize",
        profiles: SAMPLE_PROFILES,
        preferProviders: ["my-mac-llm"],
        quota: quota({ "my-mac-llm": { provider: "my-mac-llm", status: "ok", pressure: "normal", usedPercent: 0, fetchedAt: NOW } }),
    });
    assert.ok((clamped.top?.score ?? 0) <= 100);
});
