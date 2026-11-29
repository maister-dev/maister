import type { BoardProps } from "./board";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { Board } from "./board";
import { BoardTools } from "./board-tools";

export async function NativeProjectBoard(
  props: BoardProps,
): Promise<ReactElement> {
  const t = await getTranslations("board");

  return (
    <BoardTools
      labels={{
        filterFlow: t("filterFlow"),
        filterAgent: t("filterAgent"),
        filterPrio: t("filterPrio"),
        filterTouched: t("filterTouched"),
        filterAny: t("filterAny"),
        touchedValue: "7d",
        layout: t("layout"),
        layoutBoard: t("layoutBoard"),
        layoutSwimlanes: t("layoutSwimlanes"),
        layoutList: t("layoutList"),
        asOf: t("asOf"),
        justNow: t("justNow"),
      }}
    >
      <Board {...props} />
    </BoardTools>
  );
}
