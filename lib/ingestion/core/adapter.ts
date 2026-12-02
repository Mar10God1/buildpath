// The contract every outside source of plans implements. The pipeline, the routes and the database only ever talk
// to this, so adding a source means adding one file under lib/ingestion/adapters and registering it.
import type { FileFormat, SourceProvider } from "./schema";

/** A provider's OAuth tokens, encrypted for one company. Only the token store (Phase 2) can open it. */
export type EncryptedTokenPayload = {
  provider: SourceProvider;
  tenantId: string;
  ciphertext: string;
  iv: string;
  keyVersion: number;
  expiresAt: string | null;
};

export type ExternalProject = { externalProjectId: string; name: string; metadata?: Record<string, unknown> };

/** One file or drawing as the provider describes it, before it is normalized. */
export type RawBlueprintAsset = {
  /** The provider's id for this file or drawing. */
  assetId: string;
  /** The provider's id for the package it belongs to, when it has one. */
  externalSetId: string | null;
  name: string;
  fileFormat: FileFormat;
  sizeBytes: number | null;
  revision: string | null;
  revisionDate: string | null;
  /** Sheet number and title when the provider already knows them (Procore, Autodesk). */
  sheetNumber?: string;
  sheetTitle?: string;
  modifiedAt: string | null;
  /** The provider's own payload, kept as it came. */
  metadata: Record<string, unknown>;
};

export type WebhookSyncEvent = {
  provider: SourceProvider;
  externalProjectId: string;
  assetId: string | null;
  kind: "created" | "updated" | "deleted";
  receivedAt: string;
};

export interface BlueprintProviderAdapter {
  providerName: SourceProvider;
  getAuthUrl?(state: string): string;
  exchangeCodeForTokens?(code: string): Promise<EncryptedTokenPayload>;
  validateCredentials(credentials: EncryptedTokenPayload): Promise<boolean>;
  listAvailableProjects(credentials: EncryptedTokenPayload): Promise<ExternalProject[]>;
  fetchDrawingSets(credentials: EncryptedTokenPayload, externalProjectId: string): Promise<RawBlueprintAsset[]>;
  downloadAssetStream(credentials: EncryptedTokenPayload, assetId: string): Promise<ReadableStream>;
  handleWebhook?(request: Request): Promise<WebhookSyncEvent[]>;
}
