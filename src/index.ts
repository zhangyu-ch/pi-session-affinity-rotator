import { randomUUID } from "node:crypto";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_AFFINITY_CONFIG,
  loadAffinityConfig,
  matchesErrorStatus,
  type AffinityConfig,
  type AffinityConfigLoadResult,
} from "./config.ts";

const STATE_ENTRY_TYPE = "session-affinity-rotator-state";
const AFFINITY_HEADER_NAMES = new Set([
  "session_id",
  "session-id",
  "x-session-id",
  "x-client-request-id",
  "x-session-affinity",
  "x-affinity",
  "x-opencode-session",
]);
const AFFINITY_PAYLOAD_KEYS = ["prompt_cache_key", "promptCacheKey"] as const;

interface ProviderState {
  affinityId?: string;
  autoEnabled: boolean;
  threshold: number;
  consecutiveErrors: number;
}

interface StateSnapshot {
  version: 1;
  nativeSessionId: string;
  providers: Record<string, ProviderState>;
}

export interface AffinityExtensionDependencies {
  createId?: () => string;
  loadConfig?: (ctx: ExtensionContext) => AffinityConfigLoadResult;
}

function getProvider(ctx: ExtensionContext): string | undefined {
  return ctx.model?.provider;
}

function extractHttpStatus(message: string | undefined): number | undefined {
  if (!message) return undefined;

  const patterns = [
    /^\s*(\d{3})(?=\s*(?::|-|\{|\[)|\s+status\b)/i,
    /^\s*[a-z][^()\r\n]{0,80}\((\d{3})\)\s*:/i,
    /\bhttp(?:\s+(?:error|status))?\s*[:=]?\s*(\d{3})\b/i,
    /\bstatus(?:\s+code)?\s*[:=]\s*(\d{3})\b/i,
    /\bstatus\s+code\s+(\d{3})\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (!match) continue;
    const status = Number(match[1]);
    if (status >= 100 && status <= 599) return status;
  }
  return undefined;
}

function isTransportFailure(message: string | undefined): boolean {
  if (!message) return false;
  if (/^(?:connection error|terminated)\.?$/i.test(message.trim())) {
    return true;
  }
  return /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_[A-Z_]+|network(?:\s+error)?|fetch failed|socket hang up|connection (?:error|reset|refused|closed|terminated)|timed? out|timeout|stream (?:ended|closed|terminated|failed)|premature(?:ly)? (?:closed|ended)|response body (?:closed|terminated))\b/i.test(
    message,
  );
}

function rewriteExistingHeaders(
  headers: Record<string, string | null | undefined>,
  affinityId: string,
): void {
  for (const name of Object.keys(headers)) {
    if (
      AFFINITY_HEADER_NAMES.has(name.toLowerCase()) &&
      typeof headers[name] === "string"
    ) {
      headers[name] = affinityId;
    }
  }
}

function rewritePayload(payload: unknown, affinityId: string): unknown {
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  const keys = AFFINITY_PAYLOAD_KEYS.filter(
    (key) => typeof record[key] === "string",
  );
  if (keys.length === 0) return undefined;

  const rewritten = { ...record };
  for (const key of keys) rewritten[key] = affinityId;
  return rewritten;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createDefaultProviderState(config: AffinityConfig): ProviderState {
  return {
    autoEnabled: config.auto,
    threshold: config.threshold,
    consecutiveErrors: 0,
  };
}

function parseSnapshot(
  value: unknown,
  nativeSessionId: string,
  config: AffinityConfig,
): StateSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.version !== 1 ||
    value.nativeSessionId !== nativeSessionId ||
    !isRecord(value.providers)
  ) {
    return undefined;
  }

  const providers: Record<string, ProviderState> = {};
  for (const [provider, candidate] of Object.entries(value.providers)) {
    if (!isRecord(candidate)) continue;

    const state = createDefaultProviderState(config);
    if (typeof candidate.affinityId === "string") {
      state.affinityId = candidate.affinityId;
    }
    if (typeof candidate.autoEnabled === "boolean") {
      state.autoEnabled = candidate.autoEnabled;
    }
    if (
      Number.isInteger(candidate.threshold) &&
      (candidate.threshold as number) >= 1
    ) {
      state.threshold = candidate.threshold as number;
    }
    if (
      Number.isInteger(candidate.consecutiveErrors) &&
      (candidate.consecutiveErrors as number) >= 0
    ) {
      state.consecutiveErrors = candidate.consecutiveErrors as number;
    }
    providers[provider] = state;
  }

  return { version: 1, nativeSessionId, providers };
}

