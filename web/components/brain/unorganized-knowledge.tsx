"use client";

import type { ReactElement } from "react";
import type { WorkspaceSourceSelection } from "./workspace-source-picker";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { DirectKnowledgeEditor } from "./direct-knowledge-editor";
import { WorkspaceSourcePicker } from "./workspace-source-picker";

import { Button } from "@/components/ui/button";

function topicPath(title: string, folder: string): string {
  const safe = title
    .replace(/[<>:"\\|?*%#\p{Cc}\p{Cs}/]/gu, " ")
    .trim()
    .slice(0, 100)
    .replace(/^[. ]+|[. ]+$/g, "");

  return `${folder}/${safe ? `${folder} · ${safe}` : folder}`;
}

export function UnorganizedKnowledge({
  projects,
  defaultProjectId,
}: {
  projects: readonly { id: string; label: string }[];
  defaultProjectId?: string;
}): ReactElement {
  const t = useTranslations("knowledge");
  const [project, setProject] = useState(
    defaultProjectId ?? projects[0]?.id ?? "",
  );
  const [selected, setSelected] = useState<WorkspaceSourceSelection>({});
  const [creating, setCreating] = useState(false);
  const selection = Object.values(selected);
  const first = selection[0];

  if (!projects.length) return <></>;

  return (
    <WorkspaceSourcePicker
      alternateContent={
        creating && first ? (
          <div className="mt-3">
            <DirectKnowledgeEditor
              fixedOwner={{ kind: "project", projectId: project }}
              initialPath={topicPath(first.label, t("workspace.topicFolder"))}
              initialTitle={first.label}
              sourceSelections={selection.map((item) => item.source)}
              onCancel={() => setCreating(false)}
            />
          </div>
        ) : undefined
      }
      projectId={project}
      projects={projects}
      selected={selected}
      selectionAction={
        <Button
          size="sm"
          type="button"
          variant="primary"
          onPress={() => setCreating(true)}
        >
          {t("workspace.createTopic")}
        </Button>
      }
      title={t("workspace.unorganized")}
      onProjectChange={setProject}
      onSelectionChange={setSelected}
    />
  );
}
