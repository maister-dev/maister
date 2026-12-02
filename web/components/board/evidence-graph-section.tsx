"use client";

import type { EvidenceGraphLabels } from "./evidence-graph";
import type { RunResultsAndChecks } from "@/lib/queries/run-results-and-checks";
import type { EvidenceGraph as EvidenceGraphData } from "@/lib/queries/evidence-graph";
import type { ReactElement } from "react";

import dynamic from "next/dynamic";

import { RunMediaGallery } from "@/components/workbench/run-media-gallery";

// React Flow needs the DOM (canvas/measurement) → ssr:false. Next 16 forbids
// ssr:false in a Server Component, so this thin client wrapper owns the dynamic
// import; the server page renders THIS and passes serializable props through.
const EvidenceGraph = dynamic(() => import("./evidence-graph"), { ssr: false });

export interface EvidenceGraphSectionProps {
  runId: string;
  graph: EvidenceGraphData;
  labels: EvidenceGraphLabels;
  results: RunResultsAndChecks;
  canReviewMedia?: boolean;
}

export function EvidenceGraphSection({
  runId,
  graph,
  labels,
  results,
  canReviewMedia,
}: EvidenceGraphSectionProps): ReactElement {
  return (
    <div className="grid min-w-0 gap-3">
      <RunMediaGallery key={runId} runId={runId} feedback={{ kind: "review", writable: canReviewMedia ?? false }} />
      <EvidenceGraph graph={graph} labels={labels} results={results} runId={runId} />
    </div>
  );
}
