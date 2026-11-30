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
    };
    platform: {
      title: string;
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
        "Build delivery pipelines for private repositories, shape work in a product view across multi-project Spaces, or work solo in agent chat across one or more supervisor hosts.",
    },
    nav: {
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
      body: "Engineers build repeatable delivery pipelines across private repositories. Product owners shape work and watch progress in a product view over multi-project Spaces. Solo engineers start in familiar agent chat and turn repeating tasks into pinned workflows. Everything runs on your own supervisor hosts with different models, harnesses, API keys, or subscriptions where each job needs them.",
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
          label: "coding agents",
          value: "Claude · Codex · Gemini · OpenCode · MiMo",
        },
        {
          label: "models & routing",
          value: "Anthropic · OpenAI · Google · OpenRouter · compatible APIs",
        },
        {
          label: "workspace modes",
          value: "Engineering · Product · Spaces · Scratch",
        },
        {
          label: "where it runs",
          value: "your own servers · multi-host supervisors",
        },
      ],
    },
    roles: {
      eyebrow: "One system, three ways to work",
      title: "Built for teams and",
      accent: "for a single engineer.",
      body: "Switch between Engineering and Product views over the same projects, tasks, and runs. Keep permissions intact while giving each role the surface that fits its work.",
      items: [
        {
          role: "01 · Engineers",
          title: "Assemble and tune delivery pipelines",
          body: "Build versioned Flow graphs in Flow Studio, assign different harnesses and models to each step, import skills from skills.sh and servers from the official MCP Registry, and route runs across your supervisor hosts.",
          meta: "Engineering view · Flow Studio · multi-host",
        },
        {
          role: "02 · Product owners & PMs",
          title: "Shape the product and track delivery",
          body: "Work in Product view over the same repositories. Group repos into Spaces, discuss scope with the Space Librarian, inspect versioned prototype previews, send decisions straight to project tasks, and accept finished outcomes.",
          meta: "Product view · Spaces · Initiatives",
        },
        {
          role: "03 · Solo engineers",
          title: "Start in chat, grow into pipelines",
          body: "Run MAIster on one machine and work in a Scratch Run or with your Personal Librarian in familiar dialogue mode. Once a task pattern repeats, pin it into a Flow with checks and reuse it across projects.",
          meta: "Scratch Run · Personal Librarian · Flows",
        },
      ],
    },
    problem: {
      eyebrow: "Why teams switch",
      title: "Move past scattered CLIs",
      accent: "without slowing down.",
      body: "A developer reviews code an agent wrote on a remote host. A product owner opens a Space to check how an initiative moves across two repositories. An engineer working alone opens a quick chat in a clean branch. Each person sees the exact steps, checks, and artifacts behind the work.",
      items: [
        {
          before: "Scattered terminals",
          after: "Two views on one source of truth",
          body: "Switch between Engineering and Product views from the top bar. Track repos, multi-project Spaces, active branches, and agent questions in one web workspace.",
        },
        {
          before: "Hand-assembled prompts",
          after: "Fast package assembly",
          body: "Build versioned Git packages in Flow Studio. Import skills from skills.sh or public GitHub repos and MCP servers from the official registry after reviewing commits, diffs, and SHA-256 digests.",
        },
        {
          before: "One machine, one vendor",
          after: "Multi-host supervisors, any harness",
          body: "Mix Claude, Codex, Gemini, OpenCode, and MiMo across steps and roles. Connect extra supervisor hosts with their own Git caches, MCP caches, API keys, or agent subscriptions.",
        },
        {
          before: "Looks finished",
          after: "Verified before release",
          body: "Required artifacts, automated checks, human review, and 2x2 compatibility matrices for multi-repo Spaces prove what passed before code reaches a target branch.",
        },
      ],
    },
    tour: {
      eyebrow: "Product tour",
      title: "Product views, pipelines, and agent chat in one place.",
      body: "Switch to Product view to follow initiatives and conversations, jump to Engineering view to run tasks on any attached supervisor, or open Flow Studio to assemble packages from public registries.",
      shots: [
        {
          id: "product",
          label: "Product view",
          title: "Conversations, Spaces, and project progress in one rail.",
          body: "Switch to Product view from the header to follow active work across projects and Spaces, inspect versioned prototype previews, or expand the native task board only when you need it.",
          alt: "MAIster Product view showing the Engineering/Product header switcher, Conversations rail, Create space button, and Project work overview",
        },
        {
          id: "portfolio",
          label: "Portfolio",
          title: "All projects and active workspaces at a glance.",
          body: "See connected repositories, active branches, readiness across all five agent harnesses, and pending decisions on one screen without opening a terminal.",
          alt: "MAIster portfolio showing project cards with active workspaces, runner readiness, and the launch button",
        },
        {
          id: "board",
          label: "Board",
          title: "Pick a task and choose which host runs it.",
          body: "Start a workflow from the project board on any supervisor configured for that repository. Follow progress from the task card, then open the pull request and watch CI status.",
          alt: "MAIster project board with Backlog, Prepare, In production, and On review columns",
        },
        {
          id: "run",
          label: "Run",
          title: "Watch a workflow while it runs and recover fast.",
          body: "Open any step to read the transcript and context usage. Pause an agent mid-step to steer it, or claim a Review, Failed, or Crashed run locally for rework and continue right after your fix.",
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
          title: "Assemble packages from public skills and MCP registries.",
          body: "Create or fork a local package, search skills.sh, approved GitHub repos, and the official MCP Registry, inspect exact commits and SHA-256 digests, and cut a versioned release.",
          alt: "MAIster Flow Studio package editor with Add from catalog search open showing live MCP registry entries",
        },
        {
          id: "inbox",
          label: "Inbox",
          title: "One queue for everything waiting on you.",
          body: "Answer questions raised mid-Flow and watch the paused session resume from its checkpoint. Review proposed updates to agent memory and shared knowledge in the same queue.",
          alt: "MAIster inbox showing a paused task and two items waiting for a decision",
        },
        {
          id: "review",
          label: "Review & deliver",
          title: "Inspect changes and ship on your terms.",
          body: "Review code diffs, test reports, and plans side by side. Approve the result, return it with specific comments, or ship via pull request, local merge, or coordinated Space release.",
          alt: "MAIster review screen showing the changed files tree and diff viewer",
        },
        {
          id: "knowledge",
          label: "Knowledge",
          title: "Shared knowledge linked to real evidence.",
          body: "Review knowledge proposals across the projects you can access. Open any published record to inspect its source evidence and confirm the fact as a separate step.",
          alt: "MAIster Company Brain showing knowledge search filters and a list of records",
        },
      ],
    },
    workflow: {
      eyebrow: "How work moves",
      title: "Follow work from conversation or task to released code.",
      body: "Start with a Space discussion, a board task, or a quick Scratch Run. MAIster wraps the agents your team uses in isolated host workspaces, clear checks, and explicit release rules.",
      nodes: [
        { label: "Space / Project", detail: "one or many repos" },
        { label: "Flow package", detail: "flows, skills, MCPs" },
        { label: "Task / Scratch", detail: "planned or chat work" },
        { label: "Run", detail: "pinned attempt" },
        { label: "Host workspace", detail: "supervisor Git copy" },
        { label: "Agents & models", detail: "mixed ACP sessions" },
        { label: "Human input", detail: "questions & approvals" },
        { label: "Checks", detail: "tests & required files" },
        { label: "Review", detail: "code or outcome" },
        { label: "Delivery", detail: "PR, merge, or rollout" },
      ],
      note: "MAIster logs every handoff, pins package versions and runner snapshots, and verifies required evidence before release.",
    },
    controlsSection: {
      eyebrow: "Built for daily operations",
      title: "Everything around your agents stays explicit.",
      body: "Clear ownership, host isolation, step state, checks, budgets, and delivery rules form the core. Around it sit Product view, multi-project Spaces, fast package assembly, and side-by-side run comparison.",
      features: [
        {
          number: "01",
          title: "Product view and multi-project Spaces",
          body: "Switch between Engineering and Product views over the same projects. Group repos into Spaces with shared discussions, a Space Librarian, cross-repo initiatives, outcome review, and 2x2 compatibility release gates.",
          meta: "Product view · Spaces · coordinated release",
        },
        {
          number: "02",
          title: "Distributed multi-host supervisors",
          body: "Start on one machine and add execution hosts per project. Each supervisor owns its Git cache, worktrees, and MCP cache, and can run with its own model API keys or agent subscriptions.",
          meta: "multi-host · isolated credentials · host workspaces",
        },
        {
          number: "03",
          title: "Different models and harnesses per step",
          body: "Route Claude, Codex, Gemini, OpenCode, and MiMo across Flow steps, named sessions, or consensus roles. Use one model for architecture or review and another for implementation or triage.",
          meta: "5 ACP harnesses · multi-provider · per-step routing",
        },
        {
          number: "04",
          title: "Fast package assembly from public catalogs",
          body: "Import skills from skills.sh or approved GitHub repos and servers from the official MCP Registry inside Flow Studio. Review commits, diffs, and SHA-256 digests, share skills across project Flows, and keep each MCP scoped until you share it.",
          meta: "skills.sh · MCP Registry · scoped delivery",
        },
        {
          number: "05",
          title: "Solo chat mode to managed pipelines",
          body: "Work solo in a Scratch Run (Cmd/Ctrl+K) or with your Personal Librarian inside an isolated worktree. Keep conversational speed for exploration, or turn repeated steps into a versioned Flow.",
          meta: "Scratch Runs · Personal Librarian · Flows",
        },
        {
          number: "06",
          title: "Checks and CI waits before delivery",
          body: "Run integration and end-to-end checks inside the workflow, push a branch, and wait for external CI without tying up an agent slot. Finish delivery via PR, local merge, or policy-gated auto-promotion.",
          meta: "in-run checks · CI waits · safe delivery",
        },
        {
          number: "07",
          title: "Human checkpoints and fast rework",
          body: "Agents pause mid-Flow to ask structured questions in Inbox and resume from their checkpoint on your answer. Claim Review, Failed, or Crashed runs locally, fix the worktree, and restart or continue past the node.",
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
      ],
    },
    autonomy: {
      eyebrow: "Path to autonomy",
      title: "Start in familiar agent chat and grow into autonomous background agents.",
      body: "Adopt MAIster at your own pace across four stages. Solo engineers can stay in Scratch Runs and Flows; teams can layer policy checks and background agents once evidence holds.",
      levels: [
        { mode: "Dialogue & pairing", artifact: "Scratch Run" },
        { mode: "Human in the loop", artifact: "Flow" },
        { mode: "Checks + oversight", artifact: "Policy" },
        { mode: "Autonomous", artifact: "Platform Agent" },
      ],
      link: "Read about the four stages",
    },
    packages: {
      eyebrow: "Workflow packages",
      title: "Package your engineering method, skills, and MCPs in Git.",
      body: "Workflows, skills, agents, and MCP templates live in tag-pinned Git packages. Start from the public catalog or assemble your own package in Flow Studio by pulling skills from skills.sh and servers from the official MCP Registry.",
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
          body: "Task triage, Brain Improver, an evaluation judge, and skill packs for Java, React, and Postgres.",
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
      body: "Open a Space initiative or a colleague's task. The history shows the discussion, the exact package version, the host that ran it, which checks passed, and where a decision waits.",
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
          criterion: "Agents & models",
          kanban: "Several CLIs side by side",
          runners: "Often tied to one vendor",
          maister:
            "Mix Claude, Codex, Gemini, OpenCode, and MiMo per step, session, or consensus role",
        },
        {
          criterion: "Proof before release",
          kanban: "Read the diff",
          runners: "Check the pull request",
          maister:
            "Automated checks, required artifacts, human review, and 2x2 Space compatibility gates",
        },
        {
          criterion: "Human checkpoints",
          kanban: "Approve when CLI prompts",
          runners: "Watch the pull request",
          maister:
            "Mid-Flow node questions, approvals, Inbox queue, and local rework on Review/Failed/Crashed runs",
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
          body: "MAIster running on your servers, connected to your Git host and CI. Includes workflows for bugfixes, features, reviews, docs, and dependencies, plus checks, budgets, roles, team training, and 30 days of support.",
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
          question: "Can I use MAIster as a solo engineer?",
          answer:
            "Yes. Install it on your workstation or a single server, connect a repository, and start in Scratch Runs (Cmd/Ctrl+K) or with your Personal Librarian in a familiar chat workflow. Whenever you want repeatable steps, checks, and review gates, switch the same project to a Flow package.",
        },
        {
          question: "How do Product view and multi-project Spaces work?",
          answer:
            "The header lets any user switch between Engineering and Product views over the same projects and permissions. In Product view, product owners and PMs follow active work, preview versioned artifacts, and group several repositories into a Space with shared discussions, a Space Librarian, cross-repo initiatives, outcome review, and coordinated releases.",
        },
        {
          question: "How do multiple supervisor hosts work? Can they use different model keys or subscriptions?",
          answer:
            "The web app stores state in Postgres while one or more supervisor hosts execute agent sessions and hold Git worktrees and MCP caches. Each supervisor reads its own local environment variables and CLI authentication, so different hosts can use different model API keys, agent subscriptions, network perimeters, or hardware.",
        },
        {
          question: "Which coding agents and models work?",
          answer:
            "Claude Code, Codex, Gemini CLI, OpenCode, and MiMo connect through the Agent Client Protocol (ACP), alongside API providers such as Anthropic, OpenAI, Google, and OpenRouter. Inside one Flow, you can bind different harnesses and models to different steps, sessions, or consensus roles.",
        },
        {
          question: "How fast is it to assemble a custom workflow package?",
          answer:
            "Start from ready-made packages (AI Factory, Spec Kit, OpenSpec, BMAD, Superpowers) or create a local package in Flow Studio. Import skills from skills.sh or approved GitHub repos and servers from the official MCP Registry, review commits and SHA-256 digests, cut a pinned version, and attach it to your project.",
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
      title: "Run your first session or workflow today.",
      body: "Install on your server, connect a private repository, and start in Scratch chat or a pinned Flow package.",
      primary: "Read the quickstart",
      secondary: "Browse the repository",
    },
    footer: {
      motto: "Ship happens",
      tagline: "Shared software delivery for product, engineering, and AI agents.",
      taglineAccent: "Chat, pipelines, and multi-host control in one place.",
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
      },
      platform: {
        title: "Platform",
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
      title: "MAIster: рабочее пространство для продукта, инженеров и ИИ-агентов",
      description:
        "Собирайте пайплайны доставки в приватных репозиториях, ведите продукт в мультипроектных Пространствах или работайте solo в диалоге с агентом на одном или нескольких хостах супервизоров.",
    },
    nav: {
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
      body: "Инженеры собирают воспроизводимые пайплайны доставки для приватных репозиториев. Владельцы продукта и продакт-менеджеры ведут инициативы и наблюдают прогресс в Продуктовом виде поверх мультипроектных Пространств. Solo-инженер начинает в привычном диалоге с агентом и постепенно оформляет повторяющиеся задачи в управляемые процессы. Всё работает в распределённой многохостовой среде с разными моделями, харнессами, ключами и подписками под каждый тип задач.",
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
          label: "агенты и харнессы",
          value: "Claude · Codex · Gemini · OpenCode · MiMo",
        },
        {
          label: "модели и провайдеры",
          value: "Anthropic · OpenAI · Google · OpenRouter · совместимые API",
        },
        {
          label: "режимы работы",
          value: "Инженерный · Продуктовый · Пространства · Диалог",
        },
        {
          label: "где работает",
          value: "ваши серверы · несколько супервизоров",
        },
      ],
    },
    roles: {
      eyebrow: "Одна система, три сценария",
      title: "Удобно и команде,",
      accent: "и solo-инженеру.",
      body: "Переключайтесь между Инженерным и Продуктовым видом поверх одних и тех же проектов, задач и запусков. Права доступа сохраняются, а каждая роль получает свой понятный интерфейс.",
      items: [
        {
          role: "01 · Инженеры",
          title: "Собирайте и отлаживайте пайплайны",
          body: "Проектируйте версионированные графы процессов во Флоу-студии, назначайте разные харнессы и модели на разные шаги, импортируйте скиллы из skills.sh и серверы из официального реестра MCP и распределяйте запуски между хостами супервизоров.",
          meta: "Инженерный вид · Флоу-студия · мультихост",
        },
        {
          role: "02 · Владельцы продукта и PM",
          title: "Ведите продукт и наблюдайте прогресс",
          body: "Работайте в Продуктовом виде поверх тех же репозиториев. Объединяйте проекты в Пространства, обсуждайте задачи с Библиотекарем пространства, смотрите версии прототипов, переводите решения прямо в задачи и принимайте готовый результат.",
          meta: "Продуктовый вид · Пространства · Инициативы",
        },
        {
          role: "03 · Solo-инженеры",
          title: "Начните с диалога и перейдите к процессам",
          body: "Разверните MAIster на своей машине и работайте в Черновом запуске или с Личным библиотекарем в привычном формате чата. Когда задача начинает повторяться, закрепите её в версионированном Flow с проверками.",
          meta: "Черновой запуск · Личный библиотекарь · Flow",
        },
      ],
    },
    problem: {
      eyebrow: "Зачем переходить",
      title: "Уйдите от десятков терминалов",
      accent: "без потери скорости.",
      body: "Разработчик проверяет код, который агент написал на удалённом хосте. Владелец продукта открывает Пространство и видит статус инициативы сразу по двум репозиториям. Solo-инженер запускает быстрый диалог в чистой ветке. Каждый видит точные шаги, проверки и артефакты.",
      items: [
        {
          before: "Разрозненные терминалы",
          after: "Два вида поверх одних данных",
          body: "Переключайтесь между Инженерным и Продуктовым видом в верхней панели. Следите за проектами, мультипроектными Пространствами, ветками и вопросами агентов в одном веб-интерфейсе.",
        },
        {
          before: "Ручная сборка промптов",
          after: "Быстрая сборка пакетов",
          body: "Собирайте версионированные пакеты в Git прямо во Флоу-студии. Импортируйте скиллы из skills.sh и публичных репозиториев GitHub, а серверы MCP — из официального реестра с проверкой коммитов, diff и SHA-256.",
        },
        {
          before: "Одна машина и один вендор",
          after: "Мультихост и разные модели",
          body: "Комбинируйте Claude, Codex, Gemini, OpenCode и MiMo внутри одного процесса. Подключайте дополнительные хосты супервизоров со своими Git-копиями, кешем MCP, ключами API или подписками агентов.",
        },
        {
          before: "Вроде готово",
          after: "Проверено до выпуска",
          body: "Обязательные артефакты, автопроверки, ревью человека и матрица совместимости 2×2 в Пространствах подтверждают готовность до того, как изменения попадут в целевую ветку.",
        },
      ],
    },
    tour: {
      eyebrow: "Обзор продукта",
      title: "Продуктовый вид, пайплайны и диалог с агентом в одном окне.",
      body: "Откройте Продуктовый вид, чтобы следить за беседами и инициативами, переключитесь в Инженерный вид для запуска задач на выбранном супервизоре или откройте Флоу-студию для сборки пакетов из публичных реестров.",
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
          body: "Подключённые репозитории, активные ветки, готовность всех пяти харнессов и счётчик решений, ждущих вашего ответа, собраны на одном экране без терминала.",
          alt: "Портфель MAIster: карточки проектов с активными рабочими копиями, готовностью агентов и кнопкой запуска",
        },
        {
          id: "board",
          label: "Доска",
          title: "Выберите задачу и хост супервизора для её запуска.",
          body: "Запускайте сценарий с доски проекта на любом супервизоре, подключённом к репозиторию. Следите за статусом в карточке задачи, открывайте PR и проверяйте CI.",
          alt: "Доска проекта MAIster с колонками очереди, подготовки, разработки и проверки",
        },
        {
          id: "run",
          label: "Запуск",
          title: "Наблюдайте за ходом работы и быстро восстанавливайтесь.",
          body: "Откройте любой шаг, чтобы прочитать переписку и расход контекста. Поставьте агента на паузу для уточнения или заберите Review, Failed или Crashed запуск на локальную доработку и продолжите с нужного узла.",
          alt: "Экран запуска MAIster с итогом работы, проверками и схемой сценария",
        },
        {
          id: "scratch",
          label: "Диалог",
          title: "Привычный чат с агентом в изолированной рабочей копии.",
          body: "Нажмите Cmd/Ctrl+K и откройте Черновой запуск вне доски задач. Выберите модель, уровень рассуждения, режим работы и набор возможностей, а затем проверьте diff и выпустите ветку или PR.",
          alt: "Экран создания Чернового запуска MAIster с полем запроса, выбором модели, режима, репозитория и бейджем возможностей",
        },
        {
          id: "studio",
          label: "Флоу-студия",
          title: "Собирайте пакеты из публичных каталогов скиллов и MCP.",
          body: "Создайте локальный пакет или форк, найдите скиллы в skills.sh и на GitHub или серверы в официальном реестре MCP, проверьте точный коммит и хеш SHA-256 и зафиксируйте версию.",
          alt: "Редактор пакета Флоу-студии MAIster с открытым поиском в каталоге MCP",
        },
        {
          id: "inbox",
          label: "Входящие",
          title: "Единая очередь для всех вопросов к вам.",
          body: "Ответьте на вопрос, который агент задал посреди сценария, и сессия продолжится с сохранённой точки. В той же очереди рассматриваются правки памяти агентов и общих знаний.",
          alt: "Раздел «Входящие» MAIster с приостановленной задачей и двумя запросами на решение",
        },
        {
          id: "review",
          label: "Приёмка",
          title: "Проверяйте результат и выпускайте код осознанно.",
          body: "Просматривайте изменения кода, отчёты проверок и планы рядом. Примите результат, верните на доработку с замечаниями или выпустите через PR, локальное слияние или скоординированный релиз Пространства.",
          alt: "Экран проверки MAIster с деревом изменённых файлов и просмотром правок",
        },
        {
          id: "knowledge",
          label: "Знания",
          title: "Общие знания со ссылками на источники.",
          body: "Рассматривайте предложения по базе знаний из доступных вам проектов. Откройте опубликованную запись, проверьте исходные подтверждения и отдельно отметьте, верен ли факт.",
          alt: "База знаний компании в MAIster с фильтрами поиска и списком записей",
        },
      ],
    },
    workflow: {
      eyebrow: "Как движется работа",
      title: "Весь путь виден целиком: от обсуждения или задачи до выпуска.",
      body: "Начните с беседы в Пространстве, задачи на доске или Чернового запуска. MAIster оборачивает агентов в изолированные рабочие копии на хостах, понятные проверки и явные правила выпуска.",
      nodes: [
        { label: "Пространство / Проект", detail: "один или несколько репо" },
        { label: "Пакет процессов", detail: "сценарии, скиллы, MCP" },
        { label: "Задача / Диалог", detail: "с доски или в чате" },
        { label: "Запуск", detail: "закреплённая попытка" },
        { label: "Копия на хосте", detail: "ворктри супервизора" },
        { label: "Агенты и модели", detail: "разные сессии ACP" },
        { label: "Решения команды", detail: "вопросы и подтверждения" },
        { label: "Проверки", detail: "тесты и артефакты" },
        { label: "Приёмка", detail: "код или результат" },
        { label: "Выпуск", detail: "PR, слияние или релиз" },
      ],
      note: "MAIster фиксирует каждый переход, версии пакетов и профили моделей и проверяет обязательные условия перед выпуском.",
    },
    controlsSection: {
      eyebrow: "Для повседневной работы",
      title: "Вся система вокруг агентов остаётся на виду.",
      body: "В основе лежат понятные ответственные, изоляция хостов, состояние шагов, проверки, бюджеты и правила выпуска. Вокруг неё работают Продуктовый вид, мультипроектные Пространства, быстрая сборка пакетов и сравнение запусков.",
      features: [
        {
          number: "01",
          title: "Продуктовый вид и мультипроектные Пространства",
          body: "Переключайтесь между Инженерным и Продуктовым видом поверх тех же проектов. Объединяйте репозитории в Пространства с общими беседами, Библиотекарем пространства, кросс-проектными инициативами, приёмкой результата и матрицей совместимости 2×2.",
          meta: "Продуктовый вид · Пространства · скоординированный выпуск",
        },
        {
          number: "02",
          title: "Распределённые многохостовые супервизоры",
          body: "Начните на одном сервере и подключайте дополнительные хосты исполнения на проект. Каждый супервизор владеет своим Git-кешем, рабочими копиями и кешем MCP и может работать со своими ключами API или подписками агентов.",
          meta: "мультихост · свои ключи и подписки · копии на хосте",
        },
        {
          number: "03",
          title: "Разные модели и харнессы под разную работу",
          body: "Назначайте Claude, Codex, Gemini, OpenCode и MiMo на разные шаги, сессии или роли консенсуса внутри одного Flow. Одна модель может проектировать и проверять код, другая — писать реализацию или разбирать входящие.",
          meta: "5 харнессов ACP · разные провайдеры · маршрутизация по шагам",
        },
        {
          number: "04",
          title: "Быстрая сборка пакетов из публичных каталогов",
          body: "Импортируйте скиллы из skills.sh и разрешённых репозиториев GitHub, а серверы MCP — из официального реестра прямо во Флоу-студии. Проверяйте коммиты, diff и хеш SHA-256, делитесь скиллами между Flow проекта и выдавайте MCP точечно.",
          meta: "skills.sh · реестр MCP · границы доступа",
        },
        {
          number: "05",
          title: "От solo-диалога к полноценным пайплайнам",
          body: "Работайте в одиночку в Черновом запуске (Cmd/Ctrl+K) или с Личным библиотекарем в управляемой рабочей копии. Оставляйте чат для быстрых экспериментов, а повторяющиеся шаги оформляйте в версионированный Flow.",
          meta: "Черновой запуск · Личный библиотекарь · Flow",
        },
        {
          number: "06",
          title: "Проверки и ожидание CI перед выпуском",
          body: "Запускайте интеграционные и сквозные тесты внутри сценария, публикуйте ветку и ждите внешний CI без удержания слота агента. Выпускайте код через PR, локальное слияние или автослияние по правилам проекта.",
          meta: "проверки в запуске · ожидание CI · безопасный выпуск",
        },
        {
          number: "07",
          title: "Вопросы по ходу работы и быстрая доработка",
          body: "Узел Flow может поставить себя на паузу, задать вопрос в «Входящих» и продолжить с сохранённой точки после вашего ответа. Заберите Review, Failed или Crashed запуск на локальную правку и перезапустите или продолжите после исправленного шага.",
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
      ],
    },
    autonomy: {
      eyebrow: "Путь к автономности",
      title: "От привычного диалога с агентом до самостоятельных фоновых агентов.",
      body: "Внедряйте MAIster в удобном темпе по четырём этапам. Solo-инженеру часто хватает Черновых запусков и Flow, а команда добавляет правила выпуска и фоновых агентов по мере роста доверия.",
      levels: [
        { mode: "Диалог и парная работа", artifact: "Черновой запуск" },
        { mode: "Человек в процессе", artifact: "Сценарий (Flow)" },
        { mode: "Проверки и правила", artifact: "Политика" },
        { mode: "Автономная работа", artifact: "Агент платформы" },
      ],
      link: "Подробнее о четырёх этапах",
    },
    packages: {
      eyebrow: "Пакеты процессов",
      title: "Храните методику работы, скиллы и MCP в версионированном пакете.",
      body: "Сценарии, скиллы, агенты и шаблоны MCP живут в Git-репозиториях с закреплением по тегу. Берите готовые методики из каталога или собирайте свой пакет во Флоу-студии с импортом скиллов из skills.sh и серверов из официального реестра MCP.",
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
          body: "Первичный разбор задач, улучшение базы знаний, агент-оценщик и наборы скиллов для Java, React и Postgres.",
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
      body: "Откройте инициативу в Пространстве или задачу коллеги. В истории сразу видны обсуждение, точная версия пакета, хост исполнения, результаты проверок и шаг, ждущий решения.",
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
          criterion: "Агенты и модели",
          kanban: "Несколько CLI рядом",
          runners: "Часто привязка к одному вендору",
          maister:
            "Комбинация Claude, Codex, Gemini, OpenCode и MiMo по шагам, сессиям и ролям консенсуса",
        },
        {
          criterion: "Проверки до выпуска",
          kanban: "Читать diff вручную",
          runners: "Смотреть pull request",
          maister:
            "Автопроверки, обязательные артефакты, ревью и матрица совместимости 2×2 в Пространствах",
        },
        {
          criterion: "Участие человека",
          kanban: "Отвечать в терминале",
          runners: "Следить за PR",
          maister:
            "Вопросы прямо из узлов Flow, «Входящие» и локальная доработка для Review/Failed/Crashed",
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
          body: "Развернём MAIster на ваших серверах и подключим к вашему Git и CI. Настроим сценарии для исправлений, новых функций, проверок, документации и зависимостей, зададим бюджеты и роли, обучим команду и обеспечим 30 дней поддержки.",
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
          question: "Какие агенты и модели поддерживаются?",
          answer:
            "Claude Code, Codex, Gemini CLI, OpenCode и MiMo работают через Agent Client Protocol (ACP), а провайдеры API (Anthropic, OpenAI, Google, OpenRouter и совместимые) настраиваются в том же каталоге раннеров. Внутри одного Flow можно назначать разные харнессы и модели на разные шаги, сессии или роли консенсуса.",
        },
        {
          question: "Насколько быстро можно собрать свой пакет процессов?",
          answer:
            "Возьмите готовый пакет (AI Factory, Spec Kit, OpenSpec, BMAD, Superpowers) или создайте локальный пакет во Флоу-студии. Импортируйте скиллы из skills.sh и разрешённых репозиториев GitHub, а серверы MCP — из официального реестра, проверьте коммиты и хеш SHA-256, зафиксируйте версию и подключите к проекту.",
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
      title: "Запустите первую сессию или пайплайн сегодня.",
      body: "Установите на свой сервер, подключите приватный репозиторий и начните с Чернового диалога или закреплённого пакета Flow.",
      primary: "Открыть быстрый старт",
      secondary: "Открыть репозиторий",
    },
    footer: {
      motto: "Ship happens",
      tagline: "Общее пространство для продукта, инженеров и ИИ-агентов.",
      taglineAccent: "Диалоги, пайплайны и мультихост в одном месте.",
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
      },
      platform: {
        title: "Платформа",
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
