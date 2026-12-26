// @vitest-environment jsdom

import type { ReactElement } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FlowMetadataForm,
  type FlowMetadataFormLabels,
} from "@/components/flows/node-form/flow-metadata-form";
import { NodeSideForm } from "@/components/flows/node-form/node-side-form";
import { nodeSchema } from "@/lib/config.schema";
import { buildNodeSideFormLabels } from "@/lib/flows/node-side-form-labels";

const LABELS: FlowMetadataFormLabels = {
  heading: "Flow properties",
  hint: "Header metadata for this flow.",
  title: "Title",
  summary: "Summary",
  routeWhen: "Route when",
  routeWhenHint: "Natural-language routing hint.",
  labels: "Labels",
  labelsList: { add: "Add label", remove: "Remove", placeholder: "label" },
  links: {
    field: "Links",
    add: "Add link",
    remove: "Remove",
    title: "Title",
    url: "URL",
    kind: "Kind",
  },
  sources: {
    field: "Sources",
    add: "Add source",
    remove: "Remove",
    component: "Component",
    origin: "Origin",
  },
};

const roots: Root[] = [];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function mount(element: ReactElement): HTMLDivElement {
  const container = document.createElement("div");

  document.body.appendChild(container);
  const root = createRoot(container);

  roots.push(root);
  act(() => {
    root.render(element);
  });

  return container;
}

function render(
  props: Omit<Parameters<typeof FlowMetadataForm>[0], "labels">,
): HTMLDivElement {
  return mount(createElement(FlowMetadataForm, { labels: LABELS, ...props }));
}

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function typeInto(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.innerHTML = "";
});

describe("FlowMetadataForm", () => {
  it("retains unsupported repair defaults read-only alongside editable metadata", () => {
    const container = render({
      engineMin: "3.17.0",
      metadata: {},
      defaults: { output_repair: { enabled: true, max_turns: 4 } },
      onChange: vi.fn(),
      onDefaultsChange: vi.fn(),
    });

    expect(
      container.querySelector(
        '[data-testid="flow-defaults-output-repair-enabled"] button:disabled',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-testid="flow-defaults-output-repair-max-turns"] input:disabled',
      )?.value,
    ).toBe("4");
    expect(
      container.querySelector('[data-testid="flow-meta-title"] input:enabled'),
    ).not.toBeNull();
  });

  it("renders existing metadata values", () => {
    const container = render({
      metadata: {
        summary: "A flow",
        labels: ["bug"],
        links: [{ title: "RB", url: "https://x.dev" }],
      },
      onChange: vi.fn(),
    });

    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="flow-meta-summary"] textarea',
      )!.value,
    ).toBe("A flow");
    expect(
      container.querySelector('[data-testid="flow-meta-labels"]'),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-testid="flow-meta-link-0-url"] input',
      )!.value,
    ).toBe("https://x.dev");
  });

  it("emits a merged patch when the summary is edited", () => {
    const onChange = vi.fn();
    const container = render({ metadata: { title: "Keep" }, onChange });

    typeInto(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="flow-meta-summary"] textarea',
      )!,
      "new summary",
    );

    expect(onChange).toHaveBeenCalledWith({
      title: "Keep",
      summary: "new summary",
    });
  });

  it("appends a blank link row on add-link", () => {
    const onChange = vi.fn();
    const container = render({
      metadata: { links: [{ title: "a", url: "b" }] },
      onChange,
    });

    click(container.querySelector('[data-testid="flow-meta-links-add"]')!);

    expect(onChange).toHaveBeenCalledWith({
      links: [
        { title: "a", url: "b" },
        { title: "", url: "" },
      ],
    });
  });

  it("drops add/remove affordances in readOnly", () => {
    const container = render({
      metadata: { links: [{ title: "a", url: "b" }] },
      readOnly: true,
      onChange: vi.fn(),
    });

    expect(
      container.querySelector('[data-testid="flow-meta-links-add"]'),
    ).toBeNull();
  });
});

