import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createAffinityExtension,
  type AffinityExtensionDependencies,
} from "../src/index.ts";

type EventHandler = (
  event: any,
  context: ExtensionContext,
) => unknown | Promise<unknown>;
type CommandHandler = (
  args: string,
  context: ExtensionCommandContext,
) => Promise<void>;

function createTestExtension(dependencies: AffinityExtensionDependencies = {}) {
  return createAffinityExtension({
    loadConfig: () => ({
      config: {
        auto: false,
        threshold: 3,
        errorStatuses: [401, 403, 408, 425, 429, "500-599"],
      },
      warnings: [],
    }),
    ...dependencies,
  });
}

function createHarness(options: { branch?: any[]; sessionId?: string } = {}) {
  const handlers = new Map<string, EventHandler[]>();
  const commands = new Map<string, CommandHandler>();
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> =
    [];
  const notifications: Array<{ message: string; level: string }> = [];
  const branch = options.branch ?? [];

  const pi = {
    on(event: string, handler: EventHandler) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
    registerCommand(name: string, options: { handler: CommandHandler }) {
      commands.set(name, options.handler);
    },
    appendEntry(customType: string, data: unknown) {
      const entry = { type: "custom" as const, customType, data };
      entries.push(entry);
      branch.push(entry);
      return `entry-${entries.length}`;
    },
  } as unknown as ExtensionAPI;

  const context = {
    cwd: "C:/workspace",
    model: { provider: "relay-a", id: "gpt-test" },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "native-session-id",
      getBranch: () => branch,
    },
    isProjectTrusted: () => false,
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
      setStatus() {},
    },
  } as unknown as ExtensionCommandContext;

  async function emit(event: string, payload: Record<string, unknown>) {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) {
      const next = await handler({ type: event, ...payload }, context);
      if (next !== undefined) result = next;
    }
    return result;
  }

  return { pi, context, commands, entries, notifications, branch, emit };
}

test("manual rotation changes the next request affinity ID", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "11111111-2222-4333-8444-555555555555",
  })(harness.pi);

  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("rotate", harness.context);

  const headers = {
    authorization: "Bearer secret",
    session_id: "native-session-id",
    "x-client-request-id": "native-session-id",
  };
  await harness.emit("before_provider_headers", { headers });

  const payload = {
    model: "gpt-test",
    prompt_cache_key: "native-session-id",
    input: [{ role: "user", content: "keep me" }],
  };
  const rewrittenPayload = await harness.emit("before_provider_request", {
    payload,
  });

  assert.deepEqual(headers, {
    authorization: "Bearer secret",
    session_id: "11111111-2222-4333-8444-555555555555",
    "x-client-request-id": "11111111-2222-4333-8444-555555555555",
  });
  assert.deepEqual(rewrittenPayload, {
    model: "gpt-test",
    prompt_cache_key: "11111111-2222-4333-8444-555555555555",
    input: [{ role: "user", content: "keep me" }],
  });
});

test("rotation only rewrites affinity fields that are actually enabled", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  })(harness.pi);

  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("rotate", harness.context);

  const headers: Record<string, string | null | undefined> = {
    "Session-ID": "native-session-id",
    "x-session-affinity": null,
    "x-affinity": undefined,
  };
  await harness.emit("before_provider_headers", { headers });

  const nested = { prompt_cache_key: "message-content" };
  const payload = {
    prompt_cache_key: undefined,
    promptCacheKey: "native-session-id",
    input: [nested],
  };
  const rewrittenPayload = await harness.emit("before_provider_request", {
    payload,
  });

  assert.deepEqual(headers, {
    "Session-ID": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "x-session-affinity": null,
    "x-affinity": undefined,
  });
  assert.deepEqual(rewrittenPayload, {
    prompt_cache_key: undefined,
    promptCacheKey: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    input: [nested],
  });
  assert.equal(payload.promptCacheKey, "native-session-id");
  assert.equal(nested.prompt_cache_key, "message-content");
});

