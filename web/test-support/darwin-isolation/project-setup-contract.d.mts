import type { IsolationCapability } from "../../../runtime/execution-isolation";
import type { ProjectObject } from "../../../runtime/execution-host-project-operation";

export declare function bootNativeProjectSetup(root: string): Promise<Readonly<{
  url: string;
  capability: IsolationCapability;
  forbidden: string;
  stage: (object: ProjectObject, bytes: Buffer) => Promise<void>;
  installations: () => number;
  marker: () => Promise<string>;
  stop: () => Promise<void>;
}>>;
