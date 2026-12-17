import type { CompiledNode } from "./compile";
import type { FlowDeliverySnapshot } from "@/lib/capabilities/package-delivery";

import { sessionNameForPackageNode } from "@/lib/capabilities/package-delivery";

/** Placement sees the declared runner. A bound session copies that runner at
 * launch and is addressed by its isolated name once delivery is captured. */
export function flowFormConsumerKinds(
  nodes: Iterable<CompiledNode>,
  source?: { formId: string; delivery?: FlowDeliverySnapshot },
): { hasCliCheckFormAnswers: boolean; aiFormConsumerSessions: string[] } {
  let hasCliCheckFormAnswers = false;
  const aiSessions = new Set<string>();

  for (const node of nodes) {
    const bindings = node.input?.form_answers;

    if (!bindings?.length || (source && !bindings.some(({ form }) => form === source.formId)))
      continue;
    if (node.nodeType === "cli" || node.nodeType === "check") {
      hasCliCheckFormAnswers = true;
    } else {
      aiSessions.add(sessionNameForPackageNode(source?.delivery, node.id, node.session ?? "default"));
    }
  }

  return { hasCliCheckFormAnswers, aiFormConsumerSessions: [...aiSessions] };
}
