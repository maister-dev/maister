# Project rules for aif-evolve

> Last updated: 2026-12-02
> Based on: 223 patches and the audit of the project-owned guidance in this checkout.

- For each proposed rule, verify the current production caller, package script or owning contract. Keep the trigger, the action the skill should take, and the evidence that distinguishes success from failure. The dated patch can retain the incident narrative, run totals and machine-specific diagnostics. [HITL contract](../../../docs/system-analytics/hitl.md) · [Validation gate correction](../../patches/2026-11-28-12.07.md)
- Put a shared implementation constraint in the applicable [area rule](../../rules/). A workflow override should explain what that workflow does with the constraint. Link to the existing rule or domain document for the full contract. Record which applicable safeguards a consolidation preserves and which historical prescriptions the current implementation supersedes.
- Check each skill name and host install against the [installation registry](../../../.ai-factory.json). Store built-in customizations here. Preserve the package-owned skill bundles, the Next.js-managed instruction block, and original qualification records. When updating the repo map, check links in the scoped guides and the anchors used by existing ADRs and code.
