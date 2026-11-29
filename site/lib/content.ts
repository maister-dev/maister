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

export type TourShotId =
  | "portfolio"
  | "board"
  | "run"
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
      hitl: string;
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
      title: "MAIster: shared workspace for engineering teams and AI agents",
      description:
        "Run coding agents across private repositories on your own servers. Track tasks, answer agent questions, and review code together in one web workspace.",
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
      title: "A shared workspace for",
      accent: "teams and AI agents.",
      body: "Connect your private repositories and run coding agents on your own servers through repeatable step-by-step processes. Start a task from the board, reply when an agent asks a question, or take over a colleague's task with its full step history and diff right in front of you.",
      primary: "Get started",
      secondary: "Read the docs",
      install: {
        label: "Install on your server",
        command: "curl -fsSL https://imaister.dev/quickstart.sh | bash",
        copy: "Copy",
        copied: "Copied",
        hint: "Postgres in Docker, two local services, and your first working task in about ten minutes.",
        hintLink: "Read the quickstart",
        scriptLink: "Inspect the script",
      },
      rail: [
        {
          label: "coding agents",
          value: "Claude · Codex · Gemini · OpenCode · MiMo",
        },
        {
          label: "model providers",
          value: "Anthropic · OpenAI · OpenRouter · compatible APIs",
        },
        { label: "interfaces", value: "Web · REST · MCP · ACP" },
        { label: "where it runs", value: "your own servers" },
        { label: "on the roadmap", value: "cloud execution nodes" },
      ],
    },
    problem: {
      eyebrow: "Teamwork",
      title: "When an agent needs a decision,",
      accent: "your team can step in.",
      body: "A developer reviews a coding agent's changes. An operational agent handling an incoming request pauses to ask a question. In both cases, the teammate who answers sees the full trail of steps and checks that led there.",
      items: [
        {
          before: "Scattered terminals",
          after: "One shared workspace",
          body: "Track projects, active workspaces, and agent questions from one web screen. Stop switching across terminal tabs.",
        },
        {
          before: "Ad-hoc prompts",
          after: "Repeatable processes",
          body: "Store your team's steps, checks, and agent instructions in versioned Git packages. Each run records the exact package version and model it used.",
        },
        {
          before: "Looks finished",
          after: "Verified before review",
          body: "Required outputs and automated checks tell you what passed, what failed, and what still needs your sign-off before code reaches a branch.",
        },
        {
          before: "Unrestricted agents",
          after: "Scoped access",
          body: "Give each agent session only the skills, tools, MCP servers, and environment variables that its step declares.",
        },
      ],
    },
    tour: {
      eyebrow: "Product tour",
      title: "Projects, runs, and team decisions in one place.",
      body: "Launch a workflow on a server attached to your project, let a teammate answer an agent's question, and open the pull request from the task card. You can also assign non-code tasks to specialist agents or ask your personal librarian to locate past work.",
      shots: [
        {
          id: "portfolio",
          label: "Portfolio",
          title: "All projects and active workspaces at a glance.",
          body: "See your connected repositories, active branches, agent readiness, and pending decisions on one screen, without opening a terminal.",
          alt: "MAIster portfolio showing project cards with active workspaces, runner readiness, and the launch button",
        },
        {
          id: "board",
          label: "Board",
          title: "Pick a task and choose where it runs.",
          body: "Start a workflow from the project board on any server configured for that repository. Follow progress from the task card, then open the pull request and check its status.",
          alt: "MAIster project board with Backlog, Prepare, In production, and On review columns",
        },
        {
          id: "run",
          label: "Run",
          title: "Watch a workflow while it runs.",
          body: "Open the active step to read the agent transcript and check context usage. Pause an agent mid-step to give a correction. When a step fails, retry from the current files or restore its saved checkpoint.",
          alt: "MAIster Run page showing the outcome, verification checks, and the workflow graph",
        },
        {
          id: "inbox",
          label: "Inbox",
          title: "One queue for everything waiting on you.",
          body: "Reply to an agent's question and watch the paused step resume. Review proposed updates to agent memory and shared knowledge in the same queue. Private questions from your personal librarian stay in your own chat.",
          alt: "MAIster inbox showing a paused task and two items waiting for a decision",
        },
        {
          id: "review",
          label: "Review & deliver",
          title: "Inspect changes and ship on your terms.",
          body: "Review code diffs, test reports, and plans side by side. Approve the result, return it to the agent with specific comments, or ship it as a pull request, a local merge, or a published branch.",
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
      eyebrow: "How a task moves",
      title: "Follow a task from intent to merged code.",
      body: "MAIster wraps the coding agents your team already uses in a repeatable delivery process. Define your steps, checks, and review gates once, then reuse them across repositories.",
      nodes: [
        { label: "Project", detail: "private repository" },
        { label: "Flow package", detail: "versioned workflow" },
        { label: "Task / Scratch", detail: "planned or ad-hoc work" },
        { label: "Run", detail: "recorded attempt" },
        { label: "Workspace", detail: "isolated Git branch" },
        { label: "Agents", detail: "scoped ACP sessions" },
        { label: "Human input", detail: "approvals and answers" },
        { label: "Checks", detail: "tests and required files" },
        { label: "Review", detail: "human inspection" },
        { label: "Delivery", detail: "PR, merge, or branch" },
      ],
      note: "MAIster logs each handoff and checks all required evidence before any code merges.",
    },
    controlsSection: {
      eyebrow: "Built for daily operations",
      title: "Keep the whole system around your agents visible.",
      body: "The core stays simple: clear ownership, step state, check results, budgets, and delivery rules. Around it, MAIster adds source-linked knowledge, private agent memory, a visual workflow editor, and side-by-side run comparison.",
      features: [
        {
          number: "01",
          title: "Versioned workflow packages",
          body: "Pin each project to exact package versions. Track each installation on its own, fix a broken dependency, and retry. Runs already in progress finish on the versions they started with.",
          meta: "versions · compatibility · trust",
        },
        {
          number: "02",
          title: "Checks and CI waits before delivery",
          body: "Run integration and end-to-end checks inside the workflow, then push a branch and wait for CI on that commit without tying up an execution slot. When your project policy allows it, MAIster finishes delivery once required checks and review pass.",
          meta: "in-run checks · CI waits · safe delivery",
        },
        {
          number: "03",
          title: "Human decisions built into the workflow",
          body: "Permission prompts, input forms, plan reviews, local takeover, rework loops, and conflict resolution appear at the exact points your process defines.",
          meta: "approvals · assignments · inbox",
        },
        {
          number: "04",
          title: "Coordinated multi-agent work",
          body: "Nested runs, packaged agents, specialist assignments, event triggers, and multi-agent consensus share budgets and one audit trail.",
          meta: "orchestration · budgets · audit trail",
        },
        {
          number: "05",
          title: "Controlled skills and tools",
          body: "Inspect skills from skills.sh and MCP server entries from the official registry inside Flow Studio. Pin them to a package version and choose which agents or project sessions can use them.",
          meta: "skills · MCP · access policy",
        },
        {
          number: "06",
          title: "Compare workflows, agents, and models",
          body: "Run the same task across different workflow versions, coding agents, and models. Compare check results and AI-judge scores alongside elapsed time, token usage, and estimated cost.",
          meta: "workflows · agents · models · quality · cost",
        },
        {
          number: "07",
          title: "Knowledge backed by sources",
          body: "Project Brain indexes repository docs and keeps lessons from past tasks. Company Brain stores shared company and project records linked to their evidence: people and agents propose edits, a reviewer publishes them, and fact confirmation stays a separate decision.",
          meta: "knowledge · sources · review",
        },
      ],
    },
    autonomy: {
      eyebrow: "Path to autonomy",
      title: "Move from pairing with an agent to autonomous background agents.",
      body: "Adopt agents in four stages, each with a clear control boundary and audit trail. Advance to the next stage once the current one repeats with dependable evidence.",
      levels: [
        { mode: "Pair work", artifact: "Scratch Run" },
        { mode: "Human in the loop", artifact: "Flow" },
        { mode: "Checks + oversight", artifact: "Policy" },
        { mode: "Autonomous", artifact: "Platform Agent" },
      ],
      link: "Read about the four stages",
    },
    packages: {
      eyebrow: "Workflow packages",
      title: "Ship your engineering method as a versioned package.",
      body: "Workflows, skills, agents, and MCP templates live together in Git repositories pinned by tag. The public catalog includes methods teams use with coding agents today, so a process written for one project moves to another unchanged.",
      items: [
        {
          id: "aif",
          name: "AI Factory",
          body: "Plan, implement, review, and evolve: five structured workflows with bundled skills and agents.",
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
      title: "Can a teammate pick up where an agent left off?",
      body: "Open a task a colleague started. The run history shows what the agent changed, which checks passed, and where a decision is still pending.",
      columns: {
        criterion: "",
        kanban: "Agent boards",
        runners: "Autonomous runners",
        maister: "MAIster",
      },
      rows: [
        {
          criterion: "Process",
          kanban: "A board and a worktree per agent",
          runners: "An issue tracker used as a queue",
          maister: "A versioned workflow package pinned to each run",
        },
        {
          criterion: "Proof before merge",
          kanban: "Read the diff",
          runners: "Check the pull request",
          maister: "Automated checks, required files, and human review",
        },
        {
          criterion: "Human checkpoints",
          kanban: "Approve when the CLI asks",
          runners: "Watch the pull request",
          maister:
            "Defined in the workflow: permissions, forms, reviews, escalations, one inbox",
        },
        {
          criterion: "Budgets",
          kanban: "None",
          runners: "Per agent",
          maister: "Per run, step, and run tree: warn → escalate → stop",
        },
        {
          criterion: "Access scope",
          kanban: "Everything available to the CLI",
          runners: "Everything available to the CLI",
          maister:
            "Only the skills, MCP servers, tools, and env vars declared for the session",
        },
        {
          criterion: "Agents",
          kanban: "Several CLIs side by side",
          runners: "Often tied to one vendor",
          maister:
            "Claude, Codex, Gemini, OpenCode, and MiMo via ACP, including subscriptions",
        },
        {
          criterion: "Compare variants",
          kanban: "By hand",
          runners: "By hand",
          maister:
            "Evaluation Lab: one task across several workflows, agents, and models",
        },
        {
          criterion: "Where it runs",
          kanban: "Your laptop",
          runners: "Their cloud or yours",
          maister: "Your own servers assigned to each project",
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
          body: "MAIster running on your server, connected to your Git host and CI. Includes workflows for bugfixes, features, reviews, docs, and dependencies, plus checks, budgets, roles, team training, and 30 days of support.",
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
          question: "Does my code leave our infrastructure?",
          answer:
            "No. Repositories, prompts, diffs, secrets, and artifacts stay on your own servers. MAIster ships no analytics and no telemetry. Outbound traffic goes only to the model providers, Git remotes, and MCP servers you configure.",
        },
        {
          question: "Which coding agents work?",
          answer:
            "Claude Code, Codex, Gemini CLI, OpenCode, and MiMo connect through the Agent Client Protocol (ACP). MAIster runs each CLI with the authentication configured on your server, including supported subscription sessions. API providers such as Anthropic, OpenAI, and OpenRouter live in the same runner catalog.",
        },
        {
          question: "Can we keep the workflow our team already uses?",
          answer:
            "Yes. Spec Kit, OpenSpec, BMAD, Superpowers, and AI Factory ship as ready-made packages, and any Git repository with a flow.yaml file works as a package. In Flow Studio, you can edit packaged workflows on a visual canvas and fork them into local copies.",
        },
        {
          question: "What happens during a first run?",
          answer:
            "Connect a repository, create a task, pick a workflow, and launch it. MAIster creates an isolated Git branch, pins the workflow version, and records each step and check. Merging or opening a pull request stays a separate action you trigger yourself.",
        },
        {
          question: "How does it run under the hood?",
          answer:
            "The web app stores task and run history in Postgres. By default, the background execution service (the supervisor) runs on the same machine. When you connect extra servers to a project, you choose which server runs a task from the board; that server holds the Git working copy and resumes the run after any pause.",
        },
        {
          question: "What does it cost?",
          answer:
            "MAIster uses the MIT license, so you pay only your model providers. The Run screen shows input, output, cache-read, and cache-creation tokens beside execution time and total duration. Budgets warn your team, pause for approval, or stop a run before spend gets out of hand. Built-in currency pricing is on the roadmap.",
        },
      ],
    },
    final: {
      eyebrow: "Start with one real process",
      title: "Run your team's first workflow.",
      body: "Connect a private repository, pick a task from the board, and review the agent's work together.",
      primary: "Read the quickstart",
      secondary: "Browse the repository",
    },
    footer: {
      motto: "Ship happens",
      tagline: "Shared software delivery for teams and AI agents.",
      taglineAccent: "Work, checks, and decisions in one place.",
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
        hitl: "Human in the loop",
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
      status: "self-hosted · API-first · private",
    },
  },
  ru: {
    meta: {
      title: "MAIster: общее рабочее пространство для команд разработки и ИИ-агентов",
      description:
        "Запускайте агентов-разработчиков в приватных репозиториях на своих серверах. Ведите задачи, отвечайте на вопросы агентов и проверяйте изменения вместе в одном веб-интерфейсе.",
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
      title: "Общее рабочее пространство",
      accent: "для команд и ИИ-агентов.",
      body: "Подключите свои репозитории и запускайте агентов-разработчиков на собственных серверах по понятным пошаговым сценариям. Берите задачи с доски, отвечайте на вопросы агентов в общей очереди или подхватывайте работу коллеги: история шагов и изменений уже собрана в карточке.",
      primary: "Начать",
      secondary: "Документация",
      install: {
        label: "Установите на свой сервер",
        command: "curl -fsSL https://imaister.dev/quickstart.sh | bash",
        copy: "Копировать",
        copied: "Скопировано",
        hint: "Postgres в Docker, две фоновые службы на сервере и первая выполненная задача примерно за десять минут.",
        hintLink: "Открыть быстрый старт",
        scriptLink: "Посмотреть скрипт",
      },
      rail: [
        {
          label: "агенты-разработчики",
          value: "Claude · Codex · Gemini · OpenCode · MiMo",
        },
        {
          label: "сервисы моделей",
          value: "Anthropic · OpenAI · OpenRouter · совместимые API",
        },
        { label: "интерфейсы", value: "Веб · REST · MCP · ACP" },
        { label: "где работает", value: "на ваших серверах" },
        { label: "в планах", value: "облачные серверы исполнения" },
      ],
    },
    problem: {
      eyebrow: "Командная работа",
      title: "Когда агенту нужно решение,",
      accent: "подключается команда.",
      body: "Разработчик проверяет изменения в коде, которые подготовил агент. Агент эксплуатации или поддержки разбирает входящее обращение и просит уточнить детали. В обоих случаях человек сразу видит пройденные шаги и собранные проверки.",
      items: [
        {
          before: "Десятки терминалов",
          after: "Общее рабочее пространство",
          body: "Следите за проектами, активными ветками и вопросами агентов в одном веб-интерфейсе. Вам больше не придётся переключаться между вкладками терминала.",
        },
        {
          before: "Разрозненные запросы",
          after: "Воспроизводимые сценарии",
          body: "Храните шаги работы, проверки и инструкции агента в версионированных пакетах в Git. Каждый запуск фиксирует точную версию пакета и модели.",
        },
        {
          before: "Вроде готово",
          after: "Проверено до приёмки",
          body: "Обязательные файлы и автоматические проверки сразу показывают, что прошло успешно, что сломалось и где нужно ваше подтверждение, ещё до попадания кода в ветку.",
        },
        {
          before: "У агента доступ ко всему",
          after: "Ограниченные права",
          body: "Выдавайте каждой сессии агента только те навыки, инструменты, серверы MCP и переменные окружения, которые заданы для этого шага.",
        },
      ],
    },
    tour: {
      eyebrow: "Обзор продукта",
      title: "Проекты, запуски и решения команды в одном месте.",
      body: "Запустите сценарий на сервере проекта, дайте коллеге ответить на вопрос агента и откройте запрос на слияние прямо из карточки задачи. Здесь же можно поручить работу агенту-специалисту без привязки к коду или попросить личного библиотекаря найти прошлую задачу.",
      shots: [
        {
          id: "portfolio",
          label: "Портфель",
          title: "Все проекты и активные рабочие копии на одном экране.",
          body: "Подключённые репозитории, активные ветки, готовность агентов и счётчик задач, ждущих вашего ответа, видны сразу, без открытого терминала.",
          alt: "Портфель MAIster: карточки проектов с активными рабочими копиями, готовностью агентов и кнопкой запуска",
        },
        {
          id: "board",
          label: "Доска",
          title: "Выберите задачу и сервер для её запуска.",
          body: "Запускайте сценарий с доски проекта на нужном сервере. Следите за ходом работы из карточки задачи, а после публикации откройте запрос на слияние и проверьте его статус.",
          alt: "Доска проекта MAIster с колонками очереди, подготовки, разработки и проверки",
        },
        {
          id: "run",
          label: "Запуск",
          title: "Наблюдайте за сценарием прямо во время работы.",
          body: "Откройте текущий шаг, чтобы прочитать переписку с агентом и увидеть расход контекста. Работу агента можно поставить на паузу и уточнить задание. После сбоя повторите шаг на текущих файлах или восстановите сохранённую контрольную точку.",
          alt: "Экран запуска MAIster с итогом работы, проверками и схемой сценария",
        },
        {
          id: "inbox",
          label: "Входящие",
          title: "Единая очередь для всех вопросов к вам.",
          body: "Ответьте на вопрос агента во «Входящих», и приостановленный шаг продолжится. В той же очереди вы рассматриваете правки к памяти агентов и общим знаниям. Личные вопросы библиотекаря остаются в вашем приватном диалоге.",
          alt: "Раздел «Входящие» MAIster с приостановленной задачей и двумя запросами на решение",
        },
        {
          id: "review",
          label: "Проверка и выпуск",
          title: "Проверяйте результат и выпускайте код осознанно.",
          body: "Просматривайте изменения кода, отчёты проверок и планы на одном экране. Результат можно принять, вернуть агенту на доработку с конкретными замечаниями или выпустить через запрос на слияние, локальное слияние или публикацию ветки.",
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
      eyebrow: "Как проходит задача",
      title: "Весь путь виден целиком: от постановки задачи до готового кода.",
      body: "MAIster оборачивает агентов-разработчиков, которыми уже пользуется ваша команда, в воспроизводимый процесс. Задайте шаги, проверки и точки контроля один раз, а затем применяйте их в своих репозиториях.",
      nodes: [
        { label: "Проект", detail: "приватный репозиторий" },
        { label: "Пакет процессов", detail: "версионированный сценарий" },
        { label: "Задача / проба", detail: "с доски или в свободном чате" },
        { label: "Запуск", detail: "зафиксированная попытка" },
        { label: "Рабочая копия", detail: "изолированная ветка Git" },
        { label: "Агенты", detail: "ограниченные сессии ACP" },
        { label: "Решения команды", detail: "ответы и подтверждения" },
        { label: "Проверки", detail: "тесты и обязательные файлы" },
        { label: "Приёмка", detail: "проверка человеком" },
        { label: "Выпуск", detail: "слияние или публикация ветки" },
      ],
      note: "MAIster записывает каждый переход между шагами и проверяет обязательные условия перед выпуском кода.",
    },
    controlsSection: {
      eyebrow: "Для повседневной работы",
      title: "Вся система вокруг агентов остаётся на виду.",
      body: "Основа проста: понятные ответственные, состояние каждого шага, результаты проверок, бюджеты и правила выпуска. Вокруг неё MAIster добавляет базу знаний с источниками, память агентов, визуальный редактор сценариев и сравнение запусков.",
      features: [
        {
          number: "01",
          title: "Версионированные пакеты процессов",
          body: "Закрепляйте в проекте точные версии пакетов. Следите за каждой установкой по отдельности, исправляйте сломанную зависимость и повторяйте попытку. Уже идущие запуски завершаются на тех версиях, с которых начались.",
          meta: "версии · совместимость · доверие",
        },
        {
          number: "02",
          title: "Проверки и ожидание CI перед выпуском",
          body: "Запускайте интеграционные и сквозные тесты внутри сценария, затем публикуйте ветку и ждите ответа CI по этому коммиту, не занимая слот агента. Если правила проекта это разрешают, MAIster сам завершит выпуск после всех проверок и одобрения.",
          meta: "проверки в запуске · ожидание CI · безопасный выпуск",
        },
        {
          number: "03",
          title: "Участие человека в нужных точках",
          body: "Запросы разрешений, формы ввода, проверка плана, перехват работы на свою машину, возврат на доработку и разбор конфликтов появляются ровно там, где вы задали их в сценарии.",
          meta: "подтверждения · ответственные · входящие",
        },
        {
          number: "04",
          title: "Согласованная работа нескольких агентов",
          body: "Вложенные запуски, агенты из пакетов, поручения специалистам, запуск по событиям и совместные решения работают в общих бюджетах и с единым журналом действий.",
          meta: "координация · бюджеты · журнал действий",
        },
        {
          number: "05",
          title: "Контроль навыков и инструментов",
          body: "Проверяйте навыки из skills.sh и описания серверов MCP из официального реестра в Студии процессов. Закрепляйте их в версии пакета и решайте, каким агентам и сессиям проекта они доступны.",
          meta: "навыки · MCP · правила доступа",
        },
        {
          number: "06",
          title: "Сравнение сценариев, агентов и моделей",
          body: "Запускайте одну задачу на разных версиях сценария, агентах-разработчиках и моделях. Сравнивайте результаты проверок и оценки ИИ-судей вместе со временем работы, расходом токенов и расчётной стоимостью.",
          meta: "сценарии · агенты · модели · качество · стоимость",
        },
        {
          number: "07",
          title: "Знания с привязкой к источникам",
          body: "База знаний проекта индексирует документы репозитория и сохраняет уроки из выполненных задач. База знаний компании хранит общие записи со ссылками на источники: люди и агенты предлагают правки, проверяющий публикует их, а подтверждение фактов остаётся отдельным решением.",
          meta: "знания · источники · проверка",
        },
      ],
    },
    autonomy: {
      eyebrow: "Путь к автономности",
      title: "От совместной сессии с агентом до самостоятельных фоновых агентов.",
      body: "Внедряйте агентов в четыре этапа: у каждого своя граница контроля и понятный результат. Переходите к следующему шагу, когда предыдущий стал предсказуемым и подтверждён проверками.",
      levels: [
        { mode: "Совместная работа", artifact: "Свободный запуск" },
        { mode: "Человек в процессе", artifact: "Сценарий (Flow)" },
        { mode: "Проверки и надзор", artifact: "Правила" },
        { mode: "Полная автономность", artifact: "Агент платформы" },
      ],
      link: "Подробнее о четырёх этапах",
    },
    packages: {
      eyebrow: "Пакеты процессов",
      title: "Переносите методику работы команды как версионированный пакет.",
      body: "Сценарии, навыки, агенты и шаблоны MCP хранятся в Git-репозиториях с закреплением по тегу. В открытом каталоге уже собраны готовые методики для агентов-разработчиков, так что процесс из одного проекта без переделок переносится в другой.",
      items: [
        {
          id: "aif",
          name: "AI Factory",
          body: "Планирование, реализация, проверка и развитие: пять готовых сценариев со своими навыками и агентами.",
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
          body: "Первичный разбор задач, улучшение базы знаний, агент-оценщик и наборы навыков для Java, React и Postgres.",
        },
      ],
      link: {
        label: "Открыть каталог",
        ariaLabel: "Открыть каталог maister-plugins на GitHub",
      },
    },
    compare: {
      eyebrow: "Сравнение",
      title: "Сможет ли коллега продолжить работу с того же места?",
      body: "Откройте задачу, которую начал коллега. В истории запуска сразу видно, что изменил агент, какие проверки прошли и где ещё ждёт решение команды.",
      columns: {
        criterion: "",
        kanban: "Доски для агентов",
        runners: "Автономные исполнители",
        maister: "MAIster",
      },
      rows: [
        {
          criterion: "Процесс",
          kanban: "Доска и рабочая копия на агента",
          runners: "Трекер задач как очередь",
          maister:
            "Версионированный пакет процессов, закреплённый за каждым запуском",
        },
        {
          criterion: "Проверки до слияния",
          kanban: "Читать изменения вручную",
          runners: "Проверять запрос на слияние",
          maister: "Автоматические проверки, обязательные файлы и приёмка человеком",
        },
        {
          criterion: "Точки участия человека",
          kanban: "Отвечать, когда спросит терминал",
          runners: "Следить за запросами на слияние",
          maister:
            "Заданы в сценарии: разрешения, формы, приёмка, эскалация и общая очередь «Входящие»",
        },
        {
          criterion: "Бюджеты",
          kanban: "Нет",
          runners: "На одного агента",
          maister:
            "На запуск, шаг и дерево запусков: предупредить → позвать человека → остановить",
        },
        {
          criterion: "Границы доступа",
          kanban: "Всё, что доступно в терминале",
          runners: "Всё, что доступно в терминале",
          maister:
            "Только навыки, серверы MCP, инструменты и переменные окружения, указанные для сессии",
        },
        {
          criterion: "Агенты",
          kanban: "Несколько терминальных утилит рядом",
          runners: "Часто привязка к одному поставщику",
          maister:
            "Claude, Codex, Gemini, OpenCode и MiMo через ACP, включая подписки",
        },
        {
          criterion: "Сравнение вариантов",
          kanban: "Вручную",
          runners: "Вручную",
          maister:
            "Лаборатория сравнений: одна задача на разных сценариях, агентах и моделях",
        },
        {
          criterion: "Где работает",
          kanban: "На ноутбуке",
          runners: "В чужом облаке или у вас",
          maister: "На ваших серверах, подключённых к проекту",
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
          body: "Развернём MAIster на вашем сервере и подключим к вашему Git и CI. Настроим сценарии для исправлений, новых функций, проверок, документации и зависимостей, зададим бюджеты и роли, обучим команду и обеспечим 30 дней поддержки.",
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
          question: "Код покидает нашу инфраструктуру?",
          answer:
            "Нет. Репозитории, запросы, изменения кода, секреты и отчёты остаются на ваших серверах. В MAIster нет аналитики и телеметрии: внешние запросы уходят только к тем сервисам моделей, Git-репозиториям и серверам MCP, которые вы настроили сами.",
        },
        {
          question: "Какие агенты-разработчики поддерживаются?",
          answer:
            "Claude Code, Codex, Gemini CLI, OpenCode и MiMo работают через протокол Agent Client Protocol (ACP). MAIster запускает консольных агентов с авторизацией на вашем сервере, включая поддерживаемые подписки. Сервисы с доступом по API (Anthropic, OpenAI, OpenRouter и совместимые) настраиваются в том же каталоге профилей.",
        },
        {
          question: "Можно сохранить методику, к которой привыкла команда?",
          answer:
            "Да. Spec Kit, OpenSpec, BMAD, Superpowers и AI Factory доступны в виде готовых пакетов, а собственный пакет легко собрать из любого Git-репозитория с файлом flow.yaml. В Студии процессов вы редактируете сценарии на визуальной схеме и создаёте локальные копии под свои задачи.",
        },
        {
          question: "Как проходит первый запуск?",
          answer:
            "Подключите репозиторий, создайте задачу, выберите сценарий и нажмите «Запустить». MAIster создаст изолированную ветку Git, зафиксирует версию сценария и запишет каждый шаг и проверку. Слияние кода или открытие запроса на слияние остаётся отдельным действием, которое подтверждаете вы.",
        },
        {
          question: "Как это устроено технически?",
          answer:
            "Веб-приложение хранит историю задач и запусков в Postgres. По умолчанию фоновая служба исполнения (супервизор) работает на том же сервере. Если к проекту подключено несколько серверов, вы выбираете нужный при запуске задачи с доски: на нём хранится рабочая копия Git и там же работа продолжается после паузы.",
        },
        {
          question: "Сколько это стоит?",
          answer:
            "MAIster открыт по лицензии MIT, поэтому вы платите только поставщикам моделей. На экране запуска видны входные, выходные и кешированные токены, время работы агента и общая длительность. Бюджеты предупреждают команду, запрашивают подтверждение или останавливают запуск при превышении лимита. Расчёт стоимости в деньгах запланирован.",
        },
      ],
    },
    final: {
      eyebrow: "Начните с одного реального процесса",
      title: "Запустите первый сценарий вместе с командой.",
      body: "Подключите приватный репозиторий, возьмите задачу с доски и проверьте работу агента вместе с коллегами.",
      primary: "Открыть быстрый старт",
      secondary: "Открыть репозиторий",
    },
    footer: {
      motto: "Ship happens",
      tagline: "Совместная разработка для команд и ИИ-агентов.",
      taglineAccent: "Работа, проверки и решения в одном месте.",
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
        hitl: "Участие человека",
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
      status: "на ваших серверах · открытый API · приватный код",
    },
  },
} satisfies Record<Locale, LandingContent>;

export function getContent(locale: Locale): LandingContent {
  return CONTENT[locale];
}
