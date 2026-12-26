"use client";

import type { SaveStatus } from "@/components/studio/local-editor/local-editor-types";
import type { AuthoredFlowPackageFile } from "@/lib/catalog/authored-types";
import type { CreateFlowInput } from "@/lib/local-packages/create-flow-contract";
import type { RefObject } from "react";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { readApiError } from "@/lib/api-error";
import { packageFilesToSubmitValue } from "@/lib/flows/editor/package-files-draft";
import { readCreateFlowApiError } from "@/lib/local-packages/create-flow-api-error";
import {
  overlayFlowBuffer,
  parsePackageFilesJson,
  planWorkingDirWrites,
} from "@/lib/local-packages/working-dir-save";

// Encode a working-dir-relative path into a `[...path]` catch-all url, segment by
// segment (preserve the `/` separators, escape everything else).
function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function peekErrorCode(res: Response): Promise<string | null> {
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { code?: string } | null;

  return body?.code ?? null;
}

export function useLocalPackageActions({
  packageId,
  flowPath,
  initialTitle,
  sessionId,
  draftFiles,
  flowEditorDirty,
  packageFilesDirty,
  originalRef,
  flowYamlRef,
  setDraftFiles,
  setFlowEditorDirty,
  setPackageFilesDirty,
  bumpDiffRefresh,
  releaseEditorLock,
  markLockLost,
}: {
  packageId: string;
  flowPath: string | null;
  initialTitle: string;
  sessionId: string;
  draftFiles: AuthoredFlowPackageFile[];
  flowEditorDirty: boolean;
  packageFilesDirty: boolean;
  originalRef: RefObject<AuthoredFlowPackageFile[]>;
  flowYamlRef: RefObject<string>;
  setDraftFiles: (next: AuthoredFlowPackageFile[]) => void;
  setFlowEditorDirty: (dirty: boolean) => void;
  setPackageFilesDirty: (dirty: boolean) => void;
  bumpDiffRefresh: () => void;
  releaseEditorLock: () => void;
  markLockLost: () => void;
}) {
  const router = useRouter();
  const tApiErrors = useTranslations("apiErrors");
  const tCreateFlow = useTranslations("studio.local.createFlow");

  const [status, setStatus] = useState<SaveStatus>({ kind: "idle" });
  const [importing, setImporting] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [createFlowOpen, setCreateFlowOpen] = useState(false);
  const [createFlowBusy, setCreateFlowBusy] = useState(false);
  const [createFlowError, setCreateFlowError] = useState<string | null>(null);
  const [recoveringCreation, setRecoveringCreation] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [divergenceOpen, setDivergenceOpen] = useState(false);
  const [divergenceElement, setDivergenceElement] = useState<string | null>(
    null,
  );

  const onAssistantActivity = useCallback((): void => {
    bumpDiffRefresh();
    router.refresh();
  }, [bumpDiffRefresh, router]);

  const endEdit = useCallback((): void => {
    releaseEditorLock();
    router.push("/studio/local");
  }, [releaseEditorLock, router]);

  const runSave = useCallback(
    async (formData: FormData): Promise<boolean> => {
      setStatus({ kind: "saving" });

      const submitted = overlayFlowBuffer(
        parsePackageFilesJson(
          formData.get("packageFilesJson"),
          originalRef.current,
        ),
        flowPath,
        String(formData.get("flowYaml") ?? ""),
      );
      const writes = planWorkingDirWrites(
        originalRef.current.map((f) => ({ path: f.path, content: f.content })),
        submitted,
      );
      const title = String(formData.get("title") ?? "").trim();

      try {
        for (const write of writes) {
          const res =
            write.op === "put"
              ? await fetch(
                  `/api/studio/local-packages/${packageId}/files/${encodePath(
                    write.path,
                  )}`,
                  {
                    method: "PUT",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      sessionId,
                      content: write.content,
                    }),
                  },
                )
              : await fetch(
                  `/api/studio/local-packages/${packageId}/files/${encodePath(
                    write.path,
                  )}`,
                  {
                    method: "DELETE",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ sessionId }),
                  },
                );

          if (!res.ok) {
            const code = await peekErrorCode(res);

            if (code === "CONFLICT") {
              markLockLost();
              setStatus({ kind: "conflict" });

              return false;
            }
            setStatus({
              kind: "error",
              message: await readApiError(res, tApiErrors),
            });

            return false;
          }
        }

        if (title.length > 0 && title !== initialTitle) {
          const res = await fetch(`/api/studio/local-packages/${packageId}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: title }),
          });

          if (!res.ok) {
            setStatus({
              kind: "error",
              message: await readApiError(res, tApiErrors),
            });

            return false;
          }
        }

        setStatus({ kind: "saved" });
        setFlowEditorDirty(false);
        setPackageFilesDirty(false);
        bumpDiffRefresh();
        router.refresh();

        return true;
      } catch {
        setStatus({
          kind: "error",
          message: tApiErrors("requestFailed"),
        });

        return false;
      }
    },
    [
      bumpDiffRefresh,
      flowPath,
      initialTitle,
      markLockLost,
      originalRef,
      packageId,
      router,
      sessionId,
      setFlowEditorDirty,
      setPackageFilesDirty,
      tApiErrors,
    ],
  );

  const saveAction = useCallback(
    async (formData: FormData): Promise<void> => {
      await runSave(formData);
    },
    [runSave],
  );

  const saveDraft = useCallback((): void => {
    const formData = new FormData();

    formData.set("packageFilesJson", packageFilesToSubmitValue(draftFiles));
    formData.set("title", initialTitle);
    void runSave(formData);
  }, [draftFiles, initialTitle, runSave]);

  const createArtifact = useCallback(
    (next: AuthoredFlowPackageFile[], navigate: string): void => {
      setDraftFiles(next);
      setPackageFilesDirty(true);

      const formData = new FormData();

      formData.set("packageFilesJson", packageFilesToSubmitValue(next));
      formData.set("title", initialTitle);
      void runSave(formData).then((ok) => {
        if (ok) router.push(navigate);
      });
    },
    [initialTitle, router, runSave, setDraftFiles, setPackageFilesDirty],
  );

  const flushBeforeAssistant = useCallback(async (): Promise<boolean> => {
    if (!flowEditorDirty && !packageFilesDirty) return true;

    const formData = new FormData();

    formData.set("flowYaml", flowYamlRef.current);
    formData.set("packageFilesJson", packageFilesToSubmitValue(draftFiles));
    formData.set("title", initialTitle);

    return runSave(formData);
  }, [
    draftFiles,
    flowEditorDirty,
    flowYamlRef,
    initialTitle,
    packageFilesDirty,
    runSave,
  ]);

  const submitNewFlow = useCallback(
    async (flow: CreateFlowInput): Promise<void> => {
      setCreateFlowBusy(true);
      setCreateFlowError(null);

      try {
        const saved = await flushBeforeAssistant();

        if (!saved) {
          setCreateFlowError(tApiErrors("requestFailed"));

          return;
        }

        const res = await fetch(
          `/api/studio/local-packages/${packageId}/flows`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId, flow }),
          },
        );

        if (!res.ok) {
          setCreateFlowError(
            await readCreateFlowApiError(res, tApiErrors, tCreateFlow),
          );

          return;
        }

        const created = (await res.json()) as {
          createdFlow: { path: string };
        };
        const encodedPath = created.createdFlow.path
          .split("/")
          .map(encodeURIComponent)
          .join("/");

        setCreateFlowOpen(false);
        router.push(`/studio/edit/${packageId}/${encodedPath}`);
      } catch {
        setCreateFlowError(tApiErrors("requestFailed"));
      } finally {
        setCreateFlowBusy(false);
      }
    },
    [flushBeforeAssistant, packageId, router, sessionId, tApiErrors, tCreateFlow],
  );

  const recoverCreation = useCallback(async (): Promise<void> => {
    setRecoveringCreation(true);
    setRecoveryError(null);

    try {
      const res = await fetch(
        `/api/studio/local-packages/${packageId}/creation-recovery`,
        { method: "POST" },
      );

      if (!res.ok) {
        setRecoveryError(
          await readCreateFlowApiError(res, tApiErrors, tCreateFlow),
        );

        return;
      }

      const recovered = (await res.json()) as {
        recoveryStatus: "ready" | "rolled_back";
      };

      if (recovered.recoveryStatus === "rolled_back") {
        router.push("/studio/packages?create=flow&recovery=rolled-back");

        return;
      }

      router.refresh();
    } catch {
      setRecoveryError(tApiErrors("requestFailed"));
    } finally {
      setRecoveringCreation(false);
    }
  }, [packageId, router, tApiErrors, tCreateFlow]);

  return {
    status,
    importing,
    setImporting,
    reviewOpen,
    setReviewOpen,
    publishOpen,
    setPublishOpen,
    createFlowOpen,
    setCreateFlowOpen,
    createFlowBusy,
    createFlowError,
    setCreateFlowError,
    recoveringCreation,
    recoveryError,
    divergenceOpen,
    setDivergenceOpen,
    divergenceElement,
    setDivergenceElement,
    onAssistantActivity,
    endEdit,
    saveAction,
    saveDraft,
    createArtifact,
    flushBeforeAssistant,
    submitNewFlow,
    recoverCreation,
    reloadPage: () => router.refresh(),
  };
}
