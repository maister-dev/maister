export type ExecutionHostEnvironment = Readonly<{
  os: string;
  version: string;
  arch: string;
  substrate?: string;
}>;

export type ExecutionHostDescriptor = Readonly<{
  supervisor?: Readonly<{ release: string; buildId: string; revision: string }>;
  backend?: Readonly<{ id: string; version: string }>;
  supportedWireVersions?: readonly number[];
  negotiatedWireVersion?: number;
  capabilities?: readonly string[];
  daemonEnvironment?: ExecutionHostEnvironment;
  executionEnvironment?: ExecutionHostEnvironment;
  transportFallback?: Readonly<{
    reason: "upgrade_unavailable_observed";
    observedStatus?: number;
  }>;
  source: "direct" | "enrolled";
  incompatibility?:
    "incompatible_wire_version" | "required_profile_unsupported";
  storeContinuity?: "workload_store_rewound";
}>;
