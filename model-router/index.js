// Model Router browser module: live provider quota + interactive task/model matrix.
export const pocketApi = 1;

const ICON = "M5 6h4v4H5zM15 4h4v4h-4zM15 16h4v4h-4zM9 8h3a2 2 0 012 2v6a2 2 0 002 2h-1M9 8h6";
const TASKS = ["explore", "triage", "mechanical-edit", "code-review", "architecture", "summarize"];
const TASK_DESC = {
    explore: "Codebase search, reading files, and tracing symbols — favors speed and low cost (58% quality / 27% cost / 15% speed).",
    triage: "Debugging failing tests, CI logs, and stack traces — quality-led with moderate cost sensitivity (72% / 18% / 10%).",
    "mechanical-edit": "Routine refactors, renames, and straightforward edits — balances reliability and cost (68% / 20% / 12%).",
    "code-review": "Reviewing diffs and PRs for bugs, edge cases, and security — strongly favors capability (84% / 10% / 6%).",
    architecture: "System design, complex debugging, and multi-file planning — maximizes capability (88% / 8% / 4%).",
    summarize: "Compaction, digesting long threads, and condensing reports — favors low cost and fast output (52% / 32% / 16%).",
};
const COST_LABEL = {
    local: "$0 local",
    "provider-price": "exact provider pricing",
    "priors-estimate": "Priors est. pricing",
    override: "custom override pricing",
    unknown: "unknown pricing (default)",
};
const CTXS = [32000, 100000, 250000];
const tone = (p) => (p === "critical" || p === "unavailable" ? "err" : p === "conserve" ? "warn" : p === "normal" ? "ok" : "muted");

function statusChip(quota, active) {
    const providers = quota?.providers ?? {};
    const list = Object.values(providers);
    if (list.length === 0) return { text: "Router", short: "Router", title: "Model Router — tap to load quota" };

    // Prefer the current session's active provider; fall back to highest-urgency configured provider.
    const rank = (p) =>
        p.status === "offline" || p.status === "rate-limited"
            ? 300 + (p.usedPercent ?? 100)
            : p.pressure === "critical"
              ? 200 + (p.usedPercent ?? 90)
              : p.pressure === "conserve"
                ? 100 + (p.usedPercent ?? 70)
                : typeof p.usedPercent === "number"
                  ? p.usedPercent
                  : -1;

    const picked =
        (active?.provider && providers[active.provider]) ||
        [...list].sort((a, b) => rank(b) - rank(a))[0];

    const name = picked.provider.replace(/-proxy$/, "");
    const header = active?.provider && active?.modelId ? `Session: ${active.provider}/${active.modelId} · ` : "";
    const title =
        header +
        list
            .map((p) => `${p.provider}: ${typeof p.usedPercent === "number" ? `${p.usedPercent}%` : p.status}`)
            .join(" · ");

    if (picked.status === "offline") {
        return { text: `${name} offline`, short: `${name}:off`, title, tone: "error" };
    }
    if (picked.status === "rate-limited") {
        return { text: `${name} limit`, short: `${name}:100%`, title, tone: "error" };
    }
    if (typeof picked.usedPercent === "number") {
        const pct = Math.round(picked.usedPercent);
        return {
            text: `${name} ${pct}%`,
            short: `${name.slice(0, 3)}:${pct}%`,
            title,
            tone: pct >= 90 ? "error" : pct >= 70 ? "warn" : undefined,
        };
    }
    return {
        text: `${name} ${picked.status}`,
        short: name.slice(0, 6),
        title,
        tone: picked.status === "auth-expired" || picked.status === "degraded" ? "warn" : undefined,
    };
}

