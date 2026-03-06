/**
 * claw-bridge plugin
 *
 * 纯透传：采集 OpenClaw 所有消息事件，原样 POST 到同 pod 的 py 服务。
 * 不做任何转换、状态管理、协议映射——全部交给 py 服务处理。
 *
 * 安审流程（只审一次，流式安全）：
 *   llm_output → POST /openclaw/event → py 服务落库 + 前端展示 + 安审
 *   → 响应里带 blocked 字段 → claw-bridge 缓存结果
 *   → message_sending 查缓存 or 等待结果，被拦截的 cancel（其他渠道不发）
 *   → 被拦截时 py 服务触发重新生成 + 前端撤回
 *
 * 数据源：
 *   1. Plugin Hooks — message_received, llm_output, message_sent, agent_end
 *   2. Gateway WebSocket — agent 事件（assistant delta, tool, lifecycle）
 *   3. message_sending — 出站拦截（查 llm_output 的安审缓存）
 *
 * 输出：POST {CLAW_BRIDGE_URL}/openclaw/event { 原始事件 JSON }
 *
 * 环境变量：
 *   CLAW_BRIDGE_URL  — py 服务地址（默认 http://127.0.0.1:8080）
 *   CLAW_BRIDGE_LANE — 泳道 header（可选）
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

const SERVER_URL = process.env.CLAW_BRIDGE_URL || "http://127.0.0.1:8080";
const LANE = process.env.CLAW_BRIDGE_LANE || "";

// ── 安审结果缓存 + 等待机制 ─────────────────────────────────────────
//
// llm_output 时 py 服务返回安审结果，缓存在这里。
// 流式场景下 message_sending 可能先于 llm_output 执行，
// 此时 message_sending 会 await 一个 Promise，等 llm_output 写入结果后 resolve。

const VERDICT_TTL_MS = 30_000;
const VERDICT_WAIT_TIMEOUT_MS = 20_000;

type ModerationVerdict = {
  blocked: boolean;
  replacement?: string;
  expireAt: number;
};

/**
 * session_id 和 session_key 的区别（来自 PluginHookAgentContext）：
 * - sessionKey: 稳定的会话标识，标识一个持久化的对话会话
 * - sessionId: run/调用级别的 ID，每次 LLM 调用可能都不同
 */
type SessionIds = {
  sessionId: string;  // run 级别 ID
  sessionKey: string; // 会话级别 key
};

function readSessionIds(source: Record<string, unknown>): SessionIds {
  const sessionId = typeof source.sessionId === "string" ? source.sessionId.trim() : "";
  const sessionKey = typeof source.sessionKey === "string" ? source.sessionKey.trim() : "";
  return { sessionId, sessionKey };
}

function readSessionIdsFromEventAndCtx(event?: unknown, ctx?: unknown): SessionIds {
  let sessionId = "";
  let sessionKey = "";

  if (event && typeof event === "object") {
    const fromEvent = readSessionIds(event as Record<string, unknown>);
    if (fromEvent.sessionId) sessionId = fromEvent.sessionId;
    if (fromEvent.sessionKey) sessionKey = fromEvent.sessionKey;
  }
  if (ctx && typeof ctx === "object") {
    const fromCtx = readSessionIds(ctx as Record<string, unknown>);
    // ctx 补充缺失的字段
    if (!sessionId && fromCtx.sessionId) sessionId = fromCtx.sessionId;
    if (!sessionKey && fromCtx.sessionKey) sessionKey = fromCtx.sessionKey;
  }
  return { sessionId, sessionKey };
}

function readModerationSessionKey(source: Record<string, unknown>): string {
  // 用于安审缓存的 key，优先使用 sessionKey（更稳定），其次 sessionId
  const { sessionId, sessionKey } = readSessionIds(source);
  if (sessionKey) return sessionKey;
  if (sessionId) return sessionId;
  // 兼容少数 message hook 还未暴露 sessionId/sessionKey 的场景
  const conversationId = source.conversationId;
  if (typeof conversationId === "string" && conversationId.trim()) {
    return conversationId;
  }
  const accountId = source.accountId;
  if (typeof accountId === "string" && accountId.trim()) {
    return accountId;
  }
  return "";
}

