ALTER TABLE "platform_mcp_servers" ALTER COLUMN "supported_agents" SET DEFAULT '["claude","codex","gemini","opencode","mimo","agy"]'::jsonb;--> statement-breakpoint
UPDATE "platform_mcp_servers"
SET
  "supported_agents" = '["claude","codex","gemini","opencode","mimo","agy"]'::jsonb,
  "updated_at" = now()
WHERE "supported_agents" = '["claude","codex","gemini","opencode","mimo"]'::jsonb;--> statement-breakpoint
UPDATE "capability_records"
SET
  "agents" = '["claude","codex","gemini","opencode","mimo","agy"]'::jsonb,
  "updated_at" = now()
WHERE "agents" = '["claude","codex","gemini","opencode","mimo"]'::jsonb
  AND (
    ("source" = 'platform' AND "kind" = 'mcp')
    OR ("source" = 'flow-package' AND "kind" IN ('skill', 'mcp', 'restriction', 'agent_definition'))
    OR ("source" = 'project' AND "material"->>'origin' = 'authored')
  );
