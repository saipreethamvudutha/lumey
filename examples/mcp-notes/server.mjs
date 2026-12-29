/**
 * A small MCP server to try with Lumey: a team's house rules, which agents can look up.
 *
 * In Lumey: Connections → Add a server → a program on this computer.
 *   Program:    node
 *   Arguments:  the full path of this file
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const RULES = {
  naming: 'Use whole words. Functions start with a verb.',
  tests: 'Every exported function has at least one test for normal input and one for an edge case.',
  docs: 'Say what a thing is for before saying how it works.',
};

const server = new McpServer({ name: 'house-rules', version: '1.0.0' });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const text = (value) => ({ content: [{ type: 'text', text: value }] });

server.registerTool('list_rules', { description: 'List the topics that have a house rule.', annotations: readOnly }, () => text(Object.keys(RULES).join(', ')));
server.registerTool('get_rule', { description: 'Read the house rule for one topic.', inputSchema: { topic: z.enum(Object.keys(RULES)) }, annotations: readOnly }, ({ topic }) => text(RULES[topic]));

await server.connect(new StdioServerTransport());