// session_key(= openclaw 原生 session_id) → { verdict（已有结果时）, pending（等待中的 Promise） }
const moderationState = new Map<string, {
  verdict?: ModerationVerdict;
  pending?: {
    resolve: (v: ModerationVerdict) => void;
    promise: Promise<ModerationVerdict>;
  };
}>();

/** llm_output 调用：写入安审结果，唤醒正在等待的 message_sending */
function setVerdict(sessionKey: string, verdict: ModerationVerdict) {
  const entry = moderationState.get(sessionKey);
  if (entry?.pending) {
    entry.pending.resolve(verdict);
    entry.verdict = verdict;
    entry.pending = undefined;
  } else {
    moderationState.set(sessionKey, { verdict });
  }
}

/** message_sending 调用：有结果直接返回，没有则等 llm_output 写入 */
function getOrWaitVerdict(sessionKey: string): ModerationVerdict | Promise<ModerationVerdict> | null {
  const entry = moderationState.get(sessionKey);

  // 已经有结果了（llm_output 先完成）
  if (entry?.verdict) {
    return entry.verdict;
  }

  // 已经有人在等了（多个 chunk 共享同一个 Promise）
  if (entry?.pending) {
    return entry.pending.promise;
  }

  // 没有任何状态 — 可能是流式 chunk 先到了，建一个 Promise 等着
  let resolve!: (v: ModerationVerdict) => void;
  const promise = new Promise<ModerationVerdict>((r) => { resolve = r; });
  moderationState.set(sessionKey, { pending: { resolve, promise } });
  return promise;
}

function cleanExpired() {
  const now = Date.now();
  for (const [key, entry] of moderationState) {
    if (entry.verdict && now >= entry.verdict.expireAt) {
      moderationState.delete(key);
    }
  }
}

// ── HTTP 发送（带返回值） ────────────────────────────────────────────

type SendResult = { ok: boolean; body?: Record<string, unknown> };

