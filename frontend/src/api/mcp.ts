import api from './client';

export interface McpTool { name: string; description: string; enabled: boolean; needsApproval: boolean; readOnly: boolean; warning?: string }
export interface McpServer {
  id: string; name: string; slug: string; description: string; transport: 'STDIO' | 'HTTP'; command: string | null; args: string[]; url: string | null; secretNames: string[];
  enabled: boolean; tools: McpTool[]; status: 'connected' | 'error' | 'unknown'; statusDetail: string | null; latencyMs: number | null; checkedAt: string | null;
}
export interface McpServerInput { name: string; description?: string; transport: 'STDIO' | 'HTTP'; command?: string; args?: string[]; url?: string; secrets?: Record<string, string | null>; enabled?: boolean }
export interface McpCall { id: string; tool: string; arguments: string; ok: boolean; result: string; durationMs: number; at: string; server: { name: string } }
export interface AccessKey { id: string; name: string; prefix: string; scopes: string[]; expiresAt: string | null; lastUsedAt: string | null; createdAt: string }

export const listMcpServers = async (): Promise<{ stdioAllowed: boolean; servers: McpServer[] }> => (await api.get('/mcp/servers')).data.data;
export const saveMcpServer = async (id: string | null, input: McpServerInput): Promise<McpServer> => (await (id ? api.put(`/mcp/servers/${id}`, input) : api.post('/mcp/servers', input))).data.data;
export const deleteMcpServer = async (id: string): Promise<void> => { await api.delete(`/mcp/servers/${id}`); };
export const checkMcpServer = async (id: string): Promise<McpServer> => (await api.post(`/mcp/servers/${id}/check`, {})).data.data;
export const setMcpTool = async (id: string, tool: { name: string; enabled?: boolean; needsApproval?: boolean; readOnly?: boolean }): Promise<McpServer> => (await api.patch(`/mcp/servers/${id}/tools`, tool)).data.data;
export const listMcpCalls = async (): Promise<McpCall[]> => (await api.get('/mcp/calls')).data.data;
export const listAccessKeys = async (): Promise<AccessKey[]> => (await api.get('/mcp/keys')).data.data;
export const createAccessKey = async (input: { name: string; scopes: string[]; days: number }): Promise<AccessKey & { token: string }> => (await api.post('/mcp/keys', input)).data.data;
export const revokeAccessKey = async (id: string): Promise<void> => { await api.delete(`/mcp/keys/${id}`); };