export default function setup(pocket) {
    const { html, useEffect, useRef, useState, Loader } = pocket;
    if (typeof pocket.style === "function") pocket.style("styles.css");

    let latestQuota = null;
    let activeSession = null;
    let currentConvId = null;
    let statusItem = null;
    let lastChipKey = "";
    const listeners = new Set();

    const notifyActive = () => {
        for (const fn of listeners) fn(activeSession);
    };
    const refreshChip = () => {
        if (!statusItem) return;
        const next = statusChip(latestQuota, activeSession);
        const key = `${next.text}|${next.short}|${next.tone ?? ""}|${next.title ?? ""}`;
        if (key === lastChipKey) return;
        lastChipKey = key;
        statusItem.update(next);
    };

    function Page() {
        const [data, setData] = useState(null);
        const [error, setError] = useState(null);
        const [busy, setBusy] = useState(false);
        const [task, setTask] = useState("explore");
        const [ctx, setCtx] = useState(32000);
        const [subOnly, setSubOnly] = useState(true);
        const [session, setSession] = useState(activeSession);
        const reqSeq = useRef(0);
        const mounted = useRef(true);

        useEffect(() => {
            mounted.current = true;
            listeners.add(setSession);
            setSession(activeSession);
            return () => {
                mounted.current = false;
                listeners.delete(setSession);
            };
        }, []);

        const load = async (refresh = false) => {
            const seq = ++reqSeq.current;
            setBusy(true);
            try {
                const q = new URLSearchParams({
                    task,
                    context: String(ctx),
                    subagentOnly: subOnly ? "1" : "0",
                    ...(refresh ? { refresh: "1" } : {}),
                });
                const res = await pocket.api(`overview?${q}`);
                if (!mounted.current || seq !== reqSeq.current) return;
                latestQuota = res.quota;
                refreshChip();
                setData(res);
                setError(null);
            } catch (e) {
                if (!mounted.current || seq !== reqSeq.current) return;
                setError(e instanceof Error ? e.message : String(e));
            } finally {
                if (mounted.current && seq === reqSeq.current) setBusy(false);
            }
        };

        useEffect(() => {
            void load(false);
        }, [task, ctx, subOnly]);

        if (error && !data) {
            return html`<div class="error-box">${error}</div>
                <button class="button" onClick=${() => void load(true)}>Retry</button>`;
        }
        if (!data) return html`<${Loader} label="Loading quota & model matrix" />`;

        const providers = Object.values(data.quota?.providers ?? {});
        const r = data.route;

        return html`<div class="mr">
            <div class="mr-row">
                <div>
                    <strong>Model Router</strong>
                    <div class="muted small">
                        Updated ${new Date(data.quota.fetchedAt).toLocaleTimeString()} · ${data.subagentModelsCount} subagent models allowed
                        ${session?.provider && session?.modelId ? ` · current: ${session.provider}/${session.modelId}` : ""}
                    </div>
                </div>
                <button class="button" disabled=${busy} onClick=${() => void load(true)}>${busy ? "…" : "Refresh"}</button>
            </div>
            ${error ? html`<div class="error-box">${error}</div>` : null}

            <div class="mr-sec-head">
                <div class="mr-sec-title">Provider Quota</div>
                <div class="muted small">Live status and quota pressure for your configured providers.</div>
            </div>

            <div class="mr-grid">
                ${providers.map((p) => {
                    const t = tone(p.pressure);
                    const isCurrent = session?.provider === p.provider;
                    const pct = typeof p.usedPercent === "number" && Number.isFinite(p.usedPercent) ? p.usedPercent : null;
                    const spent = typeof p.spentUsd === "number" && Number.isFinite(p.spentUsd) ? p.spentUsd : null;
                    const limit = typeof p.limitUsd === "number" && Number.isFinite(p.limitUsd) ? p.limitUsd : null;
                    return html`<div class=${`mr-card ${t === "err" ? "mr-card-err" : isCurrent ? "mr-pick" : ""}`} key=${p.provider}>
                        <div class="mr-row">
                            <span class="mono"><strong>${p.provider}</strong>${isCurrent ? " (session)" : ""}</span>
                            <span class=${`mr-tag mr-${t}`}>${p.pressure}</span>
                        </div>
                        ${pct !== null ? html`<div class="mr-bar"><div class=${`mr-fill-${t}`} style=${`width:${Math.max(0, Math.min(100, pct))}%`}></div></div>` : null}
                        <div class="mr-row small">
                            <span>${pct !== null ? `${pct}%` : p.status}${spent !== null && limit !== null ? ` · $${spent.toFixed(2)}/$${limit.toFixed(0)}` : ""}</span>
                            ${p.resetAt ? html`<span class="muted">${String(p.resetAt).slice(0, 10)}</span>` : null}
                        </div>
                        ${p.note ? html`<div class="muted small">${p.note}</div>` : null}
                        ${typeof p.cacheReadRatio === "number" ? html`<div class="muted small">Cache-read: <span class="mono">${p.cacheReadRatio}%</span></div>` : null}
                        ${p.blockedModels?.length ? html`<div class="small mr-warn">Blocked: ${p.blockedModels.join(", ")}</div>` : null}
                        ${p.rateLimitedModels?.length ? html`<div class="small mr-warn">Rate-limited: ${p.rateLimitedModels.join(", ")}</div>` : null}
                        ${p.topModels?.length
                            ? html`<div class="mr-sub small">${p.topModels.slice(0, 3).map(
                                  (m) =>
                                      html`<div class="mr-row muted" key=${m.model}>
                                          <span class="mono">${m.model}</span>
                                          <span class="mono">${typeof m.costUsd === "number" ? `$${m.costUsd.toFixed(2)}` : ""}</span>
                                      </div>`,
                              )}</div>`
                            : null}
                    </div>`;
                })}
            </div>

            <div class="mr-sec-head mr-divider">
                <div class="mr-sec-title">Model Recommendation Preview (Read-Only)</div>
                <div class="muted small">
                    Test which model the router picks for a task and context size — mirrors what Pi gets when spawning subagents. Uncheck the allowlist to compare all configured models for your main session.
                </div>
            </div>

            <div class="mr-pills">
                <span class="muted small mr-lbl">Task</span>
                ${TASKS.map((t) => html`<button key=${t} class=${`mr-pill ${task === t ? "mr-on" : ""}`} onClick=${() => setTask(t)}>${t}</button>`)}
            </div>
            ${TASK_DESC[task] ? html`<div class="muted small">${TASK_DESC[task]}</div>` : null}
            <div class="mr-pills">
                <span class="muted small mr-lbl">Context</span>
                ${CTXS.map((c) => html`<button key=${c} class=${`mr-pill ${ctx === c ? "mr-on" : ""}`} onClick=${() => setCtx(c)}>${c / 1000}k</button>`)}
                <label class="small mr-check" title="Checked = only models enabled for subagents; unchecked = all configured models">
                    <input type="checkbox" checked=${subOnly} onChange=${(e) => setSubOnly(Boolean(e.target.checked))} /> Subagent allowlist only
                </label>
            </div>

            ${r?.note
                ? html`<div class="mr-card"><div class="small muted">${r.note}</div></div>`
                : r?.top
                  ? html`<div class="mr-card mr-pick">
                        <div class="mr-row">
                            <span class="muted small">Recommended (${subOnly ? "subagents" : "all configured models"})</span>
                            ${r.top.costSource ? html`<span class="mr-tag mr-muted">${COST_LABEL[r.top.costSource] ?? r.top.costSource}</span>` : null}
                        </div>
                        <div class="mr-row">
                            <span class="mono"><strong>${r.top.spec}</strong></span>
                            <span class="mono small">score <strong>${r.top.score}</strong>/100${r.top.recommendedThinking ? ` · thinking: ${r.top.recommendedThinking}` : ""}</span>
                        </div>
                        ${r.top.reasons.length ? html`<div class="small">Why: ${r.top.reasons.join(" · ")}</div>` : null}
                        ${r.top.warnings.map((w, i) => html`<div class="small mr-warn" key=${i}>Note: ${w}</div>`)}
                    </div>`
                  : html`<div class="error-box">No eligible model for this task and context size.</div>`}

            ${r?.alternatives?.length
                ? html`<div class="muted small">Runner-ups</div>`
                : null}
            ${r?.alternatives?.map((a) => html`<div class="mr-row mr-alt small" key=${a.spec}><span class="mono">${a.spec}${a.recommendedThinking ? ` (${a.recommendedThinking})` : ""}</span><span class="mono muted">${a.costSource ? `${COST_LABEL[a.costSource] ?? a.costSource} · ` : ""}${a.score}/100 · ${a.pressure}</span></div>`)}

            ${r?.excluded?.length ? html`<details class="small muted"><summary>Excluded (${r.excluded.length})</summary>${r.excluded.map((e) => html`<div class="mr-row" key=${e.spec}><span class="mono">${e.spec}</span><span>${e.reason}</span></div>`)}</details>` : null}
        </div>`;
    }

    pocket.page({ id: "router", title: "Model Router", component: Page });
    pocket.rail({ id: "router", title: "Model Router", iconPath: ICON, page: "router" });
    pocket.launcher({ id: "router", label: "Model Router", detail: "Live quota & model matrix", iconPath: ICON, keywords: ["quota", "models", "matrix"], page: "router" });

    const cleanups = [];
    let sessionSeq = 0;

    const fetchActiveSession = (convId) => {
        const seq = ++sessionSeq;
        if (convId == null) {
            activeSession = null;
            notifyActive();
            refreshChip();
            return;
        }
        pocket.api(`session/${encodeURIComponent(String(convId))}`).then(
            (info) => {
                if (seq !== sessionSeq) return;
                const changed =
                    activeSession?.provider !== info?.provider ||
                    activeSession?.modelId !== info?.modelId ||
                    activeSession?.thinkingLevel !== info?.thinkingLevel;
                activeSession = info;
                if (changed) notifyActive();
                refreshChip();
            },
            () => {
                if (seq !== sessionSeq) return;
                activeSession = null;
                notifyActive();
                refreshChip();
            },
        );
    };

    if (typeof pocket.onConversation === "function") {
        cleanups.push(
            pocket.onConversation((convId) => {
                currentConvId = convId;
                fetchActiveSession(convId);
            }),
        );
        // Pi Pocket has no model-changed event yet; poll lightweight local session metadata while visible.
        const modelTimer = setInterval(() => {
            if (currentConvId != null && document.visibilityState === "visible") {
                fetchActiveSession(currentConvId);
            }
        }, 4000);
        cleanups.push(() => clearInterval(modelTimer));
        cleanups.push(
            pocket.on("session-check", (ev) => {
                if (currentConvId != null && String(ev?.conversationId) === String(currentConvId)) {
                    fetchActiveSession(currentConvId);
                }
            }),
        );
    }

    if (typeof pocket.status === "function") {
        statusItem = pocket.status({
            id: "quota",
            text: "Router",
            short: "Router",
            title: "Model Router — tap to load quota",
            page: "router",
        });

        // G12: Only auto-fetch on tab load when owner explicitly enabled Background quota polling.
        // Note: pocket.settings() is async and returns `{ fields, values, set }`.
        const maybeFetchForChip = async () => {
            if (typeof pocket.settings !== "function") return;
            try {
                const s = await pocket.settings();
                if (s?.values?.backgroundPoll !== true) return;
                const res = await pocket.api("overview");
                latestQuota = res.quota;
                refreshChip();
            } catch {}
        };
        void maybeFetchForChip();
        if (typeof pocket.onSettings === "function") {
            cleanups.push(pocket.onSettings(() => void maybeFetchForChip()));
        }
        cleanups.push(
            pocket.on("quota", (q) => {
                latestQuota = q;
                refreshChip();
            }),
        );
    }

    return () => {
        for (const fn of cleanups) fn();
    };
}
