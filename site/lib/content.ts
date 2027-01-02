import type { Locale } from "@/lib/locale";

type LinkCopy = {
  label: string;
  ariaLabel: string;
};

type FeatureCopy = {
  number: string;
  title: string;
  body: string;
  meta: string;
};

type RoleCopy = {
  role: string;
  title: string;
  body: string;
  meta: string;
};

export type TourShotId =
  | "product"
  | "portfolio"
  | "board"
  | "run"
  | "scratch"
  | "studio"
  | "inbox"
  | "review"
  | "knowledge";

type LandingContent = {
  meta: {
    title: string;
    description: string;
  };
  nav: {
    primaryLabel: string;
    why: string;
    product: string;
    workflow: string;
    controls: string;
    packages: string;
    compare: string;
    docs: string;
  };
  controls: {
    skip: string;
    themeLight: string;
    themeDark: string;
    themeLightShort: string;
    themeDarkShort: string;
    language: string;
  };
  hero: {
    eyebrow: string;
    title: string;
    accent: string;
    body: string;
    pillars: ReadonlyArray<{ title: string; body: string }>;
    primary: string;
    secondary: string;
    install: {
      label: string;
      command: string;
      copy: string;
      copied: string;
      hint: string;
      hintLink: string;
      scriptLink: string;
    };
    rail: ReadonlyArray<{ label: string; value: string }>;
  };
  roles: {
    eyebrow: string;
    title: string;
    accent: string;
    body: string;
    items: ReadonlyArray<RoleCopy>;
  };
  problem: {
    eyebrow: string;
    title: string;
    accent: string;
    body: string;
    items: ReadonlyArray<{
      before: string;
      after: string;
      body: string;
    }>;
  };
  tour: {
    eyebrow: string;
    title: string;
    body: string;
    shots: ReadonlyArray<{
      id: TourShotId;
      label: string;
      title: string;
      body: string;
      alt: string;
    }>;
  };
  workflow: {
    eyebrow: string;
    title: string;
    body: string;
    nodes: ReadonlyArray<{ label: string; detail: string }>;
    note: string;
  };
  controlsSection: {
    eyebrow: string;
    title: string;
    body: string;
    features: ReadonlyArray<FeatureCopy>;
  };
  autonomy: {
    eyebrow: string;
    title: string;
    body: string;
    levels: ReadonlyArray<{ mode: string; artifact: string }>;
    link: string;
  };
  packages: {
    eyebrow: string;
    title: string;
    body: string;
    items: ReadonlyArray<{ id: string; name: string; body: string }>;
    link: LinkCopy;
  };
  compare: {
    eyebrow: string;
    title: string;
    body: string;
    columns: {
      criterion: string;
      kanban: string;
      runners: string;
      maister: string;
    };
    rows: ReadonlyArray<{
      criterion: string;
      kanban: string;
      runners: string;
      maister: string;
    }>;
    note: string;
  };
  repository: {
    eyebrow: string;
    title: string;
    body: string;
    open: LinkCopy;
    connected: string;
    loading: string;
    error: string;
    retry: string;
    stars: string;
    forks: string;
    issues: string;
    license: string;
    branch: string;
    updated: string;
    dogfood: {
      label: string;
      title: string;
      body: string;
    };
    links: {
      discussions: string;
      issues: string;
      contributing: string;
    };
  };
  services: {
    eyebrow: string;
    title: string;
    body: string;
    offers: ReadonlyArray<{ name: string; duration: string; body: string }>;
    cta: LinkCopy;
    note: string;
  };
  faq: {
    eyebrow: string;
    title: string;
    items: ReadonlyArray<{ question: string; answer: string }>;
  };
  final: {
    eyebrow: string;
    title: string;
    body: string;
    primary: string;
    secondary: string;
  };
  footer: {
    motto: string;
    tagline: string;
    taglineAccent: string;
    product: {
      title: string;
      why: string;
      tour: string;
      workflow: string;
      compare: string;
    };
    docs: {
      title: string;
      gettingStarted: string;
      home: string;
      productView: string;
      hitl: string;
      hosts: string;
      costs: string;
      oidcSso: string;
    };
    platform: {
      title: string;
      conversations: string;
      agents: string;
      evidence: string;
      flows: string;
      rah: string;
    };
    project: {
      title: string;
      source: string;
      contributing: string;
      issues: string;
      discussions: string;
      security: string;
      conduct: string;
      license: string;
    };
    contacts: {
      title: string;
      github: string;
      telegram: string;
    };
    copyright: string;
    status: string;
  };
};

