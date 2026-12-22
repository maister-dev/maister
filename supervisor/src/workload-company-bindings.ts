import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type {
  CompanyBindingRequest,
  CompanyFacadeProbeRequest,
  CompanyRunnerCheckRequest,
} from "../../runtime/execution-host-company-binding";
import type { HostState } from "./host-state";
import type { RunnerCheckController } from "./runner-smoke-engine";

import {
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../runtime/execution-host-address";
import {
  readCompanyBindingRequest,
  readCompanyFacadeProbeRequest,
  readCompanyRunnerCheckRequest,
} from "../../runtime/execution-host-company-binding";
import { probeMcpServer } from "./mcp-probe";
import { RUNNER_EPOCH_HEADER } from "./workload-profile";
import {
  resolveInstalledWorkspaceFacade,
  trustedWebOrigin,
} from "./workspace-session-inputs";

export function registerWorkloadCompanyBindings(
  app: FastifyInstance,
  state: HostState,
  runnerChecks: Pick<RunnerCheckController, "runCompanyRunnerCheck">,
  logger: Logger,
): void {
  const log = logger.child({ component: "supervisor.company-bindings" });

  app.post(
    "/_workload/company-bindings",
    { bodyLimit: 8192 },
    async (request, reply) => {
      if (request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey) {
        return reply.code(403).send({
          code: "UNAUTHORIZED",
          message: "The current workload host identity is required",
        });
      }
      let parsed: CompanyBindingRequest;
      try {
        parsed = readCompanyBindingRequest(request.body);
      } catch {
        return reply.code(400).send({
          code: "PRECONDITION",
          message: "The company binding payload is invalid",
        });
      }
      const outcome = state.applyCompanyBinding(parsed);
      if (outcome === "conflict" || outcome === "stale") {
        log.warn(
          {
            companyId: parsed.companyId,
            grantRevision: parsed.grantRevision,
            action: parsed.action,
            outcome,
          },
          "company binding update rejected",
        );
        return reply.code(409).send({
          code: "CONFLICT",
          message: "Company binding revision conflict",
          details: {
            reason:
              outcome === "stale"
                ? "company_binding_stale"
                : "company_binding_conflict",
          },
        });
      }
      log.info(
        {
          companyId: parsed.companyId,
          grantRevision: parsed.grantRevision,
          action: parsed.action,
          outcome,
        },
        "company binding applied",
      );
      return reply.code(200).send({
        applied: true as const,
        revision: parsed.grantRevision,
        digest: parsed.bindingDigest,
        action: parsed.action,
      });
    },
  );

  app.post<{ Params: { companyId: string } }>(
    "/_workload/company-facade/:companyId",
    { bodyLimit: 8192 },
    async (request, reply) => {
      if (request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey) {
        return reply.code(403).send({
          code: "UNAUTHORIZED",
          message: "The current workload host identity is required",
        });
      }
      let parsed: CompanyFacadeProbeRequest;
      try {
        parsed = readCompanyFacadeProbeRequest(request.body);
      } catch {
        return reply.code(400).send({
          code: "PRECONDITION",
          message: "The company facade probe payload is invalid",
        });
      }
      if (parsed.companyId !== request.params.companyId) {
        return reply.code(400).send({
          code: "PRECONDITION",
          message: "The company facade probe target does not match the path",
        });
      }
      const binding = state.getActiveCompanyBinding(parsed.companyId);
      if (!binding || binding.revision !== parsed.grantRevision) {
        log.warn(
          {
            companyId: parsed.companyId,
            grantRevision: parsed.grantRevision,
            reason: "company_binding_required",
          },
          "company facade probe refused without matching applied binding",
        );
        return reply.code(403).send({
          code: "UNAUTHORIZED",
          message: "An applied company binding is required",
          details: { reason: "company_binding_required" },
        });
      }

      const observedAt = new Date().toISOString();
      const header = request.headers[WORKLOAD_WEB_ORIGIN_HEADER];
      const origin = trustedWebOrigin(
        typeof header === "string" ? header : undefined,
      );
      if (!origin?.startsWith("https://")) {
        log.warn(
          {
            companyId: parsed.companyId,
            grantRevision: parsed.grantRevision,
            reason: "workload_origin_unavailable",
          },
          "company facade probe unready: trusted HTTPS origin unavailable",
        );
        return reply.code(200).send({
          ok: false,
          toolset: "company" as const,
          observedAt,
          reason: "workload_origin_unavailable",
        });
      }
      const launch = resolveInstalledWorkspaceFacade();
      if (!launch) {
        return reply.code(200).send({
          ok: false,
          toolset: "company" as const,
          observedAt,
          reason: "facade_not_installed",
        });
      }
      const httpsEnvironment = Object.fromEntries(
        ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"]
          .filter((key) => process.env[key])
          .map((key) => [key, `env:${key}`]),
      );
      const result = await probeMcpServer(
        {
          ...launch,
          transport: "stdio",
          env: {
            ...httpsEnvironment,
            NODE_USE_ENV_PROXY: "1",
            MAISTER_MCP_FACADE_PROBE: "1",
            MAISTER_API_BASE_URL: origin,
            MAISTER_MCP_TOOLSET: "company",
          },
        },
        {
          timeoutMs: 10_000,
          requiredTools: ["assignment_question_ask", "assignment_context_get"],
        },
      );
      if (!result.ok || result.serverInfo?.name !== "maister-mcp") {
        log.warn(
          {
            companyId: parsed.companyId,
            grantRevision: parsed.grantRevision,
            reason: "facade_web_unreachable",
          },
          "company facade probe failed",
        );
        return reply.code(200).send({
          ok: false,
          toolset: "company" as const,
          observedAt: new Date().toISOString(),
          reason: "facade_web_unreachable",
        });
      }
      return reply.code(200).send({
        ok: true,
        toolset: "company" as const,
        observedAt: new Date().toISOString(),
      });
    },
  );

  app.post(
    "/_workload/company-runner-checks",
    { bodyLimit: 32 * 1024 },
    async (request, reply) => {
      if (request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey) {
        return reply.code(403).send({
          code: "UNAUTHORIZED",
          message: "The current workload host identity is required",
        });
      }
      let parsed: CompanyRunnerCheckRequest;
      try {
        parsed = readCompanyRunnerCheckRequest(request.body);
      } catch {
        return reply.code(400).send({
          code: "PRECONDITION",
          message: "The company runner check payload is invalid",
        });
      }
      const requestAbort = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) requestAbort.abort();
      };
      // Listen on reply.raw rather than request.raw: Node's IncomingMessage
      // emits "close" as soon as the POST body stream finishes reading, while
      // the response socket is still open waiting for runCompanyRunnerCheck.
      if (reply.raw.destroyed && !reply.raw.writableEnded) {
        requestAbort.abort();
      } else {
        reply.raw.once("close", onClose);
      }

      try {
        const outcome = await runnerChecks.runCompanyRunnerCheck(
          parsed,
          request.headers[RUNNER_EPOCH_HEADER],
          request.log,
          requestAbort.signal,
        );

        return reply.code(outcome.status).send(outcome.body);
      } finally {
        reply.raw.off("close", onClose);
      }
    },
  );
}