test("provider state is isolated and reset restores the native ID", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb",
  })(harness.pi);

  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("rotate", harness.context);

  harness.context.model = {
    provider: "relay-b",
    id: "gpt-test",
  } as ExtensionContext["model"];
  const relayBHeaders = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: relayBHeaders });
  assert.equal(relayBHeaders.session_id, "native-session-id");

  harness.context.model = {
    provider: "relay-a",
    id: "gpt-test",
  } as ExtensionContext["model"];
  await harness.commands.get("affinity")?.("reset", harness.context);
  const relayAHeaders = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: relayAHeaders });
  assert.equal(relayAHeaders.session_id, "native-session-id");
});

test("rotation survives reloading the same session", async () => {
  const first = createHarness();
  createTestExtension({
    createId: () => "12345678-1111-4222-8333-123456789abc",
  })(first.pi);
  await first.emit("session_start", { reason: "startup" });
  await first.commands.get("affinity")?.("rotate", first.context);

  const restored = createHarness({ branch: first.entries });
  createTestExtension({
    createId: () => "unused-id",
  })(restored.pi);
  await restored.emit("session_start", { reason: "reload" });

  const headers = { session_id: "native-session-id" };
  await restored.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "12345678-1111-4222-8333-123456789abc");
});

test("tree navigation rebuilds affinity state from the selected branch", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "12121212-1111-4222-8333-121212121212",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("rotate", harness.context);

  harness.branch.length = 0;
  await harness.emit("session_tree", {
    newLeafId: null,
    oldLeafId: "rotated-leaf",
  });

  const headers = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "native-session-id");
});

test("a new native session ID does not inherit an old rotation snapshot", async () => {
  const first = createHarness();
  createTestExtension({
    createId: () => "13131313-1111-4222-8333-131313131313",
  })(first.pi);
  await first.emit("session_start", { reason: "startup" });
  await first.commands.get("affinity")?.("rotate", first.context);

  const nextSession = createHarness({
    branch: first.entries,
    sessionId: "different-native-session-id",
  });
  createTestExtension()(nextSession.pi);
  await nextSession.emit("session_start", { reason: "fork" });

  const headers = { session_id: "different-native-session-id" };
  await nextSession.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "different-native-session-id");
});

test("automatic rotation is opt-in and uses the default three-error threshold", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "99999999-1111-4222-8333-999999999999",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await harness.emit("after_provider_response", { status: 500, headers: {} });
  }
  const manualHeaders = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: manualHeaders });
  assert.equal(manualHeaders.session_id, "native-session-id");

  await harness.commands.get("affinity")?.("auto on", harness.context);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await harness.emit("after_provider_response", { status: 500, headers: {} });
  }
  const beforeThreshold = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: beforeThreshold });
  assert.equal(beforeThreshold.session_id, "native-session-id");

  await harness.emit("after_provider_response", { status: 500, headers: {} });
  const afterThreshold = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: afterThreshold });
  assert.equal(
    afterThreshold.session_id,
    "99999999-1111-4222-8333-999999999999",
  );
});

test("threshold command changes the limit and success resets the error streak", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "77777777-1111-4222-8333-777777777777",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 2", harness.context);

  await harness.emit("after_provider_response", { status: 500, headers: {} });
  await harness.emit("after_provider_response", { status: 200, headers: {} });
  await harness.emit("after_provider_response", { status: 500, headers: {} });

  const afterReset = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: afterReset });
  assert.equal(afterReset.session_id, "native-session-id");

  await harness.emit("after_provider_response", { status: 503, headers: {} });
  const afterTwoConsecutiveErrors = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", {
    headers: afterTwoConsecutiveErrors,
  });
  assert.equal(
    afterTwoConsecutiveErrors.session_id,
    "77777777-1111-4222-8333-777777777777",
  );
});

test("final network or stream failures count once when no HTTP error was counted", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "66666666-1111-4222-8333-666666666666",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 2", harness.context);

  for (let turnIndex = 0; turnIndex < 2; turnIndex += 1) {
    await harness.emit("turn_start", { turnIndex, timestamp: turnIndex });
    await harness.emit("turn_end", {
      turnIndex,
      message: {
        role: "assistant",
        provider: "relay-a",
        stopReason: "error",
        errorMessage: "Connection error.",
      },
      toolResults: [],
    });
  }

  const headers = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "66666666-1111-4222-8333-666666666666");
});

