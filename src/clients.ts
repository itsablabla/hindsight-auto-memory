import {
  HindsightClient,
  createClient,
  createConfig,
  sdk as generatedSdk,
} from "@vectorize-io/hindsight-client";
import type {
  CreateHindsightClientsOptions,
  HindsightClients,
} from "./types.js";

/** Create matched high-level and generated clients from one public configuration. */
export function createHindsightClients(
  options: CreateHindsightClientsOptions,
): HindsightClients {
  const {
    apiClient: suppliedApiClient,
    sdk = generatedSdk,
    ...clientOptions
  } = options;
  const client = new HindsightClient(clientOptions);
  const headers: Record<string, string> = { ...clientOptions.headers };
  if (clientOptions.apiKey) {
    headers.Authorization = `Bearer ${clientOptions.apiKey}`;
  }
  const apiClient =
    suppliedApiClient ??
    createClient(
      createConfig({
        baseUrl: clientOptions.baseUrl,
        headers,
      }),
    );
  return { client, apiClient, sdk };
}
