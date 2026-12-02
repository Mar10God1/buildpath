// Finds the adapter for a source by name. Routes take the name from the URL (/api/ingestion/sync/[provider]) and
// ask here, so nothing outside lib/ingestion/adapters knows which sources exist.
import type { BlueprintProviderAdapter } from "./adapter";
import { SourceProvider } from "./schema";
import { directUploadAdapter } from "../adapters/directUpload";

const adapters = new Map<SourceProvider, BlueprintProviderAdapter>();

export function registerAdapter(adapter: BlueprintProviderAdapter) {
  adapters.set(adapter.providerName, adapter);
}
/** The adapter for a source, or null when the name is unknown or that source is not built yet. */
export function resolveAdapter(name: string): BlueprintProviderAdapter | null {
  const parsed = SourceProvider.safeParse(name);
  return parsed.success ? adapters.get(parsed.data) ?? null : null;
}
export const availableProviders = (): SourceProvider[] => [...adapters.keys()];

registerAdapter(directUploadAdapter);