test("an HTTP failure and its final assistant error are not double-counted", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "55555555-1111-4222-8333-555555555555",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 2", harness.context);

  await harness.emit("turn_start", { turnIndex: 0, timestamp: 0 });
  await harness.emit("after_provider_response", { status: 500, headers: {} });
  await harness.emit("turn_end", {
    turnIndex: 0,
    message: {
      role: "assistant",
      provider: "relay-a",
      stopReason: "error",
      errorMessage: "HTTP 500",
    },
    toolResults: [],
  });

  const afterOneHttpFailure = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", {
    headers: afterOneHttpFailure,
  });
  assert.equal(afterOneHttpFailure.session_id, "native-session-id");

  await harness.emit("after_provider_response", { status: 503, headers: {} });
  const afterSecondHttpFailure = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", {
    headers: afterSecondHttpFailure,
  });
  assert.equal(
    afterSecondHttpFailure.session_id,
    "55555555-1111-4222-8333-555555555555",
  );
});

test("a final excluded HTTP status is not mistaken for a network failure", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "51515151-1111-4222-8333-515151515151",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 1", harness.context);

  await harness.emit("turn_start", { turnIndex: 0, timestamp: 0 });
  await harness.emit("turn_end", {
    turnIndex: 0,
    message: {
      role: "assistant",
      provider: "relay-a",
      stopReason: "error",
      errorMessage: "OpenAI API error (400): invalid request",
    },
    toolResults: [],
  });
  const afterBadRequest = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: afterBadRequest });
  assert.equal(afterBadRequest.session_id, "native-session-id");

  await harness.emit("turn_start", { turnIndex: 1, timestamp: 1 });
  await harness.emit("turn_end", {
    turnIndex: 1,
    message: {
      role: "assistant",
      provider: "relay-a",
      stopReason: "error",
      errorMessage: "OpenAI API error (500): upstream unavailable",
    },
    toolResults: [],
  });
  const afterServerError = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: afterServerError });
  assert.equal(
    afterServerError.session_id,
    "51515151-1111-4222-8333-515151515151",
  );
});

test("Anthropic terminal HTTP status text follows configured counting rules", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "50505050-1111-4222-8333-505050505050",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 1", harness.context);

  await harness.emit("turn_start", { turnIndex: 0, timestamp: 0 });
  await harness.emit("turn_end", {
    turnIndex: 0,
    message: {
      role: "assistant",
      provider: "relay-a",
      stopReason: "error",
      errorMessage:
        '400 {"type":"error","error":{"type":"invalid_request_error"}}',
    },
    toolResults: [],
  });
  const afterBadRequest = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: afterBadRequest });
  assert.equal(afterBadRequest.session_id, "native-session-id");

  await harness.emit("turn_start", { turnIndex: 1, timestamp: 1 });
  await harness.emit("turn_end", {
    turnIndex: 1,
    message: {
      role: "assistant",
      provider: "relay-a",
      stopReason: "error",
      errorMessage: '500 {"type":"error","error":{"type":"api_error"}}',
    },
    toolResults: [],
  });
  const afterServerError = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: afterServerError });
  assert.equal(
    afterServerError.session_id,
    "50505050-1111-4222-8333-505050505050",
  );
});

test("provider response accounting stays with the provider active at turn start", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "52525252-1111-4222-8333-525252525252",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 1", harness.context);

  await harness.emit("turn_start", { turnIndex: 0, timestamp: 0 });
  harness.context.model = {
    provider: "relay-b",
    id: "gpt-test",
  } as ExtensionContext["model"];
  await harness.emit("after_provider_response", { status: 500, headers: {} });

  const relayBHeaders = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: relayBHeaders });
  assert.equal(relayBHeaders.session_id, "native-session-id");

  harness.context.model = {
    provider: "relay-a",
    id: "gpt-test",
  } as ExtensionContext["model"];
  const relayAHeaders = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers: relayAHeaders });
  assert.equal(
    relayAHeaders.session_id,
    "52525252-1111-4222-8333-525252525252",
  );
});