export function createAffinityExtension(
  dependencies: AffinityExtensionDependencies = {},
) {
  const createId = dependencies.createId ?? randomUUID;
  const resolveConfig =
    dependencies.loadConfig ??
    ((ctx: ExtensionContext) =>
      loadAffinityConfig({
        agentDir: getAgentDir(),
        cwd: ctx.cwd,
        configDirName: CONFIG_DIR_NAME,
        projectTrusted: ctx.isProjectTrusted(),
      }));

  return function affinityExtension(pi: ExtensionAPI): void {
    const providerStates = new Map<string, ProviderState>();
    const lastHttpStatusByProvider = new Map<string, number>();
    let config: AffinityConfig = {
      auto: DEFAULT_AFFINITY_CONFIG.auto,
      threshold: DEFAULT_AFFINITY_CONFIG.threshold,
      errorStatuses: [...DEFAULT_AFFINITY_CONFIG.errorStatuses],
    };
    let nativeSessionId: string | undefined;
    let activeTurnProvider: string | undefined;

    function restoreStateFromBranch(ctx: ExtensionContext): void {
      providerStates.clear();
      lastHttpStatusByProvider.clear();
      activeTurnProvider = undefined;
      if (!nativeSessionId) return;

      const snapshotEntry = [...ctx.sessionManager.getBranch()]
        .reverse()
        .find(
          (entry) =>
            entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE,
        );
      if (snapshotEntry?.type !== "custom") return;

      const snapshot = parseSnapshot(
        snapshotEntry.data,
        nativeSessionId,
        config,
      );
      if (!snapshot) return;
      for (const [provider, state] of Object.entries(snapshot.providers)) {
        providerStates.set(provider, state);
      }
    }

    function getOrCreateProviderState(provider: string): ProviderState {
      const existing = providerStates.get(provider);
      if (existing) return existing;

      const created = createDefaultProviderState(config);
      providerStates.set(provider, created);
      return created;
    }

    function persistState(): void {
      if (!nativeSessionId) return;
      const providers = Object.fromEntries(
        [...providerStates].map(([provider, state]) => [
          provider,
          { ...state },
        ]),
      );
      const snapshot: StateSnapshot = {
        version: 1,
        nativeSessionId,
        providers,
      };
      pi.appendEntry(STATE_ENTRY_TYPE, snapshot);
    }

    function resetFailureStreak(state: ProviderState): void {
      if (state.consecutiveErrors === 0) return;
      state.consecutiveErrors = 0;
      persistState();
    }

    function recordFailure(
      provider: string,
      state: ProviderState,
      ctx: ExtensionContext,
    ): void {
      state.consecutiveErrors += 1;
      if (state.consecutiveErrors >= state.threshold) {
        state.affinityId = createId();
        state.consecutiveErrors = 0;
        ctx.ui.notify(
          `${provider} 连续 ${state.threshold} 次请求失败，已自动轮换亲和 ID；下一次 provider 请求生效。`,
          "warning",
        );
      }
      persistState();
    }

    pi.on("session_start", (_event, ctx) => {
      nativeSessionId = ctx.sessionManager.getSessionId();

      const loaded = resolveConfig(ctx);
      config = {
        auto: loaded.config.auto,
        threshold: loaded.config.threshold,
        errorStatuses: [...loaded.config.errorStatuses],
      };
      for (const warning of loaded.warnings) {
        ctx.ui.notify(warning, "warning");
      }

      restoreStateFromBranch(ctx);
    });

    pi.on("session_tree", (_event, ctx) => {
      nativeSessionId = ctx.sessionManager.getSessionId();
      restoreStateFromBranch(ctx);
    });

    pi.registerCommand("affinity", {
      description: "管理当前 provider 的会话亲和 ID",
      getArgumentCompletions: (prefix) => {
        const options = [
          "status",
          "rotate",
          "reset",
          "auto on",
          "auto off",
          "threshold 3",
          "help",
        ];
        const matches = options
          .filter((value) => value.startsWith(prefix.toLowerCase()))
          .map((value) => ({ value, label: value }));
        return matches.length > 0 ? matches : null;
      },
      handler: async (args, ctx) => {
        const normalizedArgs = args.trim().toLowerCase();
        const [action, value] = normalizedArgs
          ? normalizedArgs.split(/\s+/)
          : ["status", undefined];
        const usage =
          "用法：/affinity status|rotate|reset|auto on|off|threshold <正整数>";
        if (
          action === "help" ||
          !["status", "rotate", "reset", "auto", "threshold"].includes(action)
        ) {
          ctx.ui.notify(usage, action === "help" ? "info" : "error");
          return;
        }

        const provider = getProvider(ctx);
        if (!provider) {
          ctx.ui.notify("当前没有可用的 provider，无法修改亲和 ID。", "error");
          return;
        }

        const existingState = providerStates.get(provider);
        if (action === "status") {
          const state = existingState ?? createDefaultProviderState(config);
          const mode = state.autoEnabled ? "自动" : "手动";
          const id = state.affinityId
            ? `已轮换 (...${state.affinityId.slice(-8)})`
            : "原生";
          ctx.ui.notify(
            `${provider} | 模式: ${mode} | ID: ${id} | 错误: ${state.consecutiveErrors}/${state.threshold}`,
            "info",
          );
          return;
        }

        const state = existingState ?? getOrCreateProviderState(provider);
        if (action === "threshold") {
          const threshold = Number(value);
          if (!Number.isSafeInteger(threshold) || threshold < 1) {
            ctx.ui.notify("用法：/affinity threshold <正整数>", "error");
            return;
          }
          state.threshold = threshold;
          state.consecutiveErrors = 0;
          persistState();
          ctx.ui.notify(
            `${provider} 自动轮换阈值已设为 ${threshold}。`,
            "info",
          );
          return;
        }

        if (action === "auto") {
          if (value !== "on" && value !== "off") {
            ctx.ui.notify("用法：/affinity auto on|off", "error");
            return;
          }
          state.autoEnabled = value === "on";
          state.consecutiveErrors = 0;
          persistState();
          ctx.ui.notify(
            `${provider} 自动轮换已${state.autoEnabled ? "开启" : "关闭"}。`,
            "info",
          );
          return;
        }

        if (action === "reset") {
          state.affinityId = undefined;
          state.consecutiveErrors = 0;
          persistState();
          ctx.ui.notify(
            `已恢复 ${provider} 的原生 session ID；下一次 provider 请求生效。`,
            "info",
          );
          return;
        }

        const affinityId = createId();
        state.affinityId = affinityId;
        state.consecutiveErrors = 0;
        persistState();
        ctx.ui.notify(
          `已轮换 ${provider} 的亲和 ID；下一次 provider 请求生效。`,
          "info",
        );
      },
    });

    pi.on("turn_start", (_event, ctx) => {
      activeTurnProvider = getProvider(ctx);
      if (activeTurnProvider) {
        lastHttpStatusByProvider.delete(activeTurnProvider);
      }
    });

    pi.on("after_provider_response", (event, ctx) => {
      const provider = activeTurnProvider ?? getProvider(ctx);
      if (!provider) return;
      lastHttpStatusByProvider.set(provider, event.status);

      const state =
        providerStates.get(provider) ??
        (config.auto ? getOrCreateProviderState(provider) : undefined);
      if (!state?.autoEnabled) return;

      if (!matchesErrorStatus(event.status, config.errorStatuses)) {
        resetFailureStreak(state);
        return;
      }

      recordFailure(provider, state, ctx);
    });

    pi.on("turn_end", (event, ctx) => {
      const provider =
        event.message.role === "assistant"
          ? event.message.provider
          : (activeTurnProvider ?? getProvider(ctx));
      activeTurnProvider = undefined;
      if (!provider) return;

      const lastHttpStatus = lastHttpStatusByProvider.get(provider);
      lastHttpStatusByProvider.delete(provider);

      const state =
        providerStates.get(provider) ??
        (config.auto ? getOrCreateProviderState(provider) : undefined);
      if (!state?.autoEnabled) return;
      if (
        event.message.role !== "assistant" ||
        event.message.stopReason !== "error"
      ) {
        return;
      }

      const finalHttpStatus = extractHttpStatus(event.message.errorMessage);
      if (lastHttpStatus === undefined && finalHttpStatus !== undefined) {
        if (matchesErrorStatus(finalHttpStatus, config.errorStatuses)) {
          recordFailure(provider, state, ctx);
        } else {
          resetFailureStreak(state);
        }
        return;
      }

      const isNoResponseTransportFailure =
        lastHttpStatus === undefined &&
        isTransportFailure(event.message.errorMessage);
      const isStreamFailure =
        lastHttpStatus !== undefined &&
        lastHttpStatus >= 200 &&
        lastHttpStatus <= 399 &&
        isTransportFailure(event.message.errorMessage);
      if (isNoResponseTransportFailure || isStreamFailure) {
        recordFailure(provider, state, ctx);
      } else if (lastHttpStatus === undefined) {
        resetFailureStreak(state);
      }
    });

    pi.on("before_provider_headers", (event, ctx) => {
      const provider = getProvider(ctx);
      if (!provider) return;

      const state = providerStates.get(provider);
      if (!state?.affinityId) return;
      rewriteExistingHeaders(event.headers, state.affinityId);
    });

    pi.on("before_provider_request", (event, ctx) => {
      const provider = getProvider(ctx);
      if (!provider) return;

      const state = providerStates.get(provider);
      if (!state?.affinityId) return;
      return rewritePayload(event.payload, state.affinityId);
    });
  };
}

export default createAffinityExtension();
