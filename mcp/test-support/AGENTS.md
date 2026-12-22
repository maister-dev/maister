# MCP test clients

Use `compiled-client.ts` for the packaged client and Streamable HTTP transport. Register the returned close operation immediately. Use a scoped test credential and avoid logging headers or tokens.

Run `pnpm --filter @maister/mcp test:integration` for wire behavior. Database-backed journeys belong to Web. Verify both transports with `pnpm --filter maister-web test:integration:external`. Preserve the same journey titles and IDs on stdio and HTTP.
