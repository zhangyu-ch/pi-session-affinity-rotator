import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamOpenAI } from "@earendil-works/pi-ai/api/openai-responses";
import type { Context, Model, ProviderResponse } from "@earendil-works/pi-ai";

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function runFailingProvider(
  status: number,
  maxRetries: number,
): Promise<{
  requestCount: number;
  responseStatuses: number[];
  stopReason: string;
  errorMessage: string | undefined;
}> {
  let requestCount = 0;
  const server = createServer((_request, response) => {
    requestCount += 1;
    response.writeHead(status, {
      "content-type": "application/json",
      "retry-after-ms": "1",
    });
    response.end(
      JSON.stringify({
        error: {
          message: `synthetic HTTP ${status}`,
          type: status >= 500 ? "server_error" : "invalid_request_error",
        },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address() as AddressInfo;
    const model: Model<"openai-responses"> = {
      id: "runtime-probe",
      name: "Runtime probe",
      api: "openai-responses",
      provider: "runtime-probe",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 256,
    };
    const context: Context = {
      messages: [{ role: "user", content: "probe", timestamp: 0 }],
    };
    const responseStatuses: number[] = [];
    const output = await streamOpenAI(model, context, {
      apiKey: "test-key",
      maxRetries,
      onResponse(response: ProviderResponse) {
        responseStatuses.push(response.status);
      },
    }).result();

    return {
      requestCount,
      responseStatuses,
      stopReason: output.stopReason,
      errorMessage: output.errorMessage,
    };
  } finally {
    await closeServer(server);
  }
}

async function runFailingAnthropicProvider(
  status: number,
  maxRetries: number,
): Promise<{
  requestCount: number;
  responseStatuses: number[];
  stopReason: string;
  errorMessage: string | undefined;
}> {
  let requestCount = 0;
  const server = createServer((_request, response) => {
    requestCount += 1;
    response.writeHead(status, {
      "content-type": "application/json",
      "retry-after-ms": "1",
    });
    response.end(
      JSON.stringify({
        type: "error",
        error: {
          type: status >= 500 ? "api_error" : "invalid_request_error",
          message: `synthetic HTTP ${status}`,
        },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address() as AddressInfo;
    const model: Model<"anthropic-messages"> = {
      id: "claude-runtime-probe",
      name: "Anthropic runtime probe",
      api: "anthropic-messages",
      provider: "runtime-probe",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 256,
    };
    const context: Context = {
      messages: [{ role: "user", content: "probe", timestamp: 0 }],
    };
    const responseStatuses: number[] = [];
    const output = await streamAnthropic(model, context, {
      apiKey: "test-key",
      maxRetries,
      onResponse(response: ProviderResponse) {
        responseStatuses.push(response.status);
      },
    }).result();

    return {
      requestCount,
      responseStatuses,
      stopReason: output.stopReason,
      errorMessage: output.errorMessage,
    };
  } finally {
    await closeServer(server);
  }
}

async function runOpenAITransportProbe(baseUrl: string): Promise<{
  responseStatuses: number[];
  stopReason: string;
  errorMessage: string | undefined;
}> {
  const model: Model<"openai-responses"> = {
    id: "runtime-probe",
    name: "Runtime probe",
    api: "openai-responses",
    provider: "runtime-probe",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 4096,
    maxTokens: 256,
  };
  const context: Context = {
    messages: [{ role: "user", content: "probe", timestamp: 0 }],
  };
  const responseStatuses: number[] = [];
  const output = await streamOpenAI(model, context, {
    apiKey: "test-key",
    maxRetries: 0,
    timeoutMs: 1_000,
    onResponse(response: ProviderResponse) {
      responseStatuses.push(response.status);
    },
  }).result();

  return {
    responseStatuses,
    stopReason: output.stopReason,
    errorMessage: output.errorMessage,
  };
}

async function reserveClosedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await closeServer(server);
  return port;
}

test("Pi runtime exposes a terminal 400 only through the final error", async () => {
  const result = await runFailingProvider(400, 2);

  assert.equal(result.requestCount, 1);
  assert.deepEqual(result.responseStatuses, []);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /\b400\b/);
});

test("Pi runtime hides each failed HTTP retry from onResponse", async () => {
  const result = await runFailingProvider(500, 2);

  assert.equal(result.requestCount, 3);
  assert.deepEqual(result.responseStatuses, []);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /\b500\b/);
});

test("Anthropic runtime exposes a terminal 400 only in its final error text", async () => {
  const result = await runFailingAnthropicProvider(400, 2);

  assert.equal(result.requestCount, 1);
  assert.deepEqual(result.responseStatuses, []);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /^400\s+\{/);
});

test("Anthropic runtime hides failed retries and prefixes the final JSON with status", async () => {
  const result = await runFailingAnthropicProvider(500, 2);

  assert.equal(result.requestCount, 3);
  assert.deepEqual(result.responseStatuses, []);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /^500\s+\{/);
});

test("Pi runtime reports a refused connection with its canonical transport text", async () => {
  const port = await reserveClosedPort();
  const result = await runOpenAITransportProbe(`http://127.0.0.1:${port}/v1`);

  assert.deepEqual(result.responseStatuses, []);
  assert.equal(result.stopReason, "error");
  assert.equal(result.errorMessage, "Connection error.");
});

test("Pi runtime reports a disconnected successful response as terminated", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "content-length": "1000",
      connection: "close",
    });
    response.flushHeaders();
    setTimeout(() => response.destroy(), 10);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address() as AddressInfo;
    const result = await runOpenAITransportProbe(
      `http://127.0.0.1:${address.port}/v1`,
    );

    assert.deepEqual(result.responseStatuses, [200]);
    assert.equal(result.stopReason, "error");
    assert.equal(result.errorMessage, "terminated");
  } finally {
    await closeServer(server);
  }
});
