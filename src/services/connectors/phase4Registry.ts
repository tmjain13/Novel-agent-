import { ConnectorRegistry, defaultConnectorRegistry } from '../agent/connectorRegistry';
import { ConnectorMetadata } from '../agent/connectorTypes';
import { ExecutionError, ExecutionErrorCode } from '../agent/executionErrors';
import { CLOUDFLARE_CONNECTOR_ID, createCloudflareConnector } from './cloudflare/cloudflareConnector';
import { createLocalFileConnector, FILE_CONNECTOR_ID } from './files/fileConnector';
import { createGitHubConnector, GITHUB_CONNECTOR_ID } from './github/githubConnector';
import { importOpenApiJsonSpec } from './openapi/openApiImporter';
import { RestAuthConfig } from './openapi/openApiTypes';
import { createRestOpenApiConnector, setRestConnectorSecret } from './openapi/restConnector';
import {
  BROWSER_COMPANION_CONNECTOR_ID,
  createBrowserCompanionConnector,
} from './browser/browserConnector';
import { createWebsiteAuditConnector, WEBSITE_CONNECTOR_ID } from './website/websiteConnector';

export interface PendingConnectionRequest {
  requestId: string;
  connectorId: string;
  clientId: string;
  userId: string;
  reason: string;
  requestedAt: number;
  status: 'pending' | 'dismissed';
}

const pendingConnectionRequests = new Map<string, PendingConnectionRequest>();

let phase4InitPromise: Promise<void> | null = null;

/**
 * Idempotently registers all Phase 4 Universal Connectors into the ConnectorRegistry.
 * External auth-required connectors (GitHub, Cloudflare) remain disconnected until the
 * user supplies a RAM-only session token. Never auto-grants permissions.
 */
export async function ensurePhase4ConnectorsRegistered(
  registry: ConnectorRegistry = defaultConnectorRegistry,
  userId = 'local_user'
): Promise<void> {
  if (
    registry === defaultConnectorRegistry &&
    registry.getConnector(GITHUB_CONNECTOR_ID) &&
    registry.getConnector(CLOUDFLARE_CONNECTOR_ID) &&
    registry.getConnector(FILE_CONNECTOR_ID) &&
    registry.getConnector(WEBSITE_CONNECTOR_ID) &&
    registry.getConnector(BROWSER_COMPANION_CONNECTOR_ID)
  ) {
    return;
  }
  if (registry === defaultConnectorRegistry && phase4InitPromise) {
    return phase4InitPromise;
  }

  const run = async () => {
    if (!registry.getConnector(GITHUB_CONNECTOR_ID)) {
      await registry.registerConnector(
        createGitHubConnector({
          allowedRepos: [],
          blockDirectMainWrites: true,
        }),
        { userId, trustedInternal: false }
      );
    }
    if (!registry.getConnector(CLOUDFLARE_CONNECTOR_ID)) {
      await registry.registerConnector(createCloudflareConnector({}), {
        userId,
        trustedInternal: false,
      });
    }
    if (!registry.getConnector(FILE_CONNECTOR_ID)) {
      await registry.registerConnector(createLocalFileConnector(), {
        userId,
        trustedInternal: false,
      });
    }
    if (!registry.getConnector(WEBSITE_CONNECTOR_ID)) {
      await registry.registerConnector(createWebsiteAuditConnector({}), {
        userId,
        trustedInternal: false,
      });
    }
    if (!registry.getConnector(BROWSER_COMPANION_CONNECTOR_ID)) {
      await registry.registerConnector(createBrowserCompanionConnector(), {
        userId,
        trustedInternal: false,
      });
    }
  };

  if (registry === defaultConnectorRegistry) {
    phase4InitPromise = run().finally(() => {
      phase4InitPromise = null;
    });
    return phase4InitPromise;
  }
  return run();
}

/**
 * Safely imports an OpenAPI 3.x JSON specification, registers its REST connector,
 * and stores any optional credential strictly in the RAM-only vault.
 */
export async function registerOpenApiConnectorFromJson(options: {
  rawSpecJson: string;
  auth?: RestAuthConfig;
  ramSecret?: string | null;
  registry?: ConnectorRegistry;
  userId?: string;
  fetchImpl?: typeof fetch;
}): Promise<ConnectorMetadata> {
  const spec = importOpenApiJsonSpec(options.rawSpecJson);
  const registry = options.registry ?? defaultConnectorRegistry;
  const connector = createRestOpenApiConnector({
    spec,
    auth: options.auth ?? { type: 'none' },
    fetchImpl: options.fetchImpl,
  });
  const meta = await registry.registerConnector(connector, {
    userId: options.userId ?? 'local_user',
    trustedInternal: false,
  });
  if (options.ramSecret && options.auth && options.auth.type !== 'none') {
    setRestConnectorSecret(connector.connectorId, options.ramSecret);
    await registry.connectConnector(connector.connectorId);
    return registry.getConnectorMetadata(connector.connectorId) ?? meta;
  }
  return meta;
}

/**
 * Records a pending metadata-only connection request from an external MCP caller.
 * Credentials are NEVER accepted through MCP requests.
 */
export function recordConnectorConnectionRequest(input: {
  connectorId: string;
  clientId: string;
  userId: string;
  reason: string;
}): PendingConnectionRequest {
  if (!input.connectorId?.trim()) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'connectorId is required.', {
      retryable: false,
    });
  }
  const requestId = `creq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const record: PendingConnectionRequest = {
    requestId,
    connectorId: input.connectorId.trim(),
    clientId: input.clientId,
    userId: input.userId,
    reason: input.reason.trim().slice(0, 320),
    requestedAt: Date.now(),
    status: 'pending',
  };
  pendingConnectionRequests.set(requestId, record);
  return { ...record };
}

export function listPendingConnectionRequests(userId?: string): PendingConnectionRequest[] {
  return Array.from(pendingConnectionRequests.values())
    .filter((r) => r.status === 'pending' && (!userId || r.userId === userId))
    .sort((a, b) => b.requestedAt - a.requestedAt);
}

export function dismissPendingConnectionRequest(requestId: string): boolean {
  const existing = pendingConnectionRequests.get(requestId);
  if (!existing) return false;
  existing.status = 'dismissed';
  return true;
}
