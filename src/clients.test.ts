import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { createHindsightClients } from "./index.js";

it("creates high-level and generated clients with matching auth", async () => {
  const authorization: string[] = [];
  const server = http.createServer((request, response) => {
    authorization.push(request.headers.authorization ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        api_version: "1.4.0",
        features: {
          observations: true,
          mcp: true,
          worker: true,
          bank_config_api: true,
          bank_llm_health: true,
          file_upload_api: true,
          document_export_api: true,
          document_import_api: true,
          knowledge_banks: true,
          sessions: true,
          audit_log: true,
          llm_trace: false,
          store_document_text: true,
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const { port } = server.address() as AddressInfo;
    const clients = createHindsightClients({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "shared-secret",
    });

    await clients.client.getVersion();
    const generated = await clients.sdk.getVersion({
      client: clients.apiClient,
      throwOnError: true,
    });

    expect(generated.data.api_version).toBe("1.4.0");
    expect(authorization).toEqual([
      "Bearer shared-secret",
      "Bearer shared-secret",
    ]);
  } finally {
    server.close();
    await once(server, "close");
  }
});
