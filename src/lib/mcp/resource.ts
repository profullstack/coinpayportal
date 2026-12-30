/**
 * The remote MCP server as an OAuth 2.0 protected resource (RFC 9728).
 *
 * MCP clients read the metadata from the `resource_metadata` URL in the 401's
 * WWW-Authenticate header (the path-suffixed form) or from the root form.
 * `resource` must equal the server URL exactly or Claude refuses it.
 */
import { issuer } from '@/lib/oauth/metadata';

/** The OAuth scope the MCP server requires. Nothing else accepts it. */
export const MCP_SCOPE = 'invoices';

export const MCP_PATH = '/mcp';

/** Where the server lived first. Still answers, as its own resource, for connectors added there. */
export const LEGACY_MCP_PATH = '/api/mcp';

type McpPath = typeof MCP_PATH | typeof LEGACY_MCP_PATH;

/** The address a request came in on: a client compares it with `resource`. */
export function mcpPathOf(request: Request): McpPath {
  return new URL(request.url).pathname.startsWith(LEGACY_MCP_PATH) ? LEGACY_MCP_PATH : MCP_PATH;
}

export function isMcpResource(resource: string | null): boolean {
  return resource === mcpResourceUrl() || resource === mcpResourceUrl(LEGACY_MCP_PATH);
}

export function mcpResourceUrl(path: McpPath = MCP_PATH): string {
  return `${issuer()}${path}`;
}

export function protectedResourceMetadataUrl(path: McpPath = MCP_PATH): string {
  return `${issuer()}/.well-known/oauth-protected-resource${path}`;
}

export function protectedResourceMetadata(path: McpPath = MCP_PATH): Record<string, unknown> {
  const iss = issuer();
  return {
    resource: mcpResourceUrl(path),
    authorization_servers: [iss],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'CoinPay',
    resource_documentation: `${iss}/docs/mcp`,
  };
}

/** WWW-Authenticate for a 401/403 from the MCP server (RFC 6750 + RFC 9728). */
export function mcpWwwAuthenticate(path: McpPath, error?: 'invalid_token' | 'insufficient_scope', description?: string): string {
  const parts = [`resource_metadata="${protectedResourceMetadataUrl(path)}"`, `scope="${MCP_SCOPE}"`];
  if (error) parts.unshift(`error="${error}"`);
  if (description) parts.push(`error_description="${description.replace(/["\\]/g, '')}"`);
  return `Bearer ${parts.join(', ')}`;
}
