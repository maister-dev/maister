/** Preserve the exact original input and question when appending a human answer. */
export function assignmentClarificationInput(
  value: Readonly<{
    originalInput: string;
    questionId: string;
    question: string;
    response: Readonly<Record<string, unknown>>;
    additionalNote?: string;
  }>,
): string {
  return [
    value.originalInput,
    [
      `Assignment clarification ${value.questionId}\nQuestion: ${value.question}\nHuman answer: ${JSON.stringify(value.response)}`,
      value.additionalNote === undefined
        ? ""
        : `Additional note: ${JSON.stringify(value.additionalNote)}`,
    ]
      .filter(Boolean)
      .join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}