test("a successful HTTP response followed by a stream error counts once", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "53535353-1111-4222-8333-535353535353",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 1", harness.context);

  await harness.emit("turn_start", { turnIndex: 0, timestamp: 0 });
  await harness.emit("after_provider_response", { status: 200, headers: {} });
  await harness.emit("turn_end", {
    turnIndex: 0,
    message: {
      role: "assistant",
      provider: "relay-a",
      stopReason: "error",
      errorMessage: "terminated",
    },
    toolResults: [],
  });

  const headers = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "53535353-1111-4222-8333-535353535353");
});

test("status reports the current provider affinity mode without exposing the full ID", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "44444444-1111-4222-8333-444444444444",
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });

  await harness.commands.get("affinity")?.("", harness.context);
  assert.deepEqual(harness.notifications.at(-1), {
    message: "relay-a | 模式: 手动 | ID: 原生 | 错误: 0/3",
    level: "info",
  });

  await harness.commands.get("affinity")?.("rotate", harness.context);
  await harness.commands.get("affinity")?.("auto on", harness.context);
  await harness.commands.get("affinity")?.("threshold 5", harness.context);
  await harness.commands.get("affinity")?.("status", harness.context);
  assert.deepEqual(harness.notifications.at(-1), {
    message: "relay-a | 模式: 自动 | ID: 已轮换 (...44444444) | 错误: 0/5",
    level: "info",
  });
});

test("configuration supplies defaults for new provider state", async () => {
  const harness = createHarness();
  createTestExtension({
    createId: () => "33333333-1111-4222-8333-333333333333",
    loadConfig: () => ({
      config: { auto: true, threshold: 2, errorStatuses: [418] },
      warnings: [],
    }),
  })(harness.pi);
  await harness.emit("session_start", { reason: "startup" });

  await harness.emit("after_provider_response", { status: 500, headers: {} });
  await harness.emit("after_provider_response", { status: 418, headers: {} });
  const beforeConfiguredThreshold = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", {
    headers: beforeConfiguredThreshold,
  });
  assert.equal(beforeConfiguredThreshold.session_id, "native-session-id");

  await harness.emit("after_provider_response", { status: 418, headers: {} });
  const afterConfiguredThreshold = { session_id: "native-session-id" };
  await harness.emit("before_provider_headers", {
    headers: afterConfiguredThreshold,
  });
  assert.equal(
    afterConfiguredThreshold.session_id,
    "33333333-1111-4222-8333-333333333333",
  );
});

test("automatic mode and its partial error streak survive session reload", async () => {
  const first = createHarness();
  createTestExtension({
    createId: () => "22222222-1111-4222-8333-222222222222",
  })(first.pi);
  await first.emit("session_start", { reason: "startup" });
  await first.commands.get("affinity")?.("auto on", first.context);
  await first.emit("after_provider_response", { status: 500, headers: {} });

  const restored = createHarness({ branch: first.entries });
  createTestExtension({
    createId: () => "22222222-1111-4222-8333-222222222222",
  })(restored.pi);
  await restored.emit("session_start", { reason: "reload" });
  await restored.emit("after_provider_response", { status: 500, headers: {} });
  await restored.emit("after_provider_response", { status: 503, headers: {} });

  const headers = { session_id: "native-session-id" };
  await restored.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "22222222-1111-4222-8333-222222222222");
});

test("auto off stops counting and remains disabled after reload", async () => {
  const first = createHarness();
  createTestExtension({
    createId: () => "21212121-1111-4222-8333-212121212121",
  })(first.pi);
  await first.emit("session_start", { reason: "startup" });
  await first.commands.get("affinity")?.("auto on", first.context);
  await first.commands.get("affinity")?.("auto off", first.context);

  const restored = createHarness({ branch: first.entries });
  createTestExtension({
    createId: () => "21212121-1111-4222-8333-212121212121",
  })(restored.pi);
  await restored.emit("session_start", { reason: "reload" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await restored.emit("after_provider_response", {
      status: 500,
      headers: {},
    });
  }

  const headers = { session_id: "native-session-id" };
  await restored.emit("before_provider_headers", { headers });
  assert.equal(headers.session_id, "native-session-id");
  await restored.commands.get("affinity")?.("status", restored.context);
  assert.match(restored.notifications.at(-1)?.message ?? "", /模式: 手动/);
});