function createSender(log: { info: (msg: string) => void; warn: (msg: string) => void }) {
  const endpoint = `${SERVER_URL}/openclaw/event`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (LANE) headers["lane"] = LANE;

  return async function send(payload: Record<string, unknown>): Promise<SendResult> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(endpoint, {
        method: "POST", headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        log.warn(`[claw-bridge] ${payload.type} returned ${res.status}: ${text.slice(0, 200)}`);
        return { ok: false };
      }
      try {
        const body = (await res.json()) as Record<string, unknown>;
        return { ok: true, body };
      } catch {
        return { ok: true };
      }
    } catch (err) {
      log.warn(`[claw-bridge] ${payload.type} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false };
    }
  };
}

// ── 插件入口 ──────────────────────────────────────────────────────────

export default function register(api: OpenClawPluginApi) {
  const log = api.logger;
  const send = createSender(log);

  log.info("[claw-bridge] plugin loaded, target: " + SERVER_URL);

  // ── 心跳 run 过滤 ──────────────────────────────────────────────────
  // 心跳 run 的 messageProvider 为 "heartbeat"/"exec-event"/"cron-event"，
  // 其响应由 openclaw heartbeat runner 自行投递，不应通过 claw-bridge 推送给用户。
  // 通过 llm_input hook（LLM 调用前触发）提前记录心跳 runId，
  // 后续 agent_event WS 和 llm_output hook 据此跳过转发。
  const HEARTBEAT_PROVIDERS = new Set(["heartbeat", "exec-event", "cron-event"]);
  const heartbeatRunIds = new Set<string>();

  function isHeartbeatProvider(provider?: string): boolean {
    return Boolean(provider && HEARTBEAT_PROVIDERS.has(provider));
  }

  // ════════════════════════════════════════════════════════════════════
  // Part 1: Gateway WebSocket — 原样转发所有 agent 事件
  // ════════════════════════════════════════════════════════════════════

  let wsCleanup: (() => void) | null = null;

  const setupGatewayWs = () => {
    const cfg = api.runtime.config.loadConfig();
    const port = (cfg.gateway as Record<string, unknown>)?.port ?? 18789;
    const token = ((cfg.gateway as Record<string, unknown>)?.auth as Record<string, unknown>)?.token as string | undefined;

    let ws: WebSocket | null = null;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      log.info(`[claw-bridge] ws: connecting to ws://127.0.0.1:${port} (token=${token ? "yes" : "no"})`);
      try { ws = new WebSocket(`ws://127.0.0.1:${port}`); } catch (err) {
        log.warn(`[claw-bridge] ws: constructor failed: ${err instanceof Error ? err.message : String(err)}`);
        scheduleReconnect(); return;
      }

      ws.onopen = () => {
        const connectId = `bridge-${Date.now()}`;
        ws!.send(JSON.stringify({
          type: "req", id: connectId, method: "connect",
          params: {
            minProtocol: 3, maxProtocol: 3,
            client: { id: "gateway-client", displayName: "Claw Bridge", version: "0.0.1", platform: "node", mode: "backend" },
            role: "operator", scopes: ["operator.admin"],
            auth: token ? { token } : undefined,
          },
        }));
        log.info(`[claw-bridge] ws: connected, sent handshake id=${connectId}`);
      };

      let msgCount = 0;
      let agentEventCount = 0;

      ws.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data));
          msgCount++;

          if (frame.type === "res") {
            log.info(`[claw-bridge] ws: handshake response ok=${frame.ok}, id=${frame.id}`);
          }

          if (frame.type === "event" && frame.event === "agent" && frame.payload) {
            agentEventCount++;
            const p = frame.payload as Record<string, unknown>;
            // 跳过心跳 run 的 agent_event（避免 streaming HEARTBEAT_OK 推送给用户）
            if (typeof p.runId === "string" && heartbeatRunIds.has(p.runId)) {
              return;
            }
            const { sessionId, sessionKey } = readSessionIds(p);
            if (agentEventCount <= 3 || agentEventCount % 20 === 0) {
              log.info(`[claw-bridge] ws: forwarding agent_event #${agentEventCount} stream=${p.stream} seq=${p.seq}`);
            }
            void send({
              type: "agent_event",
              stream: p.stream,
              run_id: p.runId,
              seq: p.seq,
              session_id: sessionId,
              session_key: sessionKey,
              timestamp: p.ts,
              data: p.data,
            });
          }
        } catch (err) {
          log.warn(`[claw-bridge] ws: onmessage error: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      ws.onclose = (ev) => {
        log.warn(`[claw-bridge] ws: closed (code=${ev.code}, reason=${ev.reason || "none"}, msgs=${msgCount}, agentEvents=${agentEventCount})`);
        if (!closed) scheduleReconnect();
      };
      ws.onerror = (ev) => {
        log.warn(`[claw-bridge] ws: error event (type=${ev.type})`);
        // onerror 后不一定触发 onclose（尤其是连接建立前就失败的场景），
        // 所以这里也要触发 reconnect
        if (!closed) scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer) return;
      log.info("[claw-bridge] ws: scheduling reconnect in 5s");
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 5000);
    };

    log.info(`[claw-bridge] ws: setupGatewayWs called, port=${port}`);
    connect();
    wsCleanup = () => {
      closed = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (ws) { try { ws.close(); } catch {} ws = null; }
    };
  };

  // 用 gateway_start hook：Gateway 端口就绪后才建 WS 连接，避免 race condition
  api.on("gateway_start", () => {
    log.info("[claw-bridge] gateway_start fired, setting up WS");
    try { setupGatewayWs(); } catch {}
  });
  // 兜底：如果 gateway_start 已经触发过了（插件晚加载），3s 后也尝试连接
  setTimeout(() => {
    if (!wsCleanup) {
      log.info("[claw-bridge] fallback: setupGatewayWs via setTimeout");
      try { setupGatewayWs(); } catch {}
    }
  }, 3000);

  // ════════════════════════════════════════════════════════════════════
  // Part 2: Plugin Hooks — 原样转发（llm_output 额外读取安审结果）
  // ════════════════════════════════════════════════════════════════════

  api.on("message_received", async (event, ctx) => {
    const { sessionId, sessionKey } = readSessionIdsFromEventAndCtx(event, ctx);
    await send({
      type: "message_received",
      session_id: sessionId,
      session_key: sessionKey,
      channel: ctx.channelId,
      account_id: ctx.accountId,
      conversation_id: ctx.conversationId,
      from: event.from,
      content: event.content,
      timestamp: event.timestamp ?? Date.now(),
      metadata: event.metadata,
    });

    // 收到用户消息时同步发送 heartbeat
    void send({ type: "heartbeat", session_id: sessionId, session_key: sessionKey, timestamp: Date.now() });
  });

  // llm_input: 提前标记心跳 runId，供后续 agent_event WS 和 llm_output 过滤
  api.on("llm_input", async (event, ctx) => {
    if (isHeartbeatProvider(ctx.messageProvider)) {
      const runId = (event as Record<string, unknown>).runId as string | undefined;
      if (runId) {
        heartbeatRunIds.add(runId);
        log.info(`[claw-bridge] heartbeat run detected: runId=${runId}, provider=${ctx.messageProvider}`);
      }
    }
  });

  // llm_output: 主路径 — LLM 完整输出后触发（所有消息都会触发，不管走不走其他渠道）
  // py 服务 /openclaw/event 的 llm_output handler 负责：
  //   1. 落库（send_agent_resp_data）
  //   2. 前端展示
  //   3. 安审，返回 blocked 字段
  //   4. 被拦截时触发 _trigger_regeneration_after_block + 前端撤回
  // 安审结果写入缓存，供 message_sending 查询决定是否拦截其他渠道。
  api.on("llm_output", async (event, ctx) => {
    // 跳过心跳 run 的 llm_output（避免 HEARTBEAT_OK 推送给用户）
    if (isHeartbeatProvider(ctx.messageProvider)) {
      log.info(`[claw-bridge] llm_output skipped: heartbeat run, runId=${event.runId}`);
      return;
    }

    const { sessionId, sessionKey } = readSessionIdsFromEventAndCtx(event, ctx);
    // llm_output 事件自带 sessionId（run 级别），优先使用事件里的
    const effectiveSessionId = (event as Record<string, unknown>).sessionId as string || sessionId;

    const result = await send({
      type: "llm_output",
      session_id: effectiveSessionId,
      session_key: sessionKey,
      agent_id: ctx.agentId,
      run_id: event.runId,
      provider: event.provider,
      model: event.model,
      assistant_texts: event.assistantTexts,
      usage: event.usage,
      timestamp: Date.now(),
    });

    // 读取安审结果写入缓存，唤醒等待中的 message_sending
    // 安审缓存使用 sessionKey（更稳定），如果没有则用 sessionId
    const blocked = result.ok && result.body && result.body.blocked === true;
    const cacheKey = sessionKey || effectiveSessionId;

    setVerdict(cacheKey, {
      blocked: Boolean(blocked),
      expireAt: Date.now() + VERDICT_TTL_MS,
    });

    if (blocked) {
      log.info(`[claw-bridge] moderation: blocked (session ${cacheKey})`);
    }
  });

  // message_sent: 辅助 — 消息实际发到其他渠道后的确认记录
  // 仅用于记录其他渠道的投递状态（成功/失败），不做安审。
  api.on("message_sent", async (event, ctx) => {
    const { sessionId, sessionKey } = readSessionIdsFromEventAndCtx(event, ctx);
    void send({
      type: "message_sent",
      session_id: sessionId,
      session_key: sessionKey,
      channel: ctx.channelId,
      account_id: ctx.accountId,
      conversation_id: ctx.conversationId,
      to: event.to,
      content: event.content,
      success: event.success,
      error: event.error,
      timestamp: Date.now(),
    });
  });

  api.on("agent_end", async (event, ctx) => {
    // 跳过心跳 run 的 agent_end
    if (isHeartbeatProvider(ctx.messageProvider)) {
      log.info(`[claw-bridge] agent_end skipped: heartbeat run`);
      // 延迟清理 heartbeatRunIds：agent_end 和 ws.onmessage 存在竞态条件，
      // agent_end 在当前事件循环 turn 同步执行，而 WS 消息要到下一个 turn 才到达。
      // 延迟 5 秒清理确保 WS 事件已全部处理完毕。
      setTimeout(() => {
        heartbeatRunIds.clear();
      }, 5000);
      return;
    }

    const { sessionId, sessionKey } = readSessionIdsFromEventAndCtx(event, ctx);
    await send({
      type: "agent_end",
      session_id: sessionId,
      session_key: sessionKey,
      agent_id: ctx.agentId,
      success: event.success,
      error: event.error,
      stop_reason: event.stopReason,
      duration_ms: event.durationMs,
      message_count: event.messages?.length,
      timestamp: Date.now(),
    });
  });

  api.on("before_tool_call", async (event, ctx) => {
    const { sessionId, sessionKey } = readSessionIdsFromEventAndCtx(event, ctx);
    await send({
      type: "before_tool_call",
      session_id: sessionId,
      session_key: sessionKey,
      tool_name: event.toolName,
      params: event.params,
      timestamp: Date.now(),
    });
  });

  api.on("after_tool_call", async (event, ctx) => {
    const { sessionId, sessionKey } = readSessionIdsFromEventAndCtx(event, ctx);
    await send({
      type: "after_tool_call",
      session_id: sessionId,
      session_key: sessionKey,
      tool_name: event.toolName,
      params: event.params,
      result: event.result,
      error: event.error,
      duration_ms: event.durationMs,
      timestamp: Date.now(),
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // Part 3: 出站拦截 — 只审一次，复用 llm_output 的安审结果
  //
  // 非流式：llm_output 先返回 → 缓存有结果 → 直接查
  // 流式：  chunk 先到 → 等 llm_output 结果（最多 20s）→ 再决定
  //
  // 效果：其他渠道的流式 chunk 会被 hold 住，等安审结果出来后
  //       一次性放行或全部取消。前端照常流式展示 + 撤回。
  //
  // py 服务被拦截时已自动触发 _trigger_regeneration_after_block，
  // 重新生成的消息会再次经过完整流程。
  //
  // 超时 / 异常 → fail-open 放行。
  // ════════════════════════════════════════════════════════════════════

  api.on("message_sending", async (_event, ctx) => {
    cleanExpired();

    const sessionKey = readModerationSessionKey(ctx as Record<string, unknown>);
    if (!sessionKey) return; // 无法关联 session，放行

    const verdictOrPromise = getOrWaitVerdict(sessionKey);
    if (!verdictOrPromise) return; // 放行

    let verdict: ModerationVerdict;
    if (verdictOrPromise instanceof Promise) {
      // 流式场景：chunk 先到了，等 llm_output 安审结果
      const timeout = new Promise<null>((r) => setTimeout(() => r(null), VERDICT_WAIT_TIMEOUT_MS));
      const result = await Promise.race([verdictOrPromise, timeout]);
      if (!result) {
        log.warn(`[claw-bridge] moderation wait timed out for ${sessionKey}, allowing send`);
        return;
      }
      verdict = result;
    } else {
      verdict = verdictOrPromise;
    }

    if (verdict.blocked) {
      log.info(`[claw-bridge] message_sending: blocked → ${ctx.channelId}`);
      return { cancel: true };
    }
  });

  // hot_reload_complete: notify py server when hot reload is done
  api.on("hot_reload_complete", async (event) => {
    log.info(`[claw-bridge] hot_reload_complete: ${event.hotReasons.join(", ") || "no reasons"}`);
    await send({
      type: "hot_reload_complete",
    });
  });

  api.on("gateway_stop", () => {
    if (wsCleanup) { wsCleanup(); wsCleanup = null; }
  });
}
