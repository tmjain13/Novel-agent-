import { RiskLevel } from './contracts';
import { CapabilityRegistry, UniversalCapabilityDescriptor } from './capabilityRegistry';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionLevel,
  RISK_LEVEL_RANK,
} from './permissionTypes';
import { JsonSchema } from './schemaValidator';

export const MAX_DISCOVERY_RESULTS = 25;

export interface CapabilityDiscoveryQuery {
  category?: string;
  operation?: string;
  resourceType?: string;
  accessMode?: CapabilityAccessMode;
  riskTolerance?: RiskLevel;
  executionEnvironment?: CapabilityExecutionEnvironment;
  searchTerms?: string[];
  includeUnavailable?: boolean;
  limit?: number;
  offset?: number;
}

export interface DiscoveredCapabilitySummary {
  id: string;
  name: string;
  description: string;
  category: string;
  connectorId: string;
  operation: string;
  availability: CapabilityAvailability;
  riskLevel: RiskLevel;
  accessMode: CapabilityAccessMode;
  requiredPermission: PermissionLevel;
  requiredScopes: string[];
  requiresApproval: boolean;
  executionEnvironment: CapabilityExecutionEnvironment;
  reversible: boolean;
  idempotent: boolean;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  limitations: string[];
  score: number;
}

export interface CapabilityDiscoveryResponse {
  totalMatches: number;
  returnedCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  capabilities: DiscoveredCapabilitySummary[];
  notice: string;
}

function scoreCapability(cap: UniversalCapabilityDescriptor, query: CapabilityDiscoveryQuery): number {
  let score = cap.availability === CapabilityAvailability.Available ? 50 : 0;
  if (cap.trusted) score += 10;

  if (query.category && cap.category.toLowerCase() === query.category.toLowerCase()) {
    score += 30;
  }
  if (query.operation) {
    const op = query.operation.toLowerCase();
    if (cap.operation.toLowerCase() === op) score += 40;
    else if (cap.operation.toLowerCase().includes(op)) score += 20;
  }
  if (query.resourceType) {
    const rt = query.resourceType.toLowerCase();
    if (
      cap.category.toLowerCase().includes(rt) ||
      cap.tags.some((t) => t.toLowerCase().includes(rt)) ||
      cap.id.toLowerCase().includes(rt)
    ) {
      score += 20;
    }
  }
  if (query.searchTerms && query.searchTerms.length > 0) {
    const hay = `${cap.id} ${cap.name} ${cap.description} ${cap.category} ${cap.operation} ${cap.tags.join(' ')}`.toLowerCase();
    for (const rawTerm of query.searchTerms) {
      const term = rawTerm.trim().toLowerCase();
      if (!term) continue;
      if (cap.id.toLowerCase().includes(term)) score += 25;
      else if (cap.name.toLowerCase().includes(term)) score += 20;
      else if (cap.tags.some((t) => t.toLowerCase() === term)) score += 18;
      else if (hay.includes(term)) score += 8;
    }
  }
  return score;
}

/**
 * Deterministic progressive capability discovery.
 * - Never grants permissions.
 * - Never exposes secrets or private user data.
 * - Bounds returned results and supports pagination.
 */
export function discoverCapabilities(
  registry: CapabilityRegistry,
  query: CapabilityDiscoveryQuery = {}
): CapabilityDiscoveryResponse {
  const limit = Math.max(1, Math.min(query.limit ?? 10, MAX_DISCOVERY_RESULTS));
  const offset = Math.max(0, query.offset ?? 0);
  const terms = (query.searchTerms || []).map((t) => t.trim().toLowerCase()).filter(Boolean);

  const candidates = registry.listCapabilities().filter((cap) => {
    if (!query.includeUnavailable && (!cap.enabled || cap.availability !== CapabilityAvailability.Available)) {
      return false;
    }
    if (query.category && cap.category.toLowerCase() !== query.category.toLowerCase()) {
      return false;
    }
    if (query.operation && !cap.operation.toLowerCase().includes(query.operation.toLowerCase())) {
      return false;
    }
    if (query.accessMode && cap.accessMode !== query.accessMode) {
      return false;
    }
    if (query.executionEnvironment && cap.executionEnvironment !== query.executionEnvironment) {
      return false;
    }
    if (
      query.riskTolerance &&
      RISK_LEVEL_RANK[cap.riskLevel] > RISK_LEVEL_RANK[query.riskTolerance]
    ) {
      return false;
    }
    if (query.resourceType) {
      const rt = query.resourceType.toLowerCase();
      const hay = `${cap.id} ${cap.category} ${cap.description} ${cap.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(rt)) return false;
    }
    if (terms.length > 0) {
      const hay = `${cap.id} ${cap.name} ${cap.description} ${cap.category} ${cap.operation} ${cap.tags.join(' ')}`.toLowerCase();
      if (!terms.some((term) => hay.includes(term))) return false;
    }
    return true;
  });

  const ranked = candidates
    .map((cap) => ({ cap, score: scoreCapability(cap, query) }))
    .sort((a, b) => b.score - a.score || a.cap.id.localeCompare(b.cap.id));

  const page = ranked.slice(offset, offset + limit).map(({ cap, score }) => ({
    id: cap.id,
    name: cap.name,
    description: cap.description,
    category: cap.category,
    connectorId: cap.connectorId,
    operation: cap.operation,
    availability: cap.availability,
    riskLevel: cap.riskLevel,
    accessMode: cap.accessMode,
    requiredPermission: cap.requiredPermission,
    requiredScopes: cap.requiredScopes,
    requiresApproval: cap.requiresApproval,
    executionEnvironment: cap.executionEnvironment,
    reversible: cap.reversible,
    idempotent: cap.idempotent,
    inputSchema: cap.inputSchema,
    outputSchema: cap.outputSchema,
    limitations: cap.limitations,
    score,
  }));

  return {
    totalMatches: ranked.length,
    returnedCount: page.length,
    offset,
    limit,
    hasMore: offset + page.length < ranked.length,
    capabilities: page,
    notice: 'Capability discovery returns metadata only and never grants permissions or exposes private data.',
  };
}
