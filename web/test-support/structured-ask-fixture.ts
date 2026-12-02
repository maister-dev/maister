const required = { label: "Example", required: true };

export const rolloutAsk = {
  kind: "structured_ask",
  version: 1,
  sections: [
    {
      title: "Rollout",
      questions: [
        { ...required, id: "notify", type: "boolean" },
        {
          ...required,
          id: "replicas",
          type: "number",
          min: 0,
          max: 1,
          step: 0.1,
        },
        { ...required, id: "threshold", type: "range", min: 0, max: 2 },
        {
          ...required,
          id: "key",
          type: "text",
          pattern: "[A-Z]{2}-[0-9]{1,3}",
        },
        { ...required, id: "reason", type: "textarea", minLength: 5 },
        { ...required, id: "launch", type: "date", max: "2028-02-29" },
        { ...required, id: "check", type: "time", min: "08:00" },
        {
          ...required,
          id: "deadline",
          type: "datetime",
          max: "2028-02-29T12:00:00Z",
        },
        {
          ...required,
          id: "region",
          type: "single_select",
          allowCustom: true,
          options: [{ value: "eu", label: "Europe", recommended: true }],
        },
        {
          ...required,
          id: "checks",
          type: "multi_select",
          options: [
            { value: "smoke", label: "Smoke" },
            { value: "full", label: "Full" },
          ],
        },
        {
          ...required,
          id: "priority",
          type: "ranking",
          items: [
            { id: "speed", label: "Speed" },
            { id: "cost", label: "Cost" },
          ],
        },
        {
          ...required,
          id: "locale",
          type: "lookup",
          mode: "single",
          source: { kind: "static", options: [{ id: "ru", label: "Russian" }] },
        },
        {
          ...required,
          id: "tasks",
          type: "lookup",
          mode: "multiple",
          source: { kind: "server", catalog: "tasks" },
        },
      ],
    },
  ],
};

export const rolloutAnswers = {
  notify: false,
  replicas: 0,
  threshold: 1.25,
  key: "EU-42",
  reason: "Verify staging",
  launch: "2028-02-29",
  check: "08:00",
  deadline: "2028-02-29T15:00:00+03:00",
  region: { custom: "eu" },
  checks: [{ value: "smoke" }, { value: "full" }],
  priority: ["cost", "speed"],
  locale: "ru",
  tasks: ["TASK-1"],
};

export const historicalLargeAsk = {
  kind: "structured_ask",
  version: 1,
  sections: [
    {
      title: "Retained catalogs",
      questions: Array.from({ length: 4 }, (_, index) => ({
        id: "catalog" + index,
        type: "lookup",
        mode: "single",
        label: "Catalog " + index,
        required: false,
        source: {
          kind: "static",
          options: Array.from({ length: 256 }, (_, option) => ({
            id: "option" + option,
            label: "x".repeat(256),
          })),
        },
      })),
    },
  ],
};
