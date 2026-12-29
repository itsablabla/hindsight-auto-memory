import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { expect, it } from "vitest";
import { withHindsightMemory } from "./index.js";

it("works with the official Hindsight client over HTTP", async () => {
  const requests: Array<{
    method?: string;
    url?: string;
    authorization?: string;
    body: Record<string, unknown>;
  }> = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(body) as Record<string, unknown>,
    });

    response.writeHead(200, { "content-type": "application/json" });
    if (request.url?.endsWith("/memories/recall")) {
      response.end(
        JSON.stringify({
          results: [{ id: "m1", text: "The user prefers dark mode." }],
        }),
      );
    } else if (request.url?.endsWith("/memories")) {
      response.end(
        JSON.stringify({
          success: true,
          bank_id: "user-test",
          items_count: 1,
          async: true,
        }),
      );
    } else {
      response.writeHead(404);
      response.end(JSON.stringify({ error: "Unexpected endpoint" }));
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const { port } = server.address() as AddressInfo;
    const client = new HindsightClient({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "test-key",
    });
    const run = withHindsightMemory(
      { client, bankId: "user-integration-test" },
      async (_turn, context) => {
        expect(context.memoryContext).toContain("The user prefers dark mode");
        return "You prefer dark mode.";
      },
    );

    await expect(
      run({ message: "What theme do I prefer?", turnId: "turn-sdk-1" }),
    ).resolves.toBe("You prefer dark mode.");

    expect(requests).toHaveLength(2);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe(
      "/v1/default/banks/user-integration-test/memories/recall",
    );
    expect(requests[0].authorization).toBe("Bearer test-key");
    expect(requests[0].body).toMatchObject({
      query: "What theme do I prefer?",
      max_tokens: 4096,
    });
    expect(requests[1].url).toBe(
      "/v1/default/banks/user-integration-test/memories",
    );
    expect(requests[1].body).toMatchObject({ async: true });
    expect(requests[1].body.items).toEqual([
      expect.objectContaining({
        content:
          "User: What theme do I prefer?\n\nAssistant: You prefer dark mode.",
        context: "AI assistant conversation",
        document_id: "turn-sdk-1",
      }),
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});