const CONTENT = {
  en: {
    meta: {
      title: "MAIster: workspace for product, engineering, and AI agents",
      description:
        "Self-hosted workspace for team delivery flows, platform and project AI agents with persistent memory, multi-project Spaces, and distributed multi-host supervisors.",
    },
    nav: {
      primaryLabel: "Primary",
      why: "Why MAIster",
      product: "Product",
      workflow: "How it works",
      controls: "Controls",
      packages: "Packages",
      compare: "Compare",
      docs: "Docs",
    },
    controls: {
      skip: "Skip to content",
      themeLight: "Use light theme",
      themeDark: "Use dark theme",
      themeLightShort: "Light",
      themeDarkShort: "Dark",
      language: "Language",
    },
    hero: {
      eyebrow: "Open source · self-hosted · MIT license · beta",
      title: "One workspace for",
      accent: "product, engineering, and AI agents.",
      body: "Delivery flows, team tasks, and persistent AI agents in one workspace, running on your own servers with different hosts, models, harnesses, and subscriptions.",
      pillars: [
        {
          title: "Ready-made or custom Flows",
          body: "Start from ready-made Flow packages, skills, and MCP servers or define your own rules, then share and reuse them across projects.",
        },
        {
          title: "Shared human and agent work",
          body: "Track progress, acceptance checks, and feature readiness on one board, including across multiple repositories via initiatives.",
        },
        {
          title: "Agents with a work history",
          body: "Assign a task to a project agent, discuss a past run in private, and review what the agent should remember next time.",
        },
      ],
      primary: "Get started",
      secondary: "Read the docs",
      install: {
        label: "Install on your server",
        command: "curl -fsSL https://imaister.dev/quickstart.sh | bash",
        copy: "Copy",
        copied: "Copied",
        hint: "Postgres in Docker, two local services, and your first working session in about ten minutes.",
        hintLink: "Read the quickstart",
        scriptLink: "Inspect the script",
      },
      rail: [
        {
          label: "ACP harnesses",
          value: "Claude · Codex · Gemini · OpenCode · MiMo · Antigravity",
        },
        {
          label: "models & routing",
          value: "Anthropic · OpenAI · Google · OpenRouter · compatible APIs",
        },
        {
          label: "work modes",
          value: "Flows · Agents · Spaces · Scratch",
        },
        {
          label: "where it runs",
          value: "your own servers · multi-host supervisors",
        },
      ],
    },
    roles: {
      eyebrow: "Who works in MAIster",
      title: "People and agents",
      accent: "on one shared state.",
      body: "Engineers, product owners, solo developers, and named agents share the same projects, tasks, and permissions. Everyone sees the slice they need without copying status across tools.",
      items: [
        {
          role: "01 · Engineering teams",
          title: "Run ready-made Flows or build your own",
          body: "Adopt off-the-shelf Flow packages, share them across teams, and reuse them on different projects, or design your own graphs in Flow Studio. Assign different agents, harnesses, and models per step, import skills from skills.sh and servers from the MCP Registry, and ship through human review or project rules.",
          meta: "Flow packages · Flow Studio · multi-host",
        },
        {
          role: "02 · Product owners & PMs",
          title: "Track initiatives across repositories",
          body: "Switch to Product view over the same repos to follow real progress, acceptance checks, and feature readiness. Group repositories into Spaces, discuss scope with the Space Librarian, inspect prototype previews, and accept outcomes.",
          meta: "Product view · Spaces · Initiatives",
        },
        {
          role: "03 · Platform & project agents",
          title: "Ask an agent about its work",
          body: "Why did the agent skip a release check? Open the exact run from its work history, ask in private, and follow the sources in the reply. Compare other tasks to see whether the same issue came up in review.",
          meta: "Task history · Private conversations · Sources",
        },
        {
          role: "04 · Solo engineers",
          title: "Start in chat, grow into workflows",
          body: "Run MAIster on one machine and work in a Scratch Run or with your Personal Librarian in familiar chat mode. When a task pattern repeats, pin it into a Flow with checks and reuse it across projects.",
          meta: "Scratch Run · Personal Librarian · Flows",
        },
      ],
    },
    problem: {
      eyebrow: "Why teams switch",
      title: "Move past scattered CLIs",
      accent: "without slowing down.",
      body: "A developer reviews a diff an agent built on a remote host. A product owner opens a Space to check whether a cross-repo initiative is ready. A project agent triages incoming issues on a schedule or inspects stand logs when someone @mentions it in a task. Every step, check, and artifact stays visible.",
      items: [
        {
          before: "Scattered terminals",
          after: "Shared state for people and agents",
          body: "Switch between Engineering and Product views from the top bar. Track human tasks, agent assignments, multi-project Spaces, active branches, and pending questions in one place.",
        },
        {
          before: "Hand-assembled prompts",
          after: "Flows, agents, skills, and MCPs in Git",
          body: "Package workflows and named agents in Flow Studio. Import skills from skills.sh or public GitHub repos and MCP servers from the official registry after reviewing commits, diffs, and SHA-256 digests.",
        },
        {
          before: "One machine, one vendor",
          after: "Multi-host supervisors, any harness",
          body: "Mix Claude, Codex, Gemini, OpenCode, MiMo, and Antigravity across steps and agents. Connect extra supervisor hosts with their own Git caches, MCP caches, API keys, or agent subscriptions.",
        },
        {
          before: "Looks finished",
          after: "Checked before anything ships",
          body: "Required artifacts, automated checks, human review, and 2x2 compatibility matrices for multi-repo Spaces prove what passed. Changes go through review or ship automatically under your project rules.",
        },
      ],
    },
    tour: {
      eyebrow: "Product tour",
      title: "Product views, pipelines, agents, and chat in one place.",
      body: "Switch to Product view for initiatives and conversations, jump to Engineering view to run tasks and agents on any attached supervisor, or open Flow Studio to assemble packages from public registries.",
      shots: [
        {
          id: "product",
          label: "Product view",
          title: "Conversations, Spaces, and project progress in one rail.",
          body: "Switch to Product view from the header to follow active work across projects and Spaces, inspect versioned prototype previews, or open the task board only when you need it.",
          alt: "MAIster Product view showing the Engineering/Product header switcher, Conversations rail, Create space button, and Project work overview",
        },
        {
          id: "portfolio",
          label: "Portfolio",
          title: "All projects and active workspaces at a glance.",
          body: "See connected repositories, active branches, readiness across all six ACP harnesses, and pending decisions on one screen without opening a terminal.",
          alt: "MAIster portfolio showing project cards with active workspaces, runner readiness, and the launch button",
        },
        {
          id: "board",
          label: "Board",
          title: "Coordinate tasks for teammates and agents on one board.",
          body: "Assign the task to a project agent or launch a Flow. Bring in a helper with an @mention in the comments, follow acceptance checks, and watch pull-request CI status.",
          alt: "MAIster project board with Backlog, Prepare, In production, and On review columns",
        },
        {
          id: "run",
          label: "Run",
          title: "Watch a workflow or agent run and recover fast.",
          body: "Open any step to read the transcript, assigned agent, and context usage. Pause mid-step to steer the session, or claim a Review, Failed, or Crashed run locally for rework and continue right after your fix.",
          alt: "MAIster Run page showing the outcome, verification checks, and the workflow graph",
        },
        {
          id: "scratch",
          label: "Scratch chat",
          title: "Familiar dialogue mode in an isolated worktree.",
          body: "Press Cmd/Ctrl+K to open a Scratch Run outside the task board. Pick any model, reasoning effort, work mode, and capability bundle, then review the diff and ship a branch or PR.",
          alt: "MAIster Scratch workspace launcher showing prompt input, model and effort selectors, repository selector, and Capabilities badge",
        },
        {
          id: "studio",
          label: "Flow Studio",
          title: "Assemble Flows, agents, skills, and MCPs in one package.",
          body: "Create or fork a local package, author workflows and platform agents, pull skills from skills.sh or GitHub and servers from the official MCP Registry, verify commits and SHA-256 digests, and cut a versioned release.",
          alt: "MAIster Flow Studio package editor with Add from catalog search open showing live MCP registry entries",
        },
        {
          id: "inbox",
          label: "Inbox",
          title: "One queue for every question and approval.",
          body: "Answer questions raised mid-Flow or by a specialist agent and watch the paused session resume from its checkpoint. Review proposed edits to agent memory and shared knowledge in the same queue.",
          alt: "MAIster inbox showing a paused task and two items waiting for a decision",
        },
        {
          id: "review",
          label: "Review & deliver",
          title: "Inspect changes and ship on your terms.",
          body: "Review code diffs, test reports, and plans side by side. Approve the result, send it back with concrete comments, or ship via pull request, local merge, policy-gated auto-promotion, or coordinated Space release.",
          alt: "MAIster review screen showing the changed files tree and diff viewer",
        },
        {
          id: "knowledge",
          label: "Knowledge",
          title: "Agent memory and shared knowledge linked to real evidence.",
          body: "Browse persistent agent notes alongside company and project records. Open any published entry to inspect its source evidence and confirm the fact as a separate step.",
          alt: "MAIster Company Brain showing knowledge search filters and a list of records",
        },
      ],
    },
    workflow: {
      eyebrow: "How work moves",
      title: "Follow work from trigger or task to verified outcome.",
      body: "Start from a Space discussion, a board task, an @mention, a cron schedule, a platform event, a webhook, or a quick Scratch chat. MAIster runs every session inside explicit host, permission, and verification boundaries.",
      nodes: [
        { label: "Space / Project", detail: "one repo, many, or none" },
        { label: "Flow package", detail: "flows, agents, skills, MCPs" },
        { label: "Trigger / Task", detail: "board, cron, event, chat" },
        { label: "Run", detail: "pinned attempt" },
        { label: "Host isolation", detail: "worktree or repo-free" },
        { label: "Agents & memory", detail: "Flow steps, @mentions, notes" },
        { label: "Human input", detail: "questions & approvals" },
        { label: "Checks", detail: "tests, criteria, artifacts" },
        { label: "Review", detail: "teammate or policy rules" },
        { label: "Delivery", detail: "PR, merge, or rollout" },
      ],
      note: "MAIster logs every handoff, pins package versions and runner snapshots, and verifies required evidence before anything ships.",
    },
    controlsSection: {
      eyebrow: "Built for daily operations",
      title: "Everything around your agents stays explicit.",
      body: "Platform and project agents, host isolation, step state, checks, budgets, and delivery rules sit at the core. Around them work Product view, multi-project Spaces, fast package assembly, and side-by-side run comparison.",
      features: [
        {
          number: "01",
          title: "Platform and project agents with memory",
          body: "Attach an agent from a package to a project or run it at the platform level. Give it a Flow step or schedule a recurring check. Compare revisions of a project agent’s Markdown notes and decide which lessons to keep for future tasks or share through Project Brain.",
          meta: "Flow steps · Triggers · Memory revisions",
        },
        {
          number: "02",
          title: "Product view and multi-project Spaces",
          body: "Switch between Engineering and Product views over the same projects. Group repos into Spaces with shared discussions, a Space Librarian, cross-repo initiatives, outcome review, and 2x2 compatibility release gates.",
          meta: "Product view · Spaces · coordinated release",
        },
        {
          number: "03",
          title: "Distributed multi-host supervisors",
          body: "Start on one machine and add execution hosts per project. Each supervisor owns its Git cache, worktrees, and MCP cache, and can run with its own model API keys or agent subscriptions.",
          meta: "multi-host · isolated credentials · host workspaces",
        },
        {
          number: "04",
          title: "Different models and harnesses per step",
          body: "Route Claude, Codex, Gemini, OpenCode, MiMo, and Antigravity across Flow steps, named agents, sessions, or consensus roles. Use one model for architecture or review and another for implementation or triage.",
          meta: "6 ACP harnesses · multi-provider · per-step routing",
        },
        {
          number: "05",
          title: "Fast package assembly from public catalogs",
          body: "Import skills from skills.sh or approved GitHub repos and servers from the official MCP Registry inside Flow Studio. Review commits, diffs, and SHA-256 digests, share skills across project Flows, and keep each MCP scoped until you share it.",
          meta: "skills.sh · MCP Registry · scoped delivery",
        },
        {
          number: "06",
          title: "Checks, CI waits, and ruled delivery",
          body: "Run integration and end-to-end checks inside the workflow, push a branch, and wait for external CI without tying up an agent slot. Deliver via human review and PR, local merge, or policy-gated auto-promotion.",
          meta: "in-run checks · CI waits · safe delivery",
        },
        {
          number: "07",
          title: "Human checkpoints and fast rework",
          body: "Agents pause mid-Flow or mid-assignment to ask structured questions in Inbox and resume from their checkpoint on your answer. Claim Review, Failed, or Crashed runs locally, fix the worktree, and restart or continue past the node.",
          meta: "node questions · local rework · inbox",
        },
        {
          number: "08",
          title: "Compare workflows, agents, and models",
          body: "Run the same task across workflow versions, harnesses, and models in Evaluation Lab. Compare check verdicts and AI-judge scores beside elapsed time and token usage.",
          meta: "Evaluation Lab · quality · tokens",
        },
        {
          number: "09",
          title: "Knowledge backed by sources",
          body: "Project Brain indexes repository docs and lessons from past tasks. Company Brain tracks shared company and project records linked to source evidence, with separate publication and fact confirmation.",
          meta: "Project Brain · Company Brain · sources",
        },
        {
          number: "10",
          title: "Enterprise OIDC, SSO, and RBAC sync",
          body: "Start with built-in local Postgres accounts or connect Keycloak, Okta, Microsoft Entra ID, Auth0, Authentik, generic OIDC, and GitHub OAuth. Provision users just in time, map IdP claims and groups to global and project roles, encrypt OAuth tokens at rest, and revoke sessions via RP-Initiated and Back-Channel Logout.",
          meta: "OIDC & GitHub SSO · role sync · local or SSO-only",
        },
      ],
    },
    autonomy: {
      eyebrow: "Path to autonomy",
      title: "Start in agent chat and grow into scheduled, event-driven agents.",
      body: "Adopt MAIster at your own pace across four stages. Solo engineers can stay in Scratch Runs and Flows; teams layer policy checks and autonomous platform agents once evidence holds.",
      levels: [
        { mode: "Dialogue & pairing", artifact: "Scratch Run" },
        { mode: "Human in the loop", artifact: "Flow" },
        { mode: "Checks + oversight", artifact: "Policy" },
        { mode: "Scheduled & reactive", artifact: "Platform Agent" },
      ],
      link: "Read about the four stages",
    },
    packages: {
      eyebrow: "Workflow packages",
      title: "Use ready-made packages, build your own, and reuse across projects.",
      body: "Flows, platform agents, skills, and MCP templates live in tag-pinned Git packages. Pick a proven package from the catalog, share your team's setup across repositories, or assemble a custom package in Flow Studio from skills.sh and the official MCP Registry.",
      items: [
        {
          id: "aif",
          name: "AI Factory",
          body: "Plan, implement, review, and evolve: structured workflows with bundled skills and agents.",
        },
        {
          id: "superpowers",
          name: "Superpowers",
          body: "Four workflows with structured design, verification, and review handoffs.",
        },
        {
          id: "spec-kit",
          name: "Spec Kit",
          body: "GitHub's spec-driven development method packaged as structured workflows.",
        },
        {
          id: "openspec",
          name: "OpenSpec",
          body: "Spec-driven workflows with structured change proposals and review handoffs.",
        },
        {
          id: "bmad",
          name: "BMAD Method",
          body: "Planning, build, test architecture, and ideation workflows paired with platform agents.",
        },
        {
          id: "pstack",
          name: "pstack",
          body: "Evidence-first engineering with structured result schemas and an evaluation method.",
        },
        {
          id: "env-e2e",
          name: "env-e2e",
          body: "A temporary docker-compose stack plus Playwright end-to-end tests as release evidence.",
        },
        {
          id: "core",
          name: "core",
          body: "Task triager, Brain Improver, evaluation judge, and skill packs for Java, React, and Postgres.",
        },
      ],
      link: {
        label: "Browse the catalog",
        ariaLabel: "Open the maister-plugins catalog on GitHub",
      },
    },
    compare: {
      eyebrow: "Compare",
      title: "Can product, engineering, and agents work from one state?",
      body: "Open a Space initiative, a teammate's task, or a scheduled agent run. The history shows the discussion, the exact package version, the host that ran it, which checks passed, and where a decision waits.",
      columns: {
        criterion: "",
        kanban: "Agent boards",
        runners: "Autonomous runners",
        maister: "MAIster",
      },
      rows: [
        {
          criterion: "Workspace views",
          kanban: "Developer board only",
          runners: "Issue tracker comments",
          maister:
            "Engineering and Product views plus multi-project Spaces over one source of truth",
        },
        {
          criterion: "Persistent agents",
          kanban: "One-off chat sessions",
          runners: "Single loop, no roles or memory",
          maister:
            "Platform and project agents with memory: Flow steps, @mentions, schedules, events, webhooks, and stands",
        },
        {
          criterion: "Process & chat",
          kanban: "Worktree per chat",
          runners: "Fixed background loop",
          maister:
            "Both Scratch chat for solo work and version-pinned Flow packages",
        },
        {
          criterion: "Skills & MCP setup",
          kanban: "Global machine config",
          runners: "Static container image",
          maister:
            "Flow Studio import from skills.sh & MCP Registry with digest approval and session scoping",
        },
        {
          criterion: "Harnesses & models",
          kanban: "Several CLIs side by side",
          runners: "Often tied to one vendor",
          maister:
            "Mix Claude, Codex, Gemini, OpenCode, MiMo, and Antigravity per step, agent, session, or consensus role",
        },
        {
          criterion: "Proof before release",
          kanban: "Read the diff",
          runners: "Check the pull request",
          maister:
            "Automated checks, required artifacts, human review or policy rules, and 2x2 Space compatibility gates",
        },
        {
          criterion: "Human checkpoints",
          kanban: "Approve when CLI prompts",
          runners: "Watch the pull request",
          maister:
            "Mid-Flow and specialist questions, approvals, Inbox queue, and local rework on Review/Failed/Crashed runs",
        },
        {
          criterion: "Where it runs",
          kanban: "Your laptop",
          runners: "Their cloud or yours",
          maister:
            "Distributed multi-host supervisors on your servers, each with its own repos and model credentials",
        },
        {
          criterion: "Compare variants",
          kanban: "By hand",
          runners: "By hand",
          maister:
            "Evaluation Lab: one task across several workflows, agents, and models",
        },
      ],
      note: "Agent boards: Vibe Kanban, Superset, Paseo, and similar tools. Autonomous runners: Symphony, Paperclip, and similar tools. These are product categories; several tools in each group work well for their scope.",
    },
    repository: {
      eyebrow: "Built in the open",
      title: "Read the code and architecture in the open.",
      body: "MAIster uses the MIT license. Inspect the source code, architecture decisions, and commit history on GitHub. Bug reports, feature ideas, and pull requests are welcome.",
      open: {
        label: "Open on GitHub",
        ariaLabel: "Open the MAIster repository on GitHub",
      },
      connected: "GitHub API connected",
      loading: "Loading live repository data…",
      error: "Live repository data is unavailable right now.",
      retry: "Try again",
      stars: "Stars",
      forks: "Forks",
      issues: "Open issues",
      license: "License",
      branch: "Default branch",
      updated: "Last push",
      dogfood: {
        label: "Built with MAIster",
        title: "We build MAIster inside MAIster.",
        body: "We use MAIster workflows, agents, checks, review, and delivery to develop MAIster itself. Missing pieces show up during our own releases.",
      },
      links: {
        discussions: "Discussions",
        issues: "Issues",
        contributing: "Contributing guide",
      },
    },
    services: {
      eyebrow: "Services",
      title: "Want help rolling this out?",
      body: "MAIster is free under the MIT license. If your team wants a working setup without spending weeks building it from scratch, the maintainer works with teams on rollout.",
      offers: [
        {
          name: "Agentic workflow audit",
          duration: "one week",
          body: "Find where your team's agent work loses time or quality and pick the first process to automate. You receive a written report and two custom workflow packages.",
        },
        {
          name: "Implementation sprint",
          duration: "two to four weeks",
          body: "MAIster running on your servers, connected to your Git host and CI. Includes workflows and platform agents for bugfixes, features, triage, reviews, docs, and dependencies, plus checks, budgets, roles, team training, and 30 days of support.",
        },
        {
          name: "Support and evolution",
          duration: "monthly",
          body: "Upgrades, new workflow packages, incident reviews, and priority on the roadmap.",
        },
      ],
      cta: {
        label: "Book a call",
        ariaLabel: "Contact the maintainer on Telegram",
      },
      note: "Replies within one working day.",
    },
    faq: {
      eyebrow: "Questions",
      title: "Before you install",
      items: [
        {
          question: "How do platform and project agents work?",
          answer:
            "Agents come from versioned packages. Attach one to a project and choose its permissions and budget, or run a platform agent without a repository. Assign work directly, call an agent with an @mention, or use schedules, events, and webhooks to triage requests, inspect logs, and diagnose stands.",
        },
        {
          question: "What does a project agent remember from a private conversation?",
          answer:
            "You can return to the conversation in MAIster. Messages leave the agent’s notes and instructions unchanged. Mark a one-time exception for the current task, or propose a lasting rule and review the exact change before it takes effect. Private conversations require an eligible agent and a local Linux supervisor with verified Claude isolation. You can browse work history without that setup.",
        },
        {
          question: "Can I use MAIster as a solo engineer?",
          answer:
            "Yes. Install it on your workstation or a single server, connect a repository, and start in Scratch Runs (Cmd/Ctrl+K) or with your Personal Librarian in familiar chat mode. Whenever you want repeatable steps, checks, and review gates, switch the same project to a Flow package.",
        },
        {
          question: "How do Product view and multi-project Spaces work?",
          answer:
            "The header lets you switch between Engineering and Product views over the same projects and permissions. In Product view, product owners and PMs follow active work, preview versioned prototypes, and group several repositories into a Space with shared discussions, a Space Librarian, cross-repo initiatives, outcome review, and coordinated releases.",
        },
        {
          question: "How do multiple supervisor hosts work? Can they use different model keys or subscriptions?",
          answer:
            "The web app stores state in Postgres while one or more supervisor hosts execute agent sessions and hold Git worktrees and MCP caches. Each supervisor reads its own local environment variables and CLI authentication, so different hosts can use different model API keys, agent subscriptions, network perimeters, or hardware.",
        },
        {
          question: "Which coding harnesses and models work?",
          answer:
            "Claude Code, Codex, Gemini CLI, OpenCode, MiMo, and Antigravity (agy) connect through the Agent Client Protocol (ACP), alongside API providers such as Anthropic, OpenAI, Google, and OpenRouter. Inside one Flow or across platform agents, you can bind different harnesses and models to different steps, sessions, or consensus roles.",
        },
        {
          question: "How fast is it to assemble a custom workflow package?",
          answer:
            "Start from ready-made packages (AI Factory, Spec Kit, OpenSpec, BMAD, Superpowers) or create a local package in Flow Studio. Author Flows and agents, import skills from skills.sh or approved GitHub repos and servers from the official MCP Registry, review commits and SHA-256 digests, cut a pinned version, and attach it to your project.",
        },
        {
          question: "Can MAIster connect to our corporate SSO / OIDC identity provider?",
          answer:
            "Yes. Out of the box, MAIster works with simple local Postgres accounts and no external identity dependencies. When you need corporate SSO, configure Keycloak, Okta, Microsoft Entra ID, Auth0, Authentik, GitHub OAuth, or any standard OIDC provider via environment variables—running either alongside local accounts (hybrid) or in SSO-only mode. MAIster supports just-in-time user provisioning, automatic global and per-project role sync from IdP claims or groups, encrypted token storage, RP-Initiated Logout, and OIDC Back-Channel Logout.",
        },
        {
          question: "Does my code leave our infrastructure?",
          answer:
            "No. Repositories, prompts, diffs, secrets, and artifacts stay on your own servers. MAIster ships no analytics and no telemetry. Outbound traffic goes only to the model providers, Git remotes, registries, and MCP servers you configure.",
        },
        {
          question: "What does it cost?",
          answer:
            "MAIster uses the MIT license, so you pay only your model providers or agent subscriptions. The Run screen shows input, output, cache-read, and cache-creation tokens beside execution time and total duration. Budgets warn your team, pause for approval, or stop a run before spend gets out of hand.",
        },
      ],
    },
    final: {
      eyebrow: "Start with one project or a full team",
      title: "Run your first workflow or agent today.",
      body: "Install on your server, connect a private repository, and start with a Flow package, a platform agent, or a quick Scratch chat.",
      primary: "Read the quickstart",
      secondary: "Browse the repository",
    },
    footer: {
      motto: "Ship happens",
      tagline: "Shared software delivery for product, engineering, and AI agents.",
      taglineAccent: "Flows, persistent agents, and multi-host control in one place.",
      product: {
        title: "Product",
        why: "Why MAIster",
        tour: "Product tour",
        workflow: "How it works",
        compare: "Compare",
      },
      docs: {
        title: "Docs",
        gettingStarted: "Getting started",
        home: "Documentation home",
        productView: "Product view & Spaces",
        hitl: "Human in the loop",
        hosts: "Execution hosts",
        costs: "Costs and budgets",
        oidcSso: "OIDC & SSO",
      },
      platform: {
        title: "Platform",
        conversations: "Talk to a project agent",
        agents: "Project Brain and agents",
        evidence: "Evidence and review",
        flows: "Flow manifest",
        rah: "Recursive agent harness",
      },
      project: {
        title: "Project",
        source: "GitHub",
        contributing: "Contributing",
        issues: "Issues",
        discussions: "Discussions",
        security: "Security",
        conduct: "Code of Conduct",
        license: "License (MIT)",
      },
      contacts: {
        title: "Contact",
        github: "GitHub profile",
        telegram: "Contact on Telegram",
      },
      copyright: "© 2026 MAIster · MIT",
      status: "self-hosted · multi-host · private",
    },
  },
  ru: {
    meta: {
      title: "MAIster: рабочее пространство для команды, продукта и ИИ-агентов",
      description:
        "Платформа на ваших серверах для процессов разработки (Flow), платформенных и проектных ИИ-агентов с накопительной памятью, мультипроектных Пространств и распределённого запуска на нескольких супервизорах.",
    },
    nav: {
      primaryLabel: "Основная навигация",
      why: "Зачем MAIster",
      product: "Обзор",
      workflow: "Как работает",
      controls: "Контроль",
      packages: "Пакеты",
      compare: "Сравнение",
      docs: "Документация",
    },
    controls: {
      skip: "Перейти к содержанию",
      themeLight: "Включить светлую тему",
      themeDark: "Включить тёмную тему",
      themeLightShort: "Светлая",
      themeDarkShort: "Тёмная",
      language: "Язык",
    },
    hero: {
      eyebrow: "Открытый код · на ваших серверах · лицензия MIT · бета",
      title: "Общее пространство",
      accent: "для продукта, инженеров и ИИ-агентов.",
      body: "Процессы разработки (Flow), задачи команды и постоянные ИИ-агенты в одном месте, на ваших серверах с разными хостами, моделями, харнессами и подписками.",
      pillars: [
        {
          title: "Готовые и свои процессы",
          body: "Берите готовые пакеты Flow, навыки и MCP-сервера или собирайте свои правила, делитесь ими и переиспользуйте на разных проектах.",
        },
        {
          title: "Общая работа людей и агентов",
          body: "Прогресс, критерии приёмки и готовность фичи видны на одной доске, в том числе поверх нескольких репозиториев через инициативы.",
        },
        {
          title: "Агенты с историей работы",
          body: "Поручите задачу агенту проекта, обсудите с ним прошлый запуск в личном диалоге и решите, что стоит запомнить на будущее.",
        },
      ],
      primary: "Начать",
      secondary: "Документация",
      install: {
        label: "Установите на свой сервер",
        command: "curl -fsSL https://imaister.dev/quickstart.sh | bash",
        copy: "Копировать",
        copied: "Скопировано",
        hint: "Postgres в Docker, две локальные службы и первая рабочая сессия примерно за десять минут.",
        hintLink: "Открыть быстрый старт",
        scriptLink: "Посмотреть скрипт",
      },
      rail: [
        {
          label: "харнессы ACP",
          value: "Claude · Codex · Gemini · OpenCode · MiMo · Antigravity",
        },
        {
          label: "модели и провайдеры",
          value: "Anthropic · OpenAI · Google · OpenRouter · совместимые API",
        },
        {
          label: "режимы работы",
          value: "Flow · Агенты · Пространства · Диалог",
        },
        {
          label: "где работает",
          value: "ваши серверы · несколько супервизоров",
        },
      ],
    },
    roles: {
      eyebrow: "Кто работает в MAIster",
      title: "Люди и агенты",
      accent: "в одном контуре.",
      body: "Инженеры, продакты, solo-разработчики и постоянные агенты работают с одними проектами, задачами и правами доступа. Каждый видит свой срез без ручного переноса статусов.",
      items: [
        {
          role: "01 · Инженерная команда",
          title: "Готовые пакеты или свой процесс доставки",
          body: "Подключайте готовые пакеты Flow, делитесь ими и переиспользуйте между проектами или собирайте свои графы во Флоу-студии. Назначайте разных агентов, харнессы и модели на конкретные шаги, импортируйте скиллы из skills.sh и серверы из реестра MCP, выпускайте код через ревью команды или по правилам проекта.",
          meta: "пакеты Flow · Флоу-студия · мультихост",
        },
        {
          role: "02 · Продукт и управление",
          title: "Ведите инициативы поверх репозиториев",
          body: "Переключайтесь в Продуктовый вид, чтобы видеть реальный прогресс, прохождение критериев приёмки и готовность функционала. Объединяйте репозитории в Пространства, обсуждайте задачи с Библиотекарем, смотрите прототипы и принимайте результат.",
          meta: "Продуктовый вид · Пространства · Инициативы",
        },
        {
          role: "03 · Платформенные и проектные агенты",
          title: "Обсудите с агентом его работу",
          body: "Почему агент пропустил проверку перед релизом? Откройте нужный запуск в истории работы агента, спросите его об этом в личном диалоге и проверьте источники в ответе. Сравните несколько задач, чтобы узнать, повторялось ли замечание на ревью.",
          meta: "История задач · Личные диалоги · Источники",
        },
        {
          role: "04 · Solo-инженер",
          title: "Сначала диалог, потом процесс",
          body: "Поставьте MAIster на одну машину и работайте в Черновом запуске или с Личным библиотекарем в привычном чате. Когда задача начнёт повторяться, оформите её в Flow с проверками и переиспользуйте в других проектах.",
          meta: "Черновой запуск · Личный библиотекарь · Flow",
        },
      ],
    },
    problem: {
      eyebrow: "Зачем переходить",
      title: "Уйдите от десятков терминалов",
      accent: "без потери скорости.",
      body: "Разработчик смотрит дифф, который агент собрал на удалённом хосте. Продакт открывает Пространство и видит, готова ли инициатива сразу в двух репозиториях. Проектный агент по расписанию разбирает входящие запросы или проверяет логи стенда, а в комментариях к задаче его можно позвать по @упоминанию. Все шаги, проверки и артефакты лежат на виду.",
      items: [
        {
          before: "Разрозненные терминалы",
          after: "Общая картина для людей и агентов",
          body: "Переключайтесь между Инженерным и Продуктовым видом в верхней панели. Задачи команды, поручения агентам, мультипроектные Пространства, ветки и вопросы в очереди собраны в одном месте.",
        },
        {
          before: "Ручная сборка промптов",
          after: "Flow, агенты, скиллы и MCP в Git",
          body: "Упаковывайте процессы и постоянных агентов во Флоу-студии. Импортируйте скиллы из skills.sh и публичных репозиториев GitHub, а серверы MCP из официального реестра с проверкой коммитов, diff и SHA-256.",
        },
        {
          before: "Одна машина и один вендор",
          after: "Мультихост и разные модели",
          body: "Комбинируйте Claude, Codex, Gemini, OpenCode, MiMo и Antigravity по шагам и агентам. Подключайте дополнительные хосты супервизоров со своими Git-копиями, кешем MCP, ключами API или подписками.",
        },
        {
          before: "Вроде готово",
          after: "Проверки до выхода изменений",
          body: "Обязательные артефакты, автопроверки, ревью команды и матрица совместимости 2×2 в Пространствах подтверждают готовность. Изменения проходят через людей или выходят автоматически по правилам проекта.",
        },
      ],
    },
    tour: {
      eyebrow: "Обзор продукта",
      title: "Продуктовый вид, процессы, агенты и диалог в одном окне.",
      body: "Откройте Продуктовый вид, чтобы следить за инициативами и беседами, перейдите в Инженерный вид для запуска задач и агентов на выбранном супервизоре или откройте Флоу-студию для сборки пакетов.",
      shots: [
        {
          id: "product",
          label: "Продуктовый вид",
          title: "Беседы, Пространства и прогресс проекта на одном экране.",
          body: "Переключитесь в Продуктовый вид из шапки, чтобы видеть статус работы по проектам и Пространствам, смотреть версии прототипов и раскрывать доску задач только при необходимости.",
          alt: "Продуктовый вид MAIster с переключателем Инженерный/Продуктовый, панелью Беседы, кнопкой Создать пространство и обзором работы проекта",
        },
        {
          id: "portfolio",
          label: "Портфель",
          title: "Все проекты и активные рабочие копии сразу на виду.",
          body: "Подключённые репозитории, активные ветки, готовность всех шести харнессов ACP и счётчик решений, ждущих вашего ответа, собраны на одном экране без терминала.",
          alt: "Портфель MAIster: карточки проектов с активными рабочими копиями, готовностью агентов и кнопкой запуска",
        },
        {
          id: "board",
          label: "Доска",
          title: "Задачи людей и агентов на одной доске.",
          body: "Назначьте задачу агенту проекта или запустите Flow. Позовите помощника по @упоминанию в комментариях, следите за критериями приёмки и статусом CI.",
          alt: "Доска проекта MAIster с колонками очереди, подготовки, разработки и проверки",
        },
        {
          id: "run",
          label: "Запуск",
          title: "Наблюдайте за ходом процесса или агента и быстро восстанавливайтесь.",
          body: "Откройте любой шаг, чтобы прочитать переписку, назначенного агента и расход контекста. Поставьте сессию на паузу для уточнения или заберите Review, Failed или Crashed запуск на локальную доработку и продолжите с нужного узла.",
          alt: "Экран запуска MAIster с итогом работы, проверками и схемой сценария",
        },
        {
          id: "scratch",
          label: "Диалог",
          title: "Привычный чат с агентом в изолированной рабочей копии.",
          body: "Нажмите Cmd/Ctrl+K и откройте Черновой запуск вне доски задач. Выберите модель, уровень рассуждения, режим работы и набор возможностей, затем проверьте diff и выпустите ветку или PR.",
          alt: "Экран создания Чернового запуска MAIster с полем запроса, выбором модели, режима, репозитория и бейджем возможностей",
        },
        {
          id: "studio",
          label: "Флоу-студия",
          title: "Собирайте Flow, агентов, скиллы и MCP в одном пакете.",
          body: "Создайте локальный пакет или форк, опишите процессы и платформенных агентов, подтяните скиллы из skills.sh и GitHub или серверы из реестра MCP, проверьте коммит и хеш SHA-256 и зафиксируйте версию.",
          alt: "Редактор пакета Флоу-студии MAIster с открытым поиском в каталоге MCP",
        },
        {
          id: "inbox",
          label: "Входящие",
          title: "Единая очередь для вопросов и подтверждений.",
          body: "Ответьте на вопрос, который задал шаг Flow или агент-специалист, и сессия продолжится с сохранённой точки. В той же очереди рассматриваются правки памяти агентов и общих знаний.",
          alt: "Раздел «Входящие» MAIster с приостановленной задачей и двумя запросами на решение",
        },
        {
          id: "review",
          label: "Приёмка",
          title: "Проверяйте результат и выпускайте код по своим правилам.",
          body: "Просматривайте изменения кода, отчёты проверок и планы рядом. Примите результат, верните на доработку с замечаниями или выпустите через PR, локальное слияние, автослияние по правилам или скоординированный релиз Пространства.",
          alt: "Экран проверки MAIster с деревом изменённых файлов и просмотром правок",
        },
        {
          id: "knowledge",
          label: "Знания",
          title: "Память агентов и общие знания со ссылками на источники.",
          body: "Просматривайте накопительные заметки агентов и общие записи компании и проектов. Откройте опубликованную запись, проверьте исходные подтверждения и отдельно отметьте, верен ли факт.",
          alt: "База знаний компании в MAIster с фильтрами поиска и списком записей",
        },
      ],
    },
    workflow: {
      eyebrow: "Как движется работа",
      title: "Весь путь виден целиком: от триггера или задачи до результата.",
      body: "Работа стартует из беседы в Пространстве, задачи на доске, @упоминания, расписания, события платформы, вебхука или Чернового диалога. MAIster держит каждый запуск в понятных границах хоста, прав и проверок.",
      nodes: [
        { label: "Пространство / Проект", detail: "один репо, несколько или без репо" },
        { label: "Пакет процессов", detail: "Flow, агенты, скиллы, MCP" },
        { label: "Триггер / Задача", detail: "доска, cron, событие, чат" },
        { label: "Запуск", detail: "закреплённая попытка" },
        { label: "Изоляция на хосте", detail: "копия репо или без репо" },
        { label: "Агенты и память", detail: "шаги Flow, @упоминания, заметки" },
        { label: "Решения команды", detail: "вопросы и подтверждения" },
        { label: "Проверки", detail: "тесты, критерии, артефакты" },
        { label: "Приёмка", detail: "команда или автоправила" },
        { label: "Выпуск", detail: "PR, слияние или релиз" },
      ],
      note: "MAIster фиксирует каждый переход, версии пакетов и профили моделей и проверяет обязательные условия до выхода изменений.",
    },
    controlsSection: {
      eyebrow: "Для повседневной работы",
      title: "Вся система вокруг агентов остаётся на виду.",
      body: "В основе лежат платформенные и проектные агенты, изоляция хостов, состояние шагов, проверки, бюджеты и правила выпуска. Вокруг работают Продуктовый вид, мультипроектные Пространства, сборка пакетов и сравнение запусков.",
      features: [
        {
          number: "01",
          title: "Платформенные и проектные агенты с памятью",
          body: "Подключите агента из пакета к проекту или на уровне платформы. Поручите ему шаг Flow или настройте проверку по расписанию. Откройте заметки агента в Markdown, сравните версии и решите, какие уроки сохранить для следующих задач, а какими поделиться через Мозг проекта.",
          meta: "Шаги Flow · Триггеры · Версии заметок",
        },
        {
          number: "02",
          title: "Продуктовый вид и мультипроектные Пространства",
          body: "Переключайтесь между Инженерным и Продуктовым видом поверх тех же проектов. Объединяйте репозитории в Пространства с общими беседами, Библиотекарем пространства, кросс-проектными инициативами, приёмкой результата и матрицей совместимости 2×2.",
          meta: "Продуктовый вид · Пространства · скоординированный выпуск",
        },
        {
          number: "03",
          title: "Распределённые многохостовые супервизоры",
          body: "Начните на одном сервере и подключайте дополнительные хосты исполнения на проект. Каждый супервизор владеет своим Git-кешем, рабочими копиями и кешем MCP и может работать со своими ключами API или подписками агентов.",
          meta: "мультихост · свои ключи и подписки · копии на хосте",
        },
        {
          number: "04",
          title: "Разные модели и харнессы под разную работу",
          body: "Назначайте Claude, Codex, Gemini, OpenCode, MiMo и Antigravity на разные шаги Flow, постоянных агентов, сессии или роли консенсуса. Одна модель может проектировать и проверять код, другая писать реализацию или разбирать входящие.",
          meta: "6 харнессов ACP · разные провайдеры · маршрутизация по шагам",
        },
        {
          number: "05",
          title: "Быстрая сборка пакетов из публичных каталогов",
          body: "Импортируйте скиллы из skills.sh и разрешённых репозиториев GitHub, а серверы MCP из официального реестра прямо во Флоу-студии. Проверяйте коммиты, diff и хеш SHA-256, делитесь скиллами между Flow проекта и выдавайте MCP точечно.",
          meta: "skills.sh · реестр MCP · границы доступа",
        },
        {
          number: "06",
          title: "Проверки, ожидание CI и выпуск по правилам",
          body: "Запускайте интеграционные и сквозные тесты внутри сценария, публикуйте ветку и ждите внешний CI без удержания слота агента. Выпускайте изменения через ревью команды и PR, локальное слияние или автослияние по правилам проекта.",
          meta: "проверки в запуске · ожидание CI · безопасный выпуск",
        },
        {
          number: "07",
          title: "Вопросы по ходу работы и быстрая доработка",
          body: "Шаг Flow или агент-специалист может поставить себя на паузу, задать вопрос в «Входящих» и продолжить с сохранённой точки после вашего ответа. Заберите Review, Failed или Crashed запуск на локальную правку и продолжите после исправленного узла.",
          meta: "вопросы из узла · локальная доработка · входящие",
        },
        {
          number: "08",
          title: "Сравнение сценариев, агентов и моделей",
          body: "Прогоняйте одну задачу на разных версиях сценария, харнессах и моделях в Лаборатории сравнений. Сопоставляйте вердикты проверок и оценки ИИ-судей со временем работы и расходом токенов.",
          meta: "Лаборатория сравнений · качество · токены",
        },
        {
          number: "09",
          title: "Знания с привязкой к источникам",
          body: "Мозг проекта индексирует документы репозитория и уроки из прошлых задач. База знаний компании хранит общие записи со ссылками на источники, разделяя публикацию и подтверждение фактов.",
          meta: "Мозг проекта · База знаний компании · источники",
        },
        {
          number: "10",
          title: "Корпоративный OIDC, SSO и синхронизация ролей",
          body: "Начните со встроенных локальных учётных записей в Postgres или подключите Keycloak, Okta, Microsoft Entra ID, Auth0, Authentik, любой OIDC-провайдер и GitHub OAuth. Поддерживаются JIT-создание пользователей, синхронизация глобальных и проектных ролей из claims и групп, шифрование токенов в БД, RP-Initiated и Back-Channel Logout.",
          meta: "OIDC и GitHub SSO · синхронизация ролей · локально или SSO-only",
        },
      ],
    },
    autonomy: {
      eyebrow: "Путь к автономности",
      title: "От диалога с агентом до фоновых агентов по расписанию и событиям.",
      body: "Внедряйте MAIster в своём темпе. Solo-инженеру часто хватает Черновых запусков и Flow, а команда со временем добавляет правила выпуска и постоянных агентов платформы.",
      levels: [
        { mode: "Диалог и парная работа", artifact: "Черновой запуск" },
        { mode: "Человек в процессе", artifact: "Сценарий (Flow)" },
        { mode: "Проверки и правила", artifact: "Политика" },
        { mode: "Расписание и события", artifact: "Агент платформы" },
      ],
      link: "Подробнее о четырёх этапах",
    },
    packages: {
      eyebrow: "Пакеты процессов",
      title: "Берите готовые пакеты, собирайте свои и делитесь ими между проектами.",
      body: "Flow, платформенные агенты, скиллы и шаблоны MCP живут в Git-репозиториях с закреплением по тегу. Подключайте готовые методики из каталога, делитесь рабочим пакетом между проектами и командами или собирайте свой во Флоу-студии с импортом из skills.sh и реестра MCP.",
      items: [
        {
          id: "aif",
          name: "AI Factory",
          body: "Планирование, реализация, проверка и развитие: готовые сценарии со своими скиллами и агентами.",
        },
        {
          id: "superpowers",
          name: "Superpowers",
          body: "Четыре сценария с чёткой передачей между проектированием, тестированием и проверкой кода.",
        },
        {
          id: "spec-kit",
          name: "Spec Kit",
          body: "Методика разработки от спецификаций от GitHub, упакованная в управляемые сценарии.",
        },
        {
          id: "openspec",
          name: "OpenSpec",
          body: "Сценарии разработки от спецификаций со структурированным описанием изменений и проверкой.",
        },
        {
          id: "bmad",
          name: "BMAD Method",
          body: "Сценарии планирования, сборки, тестовой архитектуры и проработки идей вместе с агентами платформы.",
        },
        {
          id: "pstack",
          name: "pstack",
          body: "Разработка с опорой на проверяемые результаты, строгими форматами ответов и методикой оценки.",
        },
        {
          id: "env-e2e",
          name: "env-e2e",
          body: "Временное окружение на docker-compose и сквозные тесты Playwright для проверки готовности.",
        },
        {
          id: "core",
          name: "core",
          body: "Разбор входящих задач (Triager), улучшение базы знаний (Improver), агент-оценщик и наборы скиллов для Java, React и Postgres.",
        },
      ],
      link: {
        label: "Открыть каталог",
        ariaLabel: "Открыть каталог maister-plugins на GitHub",
      },
    },
    compare: {
      eyebrow: "Сравнение",
      title: "Могут ли продукт, инженеры и агенты работать с одними данными?",
      body: "Откройте инициативу в Пространстве, задачу коллеги или запуск агента по расписанию. В истории сразу видны обсуждение, точная версия пакета, хост исполнения, результаты проверок и шаг, ждущий решения.",
      columns: {
        criterion: "",
        kanban: "Доски для агентов",
        runners: "Автономные исполнители",
        maister: "MAIster",
      },
      rows: [
        {
          criterion: "Виды и масштаб",
          kanban: "Только инженерная доска",
          runners: "Комментарии в трекере задач",
          maister:
            "Инженерный и Продуктовый вид плюс мультипроектные Пространства поверх одних данных",
        },
        {
          criterion: "Постоянные агенты",
          kanban: "Только разовые чат-сессии",
          runners: "Один цикл без ролей и памяти",
          maister:
            "Платформенные и проектные агенты с памятью: шаги Flow, @упоминания, расписание, события, вебхуки и стенды",
        },
        {
          criterion: "Чат и процессы",
          kanban: "Отдельная копия под чат",
          runners: "Фиксированный фоновый цикл",
          maister:
            "И Черновые диалоги для solo-работы, и версионированные пакеты Flow",
        },
        {
          criterion: "Скиллы и MCP",
          kanban: "Глобальные настройки машины",
          runners: "Статичный образ контейнера",
          maister:
            "Импорт из skills.sh и реестра MCP во Флоу-студии с проверкой SHA-256 и раздельным шарингом",
        },
        {
          criterion: "Харнессы и модели",
          kanban: "Несколько CLI рядом",
          runners: "Часто привязка к одному вендору",
          maister:
            "Комбинация Claude, Codex, Gemini, OpenCode, MiMo и Antigravity по шагам, агентам, сессиям и ролям консенсуса",
        },
        {
          criterion: "Проверки до выпуска",
          kanban: "Читать diff вручную",
          runners: "Смотреть pull request",
          maister:
            "Автопроверки, обязательные артефакты, ревью или правила проекта, матрица совместимости 2×2 в Пространствах",
        },
        {
          criterion: "Участие человека",
          kanban: "Отвечать в терминале",
          runners: "Следить за PR",
          maister:
            "Вопросы из узлов Flow и агентов, «Входящие» и локальная доработка для Review/Failed/Crashed",
        },
        {
          criterion: "Где работает",
          kanban: "На ноутбуке",
          runners: "В чужом облаке или у вас",
          maister:
            "Распределённые супервизоры на ваших серверах, каждый со своими репо, ключами и подписками",
        },
        {
          criterion: "Сравнение вариантов",
          kanban: "Вручную",
          runners: "Вручную",
          maister:
            "Лаборатория сравнений: одна задача на разных сценариях, агентах и моделях",
        },
      ],
      note: "Доски для агентов: Vibe Kanban, Superset, Paseo и похожие инструменты. Автономные исполнители: Symphony, Paperclip и похожие. Это разные классы инструментов, и многие из них хорошо решают свои задачи.",
    },
    repository: {
      eyebrow: "Открытая разработка",
      title: "Весь код и архитектурные решения открыты в репозитории.",
      body: "MAIster распространяется по лицензии MIT. Изучите исходный код, архитектурные решения и историю разработки на GitHub. Будем рады сообщениям об ошибках, предложениям и запросам на слияние.",
      open: {
        label: "Открыть GitHub",
        ariaLabel: "Открыть репозиторий MAIster на GitHub",
      },
      connected: "GitHub API подключён",
      loading: "Загружаем данные репозитория…",
      error: "Данные репозитория сейчас недоступны.",
      retry: "Повторить",
      stars: "Звёзды",
      forks: "Форки",
      issues: "Открытые задачи",
      license: "Лицензия",
      branch: "Основная ветка",
      updated: "Последнее обновление",
      dogfood: {
        label: "Собственный опыт",
        title: "Мы разрабатываем MAIster в самом MAIster.",
        body: "Мы развиваем систему с помощью её же сценариев, агентов, проверок и приёмки. Любые неудобства и пробелы мы замечаем первыми в собственной работе.",
      },
      links: {
        discussions: "Обсуждения",
        issues: "Задачи",
        contributing: "Как внести вклад",
      },
    },
    services: {
      eyebrow: "Помощь с внедрением",
      title: "Нужна помощь с запуском в команде?",
      body: "MAIster бесплатен и открыт по лицензии MIT. Если вы хотите запустить его в работе и не тратить недели на настройку своими силами, автор системы поможет с внедрением.",
      offers: [
        {
          name: "Аудит разработки с агентами",
          duration: "одна неделя",
          body: "Разберём, где работа с агентами теряет время и качество, и выберем первый процесс для автоматизации. Вы получите письменный отчёт и два пакета сценариев под вашу команду.",
        },
        {
          name: "Внедрение под ключ",
          duration: "две–четыре недели",
          body: "Развернём MAIster на ваших серверах и подключим к вашему Git и CI. Настроим сценарии и агентов платформы для исправлений, новых функций, разбора входящих, проверок и документации, зададим бюджеты и роли, обучим команду и обеспечим 30 дней поддержки.",
        },
        {
          name: "Сопровождение и развитие",
          duration: "помесячно",
          body: "Обновления, новые пакеты сценариев, разбор инцидентов и приоритет ваших задач в плане развития.",
        },
      ],
      cta: { label: "Обсудить", ariaLabel: "Написать автору в Telegram" },
      note: "Ответ в течение одного рабочего дня.",
    },
    faq: {
      eyebrow: "Вопросы",
      title: "Перед установкой",
      items: [
        {
          question: "Как устроены платформенные и проектные агенты?",
          answer:
            "Агенты входят в версионированные пакеты. Подключите агента к проекту, задайте права и бюджет или запустите агента на уровне платформы без привязки к репозиторию. Поручайте задачи напрямую, зовите агента по @упоминанию или настройте расписание, события и вебхуки для разбора входящих запросов, анализа логов и диагностики стендов.",
        },
        {
          question: "Что агент проекта запомнит из личного диалога?",
          answer:
            "К разговору можно вернуться в MAIster. Сами сообщения не меняют заметки и инструкции агента. Разовое исключение можно оставить в диалоге только для этой задачи, а постоянное правило — предложить и проверить перед сохранением. Для личных диалогов нужен подходящий агент и локальный супервизор на Linux с проверенной изоляцией Claude. История работы доступна и без этой настройки.",
        },
        {
          question: "Подходит ли MAIster для работы в одиночку?",
          answer:
            "Да. Разверните MAIster на своей машине или одном сервере, подключите репозиторий и начните с Чернового запуска (Cmd/Ctrl+K) или Личного библиотекаря в привычном формате диалога. Когда задача начинает повторяться, переключите тот же проект на версионированный Flow с проверками.",
        },
        {
          question: "Как устроены Продуктовый вид и мультипроектные Пространства?",
          answer:
            "В шапке приложения есть переключатель между Инженерным и Продуктовым видом поверх тех же проектов и прав доступа. В Продуктовом виде владельцы продукта и продакт-менеджеры следят за статусом работы, смотрят версии прототипов и объединяют несколько репозиториев в Пространство с общими беседами, Библиотекарем пространства, кросс-проектными инициативами, приёмкой результата и скоординированным выпуском.",
        },
        {
          question: "Как работают несколько супервизоров и можно ли использовать на них разные ключи или подписки?",
          answer:
            "Веб-приложение хранит состояние в Postgres, а один или несколько хостов супервизоров исполняют сессии агентов и держат рабочие копии Git и кеш MCP. Каждый супервизор читает свои локальные переменные окружения и авторизации CLI, поэтому разные хосты могут работать с разными ключами API, подписками агентов, сетевыми контурами или железом.",
        },
        {
          question: "Какие харнессы и модели поддерживаются?",
          answer:
            "Claude Code, Codex, Gemini CLI, OpenCode, MiMo и Antigravity (agy) работают через Agent Client Protocol (ACP), а провайдеры API (Anthropic, OpenAI, Google, OpenRouter и совместимые) настраиваются в том же каталоге раннеров. Внутри одного Flow и между агентами платформы можно назначать разные харнессы и модели на разные шаги, сессии или роли консенсуса.",
        },
        {
          question: "Насколько быстро можно собрать свой пакет процессов?",
          answer:
            "Возьмите готовый пакет (AI Factory, Spec Kit, OpenSpec, BMAD, Superpowers) или создайте локальный пакет во Флоу-студии. Опишите Flow и агентов, импортируйте скиллы из skills.sh и разрешённых репозиториев GitHub, а серверы MCP из официального реестра, проверьте коммиты и хеш SHA-256, зафиксируйте версию и подключите к проекту.",
        },
        {
          question: "Можно ли подключить корпоративный SSO / OIDC-провайдер?",
          answer:
            "Да. Из коробки MAIster работает с простыми локальными учётными записями в Postgres без внешних сервисов авторизации. Когда нужен корпоративный SSO, подключите Keycloak, Okta, Microsoft Entra ID, Auth0, Authentik, GitHub OAuth или любой стандартный OIDC-провайдер через переменные окружения — в гибридном режиме вместе с локальным входом или полностью в режиме SSO-only. Поддерживаются JIT-провижининг, автоматическая синхронизация глобальных и проектных ролей из claims и групп, шифрование токенов в БД, RP-Initiated Logout и OIDC Back-Channel Logout.",
        },
        {
          question: "Код покидает нашу инфраструктуру?",
          answer:
            "Нет. Репозитории, запросы, изменения кода, секреты и отчёты остаются на ваших серверах. В MAIster нет аналитики и телеметрии: внешние запросы уходят только к тем сервисам моделей, Git-репозиториям, каталогам и серверам MCP, которые вы настроили сами.",
        },
        {
          question: "Сколько это стоит?",
          answer:
            "MAIster открыт по лицензии MIT, поэтому вы платите только поставщикам моделей или за подписки агентов. На экране запуска видны входные, выходные и кешированные токены, время работы агента и общая длительность. Бюджеты предупреждают команду, запрашивают подтверждение или останавливают запуск при превышении лимита.",
        },
      ],
    },
    final: {
      eyebrow: "Начните с одного проекта или всей команды",
      title: "Запустите первый процесс или агента сегодня.",
      body: "Установите на свой сервер, подключите приватный репозиторий и начните с пакета Flow, агента платформы или Чернового диалога.",
      primary: "Открыть быстрый старт",
      secondary: "Открыть репозиторий",
    },
    footer: {
      motto: "Ship happens",
      tagline: "Общее пространство для команды, продукта и ИИ-агентов.",
      taglineAccent: "Flow, постоянные агенты и мультихост в одном месте.",
      product: {
        title: "Продукт",
        why: "Зачем MAIster",
        tour: "Обзор продукта",
        workflow: "Как работает",
        compare: "Сравнение",
      },
      docs: {
        title: "Документация",
        gettingStarted: "Быстрый старт",
        home: "Главная документации",
        productView: "Продуктовый вид и Пространства",
        hitl: "Участие человека",
        hosts: "Хосты исполнения",
        costs: "Расходы и бюджеты",
        oidcSso: "OIDC и SSO",
      },
      platform: {
        title: "Платформа",
        conversations: "Диалоги с агентом проекта",
        agents: "База знаний и агенты",
        evidence: "Проверки и приёмка",
        flows: "Описание процесса (flow.yaml)",
        rah: "Самоулучшение процессов",
      },
      project: {
        title: "Проект",
        source: "GitHub",
        contributing: "Как внести вклад",
        issues: "Задачи",
        discussions: "Обсуждения",
        security: "Безопасность",
        conduct: "Кодекс поведения",
        license: "Лицензия MIT",
      },
      contacts: {
        title: "Связаться",
        github: "Профиль GitHub",
        telegram: "Написать в Telegram",
      },
      copyright: "© 2026 MAIster · MIT",
      status: "на ваших серверах · мультихост · приватный код",
    },
  },
} satisfies Record<Locale, LandingContent>;

export function getContent(locale: Locale): LandingContent {
  return CONTENT[locale];
}
