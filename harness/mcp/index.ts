/** MCP servers: their configuration and lifecycle, the client, and the pool that turns their tools into harness tools. Other subsystems import from here and nowhere else in this directory (ADR 45). */
export { McpPool } from "./pool.ts";
export { describeServer, isMcpTool, type McpDeps, McpServers, pinServer, serverOf, serverState, type ServerStatus } from "./servers.ts";
