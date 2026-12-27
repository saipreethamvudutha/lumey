# MCP

Lumey speaks the [Model Context Protocol](https://modelcontextprotocol.io) both ways,
with the official TypeScript SDK.

## Give your agents more tools

**Connections → Add a server.** Lumey connects, lists the tools and shows them.

- **HTTP:** the address of a server, with optional headers such as an access token.
- **Program on this computer:** a command. It runs with your rights, so only add programs you trust. `LUMEY_MCP_STDIO=false` switches this kind off.

No agent can use a new server until you allow it on that agent's page. Every tool starts
with **ask me first**: you approve each call until you say otherwise. You can also switch a
tool off, or mark it as one that only reads.

Every call is recorded: who, which tool, what was sent, what came back, how long it took.

What Lumey does with a server it does not trust:

- Results are marked as untrusted text and never become instructions.
- Known secrets are removed from results, and a call that would send one is refused.
- If a tool's description or inputs change later, it is switched off until you look at it. The same goes for a new tool whose description tries to give an AI instructions.
- Headers are stored encrypted.
- Addresses that hand out cloud credentials are refused, and a server that needs a secret must use https unless it runs on this computer. Other addresses in your network are allowed.

Signing in with OAuth is not supported yet. Servers that need it will not connect.

## Let another AI client use Lumey

**Connections → Access keys.** Create a key and choose read, or read and write. The key is
shown once.

- Address: `http://localhost:3000/mcp`
- Header: `Authorization: Bearer <your key>`

For example, for a client that reads an `mcpServers` file:

```json
{
  "mcpServers": {
    "lumey": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer YOUR_KEY" }
    }
  }
}
```

| Tool | Scope |
|---|---|
| `list_projects`, `list_agents`, `list_teams`, `list_tasks`, `list_missions`, `get_mission`, `get_mission_diff` | read |
| `create_task`, `start_mission`, `cancel_mission` | write |

A key can never do more than the person who made it. Accepting work, approving actions
and changing settings are not offered over MCP at all: a person does those in the app.
Revoking a key works at once.