describe("Studio node engine compatibility", () => {
  const labels = buildNodeSideFormLabels((key) => key);
  const legacy = nodeSchema.parse({
    id: "build",
    type: "ai_coding",
    action: { prompt: "Build" },
    output: { produces: [{ id: "diff1", kind: "diff" }] },
  });

  it.each([
    ["1.3.0", true],
    ["1.4.0", false],
  ] as const)(
    "preserves session policies and respects their floor at %s",
    (engineMin, locked) => {
      render({
        engineMin,
        metadata: {},
        defaults: { session_policy: "resume" },
        onChange: vi.fn(),
        onDefaultsChange: vi.fn(),
      });
      const node = nodeSchema.parse({
        ...legacy,
        session_policy: "resume",
        rework: {
          allowedTargets: ["build"],
          workspacePolicies: ["keep"],
          maxLoops: 1,
          session_policy: "new_session",
        },
      });
      const onChange = vi.fn();
      const container = mount(
        createElement(NodeSideForm, { engineMin, labels, node, onChange }),
      );

      for (const prefix of ["flow-defaults", "node", "node-rework"]) {
        const button = document.querySelector<HTMLButtonElement>(
          `[data-testid="${prefix}-session-policy"] button`,
        );

        expect(button?.disabled, prefix).toBe(locked);
      }
      const required = container.querySelector<HTMLInputElement>(
        '[data-testid="node-output-required"] input',
      );

      act(() => required?.click());
      expect(onChange).toHaveBeenCalledWith({
        ...node,
        output: { ...node.output, result: { required: true } },
      });
    },
  );

  it.each(["judge", "orchestrator"])(
    "omits the unsupported node policy for %s",
    (type) => {
      const container = mount(
        createElement(NodeSideForm, {
          labels,
          node: nodeSchema.parse({ ...legacy, type }),
          engineMin: "3.18.0",
          onChange: vi.fn(),
        }),
      );

      expect(
        container.querySelector('[data-testid="node-session-policy"]'),
      ).toBeNull();
    },
  );

  it("allows editing repair settings on a pathless output only from 3.18", () => {
    const onChange = vi.fn();
    const props = { labels, node: legacy, onChange };
    const before = mount(
      createElement(NodeSideForm, { ...props, engineMin: "3.17.0" }),
    );

    expect(
      before.querySelector('[data-testid="node-output-repair-enabled"]'),
    ).toBeNull();
    expect(
      before.querySelector('[data-testid="node-output-changes-required"]'),
    ).toBeNull();

    const supported = mount(
      createElement(NodeSideForm, { ...props, engineMin: "3.18.0" }),
    );
    const changes = supported.querySelector<HTMLInputElement>(
      '[data-testid="node-output-changes-required"] input',
    );

    act(() => changes?.click());
    expect(onChange).toHaveBeenCalledWith({
      ...legacy,
      output: { ...legacy.output, changes: { required: true } },
    });
  });

  it("keeps existing repair settings visible but locked below 3.18", () => {
    const node = nodeSchema.parse({
      ...legacy,
      output: { repair: { enabled: true, max_turns: 3 } },
    });
    const onChange = vi.fn();
    const container = mount(
      createElement(NodeSideForm, {
        labels,
        node,
        engineMin: "3.17.0",
        onChange,
      }),
    );

    expect(
      container.querySelector(
        '[data-testid="node-output-repair-enabled"] button:disabled',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-testid="node-output-repair-max-turns"] input:read-only',
      )?.value,
    ).toBe("3");
    const changes = container.querySelector<HTMLInputElement>(
      '[data-testid="node-output-changes-required"] input',
    );

    expect(changes?.disabled).toBe(true);
    act(() => changes?.click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("locks a retained reviewer session override without disabling other rework fields", () => {
    const node = nodeSchema.parse({
      id: "review",
      type: "human",
      settings: { decisions: ["approve", "reject"] },
      rework: {
        allowedTargets: ["build"],
        workspacePolicies: ["keep"],
        maxLoops: 1,
        allow_session_override: true,
      },
    });
    const container = mount(
      createElement(NodeSideForm, {
        labels,
        node,
        engineMin: "3.17.0",
        onChange: vi.fn(),
      }),
    );

    expect(
      container.querySelector(
        '[data-testid="node-rework-allow-session-override"] input:checked:disabled',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="node-rework-max-loops"] input:read-write',
      ),
    ).not.toBeNull();
  });
});
