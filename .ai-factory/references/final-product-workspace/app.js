"use strict";

/* ═══════════════════════════════════════════════════════════════
   MAIster Final Product Workspace — Application Engine
   Identity-safe conversations, drafts, initiatives, tasks & 2x2 checks
   ═══════════════════════════════════════════════════════════════ */

(function () {
  const STORAGE_KEY = "maister-final-product-workspace-v3";
  const MODEL = window.MAISTER_FINAL;
  const $ = (id) => document.getElementById(id);
  let idSeq = 0;
  const nextId = (prefix) => `${prefix}-${Date.now()}-${++idSeq}`;
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);

  const ICON_PATHS = {
    rail: "M3 5h18v14H3z M9 5v14",
    theme: "M20 15A8 8 0 0 1 9 4a8 8 0 1 0 11 11z",
    book: "M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5z M4 5.5v16 M8 7h8 M8 11h6",
    space: "M12 3 3 7.5 12 12l9-4.5z M3 12l9 4.5 9-4.5 M3 16.5 12 21l9-4.5",
    folder: "M3 7V5h6l2 2h10v12H3z",
    chev: "m9 5 7 7-7 7",
    plus: "M12 5v14M5 12h14",
    edit: "M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z",
    chat: "M3 5h18v12H9l-6 4z",
    board: "M3 5h18v14H3z M9 5v14m6-14v14",
    inbox: "M3 14l3-8h12l3 8v5H3z M3 14h5l2 2h4l2-2h5",
    activity: "M2 12h5l3-7 4 14 3-7h5",
    archive: "M3 4h18v5H3z M5 9v11h14V9m-10 4h6",
    restore: "M4 10a8 8 0 1 1 1 8M4 4v6h6",
    spark: "m12 3 2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z",
    clock: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18z M12 7v5l3 2",
    tick: "m4 12 5 5L20 6",
    warn: "M12 3 2 20h20z M12 9v5 M12 17h.01",
    up: "M12 19V5m-6 6 6-6 6 6",
    back: "M20 12H4m6-6-6 6 6 6",
    link: "m8 14 7-7 M10 7l2-2a5 5 0 0 1 7 7l-3 3m-2 2-2 2a5 5 0 0 1-7-7l3-3",
    eye: "M2 12q10-14 20 0-10 14-20 0z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
    send: "M12 20V5m-6 6 6-6 6 6",
    close: "m6 6 12 12M6 18 18 6",
    expand: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
    collapse: "M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7",
    home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
    grid: "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z",
    table: "M3 5h18v14H3z M3 10h18 M9 5v14",
    wrench: "M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2-2z",
    chart: "M4 19h16 M7 16v-5 M12 16V8 M17 16v-8",
    memory: "M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z M4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7 M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5",
    shield: "M12 3 4 6v6c0 5 3.4 8.2 8 9 4.6-.8 8-4 8-9V6z",
    user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 20a8 8 0 0 1 16 0z",
  };

  function icon(name, cls = "i") {
    return `<svg class="${cls}" aria-hidden="true" viewBox="0 0 24 24"><path d="${ICON_PATHS[name] || ICON_PATHS.spark}"/></svg>`;
  }

  function nowTime() {
    return new Date().toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  // ── State Persistence ────────────────────────────────────────
  let state = loadState();
  let mobileNavOpen = false;
  let chatPreviewOpen = false;
  let toastTimer = 0;

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.version === 2) return parsed;
      }
    } catch {
      // Fall back to fresh initial state
    }
    return MODEL.createInitialState();
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage unavailable
    }
  }

  function notify(text, actionLabel, actionAttr) {
    clearTimeout(toastTimer);
    const el = $("toast");
    el.innerHTML =
      `<span>${esc(text)}</span>` +
      (actionLabel
        ? `<button type="button" ${actionAttr}>${esc(actionLabel)}</button>`
        : "");
    toastTimer = setTimeout(() => {
      el.innerHTML = "";
    }, 4800);
  }

  // ── Entity Lookups ───────────────────────────────────────────
  const getSpace = (id) => state.spaces[id] || null;
  const getProject = (id) => state.projects[id] || null;
  const getTask = (id) => state.tasks.find((t) => t.id === id) || null;
  const getInitiative = (id) => state.initiatives.find((i) => i.id === id) || null;
  const getChat = (id) => state.chats.find((c) => c.id === id) || null;
  const projectTasks = (pid) => state.tasks.filter((t) => t.projectId === pid);

  function spaceInitiatives(spaceId) {
    return state.initiatives.filter((i) => i.spaceId === spaceId);
  }

  function activeSpaceInitiatives(spaceId) {
    return spaceInitiatives(spaceId).filter((i) => i.acceptance.status !== "accepted");
  }

  function pendingDraftChats(spaceId) {
    const archived = new Set(state.archivedChats);
    return state.chats.filter(
      (c) =>
        c.scopeKind === "space" &&
        c.scopeId === spaceId &&
        !archived.has(c.id) &&
        c.draftProposal &&
        !c.linkedInitiativeId,
    );
  }

  function activeBlockerIds(task) {
    if (!task.dependsOn?.length) return [];
    return task.dependsOn.filter((depId) => {
      const dep = getTask(depId);
      return dep && dep.stage !== "Promoted" && dep.stage !== "Review";
    });
  }

  function initiativeStatusMeta(init) {
    const acc = init.acceptance.status;
    const ph = init.engineering.phase;
    if (acc === "accepted") return { label: "Принято ✓", cls: "good", dot: "good" };
    if (acc === "rework") return { label: "На доработке", cls: "warn", dot: "warn" };
    if (acc === "ready" && init.engineering.verifiedAtRev === init.revision) {
      return { label: "Готова к приёмке", cls: "accent", dot: "good" };
    }
    if (ph === "no_safe_order") {
      return { label: "Выпуск удержан", cls: "danger", dot: "danger" };
    }
    if (ph === "target_error") {
      return { label: "Частичная готовность", cls: "warn", dot: "warn" };
    }
    if (ph === "compatible") {
      return { label: "Идёт выкладка", cls: "blue", dot: "good" };
    }
    return { label: "В работе", cls: "accent", dot: "" };
  }

  function pendingSpaceDecisions(spaceId) {
    const items = [];
    for (const ch of pendingDraftChats(spaceId)) {
      items.push({
        id: "draft-" + ch.id,
        kind: "draft",
        title: ch.draftProposal.title,
        detail: `Черновик v${ch.draftProposal.revision} · беседа «${ch.title}»`,
        actionLabel: "Открыть беседу",
        nav: `product/chat/${ch.id}`,
      });
    }
    for (const init of activeSpaceInitiatives(spaceId)) {
      if (
        init.acceptance.status === "ready" &&
        init.engineering.verifiedAtRev === init.revision
      ) {
        items.push({
          id: "acc-" + init.id,
          kind: "acceptance",
          title: `${init.id} · ${init.title}`,
          detail: `Редакция v${init.revision} проверена по обоим репозиториям и ждёт вашей приёмки.`,
          actionLabel: "Проверить и принять",
          nav: `product/initiative/${init.id}`,
        });
      }
    }
    return items;
  }

  function allPendingDecisions() {
    const list = [...pendingSpaceDecisions("maister-platform")];
    for (const t of state.tasks) {
      if (t.hitlQuestion && !t.hitlQuestion.answered && t.stage === "WaitingOnHuman") {
        list.push({
          id: "hitl-" + t.id,
          kind: "hitl",
          scope: getProject(t.projectId)?.name || t.projectId,
          title: `${t.id} · ${t.title}`,
          detail: t.hitlQuestion.prompt,
          actionLabel: "Ответить",
          taskId: t.id,
        });
      }
    }
    return list;
  }

  function engineeringFocusInitiative() {
    const list = spaceInitiatives("maister-platform");
    if (state.engSelectedInitiativeId) {
      const found = list.find((i) => i.id === state.engSelectedInitiativeId);
      if (found) return found;
    }
    const active = list.find((i) => i.acceptance.status !== "accepted");
    return active || list[0] || null;
  }

  function librarianIndicatorState() {
    const hasDraft = pendingDraftChats("maister-platform").length > 0;
    const hasReadyInit = activeSpaceInitiatives("maister-platform").some(
      (i) => i.acceptance.status === "ready" && i.engineering.verifiedAtRev === i.revision,
    );
    return hasDraft || hasReadyInit ? "action" : "ready";
  }

  // ── Navigation & Reload-Safe Hash Routing ────────────────────
  function syncLibrarianContextFromRoute() {
    const r = state.route;
    if (r.view === "chat" && r.id) {
      state.librarianContext = { kind: "chat", id: r.id };
    } else if (r.view === "initiative" && r.id) {
      state.librarianContext = { kind: "initiative", id: r.id };
    } else if (r.view === "space" && r.id) {
      state.librarianContext = { kind: "space", id: r.id };
    } else if (r.view === "project" && r.id) {
      state.librarianContext = { kind: "project", id: r.id };
    }
  }

  function navigate(mode, view, id = null, opts = {}, pushHash = true) {
    const prev = state.route;
    if (
      mode === "product" &&
      view === "space" &&
      prev.mode === "product" &&
      prev.view === "project" &&
      getProject(prev.id)?.spaceId === id
    ) {
      state.lastProductProject = prev.id;
    } else if (mode === "product" && view === "project" && id) {
      state.lastProductProject = id;
    }

    if (opts.initId) {
      state.engSelectedInitiativeId = opts.initId;
    }

    state.mode = mode;
    state.route = {
      mode,
      view,
      id,
      tab: opts.tab || (mode === "engineering" && view === "project" ? "board" : null),
      highlightMsg: opts.highlightMsg || null,
    };
    syncLibrarianContextFromRoute();
    mobileNavOpen = false;
    chatPreviewOpen = false;

    if (pushHash) {
      const parts = [mode, view];
      if (id) parts.push(encodeURIComponent(id));
      if (state.route.tab) parts.push(encodeURIComponent(state.route.tab));
      const qs = new URLSearchParams();
      if (state.route.highlightMsg) qs.set("msg", state.route.highlightMsg);
      if (opts.initId && mode === "engineering" && view === "space") {
        qs.set("init", opts.initId);
      }
      const nextHash = "#" + parts.join("/") + (qs.toString() ? "?" + qs.toString() : "");
      if (location.hash !== nextHash) {
        history.pushState(null, "", nextHash);
      }
    }

    save();
    render();
    const sv = document.querySelector(".scroll-view");
    if (sv) sv.scrollTop = 0;

    if (state.route.highlightMsg) {
      setTimeout(() => {
        const el = document.querySelector(`[data-msg-id="${CSS.escape(state.route.highlightMsg)}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 30);
    }
    $("main-content")?.focus({ preventScroll: true });
  }

  function parseHash() {
    const raw = location.hash.replace(/^#/, "");
    if (!raw) return false;
    const [pathPart, queryPart] = raw.split("?");
    const parts = pathPart.split("/").map((p) => decodeURIComponent(p));
    const [mode, view, id, tab] = parts;
    if ((mode !== "product" && mode !== "engineering") || !view) return false;
    const qs = new URLSearchParams(queryPart || "");
    state.mode = mode;
    state.route = {
      mode,
      view,
      id: id || null,
      tab: tab || null,
      highlightMsg: qs.get("msg") || null,
    };
    if (qs.get("init")) state.engSelectedInitiativeId = qs.get("init");
    syncLibrarianContextFromRoute();
    return true;
  }

  function switchMode(nextMode) {
    if (nextMode === state.mode) return;
    const r = state.route;
    if (nextMode === "engineering") {
      if (r.view === "space") navigate("engineering", "space", r.id);
      else if (r.view === "project") navigate("engineering", "project", r.id, { tab: "board" });
      else if (r.view === "initiative") {
        navigate("engineering", "space", "maister-platform", { initId: r.id });
      } else {
        navigate("engineering", "desk");
      }
    } else {
      if (r.view === "space") navigate("product", "space", r.id);
      else if (r.view === "project") navigate("product", "project", r.id);
      else navigate("product", "project", state.lastProductProject || "maister");
    }
  }

  // ── Core Domain Mutations (Strict Identity Preservation!) ────
  function createChatInContext(scopeKind, scopeId) {
    const id = nextId("chat");
    const runner =
      scopeId === "maister-plugins" || scopeId === "pay"
        ? "Codex · codex-sol"
        : "Claude Code · claude-team";
    const newChat = {
      id,
      scopeKind,
      scopeId: scopeKind === "unbound" ? null : scopeId,
      title: "Новая беседа",
      linkedInitiativeId: null,
      draftProposal: null,
      taskId: null,
      runner,
      messages: [],
      draft: "",
    };
    state.chats.unshift(newChat);
    if (scopeKind === "space") state.folded["space:" + scopeId] = false;
    if (scopeKind === "project") {
      state.folded["proj:" + scopeId] = false;
      const p = getProject(scopeId);
      if (p?.spaceId) state.folded["space:" + p.spaceId] = false;
    }
    navigate("product", "chat", id);
    setTimeout(() => $("chat-draft")?.focus(), 20);
  }

  function sendChatMessage(chatId, rawText) {
    const chat = getChat(chatId);
    const text = String(rawText || "").trim();
    if (!chat || !text) return;

    const msgId = nextId("msg");
    chat.messages.push({ id: msgId, role: "human", time: nowTime(), text });
    if (chat.title === "Новая беседа") {
      chat.title = text.length > 52 ? text.slice(0, 52).replace(/\s+\S*$/, "") + "…" : text;
    }
    chat.draft = "";

    // Space conversation: unified Librarian dialogue + inline draft proposal!
    if (chat.scopeKind === "space") {
      if (!chat.linkedInitiativeId && !chat.draftProposal) {
        const proposal = MODEL.buildProposalFromQuestion(chat.id, msgId, text);
        chat.draftProposal = proposal;
        const replyText =
          proposal.subjectKind === "min_version"
            ? "Подготовил черновик для maister и maister-plugins. Если нужно уточнить пакет, версию или условия — просто напишите ниже, черновик обновится."
            : "Собрал черновик по вашему вопросу. Опишите ниже ожидаемое поведение или критерий приёмки — я добавлю ваши слова в черновик до подтверждения.";
        chat.messages.push({
          id: nextId("msg-lib"),
          role: "librarian",
          time: nowTime(),
          text: replyText,
          attachesProposal: true,
        });
      } else if (!chat.linkedInitiativeId && chat.draftProposal) {
        const refined = MODEL.refineProposalWithMessage(chat.draftProposal, text, msgId);
        chat.draftProposal = refined.proposal;
        chat.messages.push({
          id: nextId("msg-lib"),
          role: "librarian",
          time: nowTime(),
          text: refined.reply,
        });
      } else {
        // Already confirmed: ordinary message NEVER duplicates tasks and NEVER touches other initiatives!
        const init = getInitiative(chat.linkedInitiativeId);
        const st = init ? initiativeStatusMeta(init).label : "в работе";
        chat.messages.push({
          id: nextId("msg-lib"),
          role: "librarian",
          time: nowTime(),
          text: init
            ? `Записал комментарий в историю беседы. Инициатива ${init.id} («${init.title}», v${init.revision}) сейчас в статусе «${st}». Чтобы пересмотреть условия, верните её на доработку в карточке инициативы.`
            : "Сообщение сохранено в истории беседы.",
        });
      }
    } else if (chat.scopeKind === "project") {
      const p = getProject(chat.scopeId);
      if (chat.previewKind === "pay" && /тысяч/iu.test(text)) {
        chat.payView = { ...(chat.payView || {}), compact: true };
        chat.messages.push({
          id: nextId("msg-lib"),
          role: "librarian",
          time: nowTime(),
          text: "Перевёл суммы в тысячи рублей. Изменение доступно в превью.",
          hasArtifact: true,
        });
      } else {
        chat.messages.push({
          id: nextId("msg-lib"),
          role: "librarian",
          time: nowTime(),
          text: `Учёл сообщение в контексте проекта «${p?.name || chat.scopeId}». Если вопрос затрагивает оба репозитория, его можно обсудить на уровне пространства.`,
        });
      }
    } else {
      chat.messages.push({
        id: nextId("msg-lib"),
        role: "librarian",
        time: nowTime(),
        text: "Сохранил в беседе без привязки. При необходимости её можно привязать к пространству или проекту.",
      });
    }

    state.librarianContext = { kind: "chat", id: chat.id };
    save();
    render();
    const hist = $("chat-history");
    if (hist) hist.scrollTop = hist.scrollHeight;
  }

  // Strictly one-shot confirmation: creates initiative + tasks + dependencies ONCE!
  function confirmChatProposal(chatId) {
    const chat = getChat(chatId);
    if (!chat || !chat.draftProposal || chat.linkedInitiativeId) return;

    const p = chat.draftProposal;
    const initId = "И-" + state.counters.initiative++;
    const maiId = "MAI-" + (++state.counters.MAI);
    const plgId = "PLG-" + (++state.counters.PLG);
    const verId = "PLG-" + (++state.counters.PLG);

    const isMinVer = p.subjectKind === "min_version";
    const pkg = p.facts?.packageName || "пакет";
    const minVer = p.facts?.minVersion || "3.8";

    const initiative = {
      id: initId,
      spaceId: chat.scopeId || "maister-platform",
      subjectKind: p.subjectKind,
      revision: p.revision,
      originChatId: chat.id,
      originMessageId: p.originMessageId,
      title: p.title,
      goal: p.goal,
      facts: structuredClone(p.facts),
      criteria: structuredClone(p.criteria),
      taskIds: [maiId, plgId, verId],
      engineering: MODEL.createInitialEngineering(p),
      acceptance: {
        status: "not_ready",
        acceptedAt: null,
        acceptedRev: null,
        note: "",
        reworkComment: null,
        reworkHistory: [],
      },
    };

    const maiTask = {
      id: maiId,
      projectId: "maister",
      title: isMinVer
        ? `Проверка минимальной версии ${minVer} для «${pkg}» до запуска`
        : `Реализация в maister: ${p.title}`,
      stage: "Executing",
      productGroup: "working",
      agent: "Кодер ядра",
      runner: "Claude Code",
      flow: "feature-delivery",
      activity: p.repos.maister,
      since: nowTime(),
      spine: ["done", "active", "todo", "todo"],
      step: "Контракт проверки",
      host: "eu-build-02",
      prNumber: 420 + (state.counters.MAI % 40),
      prState: "open",
      initiativeId: initId,
      dependsOn: [],
      blocks: [plgId, verId],
    };

    const plgTask = {
      id: plgId,
      projectId: "maister-plugins",
      title: isMinVer
        ? `Объявить минимальную версию maister ${minVer} в пакете «${pkg}»`
        : `Обновление maister-plugins: ${p.title}`,
      stage: "Queued",
      productGroup: "queued",
      agent: "Редактор пакетов",
      runner: "Codex",
      flow: "package-release",
      activity: `Ждёт контракт из ${maiId}`,
      since: nowTime(),
      spine: ["todo", "todo", "todo"],
      step: `Ждёт ${maiId}`,
      kind: "request",
      initiativeId: initId,
      dependsOn: [maiId],
      blocks: [verId],
    };

    const verTask = {
      id: verId,
      projectId: "maister-plugins",
      title: isMinVer
        ? `Совместная проверка «${pkg}» × maister ${minVer}`
        : `Совместная проверка по инициативе ${initId}`,
      stage: "Ready",
      productGroup: "backlog",
      agent: "Валидатор",
      runner: "Codex",
      flow: "manifest-check",
      activity: `Ждёт готовности ${maiId} и ${plgId}`,
      since: nowTime(),
      spine: ["todo", "todo"],
      step: "Ожидает оба репозитория",
      initiativeId: initId,
      dependsOn: [maiId, plgId],
      blocks: [],
    };

    state.initiatives.unshift(initiative);
    state.tasks.unshift(verTask, plgTask, maiTask);
    chat.linkedInitiativeId = initId;
    state.engSelectedInitiativeId = initId;
    state.librarianContext = { kind: "initiative", id: initId };

    chat.messages.push({
      id: nextId("msg-confirm"),
      role: "librarian",
      time: nowTime(),
      text: `Создана инициатива ${initId} (v${initiative.revision}) и 3 связанные задачи: ${maiId} (maister), ${plgId} и ${verId} (maister-plugins).`,
      createdReceipt: {
        initId,
        tasks: [
          { id: maiId, repo: "maister" },
          { id: plgId, repo: "maister-plugins" },
          { id: verId, repo: "maister-plugins" },
        ],
      },
    });

    state.activity.unshift({
      id: nextId("act"),
      time: nowTime(),
      scope: "maister-platform",
      actor: "Библиотекарь",
      text: `Подтверждена инициатива ${initId} («${initiative.title}») и созданы задачи ${maiId}, ${plgId}, ${verId}`,
      target: { mode: "product", view: "initiative", id: initId },
      unread: true,
    });

    save();
    render();
    notify(`Создана инициатива ${initId} и задачи в обоих репозиториях.`);
  }

  // ── Per-Initiative Execution, Engineering 2x2 & Release Flow ──
  function advanceToPartialProblem(initId) {
    const init = getInitiative(initId);
    if (!init) return;
    const [maiId, plgId, verId] = init.taskIds;
    const mai = getTask(maiId);
    const plg = getTask(plgId);
    const ver = getTask(verId);

    init.engineering.phase = "target_error";
    init.engineering.held = true;
    init.engineering.coreFixed = true;
    init.engineering.targetFixed = false;
    init.engineering.releaseSteps = { core: "locked", plugins: "locked", verify: "locked" };

    if (mai) {
      mai.stage = "Review";
      mai.productGroup = "review";
      mai.spine = ["done", "done", "done", "done"];
      mai.step = "Кандидат готов";
      mai.activity = `Кандидат ${init.engineering.newCoreLabel} готов, обратно совместим со старым пакетом`;
    }
    if (plg) {
      plg.stage = "Review";
      plg.productGroup = "working";
      plg.phase = "needs";
      plg.spine = ["done", "done", "active"];
      plg.step = "Ошибка целевой пары";
      plg.host = "eu-build-03";
      plg.kind = "run";
      plg.activity = "Обнаружена несовместимость формата в целевой паре (выпуск удержан)";
    }
    if (ver) {
      ver.stage = "Crashed";
      ver.productGroup = "working";
      ver.phase = "needs";
      ver.spine = ["done", "active"];
      ver.step = "Сбой проверки пары";
      ver.host = "eu-build-03";
      ver.activity = "Целевая пара не прошла проверку совместимости";
    }

    state.activity.unshift({
      id: "act-" + Date.now(),
      time: nowTime(),
      scope: "maister-platform",
      actor: "Проверка совместимости",
      text: `${init.id}: ядро готово, но целевая пара не прошла проверку — выпуск удержан`,
      target: { mode: "engineering", view: "space", id: "maister-platform", initId: init.id },
      unread: true,
    });

    save();
    render();
    notify(`${init.id}: ветка maister готова, но найдена ошибка в целевой паре.`);
  }

  function setEngineeringFailureMode(initId, mode) {
    const init = getInitiative(initId);
    if (!init) return;
    init.engineering.phase = mode; // "target_error" | "no_safe_order"
    init.engineering.held = true;
    init.engineering.coreFixed = mode !== "no_safe_order";
    init.engineering.targetFixed = false;
    init.engineering.releaseSteps = { core: "locked", plugins: "locked", verify: "locked" };
    if (init.acceptance.status === "ready" || init.acceptance.status === "accepted") {
      init.acceptance.status = "not_ready";
    }
    const ver = getTask(init.taskIds[2]);
    if (ver) {
      ver.stage = "Crashed";
      ver.productGroup = "working";
      ver.phase = "needs";
      ver.activity =
        mode === "no_safe_order"
          ? "Нет безопасного порядка выкладки — выпуск удержан"
          : "Ошибка целевой пары — выпуск удержан";
    }
    save();
    render();
    notify(
      mode === "no_safe_order"
        ? "Смоделирована ситуация «нет безопасного порядка выкладки»."
        : "Смоделирована ошибка целевой пары.",
    );
  }

  function engFixAndRecheck(initId, what) {
    const init = getInitiative(initId);
    if (!init) return;
    const e = init.engineering;

    if (what === "core_compat") {
      e.coreFixed = true;
      e.phase = e.targetFixed ? "compatible" : "target_error";
    } else if (what === "target_pair") {
      e.targetFixed = true;
      e.phase = e.coreFixed ? "compatible" : "no_safe_order";
    } else if (what === "both") {
      e.coreFixed = true;
      e.targetFixed = true;
      e.phase = "compatible";
    }

    if (e.phase === "compatible") {
      e.held = false;
      e.releaseSteps = { core: "ready", plugins: "locked", verify: "locked" };
      const plg = getTask(init.taskIds[1]);
      const ver = getTask(init.taskIds[2]);
      if (plg) {
        plg.stage = "Review";
        plg.productGroup = "review";
        plg.phase = "review";
        plg.spine = ["done", "done", "done"];
        plg.step = "Совместимо";
        plg.activity = "Повторная проверка 2×2 пройдена — готов к выкладке после ядра";
      }
      if (ver) {
        ver.stage = "Review";
        ver.productGroup = "review";
        ver.phase = "review";
        ver.spine = ["done", "done"];
        ver.step = "Ждёт выкладки";
        ver.activity = "Матрица 2×2 зелёная, ждёт согласованной выкладки";
      }
      notify(`${init.id}: повторная проверка пройдена. Открыт порядок выкладки: сначала maister.`);
    } else {
      notify(`${init.id}: обратная совместимость ядра восстановлена; осталась ошибка целевой пары.`);
    }

    save();
    render();
  }

  function engHoldRelease(initId) {
    const init = getInitiative(initId);
    if (!init) return;
    init.engineering.held = true;
    init.engineering.releaseSteps = { core: "locked", plugins: "locked", verify: "locked" };
    save();
    render();
    notify(`Выпуск ${init.id} безопасно удержан.`);
  }

  function engRunReleaseStep(initId, stepKey) {
    const init = getInitiative(initId);
    if (!init) return;
    const e = init.engineering;
    if (e.phase !== "compatible") {
      notify("Выкладка заблокирована до прохождения проверок совместимости.");
      return;
    }

    if (stepKey === "core" && e.releaseSteps.core === "ready") {
      e.releaseSteps.core = "done";
      e.releaseSteps.plugins = "ready";
      const mai = getTask(init.taskIds[0]);
      if (mai) {
        mai.stage = "Promoted";
        mai.productGroup = "done";
        mai.prState = "merged";
        mai.activity = `Выпущено: ${e.newCoreLabel}`;
      }
      if (init.subjectKind === "min_version") {
        state.projects.maister.currentVersion = "v" + init.facts.minVersion + ".0";
      }
      save();
      render();
      notify(`Шаг 1 выполнен: ${e.newCoreLabel} выпущен. Теперь можно публиковать пакет.`);
      return;
    }

    if (stepKey === "plugins" && e.releaseSteps.plugins === "ready") {
      e.releaseSteps.plugins = "done";
      e.releaseSteps.verify = "ready";
      const plg = getTask(init.taskIds[1]);
      if (plg) {
        plg.stage = "Promoted";
        plg.productGroup = "done";
        plg.prState = "merged";
        plg.activity = `Опубликовано: ${e.newPkgLabel}`;
      }
      save();
      render();
      notify(`Шаг 2 выполнен: ${e.newPkgLabel} опубликован.`);
      return;
    }

    if (stepKey === "verify" && e.releaseSteps.verify === "ready") {
      finalizeVerificationForPO(init);
      notify(
        `${init.id} (v${init.revision}) проверена и готова к приёмке PO.`,
        "К приёмке",
        `data-nav="product/initiative/${esc(init.id)}"`,
      );
    }
  }

  function finalizeVerificationForPO(init) {
    const e = init.engineering;
    e.phase = "compatible";
    e.held = false;
    e.coreFixed = true;
    e.targetFixed = true;
    e.releaseSteps = { core: "done", plugins: "done", verify: "done" };
    e.verifiedAtRev = init.revision;
    init.acceptance.status = "ready";

    const [maiId, plgId, verId] = init.taskIds;
    const mai = getTask(maiId);
    const plg = getTask(plgId);
    const ver = getTask(verId);
    if (mai) {
      mai.stage = "Promoted";
      mai.productGroup = "done";
      mai.prState = "merged";
      mai.activity = `Готово и выпущено (${e.newCoreLabel})`;
    }
    if (plg) {
      plg.stage = "Promoted";
      plg.productGroup = "done";
      plg.prState = "merged";
      plg.activity = `Готово и опубликовано (${e.newPkgLabel})`;
    }
    if (ver) {
      ver.stage = "Promoted";
      ver.productGroup = "done";
      ver.activity = `Повторная проверка для v${init.revision} пройдена`;
    }

    state.activity.unshift({
      id: "act-" + Date.now(),
      time: nowTime(),
      scope: "maister-platform",
      actor: "Проверка совместимости",
      text: `${init.id} (v${init.revision}) прошла проверку по обоим репозиториям и готова к приёмке`,
      target: { mode: "product", view: "initiative", id: init.id },
      unread: true,
    });
    save();
    render();
  }

  // PO Demo team-simulation step (explicitly labeled as demo so PO never has to do engineering ops manually!)
  function demoAdvanceTeamForPO(initId) {
    const init = getInitiative(initId);
    if (!init) return;
    if (init.engineering.phase === "in_progress") {
      advanceToPartialProblem(initId);
    } else {
      finalizeVerificationForPO(init);
      notify(`Команда завершила исправление и выкладку ${init.id} (v${init.revision}). Можно проверять и принимать.`);
    }
  }

  function acceptInitiative(initId, note) {
    const init = getInitiative(initId);
    if (!init) return;
    if (
      init.acceptance.status !== "ready" ||
      init.engineering.verifiedAtRev !== init.revision
    ) {
      notify("Приёмка недоступна: актуальная редакция инициативы ещё не прошла проверку.");
      return;
    }
    init.acceptance.status = "accepted";
    init.acceptance.acceptedAt = `Сегодня, ${nowTime()}`;
    init.acceptance.acceptedRev = init.revision;
    init.acceptance.note =
      note || `Общий результат подтверждён для редакции v${init.revision}.`;

    state.activity.unshift({
      id: "act-" + Date.now(),
      time: nowTime(),
      scope: "maister-platform",
      actor: "АК",
      text: `Принял общий результат инициативы ${init.id} (v${init.revision})`,
      target: { mode: "product", view: "initiative", id: init.id },
      unread: true,
    });
    save();
    render();
    notify(`Инициатива ${init.id} (v${init.revision}) принята.`);
  }

  function returnInitiativeForRework(initId, comment) {
    const init = getInitiative(initId);
    const text = String(comment || "").trim();
    if (!init || !text) return;

    init.revision += 1;
    init.acceptance.status = "rework";
    init.acceptance.reworkComment = text;
    init.acceptance.reworkHistory.push({
      rev: init.revision,
      time: nowTime(),
      comment: text,
    });

    // Incorporate PO's rework requirement into the criteria and facts so re-verification reflects it!
    init.criteria.push({
      id: "cr-rework-" + init.revision,
      text: `Доработка (v${init.revision}): ${text}`,
      source: "refined",
      addedAtRev: init.revision,
    });
    if (init.facts?.extraNotes) {
      init.facts.extraNotes.push({ id: "rw-" + init.revision, text, rev: init.revision });
    }

    // Invalidate previous verification -> forces re-check!
    init.engineering.phase = "target_error";
    init.engineering.held = true;
    init.engineering.targetFixed = false;
    init.engineering.releaseSteps = { core: "locked", plugins: "locked", verify: "locked" };

    const ver = getTask(init.taskIds[2]);
    if (ver) {
      ver.stage = "Executing";
      ver.productGroup = "working";
      ver.phase = "needs";
      ver.activity = `Доработка v${init.revision}: ${text}`;
    }

    state.activity.unshift({
      id: "act-" + Date.now(),
      time: nowTime(),
      scope: "maister-platform",
      actor: "АК",
      text: `Вернул ${init.id} на доработку (v${init.revision}): ${text}`,
      target: { mode: "product", view: "initiative", id: init.id },
      unread: true,
    });

    save();
    if ($("modal").open) $("modal").close();
    render();
    notify(`${init.id} возвращена на доработку (v${init.revision}). После правки нужна повторная проверка.`);
  }

  function answerTaskHitl(taskId, optionId) {
    const t = getTask(taskId);
    if (!t?.hitlQuestion) return;
    const chosen = t.hitlQuestion.options.find((o) => o.id === optionId);
    if (!chosen) return;
    t.hitlQuestion.answered = chosen.label;
    t.stage = "Executing";
    t.phase = "working";
    t.activity = `Принято: ${chosen.label}`;
    t.spine = ["done", "done", "done", "active"];
    t.step = "Пересчёт ведомости";
    save();
    if ($("modal").open) $("modal").close();
    render();
    notify(`Ответ по ${t.id} передан.`);
  }

  function archiveChat(chatId) {
    if (!state.archivedChats.includes(chatId)) state.archivedChats.push(chatId);
    const ch = getChat(chatId);
    if (state.route.view === "chat" && state.route.id === chatId) {
      if (ch?.scopeKind === "space") navigate("product", "space", ch.scopeId);
      else if (ch?.scopeKind === "project") navigate("product", "project", ch.scopeId);
      else navigate("product", "project", "maister");
    } else {
      save();
      render();
    }
    notify("Беседа в архиве.", "Отменить", `data-restore-chat="${esc(chatId)}"`);
  }

  function restoreChat(chatId) {
    state.archivedChats = state.archivedChats.filter((id) => id !== chatId);
    if ($("modal").open) $("modal").close();
    navigate("product", "chat", chatId);
    notify("Беседа восстановлена.");
  }

  function bindUnboundChat(chatId, target) {
    const ch = getChat(chatId);
    if (!ch) return;
    if (target === "unbound") {
      ch.scopeKind = "unbound";
      ch.scopeId = null;
    } else if (target.startsWith("space:")) {
      ch.scopeKind = "space";
      ch.scopeId = target.slice(6);
      state.folded["space:" + ch.scopeId] = false;
    } else if (target.startsWith("project:")) {
      ch.scopeKind = "project";
      ch.scopeId = target.slice(8);
      state.folded["proj:" + ch.scopeId] = false;
    }
    save();
    if ($("modal").open) $("modal").close();
    render();
    notify("Контекст беседы обновлён.");
  }

  // ── Chrome & Left Rail Rendering ─────────────────────────────
  function renderChrome() {
    document.documentElement.classList.toggle("dark", state.theme === "dark");
    document.body.style.setProperty("--rail", state.railWidth + "px");
    $("split").setAttribute("aria-valuenow", String(state.railWidth));

    const isNarrow = window.innerWidth <= 720;
    const isMedium = window.innerWidth <= 1180;
    document.body.classList.toggle("nav-open", isNarrow && mobileNavOpen);

    const shell = $("shell");
    shell.classList.toggle("rail-off", !isNarrow && state.railHidden);
    shell.classList.toggle(
      "lib-docked",
      state.librarianOpen && !isMedium && !state.librarianExpanded,
    );

    $("rail-backdrop").hidden = !(isNarrow && mobileNavOpen);
    $("librarian-backdrop").hidden = !(
      state.librarianOpen &&
      (isMedium || state.librarianExpanded)
    );

    const navBtn = $("nav-toggle");
    navBtn.innerHTML = icon("rail");
    const navOpen = isNarrow ? mobileNavOpen : !state.railHidden;
    navBtn.setAttribute("aria-expanded", String(navOpen));
    navBtn.setAttribute("aria-label", navOpen ? "Свернуть левую панель" : "Открыть левую панель");

    $("theme-toggle").innerHTML = icon("theme");
    $("theme-toggle").title =
      state.theme === "dark" ? "Светлая тема" : "Тёмная тема";

    document.querySelectorAll(".modes [data-mode]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.mode === state.mode));
    });

    const libBtn = $("librarian-trigger");
    libBtn.setAttribute("aria-expanded", String(state.librarianOpen));
    libBtn.querySelector(".lib-trigger-ico").innerHTML = icon("book");
    const ind = librarianIndicatorState();
    const dot = $("librarian-dot");
    dot.hidden = ind === "none";
    dot.className = "lib-dot" + (ind === "action" ? " action" : "");
    libBtn.title = ind === "action" ? "Библиотекарь — ждёт внимания" : "Библиотекарь";

    renderTopCrumb();
  }

  function renderTopCrumb() {
    const r = state.route;
    const el = $("top-crumb");
    if (r.mode === "engineering") {
      if (r.view === "desk") el.innerHTML = `<span class="crumb-current">~/рабочий стол</span>`;
      else if (r.view === "projects") el.innerHTML = `<span class="crumb-current">~/projects</span>`;
      else if (r.view === "space") {
        const sp = getSpace(r.id);
        el.innerHTML = `<button type="button" data-nav="engineering/desk">~/стол</button><span>/</span><span class="crumb-current">${esc(sp?.name || r.id)}</span>`;
      } else if (r.view === "project") {
        const p = getProject(r.id);
        const sp = p?.spaceId ? getSpace(p.spaceId) : null;
        el.innerHTML =
          `<button type="button" data-nav="engineering/projects">~/projects</button><span>/</span>` +
          (sp ? `<button type="button" data-nav="engineering/space/${esc(sp.id)}">${esc(sp.name)}</button><span>/</span>` : "") +
          `<span class="crumb-current">${esc(p?.name || r.id)}</span>`;
      } else {
        el.innerHTML = `<span class="crumb-current">~/${esc(r.view)}</span>`;
      }
      return;
    }

    if (r.view === "project") {
      const p = getProject(r.id);
      const sp = p?.spaceId ? getSpace(p.spaceId) : null;
      el.innerHTML = sp
        ? `<button type="button" data-nav="product/space/${esc(sp.id)}">${esc(sp.name)}</button><span>/</span><span class="crumb-current">${esc(p.name)}</span>`
        : `<span class="crumb-current">${esc(p?.name || "")}</span>`;
    } else if (r.view === "space") {
      el.innerHTML = `<span class="crumb-current">${esc(getSpace(r.id)?.name || "")}</span>`;
    } else if (r.view === "initiative") {
      el.innerHTML = `<button type="button" data-nav="product/space/maister-platform">Платформа MAIster</button><span>/</span><span class="crumb-current">${esc(r.id)}</span>`;
    } else {
      el.innerHTML = "";
    }
  }

  function renderLeftRail() {
    const rail = $("left-rail");
    if (state.mode === "engineering") renderEngineeringRail(rail);
    else renderProductRail(rail);
  }

  function renderProductRail(rail) {
    const r = state.route;
    const decisions = allPendingDecisions().length;
    const unread = state.activity.filter((a) => a.unread).length;
    const archivedSet = new Set(state.archivedChats);

    const visibleChats = (kind, id) =>
      state.chats.filter(
        (c) =>
          c.scopeKind === kind &&
          (kind === "unbound" || c.scopeId === id) &&
          !archivedSet.has(c.id),
      );

    function chatRow(c) {
      const chosen = r.mode === "product" && r.view === "chat" && r.id === c.id;
      const chip = c.linkedInitiativeId
        ? `<button type="button" class="key init-key" data-nav="product/initiative/${esc(c.linkedInitiativeId)}" title="Открыть ${esc(c.linkedInitiativeId)}">${esc(c.linkedInitiativeId)}</button>`
        : c.draftProposal
          ? `<span class="key" title="Черновик v${c.draftProposal.revision}">v${c.draftProposal.revision}</span>`
          : c.taskId
            ? `<button type="button" class="key" data-open-task="${esc(c.taskId)}">${esc(c.taskId)}</button>`
            : "";
      return `
        <div class="rail-chat-row ${chosen ? "chosen" : ""}">
          <button type="button" class="rail-chat-btn" data-nav="product/chat/${esc(c.id)}" aria-current="${chosen ? "page" : "false"}" title="${esc(c.title)}">
            <span class="cut">${esc(c.title)}</span>
          </button>
          ${chip}
        </div>`;
    }

    function projectBlock(pid, insideSpace) {
      const p = getProject(pid);
      const open = !state.folded["proj:" + pid];
      const active = r.mode === "product" && r.view === "project" && r.id === pid;
      const chats = visibleChats("project", pid);
      const addLabel = `Новая беседа в проекте «${p.name}»`;
      return `
        <div class="rail-entity">
          <div class="entity-row ${active ? "active" : ""}">
            <button type="button" class="chev-btn" data-fold="proj:${esc(pid)}" aria-expanded="${open}" aria-label="${open ? "Свернуть" : "Развернуть"} «${esc(p.name)}»">${icon("chev")}</button>
            <button type="button" class="entity-open is-project" data-nav="product/project/${esc(pid)}" aria-current="${active ? "page" : "false"}">
              ${icon("folder")}
              <span class="cut">${esc(p.name)}</span>
            </button>
            <button type="button" class="entity-add" data-new-chat="project:${esc(pid)}" aria-label="${esc(addLabel)}" title="${esc(addLabel)}">${icon("plus")}</button>
          </div>
          ${open && chats.length ? `<div class="project-children">${chats.map(chatRow).join("")}</div>` : ""}
        </div>`;
    }

    function spaceBlock(sid) {
      const sp = getSpace(sid);
      const open = !state.folded["space:" + sid];
      const active = r.mode === "product" && r.view === "space" && r.id === sid;
      const spaceChats = visibleChats("space", sid);
      const activeInits = activeSpaceInitiatives(sid);
      const addLabel = `Новая беседа в пространстве «${sp.name}»`;

      return `
        <div class="rail-entity space-entity">
          <div class="entity-row ${active ? "active" : ""}">
            <button type="button" class="chev-btn" data-fold="space:${esc(sid)}" aria-expanded="${open}" aria-label="${open ? "Свернуть" : "Развернуть"} «${esc(sp.name)}»">${icon("chev")}</button>
            <button type="button" class="entity-open is-space" data-nav="product/space/${esc(sid)}" aria-current="${active ? "page" : "false"}">
              ${icon("space")}
              <span class="cut">${esc(sp.name)}</span>
            </button>
            <button type="button" class="entity-add" data-new-chat="space:${esc(sid)}" aria-label="${esc(addLabel)}" title="${esc(addLabel)}">${icon("plus")}</button>
          </div>
          ${
            open
              ? `<div class="space-children">
                  ${spaceChats.map(chatRow).join("")}
                  ${activeInits
                    .map((init) => {
                      const m = initiativeStatusMeta(init);
                      const chosen = r.view === "initiative" && r.id === init.id;
                      return `
                        <button type="button" class="rail-init-row ${chosen ? "chosen" : ""}" data-nav="product/initiative/${esc(init.id)}" aria-current="${chosen ? "page" : "false"}">
                          <span class="init-dot ${m.dot || ""}" aria-hidden="true"></span>
                          <span class="key init-key">${esc(init.id)}</span>
                          <span class="cut">${esc(init.title)}</span>
                        </button>`;
                    })
                    .join("")}
                  ${sp.projectIds.map((pid) => projectBlock(pid, true)).join("")}
                </div>`
              : ""
          }
        </div>`;
    }

    const standalone = Object.values(state.projects).filter((p) => !p.spaceId);
    const unbound = visibleChats("unbound", null);

    rail.innerHTML = `
      <nav class="primarynav" aria-label="Разделы">
        <button type="button" class="primarynav-btn" data-nav="product/inbox" aria-current="${r.view === "inbox" ? "page" : "false"}">
          ${icon("inbox")}
          <span>Инбокс</span>
          ${decisions > 0 ? `<span class="rail-badge attention">${decisions}</span>` : ""}
        </button>
        <button type="button" class="primarynav-btn" data-nav="product/activity" aria-current="${r.view === "activity" ? "page" : "false"}">
          ${icon("activity")}
          <span>Активность</span>
          ${unread > 0 ? `<span class="rail-badge neutral">${unread}</span>` : ""}
        </button>
      </nav>

      <div class="rail-head">
        <span class="rail-label">Беседы</span>
      </div>

      <nav class="rail-scroll" id="product-rail-tree" aria-label="Беседы">
        ${Object.keys(state.spaces).map(spaceBlock).join("")}
        ${standalone.map((p) => projectBlock(p.id, false)).join("")}

        <div class="rail-divider" role="separator"></div>
        <div class="rail-unbound-head">Без привязки</div>
        ${unbound.map(chatRow).join("")}
        <button type="button" class="rail-context-new" data-new-chat="unbound">
          ${icon("edit")}
          <span>Новая беседа без привязки</span>
        </button>
      </nav>

      <div class="rail-footer">
        <button type="button" class="rail-footer-btn" data-action="open-archive">
          ${icon("archive")}
          <span>Архив бесед${state.archivedChats.length ? ` (${state.archivedChats.length})` : ""}</span>
        </button>
      </div>`;
  }

  function renderEngineeringRail(rail) {
    // NO permanent «Пространства» item in the engineering left nav!
    const r = state.route;
    const decisions = allPendingDecisions().length;
    const unread = state.activity.filter((a) => a.unread).length;
    const navItems = [
      { id: "desk", label: "Главная", ic: "home", nav: "engineering/desk" },
      { id: "projects", label: "Проекты", ic: "grid", nav: "engineering/projects" },
      { id: "work", label: "Работа", ic: "table", nav: "engineering/work" },
      { id: "activity", label: "Активность", ic: "activity", nav: "engineering/activity", badge: unread ? { val: unread, tone: "neutral" } : null },
      { id: "inbox", label: "Инбокс", ic: "inbox", nav: "engineering/inbox", badge: decisions ? { val: decisions, tone: "attention" } : null },
      { id: "knowledge", label: "Знания", ic: "book", toast: "База знаний доступна в полном приложении." },
      { id: "studio", label: "Флоу-студия", ic: "wrench", toast: "Флоу-студия доступна в полном приложении." },
      { id: "observatory", label: "Обсерватория", ic: "chart", toast: "Обсерватория доступна в полном приложении." },
    ];

    const activeWs = state.tasks.filter(
      (t) =>
        t.stage === "Executing" ||
        t.stage === "WaitingOnHuman" ||
        t.stage === "Review" ||
        t.stage === "Crashed",
    );
    const byProj = {};
    for (const t of activeWs) {
      if (!byProj[t.projectId]) byProj[t.projectId] = [];
      byProj[t.projectId].push(t);
    }

    rail.innerHTML = `
      <nav class="primarynav" aria-label="Разделы инженерного вида">
        ${navItems
          .map((it) => {
            const active =
              r.mode === "engineering" &&
              (r.view === it.id || (it.id === "projects" && r.view === "project"));
            return `
              <button type="button" class="primarynav-btn" ${it.nav ? `data-nav="${it.nav}"` : `data-toast="${esc(it.toast)}"`} aria-current="${active ? "page" : "false"}">
                ${icon(it.ic)}
                <span>${esc(it.label)}</span>
                ${it.badge ? `<span class="rail-badge ${it.badge.tone}">${it.badge.val}</span>` : ""}
              </button>`;
          })
          .join("")}
      </nav>

      <div class="rail-scroll">
        <div class="eng-rail-section-label">
          <span>Активные рабочие области</span>
          <span>${activeWs.length}</span>
        </div>
        ${Object.entries(byProj)
          .map(([pid, list]) => {
            const p = getProject(pid);
            return `
              <div class="eng-ws-group">
                <div class="eng-ws-group-head">
                  <button type="button" class="cut" data-nav="engineering/project/${esc(pid)}">${esc(p.name)}</button>
                  <span class="mono" style="font-size:10px;color:var(--quiet)">${list.length}</span>
                </div>
                ${list
                  .slice(0, 3)
                  .map((t) => {
                    const dot =
                      t.stage === "Crashed"
                        ? "danger"
                        : t.stage === "WaitingOnHuman" || t.stage === "Review"
                          ? "warn"
                          : "good";
                    return `
                      <button type="button" class="eng-ws-row" data-open-task="${esc(t.id)}">
                        <span class="status-dot ${dot}" aria-hidden="true"></span>
                        <span class="cut"><code>${esc(t.id)}</code><small class="cut">${esc(t.title)}</small></span>
                        <span class="mono" style="font-size:9.5px;color:var(--quiet)">${esc(t.since)}</span>
                      </button>`;
                  })
                  .join("")}
              </div>`;
          })
          .join("")}
      </div>

      <div class="eng-runners">
        <div class="eng-rail-section-label" style="padding:0 2px 3px"><span>Раннеры</span></div>
        <div class="runner-chip"><span class="status-dot good"></span><b>claude</b><span class="cut">Готов</span></div>
        <div class="runner-chip"><span class="status-dot good"></span><b>codex</b><span class="cut">Готов</span></div>
      </div>`;
  }

  // ── Shared Row Helpers ───────────────────────────────────────
  function renderSpine(t) {
    if (!t.spine) return "";
    const idx = t.spine.indexOf("active");
    const cur = idx >= 0 ? idx + 1 : t.spine.length;
    const cls =
      t.stage === "Crashed"
        ? "danger"
        : t.phase === "needs" || t.stage === "WaitingOnHuman"
          ? "needs"
          : "";
    return `
      <span class="flight-steps">
        <span class="flight-spine ${cls}" aria-hidden="true">${t.spine.map((s) => `<i class="${s}"></i>`).join("")}</span>
        <span class="flight-caption">Шаг ${cur} из ${t.spine.length} · ${esc(t.step || "")}</span>
      </span>`;
  }

  function renderHumanSignal(t) {
    if (t.phase === "human") return `<span class="pill manual">${icon("user")}Ручная доработка · ${esc(t.owner || "")}</span>`;
    if (t.hitlQuestion && !t.hitlQuestion.answered) return `<span class="pill needs">${icon("chat")}Нужен ответ</span>`;
    if (t.stage === "Crashed") return `<span class="pill danger">${icon("warn")}Удержано</span>`;
    const blockers = activeBlockerIds(t);
    if (blockers.length) return `<span class="pill">Ждёт ${esc(blockers.join(", "))}</span>`;
    return "";
  }

  // ── Main Content Views ───────────────────────────────────────
  function renderMain() {
    const main = $("main-content");
    const r = state.route;
    if (r.mode === "product") {
      if (r.view === "project") renderProductProject(main, r.id);
      else if (r.view === "space") renderProductSpace(main, r.id);
      else if (r.view === "chat") renderProductChat(main, r.id);
      else if (r.view === "initiative") renderProductInitiative(main, r.id);
      else if (r.view === "inbox") renderInboxView(main, false);
      else if (r.view === "activity") renderActivityView(main);
      else renderProductProject(main, "maister");
    } else {
      if (r.view === "desk") renderEngineeringDesk(main);
      else if (r.view === "projects") renderEngineeringPortfolio(main);
      else if (r.view === "project") renderEngineeringProject(main, r.id, r.tab || "board");
      else if (r.view === "space") renderEngineeringSpace(main, r.id);
      else if (r.view === "work") renderEngineeringWorkPage(main);
      else if (r.view === "inbox") renderInboxView(main, true);
      else if (r.view === "activity") renderActivityView(main);
      else renderEngineeringDesk(main);
    }
  }

  // 1) Familiar Single Project Work Screen (Entry Point = maister!)
  function renderProductProject(container, projectId) {
    const p = getProject(projectId);
    if (!p) return;
    const sp = p.spaceId ? getSpace(p.spaceId) : null;
    const tasks = projectTasks(projectId);
    const working = tasks.filter((t) => t.productGroup === "working");
    const queued = tasks.filter((t) => t.productGroup === "queued");
    const agents = tasks.filter(
      (t) =>
        t.agent &&
        t.phase !== "human" &&
        (t.stage === "Executing" || t.stage === "WaitingOnHuman" || t.stage === "Crashed"),
    );

    const boardStages = [
      { key: "backlog", label: "Бэклог" },
      { key: "queued", label: "Подготовка" },
      { key: "working", label: "В производстве" },
      { key: "review", label: "На ревью" },
      { key: "done", label: "Готово" },
    ];
    const columns = boardStages
      .map((st) => ({ ...st, items: tasks.filter((t) => t.productGroup === st.key) }))
      .filter((c) => c.items.length > 0);

    const projectChat = state.chats.find(
      (c) =>
        c.scopeKind === "project" &&
        c.scopeId === projectId &&
        !state.archivedChats.includes(c.id),
    );

    container.innerHTML = `
      <div class="scroll-view">
        <header class="work-top">
          <div class="work-top-main">
            <div class="project-kicker">
              ${
                sp
                  ? `<button type="button" class="kicker-link" data-nav="product/space/${esc(sp.id)}">${icon("space")}${esc(sp.name)}</button><span>/</span>`
                  : ""
              }
              ${icon("folder")}
              <span>Работа проекта</span>
            </div>
            <h1>${esc(p.name)}</h1>
          </div>
          <div class="work-top-actions">
            ${projectChat ? `<button type="button" class="work-back" data-nav="product/chat/${esc(projectChat.id)}">${icon("back")}К открытой беседе</button>` : ""}
            ${sp ? `<button type="button" class="btn primary" data-nav="product/space/${esc(sp.id)}">${icon("up")}В пространство</button>` : `<button type="button" class="btn primary" data-new-chat="project:${esc(projectId)}">${icon("edit")}Новая беседа</button>`}
          </div>
        </header>

        <div class="work-workspace">
          <div class="work-main">
            <section class="work-section">
              <h2>${icon("activity")}Задачи в работе <span class="work-count">${working.length}</span></h2>
              ${
                working.length
                  ? working
                      .map(
                        (t) => `
                        <button type="button" class="overview-row" data-open-task="${esc(t.id)}">
                          <span class="key">${esc(t.id)}</span>
                          <span class="work-description">
                            <span class="work-title-line">
                              <b>${esc(t.title)}</b>
                              ${t.initiativeId ? `<span class="key init-key">${esc(t.initiativeId)}</span>` : ""}
                              ${renderHumanSignal(t)}
                            </span>
                            <small>${esc(t.activity)}</small>
                            ${renderSpine(t)}
                          </span>
                          <time>с ${esc(t.since)}</time>
                          <span class="go-run">Run ↗</span>
                        </button>`,
                      )
                      .join("")
                  : `<p class="work-empty">Запущенных задач пока нет.</p>`
              }
            </section>

            <section class="work-section group-queued">
              <h2>${icon("clock")}Ждут слота <span class="work-count">${queued.length}</span></h2>
              ${
                queued.length
                  ? queued
                      .map(
                        (t) => `
                        <button type="button" class="overview-row" data-open-task="${esc(t.id)}">
                          <span class="key">${esc(t.id)}</span>
                          <span class="work-description">
                            <span class="work-title-line">
                              <b>${esc(t.title)}</b>
                              ${t.initiativeId ? `<span class="key init-key">${esc(t.initiativeId)}</span>` : ""}
                              ${renderHumanSignal(t)}
                            </span>
                            <small>${esc(t.activity)}</small>
                          </span>
                          <time>с ${esc(t.since)}</time>
                          <span class="go-run">${t.kind === "request" ? "Заявка" : "Run"} ↗</span>
                        </button>`,
                      )
                      .join("")
                  : `<p class="work-empty">Очередь пуста.</p>`
              }
            </section>
          </div>

          <div class="work-side">
            <section class="work-section">
              <h2>${icon("spark")}Работающие агенты <span class="work-count">${agents.length}</span></h2>
              ${
                agents.length
                  ? agents
                      .map(
                        (t) => `
                        <button type="button" class="overview-row" data-open-task="${esc(t.id)}">
                          <span class="agent-icon">${icon("spark")}</span>
                          <span class="work-description">
                            <span class="work-title-line"><b>${esc(t.agent)}</b></span>
                            <small>${esc(t.id)} · ${esc(t.activity)}</small>
                          </span>
                          <span class="go-run">Run ↗</span>
                        </button>`,
                      )
                      .join("")
                  : `<p class="work-empty">Сейчас агенты свободны.</p>`
              }
            </section>
          </div>
        </div>

        <details class="overview-board">
          <summary>
            <span class="board-summary-title">${icon("board")}Доска задач <span class="work-count">${tasks.length}</span></span>
            ${icon("chev", "i chev")}
          </summary>
          <div class="kanban-grid">
            ${columns
              .map(
                (col) => `
                <section class="kanban-lane">
                  <h3>${esc(col.label)} <span class="work-count">${col.items.length}</span></h3>
                  ${col.items
                    .map(
                      (t) => `
                      <button type="button" class="kanban-card ${t.hitlQuestion && !t.hitlQuestion.answered ? "attention-card" : ""}" data-open-task="${esc(t.id)}">
                        <div class="kanban-card-meta">
                          <span class="key">${esc(t.id)}</span>
                          ${t.initiativeId ? `<span class="key init-key">${esc(t.initiativeId)}</span>` : ""}
                        </div>
                        <span>${esc(t.title)}</span>
                      </button>`,
                    )
                    .join("")}
                </section>`,
              )
              .join("")}
          </div>
        </details>
      </div>`;
  }

  // 2) Clean, Calm Product Space View (Above Project — NOT cluttered!)
  function renderProductSpace(container, spaceId) {
    const sp = getSpace(spaceId);
    if (!sp) return;
    const decisions = pendingSpaceDecisions(spaceId);
    const activeInits = activeSpaceInitiatives(spaceId);
    const completedInits = spaceInitiatives(spaceId).filter(
      (i) => i.acceptance.status === "accepted",
    );
    const archivedSet = new Set(state.archivedChats);
    const spaceChats = state.chats.filter(
      (c) => c.scopeKind === "space" && c.scopeId === spaceId && !archivedSet.has(c.id),
    );
    const returnProj =
      state.lastProductProject && sp.projectIds.includes(state.lastProductProject)
        ? getProject(state.lastProductProject)
        : null;

    // «Ждёт вашего решения» renders ONLY when there is an actual decision!
    const decisionsHtml = decisions.length
      ? `
        <section class="decision-strip" aria-label="Ждёт вашего решения">
          <div class="decision-strip-head">
            <span>Ждёт вашего решения · ${decisions.length}</span>
          </div>
          ${decisions
            .map(
              (d) => `
              <div class="decision-item">
                <div class="decision-item-main">
                  <b>${esc(d.title)}</b>
                  <p>${esc(d.detail)}</p>
                </div>
                <button type="button" class="btn primary sm" data-nav="${esc(d.nav)}">${esc(d.actionLabel)}</button>
              </div>`,
            )
            .join("")}
        </section>`
      : "";

    let workHtml = "";
    if (state.spaceGroupBy === "initiatives") {
      if (activeInits.length) {
        workHtml = activeInits.map((init) => renderSpaceInitiativeRow(init)).join("");
      } else {
        workHtml = `
          <div class="init-card">
            <p style="font-size:13px;color:var(--quiet)">Активных инициатив пока нет. Начните обсуждение в беседе пространства или подтвердите открытый черновик.</p>
          </div>`;
      }
    } else {
      // Grouped by Projects (maister / maister-plugins)
      workHtml = sp.projectIds
        .map((pid) => {
          const p = getProject(pid);
          const active = projectTasks(pid).filter(
            (t) => t.stage !== "Promoted" && t.stage !== "Abandoned",
          );
          return `
            <section class="init-card">
              <div class="init-card-head">
                <div class="init-card-main">
                  <div class="init-card-title">
                    <button type="button" class="contrib-head-left" data-nav="product/project/${esc(pid)}">${icon("folder")}<span>${esc(p.name)}</span></button>
                    <span class="work-count">${active.length}</span>
                  </div>
                  <p class="init-goal">${esc(p.roleInSpace)}</p>
                </div>
                <button type="button" class="btn sm" data-nav="product/project/${esc(pid)}">Открыть проект →</button>
              </div>
              <div>
                ${active
                  .map(
                    (t) => `
                    <button type="button" class="overview-row" data-open-task="${esc(t.id)}">
                      <span class="key">${esc(t.id)}</span>
                      <span class="work-description">
                        <span class="work-title-line">
                          <b>${esc(t.title)}</b>
                          ${t.initiativeId ? `<span class="key init-key">${esc(t.initiativeId)}</span>` : ""}
                          ${renderHumanSignal(t)}
                        </span>
                        <small>${esc(t.activity)}</small>
                      </span>
                      <time>с ${esc(t.since)}</time>
                    </button>`,
                  )
                  .join("")}
              </div>
            </section>`;
        })
        .join("");
    }

    container.innerHTML = `
      <div class="scroll-view">
        <header class="work-top">
          <div class="work-top-main">
            <div class="project-kicker">
              ${icon("space")}
              <span>Пространство</span>
            </div>
            <h1>${esc(sp.name)}</h1>
            <div class="space-inline-repos">
              <span>${esc(sp.subtitle)}</span>
              <span class="sep">·</span>
              ${sp.projectIds
                .map((pid) => {
                  const p = getProject(pid);
                  return `<button type="button" class="inline-repo-link" data-nav="product/project/${esc(pid)}">${icon("folder")}${esc(p.name)}</button>`;
                })
                .join("")}
            </div>
          </div>
          <div class="work-top-actions">
            ${returnProj ? `<button type="button" class="work-back" data-nav="product/project/${esc(returnProj.id)}">${icon("back")}В ${esc(returnProj.name)}</button>` : ""}
            <button type="button" class="btn primary" data-new-chat="space:${esc(spaceId)}">${icon("edit")}Новая беседа</button>
          </div>
        </header>

        <div class="work-single">
          ${decisionsHtml}

          <section aria-label="Текущая работа пространства">
            <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:11px">
              <h2 class="section-h2" style="margin:0">${icon("activity")}Текущая работа</h2>
              <div class="segmented" role="group" aria-label="Группировка работы">
                <button type="button" data-space-group="initiatives" aria-pressed="${state.spaceGroupBy === "initiatives"}">По инициативам</button>
                <button type="button" data-space-group="projects" aria-pressed="${state.spaceGroupBy === "projects"}">По проектам</button>
              </div>
            </div>
            <div style="display:grid;gap:12px">${workHtml}</div>
          </section>

          <details class="quiet-disclosure">
            <summary>
              <span class="board-summary-title">${icon("chat")}Беседы и контекст пространства <span class="work-count">${spaceChats.length}</span></span>
              ${icon("chev", "i chev")}
            </summary>
            <div class="disclosure-body">
              <div>
                ${spaceChats
                  .map(
                    (c) => `
                    <button type="button" class="overview-row" data-nav="product/chat/${esc(c.id)}">
                      <span class="work-description">
                        <span class="work-title-line">
                          <b>${esc(c.title)}</b>
                          ${c.linkedInitiativeId ? `<span class="key init-key">${esc(c.linkedInitiativeId)}</span>` : c.draftProposal ? `<span class="key">черновик v${c.draftProposal.revision}</span>` : ""}
                        </span>
                        <small>${c.messages.length} сообщ.</small>
                      </span>
                      <span class="go-run">Открыть →</span>
                    </button>`,
                  )
                  .join("")}
              </div>
              <div style="display:grid;gap:6px;padding-top:6px;border-top:1px solid var(--rim)">
                ${sp.sharedDecisions
                  .map(
                    (d) => `<div style="font-size:12px;color:var(--quiet)"><b style="color:var(--ink-2)">${esc(d.title)}:</b> ${esc(d.note)}</div>`,
                  )
                  .join("")}
              </div>
            </div>
          </details>

          ${
            completedInits.length
              ? `<details class="quiet-disclosure">
                  <summary>
                    <span class="board-summary-title">${icon("tick")}Принятые инициативы <span class="work-count">${completedInits.length}</span></span>
                    ${icon("chev", "i chev")}
                  </summary>
                  <div class="disclosure-body">
                    ${completedInits
                      .map(
                        (init) => `
                        <button type="button" class="overview-row" data-nav="product/initiative/${esc(init.id)}">
                          <span class="key init-key">${esc(init.id)}</span>
                          <span class="work-description">
                            <b>${esc(init.title)}</b>
                            <small>Принято · v${init.acceptance.acceptedRev || init.revision} · ${esc(init.acceptance.acceptedAt || "")}</small>
                          </span>
                          <span class="go-run">Открыть →</span>
                        </button>`,
                      )
                      .join("")}
                  </div>
                </details>`
              : ""
          }
        </div>
      </div>`;
  }

  function renderSpaceInitiativeRow(init) {
    const meta = initiativeStatusMeta(init);
    const tasks = init.taskIds.map(getTask).filter(Boolean);
    const coreTasks = tasks.filter((t) => t.projectId === "maister");
    const plugTasks = tasks.filter((t) => t.projectId === "maister-plugins");
    const coreDone = coreTasks.filter((t) => t.stage === "Promoted").length;
    const plugDone = plugTasks.filter((t) => t.stage === "Promoted").length;
    const isReady =
      init.acceptance.status === "ready" &&
      init.engineering.verifiedAtRev === init.revision;

    // Plain-language product consequence (NO engineering panel here!)
    let consequence = "";
    if (init.engineering.phase === "in_progress") {
      consequence = "Частичная готовность: ядро в работе, пакеты в maister-plugins ждут контракт.";
    } else if (init.engineering.phase === "target_error") {
      consequence =
        init.acceptance.status === "rework"
          ? `Возвращено на доработку (v${init.revision}): нужна повторная проверка после правки.`
          : "Частичная готовность: ядро готово, но совместная проверка с пакетом не прошла — выпуск удержан.";
    } else if (init.engineering.phase === "no_safe_order") {
      consequence =
        "Выпуск безопасно удержан: обновление пока нельзя выложить без риска для действующих пакетов.";
    } else if (isReady) {
      consequence = `Оба репозитория согласованы и проверены для редакции v${init.revision}.`;
    } else {
      consequence = "Совместимость подтверждена, выполняется выкладка по порядку.";
    }

    const nextStepLabel = isReady ? "Проверить и принять" : "Открыть инициативу";
    const nextStepCls = isReady ? "btn good sm" : "btn primary sm";

    return `
      <article class="init-card">
        <div class="init-card-head">
          <div class="init-card-main">
            <div class="init-card-title">
              <span class="key init-key">${esc(init.id)}</span>
              <h3><button type="button" data-nav="product/initiative/${esc(init.id)}">${esc(init.title)}</button></h3>
              <span class="pill ${meta.cls}">${esc(meta.label)}</span>
            </div>
            <p class="init-goal">${esc(consequence)}</p>
          </div>
          <button type="button" class="${nextStepCls}" data-nav="product/initiative/${esc(init.id)}">${esc(nextStepLabel)}</button>
        </div>

        <div class="contrib-grid">
          <div class="contrib-box">
            <div class="contrib-head">
              <button type="button" class="contrib-head-left" data-nav="product/project/maister">${icon("folder")}<span>maister</span></button>
              <span class="mono" style="font-size:11px;color:var(--quiet)">${coreDone}/${coreTasks.length}</span>
            </div>
            <div class="contrib-summary">${esc(coreTasks[0]?.activity || "")}</div>
          </div>
          <div class="contrib-box">
            <div class="contrib-head">
              <button type="button" class="contrib-head-left" data-nav="product/project/maister-plugins">${icon("folder")}<span>maister-plugins</span></button>
              <span class="mono" style="font-size:11px;color:var(--quiet)">${plugDone}/${plugTasks.length}</span>
            </div>
            <div class="contrib-summary">${esc(plugTasks[0]?.activity || "")}</div>
          </div>
        </div>
      </article>`;
  }

  // 3) Unified Space / Project / Unbound Conversation Screen
  function renderProductChat(container, chatId) {
    const chat = getChat(chatId);
    if (!chat) {
      navigate("product", "project", "maister");
      return;
    }

    const isSpace = chat.scopeKind === "space";
    const isProject = chat.scopeKind === "project";
    const isUnbound = chat.scopeKind === "unbound";
    const sp = isSpace
      ? getSpace(chat.scopeId)
      : isProject && getProject(chat.scopeId)?.spaceId
        ? getSpace(getProject(chat.scopeId).spaceId)
        : null;
    const pr = isProject ? getProject(chat.scopeId) : null;
    const archived = state.archivedChats.includes(chat.id);
    const hasPayPreview = chat.previewKind === "pay";

    let crumbHtml = "";
    if (isSpace) {
      crumbHtml = `<button type="button" class="kicker-link" data-nav="product/space/${esc(sp.id)}">${icon("space")}${esc(sp.name)}</button><span>· Беседа пространства</span>`;
    } else if (isProject) {
      crumbHtml =
        (sp
          ? `<button type="button" class="kicker-link" data-nav="product/space/${esc(sp.id)}">${icon("space")}${esc(sp.name)}</button><span>/</span>`
          : "") +
        `<button type="button" class="kicker-link" style="margin-left:0" data-nav="product/project/${esc(pr.id)}">${icon("folder")}${esc(pr.name)}</button>`;
    } else {
      crumbHtml = `${icon("chat")}<span>Беседа без привязки</span>`;
    }

    // Inline Librarian draft proposal card (lives in the SAME conversation!)
    let proposalHtml = "";
    if (isSpace && chat.draftProposal) {
      const p = chat.draftProposal;
      const confirmedInit = chat.linkedInitiativeId
        ? getInitiative(chat.linkedInitiativeId)
        : null;
      const lastChange = p.changeLog?.at(-1) || null;
      const olderChanges = p.changeLog?.slice(0, -1) || [];

      proposalHtml = `
        <section class="proposal-card ${confirmedInit ? "confirmed" : ""}" aria-label="Черновик инициативы">
          <div class="proposal-head">
            <div class="proposal-head-title">
              ${confirmedInit ? `<span class="key init-key">${esc(confirmedInit.id)}</span>` : `<span class="pill accent">Черновик · v${p.revision}</span>`}
              <b>${esc(p.title)}</b>
            </div>
            ${confirmedInit ? `<span class="pill good">${icon("tick")}Подтверждено</span>` : ""}
          </div>

          <p style="font-size:12.5px;color:var(--body);line-height:1.5;overflow-wrap:anywhere">${esc(p.goal)}</p>

          ${
            lastChange
              ? `<div class="proposal-diff">
                  <b>Изменено в v${lastChange.rev}</b>
                  <span>${esc(lastChange.summary)}</span>
                </div>`
              : ""
          }

          ${
            olderChanges.length
              ? `<details style="font-size:11.5px;color:var(--quiet)"><summary>История правок черновика (${olderChanges.length})</summary><ul style="padding-left:16px;list-style:disc;margin-top:4px">${olderChanges.map((ch) => `<li>v${ch.rev}: ${esc(ch.summary)}</li>`).join("")}</ul></details>`
              : ""
          }

          <div>
            <div style="font-size:11px;font-weight:620;color:var(--quiet);margin-bottom:6px">Критерии приёмки</div>
            <ul class="criteria-list">
              ${p.criteria
                .map(
                  (c) => `
                  <li class="criteria-item ${c.source === "refined" ? "refined" : ""}">
                    ${icon("tick")}
                    <span>${esc(c.text)}${c.addedAtRev > 1 ? `<span class="criteria-tag">v${c.addedAtRev}</span>` : ""}</span>
                  </li>`,
                )
                .join("")}
            </ul>
          </div>

          <div class="proposal-repos">
            <div class="proposal-repo-box">
              <b>maister</b>
              <p>${esc(p.repos.maister)}</p>
            </div>
            <div class="proposal-repo-box">
              <b>maister-plugins</b>
              <p>${esc(p.repos["maister-plugins"])}</p>
            </div>
          </div>

          <div class="proposal-dep">
            <b style="color:var(--ink-2)">Зависимость:</b> ${esc(p.dependency)}
          </div>

          <div class="proposal-foot">
            ${
              confirmedInit
                ? `<span style="font-size:12px;color:var(--good)">Задачи созданы в maister и maister-plugins.</span>
                   <button type="button" class="btn primary sm" data-nav="product/initiative/${esc(confirmedInit.id)}">Открыть ${esc(confirmedInit.id)} →</button>`
                : `<span style="font-size:11.5px;color:var(--quiet)">${
                    p.needsClarification
                      ? "Опишите ожидаемое поведение ниже или подтвердите черновик."
                      : "Задачи создаются только после подтверждения."
                  }</span>
                   <button type="button" class="btn primary" data-confirm-proposal="${esc(chat.id)}">${icon("tick")}Подтвердить и создать задачи</button>`
            }
          </div>
        </section>`;
    }

    // Helpful non-intrusive suggestion chips only when relevant
    const suggestions = [];
    if (isSpace && chat.messages.length === 0) {
      suggestions.push(
        "Как до запуска показать, что пакет maister-plugins требует более новую версию maister, и указать минимальную совместимую версию?",
      );
    } else if (
      isSpace &&
      chat.draftProposal?.subjectKind === "min_version" &&
      !chat.linkedInitiativeId &&
      chat.draftProposal.revision === 1
    ) {
      suggestions.push(
        "Для пакета atlas минимальная версия 4.2. Старые запуски остаются доступны только для просмотра.",
      );
    } else if (hasPayPreview) {
      suggestions.push("Показывать суммы в тысячах");
    }

    const ctxLabel = isSpace
      ? `Пространство · ${sp.name} (maister + maister-plugins)`
      : isProject
        ? `Проект · ${pr.name}`
        : "Без привязки · привязать…";

    container.innerHTML = `
      <div class="contextbar">
        <div class="contextbar-titles">
          <div class="contextbar-crumb">${crumbHtml}</div>
          <h1>${esc(chat.title)}</h1>
        </div>
        <div class="contextbar-actions">
          ${
            chat.linkedInitiativeId
              ? `<button type="button" class="btn sm" data-nav="product/initiative/${esc(chat.linkedInitiativeId)}">Инициатива ${esc(chat.linkedInitiativeId)} →</button>`
              : isUnbound
                ? `<button type="button" class="btn sm" data-action="open-bind-modal" data-chat-id="${esc(chat.id)}">${icon("link")}Привязать…</button>`
                : ""
          }
        </div>
      </div>

      <div class="panes ${chatPreviewOpen && hasPayPreview ? "show-preview" : "solo"}">
        <section class="chat-pane" aria-label="Беседа">
          <div class="panehead">
            <span class="ptitle">${icon("chat")}Беседа</span>
            <div style="display:flex;align-items:center;gap:6px">
              ${!archived && chat.messages.length ? `<button type="button" class="tool" data-archive-chat="${esc(chat.id)}">${icon("archive")}В архив</button>` : ""}
              ${hasPayPreview ? `<button type="button" class="tool" data-action="toggle-chat-preview">${icon("eye")}Макет</button>` : ""}
            </div>
          </div>

          <div class="chat-history" id="chat-history">
            <div class="thread">
              ${
                chat.messages.length
                  ? chat.messages
                      .map((m) => {
                        const highlighted =
                          state.route.highlightMsg && state.route.highlightMsg === m.id;
                        return `
                          <article class="turn ${m.role === "human" ? "human" : ""} ${highlighted ? "highlighted" : ""}" data-msg-id="${esc(m.id)}">
                            <div class="who">
                              ${icon(m.role === "human" ? "user" : "book")}
                              <b>${m.role === "human" ? "Вы" : "Библиотекарь"}</b>
                              <time>${esc(m.time)}</time>
                            </div>
                            <p>${esc(m.text)}</p>
                            ${
                              m.createdReceipt
                                ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">
                                    <button type="button" class="key init-key" data-nav="product/initiative/${esc(m.createdReceipt.initId)}">${esc(m.createdReceipt.initId)}</button>
                                    ${m.createdReceipt.tasks.map((tk) => `<button type="button" class="key" data-open-task="${esc(tk.id)}">${esc(tk.id)} · ${esc(tk.repo)}</button>`).join("")}
                                  </div>`
                                : ""
                            }
                            ${m.hasArtifact ? `<button type="button" class="btn sm" style="margin-top:8px" data-action="toggle-chat-preview">${icon("eye")}Открыть экран периода</button>` : ""}
                          </article>`;
                      })
                      .join("")
                  : `<p style="padding:16px 2px;color:var(--quiet)">${
                      isSpace
                        ? `Задайте вопрос по репозиториям maister и maister-plugins — Библиотекарь ответит здесь же и подготовит черновик инициативы.`
                        : isProject
                          ? `Опишите задачу или вопрос по проекту «${esc(pr.name)}».`
                          : "Свободная беседа без привязки к пространству или проекту."
                    }</p>`
              }
              ${proposalHtml}
            </div>
          </div>

          <div class="chat-compose">
            ${
              archived
                ? `<div class="decision-strip"><div class="decision-item"><span>Беседа в архиве.</span><button type="button" class="btn sm" data-restore-chat="${esc(chat.id)}">${icon("restore")}Восстановить</button></div></div>`
                : `
                ${
                  suggestions.length
                    ? `<div class="suggestions">${suggestions.map((s) => `<button type="button" class="suggest" data-chat-suggest="${esc(s)}">${icon("spark")}<span>${esc(s)}</span></button>`).join("")}</div>`
                    : ""
                }
                <form id="chat-form" class="write-box" data-chat-id="${esc(chat.id)}">
                  <textarea id="chat-draft" aria-label="Сообщение" placeholder="${
                    isSpace && chat.draftProposal && !chat.linkedInitiativeId
                      ? "Уточнить предложение в этом же диалоге…"
                      : "Напишите вопрос или уточнение…"
                  }">${esc(chat.draft || "")}</textarea>
                  <div class="write-foot">
                    <button type="button" class="ctx-chip" ${isUnbound ? `data-action="open-bind-modal" data-chat-id="${esc(chat.id)}"` : isSpace ? `data-nav="product/space/${esc(sp.id)}"` : `data-nav="product/project/${esc(pr.id)}"`}>
                      ${icon(isSpace ? "space" : isProject ? "folder" : "link")}
                      <span class="cut">${esc(ctxLabel)}</span>
                    </button>
                    <button type="submit" class="send-btn" id="chat-send-btn" aria-label="Отправить" ${chat.draft?.trim() ? "" : "disabled"}>${icon("send")}</button>
                  </div>
                </form>`
            }
          </div>

          <div class="chat-meta">
            <span>Раннер <b>${esc(chat.runner)}</b></span>
          </div>
        </section>

        <section class="preview-pane" aria-label="Превью">
          <div class="panehead">
            <span class="ptitle">
              <button type="button" class="icon" data-action="toggle-chat-preview" aria-label="Закрыть превью">${icon("close")}</button>
              ${icon("eye")}Превью
            </span>
          </div>
          <div class="preview-canvas">
            <iframe id="chat-preview-frame" sandbox="allow-same-origin" title="Превью"></iframe>
          </div>
        </section>
      </div>`;

    if (chatPreviewOpen && hasPayPreview) {
      const f = $("chat-preview-frame");
      if (f) f.srcdoc = MODEL.buildPayPreviewHtml(chat.payView || { compact: false });
    }
  }

  // 4) Initiative Detail & Acceptance Screen (Strict Identity + Revision Binding!)
  function renderProductInitiative(container, initId) {
    const init = getInitiative(initId);
    if (!init) {
      navigate("product", "space", "maister-platform");
      return;
    }

    const meta = initiativeStatusMeta(init);
    const e = init.engineering;
    const acc = init.acceptance;
    const verifiedCurrent =
      acc.status === "ready" && e.verifiedAtRev === init.revision;
    const isAccepted = acc.status === "accepted";
    const tasks = init.taskIds.map(getTask).filter(Boolean);
    const byRepo = [
      { id: "maister", tasks: tasks.filter((t) => t.projectId === "maister") },
      { id: "maister-plugins", tasks: tasks.filter((t) => t.projectId === "maister-plugins") },
    ];
    const previewMode = state.previewModes[init.id] || "old";

    const originHref = init.originChatId
      ? `data-open-origin="${esc(init.originChatId)}::${esc(init.originMessageId || "")}"`
      : "";

    // Plain-language product consequences & single obvious next step
    let statusStripHtml = "";
    if (!isAccepted && !verifiedCurrent) {
      let consequence = "";
      let demoBtnLabel = "";
      if (acc.status === "rework") {
        consequence = `Возвращено на доработку (v${init.revision}): «${acc.reworkComment}». После правок требуется повторная проверка.`;
        demoBtnLabel = `Демо: команда перепроверила v${init.revision}`;
      } else if (e.phase === "in_progress") {
        consequence = "Частичная готовность: задача в maister выполняется, задачи в maister-plugins ждут контракт.";
        demoBtnLabel = "Демо: команда собрала ветки";
      } else if (e.phase === "no_safe_order") {
        consequence =
          "Выпуск безопасно удержан: обновление пока нельзя выложить по частям без нарушения работы старых пакетов.";
        demoBtnLabel = "Демо: команда завершила выкладку";
      } else if (e.phase === "target_error") {
        consequence =
          "Частичная готовность: проверка в ядре готова, но совместная проверка с пакетом не прошла — выпуск безопасно удержан.";
        demoBtnLabel = "Демо: команда завершила выкладку";
      } else {
        consequence = "Совместимость подтверждена, выполняется пошаговая выкладка.";
        demoBtnLabel = "Демо: команда завершила выкладку";
      }

      statusStripHtml = `
        <section class="accept-box gated">
          <div>
            <span class="pill ${e.phase === "no_safe_order" ? "danger" : "warn"}">${esc(meta.label)} · v${init.revision}</span>
            <p style="font-size:13px;color:var(--ink-2);margin-top:8px;overflow-wrap:anywhere">${esc(consequence)}</p>
          </div>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px">
            <button type="button" class="btn good" disabled title="Приёмка станет доступна после проверки текущей редакции v${init.revision}">${icon("tick")}Принять</button>
            <button type="button" class="btn demo-sim" data-demo-advance="${esc(init.id)}">${esc(demoBtnLabel)}</button>
            <button type="button" class="btn ghost sm" data-eng-space="${esc(init.id)}">Инженерная проверка →</button>
          </div>
        </section>`;
    } else if (verifiedCurrent) {
      statusStripHtml = `
        <section class="accept-box">
          <div>
            <span class="pill good">${icon("tick")}Проверено по редакции v${init.revision}</span>
            <h2 style="font-size:15.5px;font-weight:630;margin-top:6px">Приёмка общего результата</h2>
            <p style="font-size:12.5px;color:var(--body);margin-top:3px">Согласованные критерии (v${init.revision}) подтверждены по обоим репозиториям.</p>
          </div>
          <label class="field">
            <span>Комментарий к приёмке (необязательно)</span>
            <input type="text" id="accept-note-input" placeholder="Например: поведение до запуска и режим старых запусков проверены">
          </label>
          <div style="display:flex;flex-wrap:wrap;gap:8px">
            <button type="button" class="btn good" data-accept-init="${esc(init.id)}">${icon("tick")}Принять</button>
            <button type="button" class="btn" data-open-rework="${esc(init.id)}">Вернуть на доработку</button>
          </div>
        </section>`;
    } else {
      statusStripHtml = `
        <section class="accept-box accepted">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="pill good">${icon("tick")}Принято · v${acc.acceptedRev || init.revision}</span>
              <span class="mono" style="font-size:11px;color:var(--quiet)">${esc(acc.acceptedAt || "")} · АК</span>
            </div>
            <button type="button" class="btn sm" data-open-rework="${esc(init.id)}">Вернуть на доработку</button>
          </div>
          <p style="font-size:13px;color:var(--ink-2)">${esc(acc.note)}</p>
        </section>`;
    }

    const showPreview = verifiedCurrent || isAccepted;
    const previewHtml = showPreview
      ? `<section class="outcome-preview-box" aria-label="Предпросмотр общего результата">
          <div class="outcome-preview-bar">
            <span>${icon("eye")} Общий результат · v${init.revision}</span>
            ${
              init.subjectKind === "min_version"
                ? `<div class="segmented" role="group" aria-label="Среда предпросмотра">
                    <button type="button" data-preview-mode="${esc(init.id)}::old" aria-pressed="${previewMode === "old"}">На старой (${esc(init.facts.oldPlatformVersion)})</button>
                    <button type="button" data-preview-mode="${esc(init.id)}::compatible" aria-pressed="${previewMode === "compatible"}">На совместимой (${esc(init.facts.minVersion)})</button>
                  </div>`
                : `<span class="pill good">v${init.revision}</span>`
            }
          </div>
          <iframe class="outcome-preview-frame" id="init-outcome-frame" sandbox="allow-same-origin" title="Предпросмотр результата ${esc(init.id)}"></iframe>
        </section>`
      : "";

    const criteriaHtml = `
      <section aria-label="Согласованные критерии">
        <h2 class="section-h2">${icon("tick")}Согласованные критерии (v${init.revision})</h2>
        <div style="display:grid;gap:7px">
          ${init.criteria
            .map((c) => {
              const met = verifiedCurrent || isAccepted;
              return `
                <div class="check-row ${met ? "met" : e.phase === "target_error" || e.phase === "no_safe_order" ? "warn" : ""}">
                  <span class="check-mark">${icon(met ? "tick" : "clock")}</span>
                  <div class="check-body">
                    <b>${esc(c.text)}${c.addedAtRev > 1 ? `<span class="criteria-tag">v${c.addedAtRev}</span>` : ""}</b>
                    <p>${met ? `Подтверждено в проверке редакции v${init.revision}.` : "Ожидает завершения и проверки обоих репозиториев."}</p>
                  </div>
                </div>`;
            })
            .join("")}
        </div>
      </section>`;

    container.innerHTML = `
      <div class="scroll-view">
        <header class="work-top">
          <div class="work-top-main">
            <div class="project-kicker">
              <button type="button" class="kicker-link" data-nav="product/space/maister-platform">${icon("space")}Платформа MAIster</button>
              <span>/</span>
              <span class="key init-key">${esc(init.id)}</span>
              <span class="key">v${init.revision}</span>
            </div>
            <h1>${esc(init.title)}</h1>
            <p class="work-subtitle">${esc(init.goal)}</p>
          </div>
          <div class="work-top-actions">
            ${originHref ? `<button type="button" class="btn sm" ${originHref}>${icon("chat")}Исходная беседа</button>` : ""}
          </div>
        </header>

        <div class="work-single">
          ${showPreview ? previewHtml + statusStripHtml + criteriaHtml : statusStripHtml + criteriaHtml}

          <details class="quiet-disclosure" ${!showPreview ? "open" : ""}>
            <summary>
              <span class="board-summary-title">${icon("folder")}Связанные задачи в репозиториях <span class="work-count">${tasks.length}</span></span>
              ${icon("chev", "i chev")}
            </summary>
            <div class="disclosure-body" style="padding-top:12px">
              <div class="contrib-grid">
                ${byRepo
                  .map(({ id, tasks: rTasks }) => {
                    const p = getProject(id);
                    return `
                      <div class="contrib-box">
                        <div class="contrib-head">
                          <button type="button" class="contrib-head-left" data-nav="product/project/${esc(id)}">${icon("folder")}<span>${esc(p.name)}</span></button>
                          <button type="button" class="btn sm ghost" data-nav="product/project/${esc(id)}">В проект →</button>
                        </div>
                        <div style="display:grid;gap:6px">
                          ${rTasks
                            .map(
                              (t) => `
                              <button type="button" class="kanban-card" data-open-task="${esc(t.id)}">
                                <div class="kanban-card-meta">
                                  <span class="key">${esc(t.id)}</span>
                                  ${t.stage === "Promoted" ? `<span class="pill good">${icon("tick")}Готово</span>` : renderHumanSignal(t)}
                                </div>
                                <b style="font-weight:580;color:var(--ink)">${esc(t.title)}</b>
                                <small style="font-size:11px;color:var(--quiet)">${esc(t.activity)}</small>
                              </button>`,
                            )
                            .join("")}
                        </div>
                      </div>`;
                  })
                  .join("")}
              </div>
            </div>
          </details>
        </div>
      </div>`;

    if (showPreview) {
      const f = $("init-outcome-frame");
      if (f) f.srcdoc = MODEL.buildOutcomePreviewHtml(init, previewMode);
    }
  }

  // ── Engineering Views (Desk, Portfolio, Project, Space 2×2 Matrix) ──
  const STAGE_META = {
    Executing: { label: "В работе", pill: "accent" },
    WaitingOnHuman: { label: "Ждёт ответа", pill: "needs" },
    Review: { label: "На проверке", pill: "blue" },
    Queued: { label: "В очереди", pill: "" },
    Crashed: { label: "Сбой", pill: "danger" },
    Promoted: { label: "Завершена", pill: "good" },
    Ready: { label: "Готова", pill: "" },
  };

  function renderEngineeringDesk(container) {
    const inFlightStages = ["Executing", "WaitingOnHuman", "Review", "Queued", "Crashed"];
    const inFlight = state.tasks.filter((t) => inFlightStages.includes(t.stage));
    const counts = Object.fromEntries(
      inFlightStages.map((st) => [st, inFlight.filter((t) => t.stage === st).length]),
    );
    const filter = state.deskStageFilter;
    const visible = filter ? inFlight.filter((t) => t.stage === filter) : inFlight;
    const groups = ["maister", "maister-plugins", "pay", "club"]
      .map((pid) => ({ project: getProject(pid), rows: visible.filter((t) => t.projectId === pid) }))
      .filter((g) => g.rows.length > 0);

    const focus = engineeringFocusInitiative();
    let stripBadge = { cls: "accent", text: "Контур maister ↔ maister-plugins" };
    let hasConflict = false;
    if (focus && focus.acceptance.status !== "accepted") {
      const ph = focus.engineering.phase;
      if (ph === "no_safe_order") {
        stripBadge = { cls: "danger", text: `${focus.id}: нет безопасного порядка выкладки (удержано)` };
        hasConflict = true;
      } else if (ph === "target_error") {
        stripBadge = { cls: "danger", text: `${focus.id}: ошибка целевой пары (удержано)` };
        hasConflict = true;
      } else if (ph === "compatible") {
        stripBadge = { cls: "good", text: `${focus.id}: 2×2 совместимо · порядок выкладки открыт` };
      } else {
        stripBadge = { cls: "needs", text: `${focus.id}: ветки в работе` };
      }
    }

    container.innerHTML = `
      <div class="scroll-view">
        <div class="eng-page">
          <header>
            <div class="eng-eyebrow">Главная</div>
            <h1 class="eng-h1">Рабочий стол</h1>
          </header>

          <section aria-label="Сейчас">
            <div class="eng-section-head"><h2>Сейчас</h2></div>
            <div class="now-tiles">
              ${inFlightStages
                .map(
                  (st) => `
                  <button type="button" class="now-tile" data-desk-stage="${st}" aria-pressed="${filter === st}">
                    <strong>${counts[st]}</strong>
                    <span>${esc(STAGE_META[st].label)}</span>
                  </button>`,
                )
                .join("")}
            </div>
          </section>

          <section class="desk-space-strip ${hasConflict ? "has-conflict" : ""}" aria-label="Координация пространства">
            <div class="desk-space-strip-left">
              ${icon("space")}
              <b>Платформа MAIster</b>
              <span class="key repo-key">maister ↔ maister-plugins</span>
              <span class="pill ${stripBadge.cls}">${esc(stripBadge.text)}</span>
            </div>
            <button type="button" class="btn primary sm" data-nav="engineering/space/maister-platform">Открыть пространство →</button>
          </section>

          <section aria-label="В работе">
            <div class="eng-section-head">
              <h2>В работе</h2>
              <span class="mono" style="font-size:11px;color:var(--mute)">${visible.length}</span>
              ${filter ? `<button type="button" class="btn sm" data-desk-stage="">Сбросить фильтр</button>` : ""}
            </div>
            ${renderWorkRowsTable(groups, true)}
          </section>
        </div>
      </div>`;
  }

  function renderWorkRowsTable(groups, expandable) {
    if (!groups.length) {
      return `<div class="init-card"><p style="color:var(--quiet)">На выбранном этапе сейчас ничего нет.</p></div>`;
    }
    return `
      <div class="work-table-wrap">
        <table class="work-table">
          <thead>
            <tr>
              <th>Ключ</th>
              <th>Задача</th>
              <th>Этап</th>
              <th class="col-sm-hide">Связи</th>
              <th class="col-md-hide">Раннер</th>
              <th>Действие</th>
            </tr>
          </thead>
          ${groups
            .map(({ project, rows }) => {
              const sp = project.spaceId ? getSpace(project.spaceId) : null;
              return `
                <tbody>
                  <tr class="group-row">
                    <th colspan="6">
                      <div class="group-row-inner">
                        <button type="button" class="group-project-link" data-nav="engineering/project/${esc(project.id)}">${esc(project.name)}</button>
                        ${sp ? `<button type="button" class="space-context-chip" data-nav="engineering/space/${esc(sp.id)}">${icon("space")}<span>${esc(sp.name)} ↗</span></button>` : ""}
                      </div>
                    </th>
                  </tr>
                  ${rows
                    .map((t) => {
                      const sm = STAGE_META[t.stage] || { label: t.stage, pill: "" };
                      const open = Boolean(state.expandedDeskRows[t.id]);
                      const pending = activeBlockerIds(t);
                      const depInfo = pending.length
                        ? `Ждёт ${pending.join(", ")}`
                        : t.blocks?.length
                          ? `Блокирует ${t.blocks.join(", ")}`
                          : t.dependsOn?.length
                            ? `${t.dependsOn.join(", ")} ✓`
                            : "—";
                      return `
                        <tr class="data-row" ${expandable ? `data-expand-row="${esc(t.id)}" tabindex="0" aria-expanded="${open}"` : ""}>
                          <td><button type="button" class="key" data-open-task="${esc(t.id)}">${esc(t.id)}</button></td>
                          <td style="font-weight:560;color:var(--ink)">
                            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                              <span>${esc(t.title)}</span>
                              ${t.initiativeId ? `<span class="key init-key">${esc(t.initiativeId)}</span>` : ""}
                            </div>
                          </td>
                          <td><span class="pill ${sm.pill}">${esc(sm.label)}</span></td>
                          <td class="col-sm-hide" style="font-size:11.5px;color:var(--quiet)">${esc(depInfo)}</td>
                          <td class="col-md-hide mono" style="font-size:11px;color:var(--quiet)">${esc(t.runner || "—")}</td>
                          <td>
                            ${
                              t.stage === "Crashed" && t.initiativeId
                                ? `<button type="button" class="btn sm danger" data-eng-space="${esc(t.initiativeId)}">Матрица 2×2</button>`
                                : `<button type="button" class="btn sm" data-open-task="${esc(t.id)}">Открыть</button>`
                            }
                          </td>
                        </tr>
                        ${
                          expandable && open
                            ? `<tr class="expand-row"><td colspan="6">${renderDeskExpandedPanel(t)}</td></tr>`
                            : ""
                        }`;
                    })
                    .join("")}
                </tbody>`;
            })
            .join("")}
        </table>
      </div>`;
  }

  function renderDeskExpandedPanel(t) {
    if (t.hitlQuestion && !t.hitlQuestion.answered) {
      return `
        <div class="hitl-inline">
          <b>${esc(t.id)}: ${esc(t.hitlQuestion.prompt)}</b>
          <div class="hitl-options">
            ${t.hitlQuestion.options.map((o) => `<button type="button" class="btn primary sm" data-answer-hitl="${esc(t.id)}::${esc(o.id)}">${esc(o.label)}</button>`).join("")}
          </div>
        </div>`;
    }
    return `
      <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:var(--ink-2)">
        <span>${esc(t.activity)}</span>
        ${t.initiativeId ? `<button type="button" class="btn sm primary" data-eng-space="${esc(t.initiativeId)}">Совместимость и выкладка →</button>` : `<button type="button" class="btn sm" data-open-task="${esc(t.id)}">Задача</button>`}
      </div>`;
  }

  function renderEngineeringPortfolio(container) {
    const projects = Object.values(state.projects);
    container.innerHTML = `
      <div class="scroll-view">
        <div class="eng-page">
          <header>
            <div class="eng-eyebrow">Портфолио · ${projects.length} проектов</div>
            <h1 class="eng-h1">Проекты</h1>
          </header>
          <div class="portfolio-grid">
            ${projects
              .map((p) => {
                const sp = p.spaceId ? getSpace(p.spaceId) : null;
                const active = projectTasks(p.id).filter(
                  (t) => t.stage === "Executing" || t.stage === "WaitingOnHuman",
                ).length;
                return `
                  <article class="portfolio-card">
                    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:8px">
                      <div>
                        <h2 style="font-size:17px;font-weight:650"><button type="button" data-nav="engineering/project/${esc(p.id)}">${esc(p.name)}</button></h2>
                        <div class="mono" style="font-size:11px;color:var(--quiet);margin-top:2px">${esc(p.repoPath)} · ${esc(p.currentVersion)}</div>
                      </div>
                      <span class="pill ${active ? "accent" : ""}">${active ? "running" : "idle"}</span>
                    </div>
                    ${sp ? `<div><button type="button" class="space-context-chip" data-nav="engineering/space/${esc(sp.id)}">${icon("space")}<span>${esc(sp.name)} ↗</span></button></div>` : ""}
                    <div style="display:flex;justify-content:flex-end">
                      <button type="button" class="btn sm" data-nav="engineering/project/${esc(p.id)}">Открыть доску →</button>
                    </div>
                  </article>`;
              })
              .join("")}
          </div>
        </div>
      </div>`;
  }

  function renderEngineeringProject(container, projectId, activeTab) {
    const p = getProject(projectId);
    if (!p) return;
    const sp = p.spaceId ? getSpace(p.spaceId) : null;
    const tasks = projectTasks(projectId);
    const lanes = [
      { key: "backlog", label: "Бэклог" },
      { key: "queued", label: "Подготовка" },
      { key: "working", label: "В производстве" },
      { key: "review", label: "На ревью" },
      { key: "done", label: "Готово" },
    ]
      .map((l) => ({ ...l, items: tasks.filter((t) => t.productGroup === l.key) }))
      .filter((l) => l.items.length > 0);

    container.innerHTML = `
      <div class="scroll-view">
        <div class="eng-page">
          <header class="eng-project-header">
            <div style="min-width:0;flex:1">
              <div class="project-kicker" style="margin-bottom:4px">
                <button type="button" class="kicker-link" data-nav="engineering/projects">Проекты</button>
                ${sp ? `<span>/</span><button type="button" class="kicker-link" style="margin-left:0" data-nav="engineering/space/${esc(sp.id)}">${icon("space")}${esc(sp.name)}</button>` : ""}
              </div>
              <h1 class="eng-h1">${esc(p.name)}</h1>
              <div class="eng-counts">
                <span class="pill">Версия: ${esc(p.currentVersion)}</span>
                ${sp ? `<button type="button" class="space-context-chip" data-nav="engineering/space/${esc(sp.id)}">${icon("space")}<span>${esc(sp.name)} · 2×2 и выкладка →</span></button>` : ""}
              </div>
            </div>
            <button type="button" class="btn sm" data-nav="product/project/${esc(p.id)}">Продуктовый вид</button>
          </header>

          <div class="kanban-grid" style="border:1px solid var(--line);border-radius:12px;background:var(--paper-warm)">
            ${lanes
              .map(
                (l) => `
                <section class="kanban-lane">
                  <h3>${esc(l.label)} <span class="work-count">${l.items.length}</span></h3>
                  ${l.items
                    .map((t) => {
                      const cls =
                        t.stage === "Crashed"
                          ? "blocked"
                          : t.phase === "needs"
                            ? "needs"
                            : t.stage === "Promoted"
                              ? "done"
                              : "";
                      return `
                        <button type="button" class="eng-flight-card ${cls}" data-open-task="${esc(t.id)}">
                          <div style="display:flex;justify-content:space-between;gap:6px"><span class="key">${esc(t.id)}</span><span class="mono" style="font-size:10px;color:var(--quiet)">${esc(t.since)}</span></div>
                          <b style="font-size:12.5px;color:var(--ink);font-weight:590">${esc(t.title)}</b>
                          <div style="display:flex;flex-wrap:wrap;gap:4px">
                            <span class="key">${esc(t.flow || "flow")}</span>
                            ${t.initiativeId ? `<span class="key init-key">${esc(t.initiativeId)}</span>` : ""}
                          </div>
                          ${renderSpine(t)}
                        </button>`;
                    })
                    .join("")}
                </section>`,
              )
              .join("")}
          </div>
        </div>
      </div>`;
  }

  // Engineering Space View — Full 2×2 Matrix, Target Error, "No Safe Release Order", Safe Hold & Re-check
  function renderEngineeringSpace(container, spaceId) {
    const sp = getSpace(spaceId);
    if (!sp) return;
    const allInits = spaceInitiatives(spaceId);
    const init = engineeringFocusInitiative();

    if (!init) {
      container.innerHTML = `<div class="scroll-view"><div class="eng-page"><h1 class="eng-h1">${esc(sp.name)}</h1><p style="color:var(--quiet)">Нет инициатив для проверки.</p></div></div>`;
      return;
    }

    const e = init.engineering;
    const matrix = MODEL.compute2x2Matrix(init);
    const rs = e.releaseSteps;

    // Order & Safe Hold panel
    let orderActionsHtml = "";
    if (e.phase === "in_progress") {
      orderActionsHtml = `<button type="button" class="btn primary sm" data-eng-run-checks="${esc(init.id)}">Собрать кандидаты и запустить 2×2</button>`;
    } else if (e.phase === "no_safe_order") {
      orderActionsHtml = `
        <button type="button" class="btn primary sm" data-eng-fix="${esc(init.id)}::core_compat">${icon("tick")}Починить совместимость ядра и перепроверить</button>
        <button type="button" class="btn sm" data-eng-fix="${esc(init.id)}::both">Исправить оба и перепроверить</button>
        <button type="button" class="btn sm" data-eng-hold="${esc(init.id)}">${e.held ? "Удержание активно ✓" : "Безопасно удержать"}</button>`;
    } else if (e.phase === "target_error") {
      orderActionsHtml = `
        <button type="button" class="btn primary sm" data-eng-fix="${esc(init.id)}::target_pair">${icon("tick")}Исправить целевую пару и перепроверить</button>
        <button type="button" class="btn sm" data-eng-hold="${esc(init.id)}">${e.held ? "Удержание активно ✓" : "Безопасно удержать"}</button>
        <button type="button" class="btn ghost sm" data-eng-sim-fail="${esc(init.id)}::no_safe_order">Смоделировать «нет безопасного порядка»</button>`;
    } else {
      orderActionsHtml = `
        ${rs.verify === "done" ? `<button type="button" class="btn good sm" data-nav="product/initiative/${esc(init.id)}">${icon("tick")}Открыть приёмку ${esc(init.id)} →</button>` : ""}
        <button type="button" class="btn ghost sm" data-eng-sim-fail="${esc(init.id)}::target_error">Смоделировать ошибку целевой пары</button>
        <button type="button" class="btn ghost sm" data-eng-sim-fail="${esc(init.id)}::no_safe_order">Смоделировать «нет безопасного порядка»</button>`;
    }

    const panelTone =
      matrix.allowedOrder === "none" || matrix.allowedOrder === "blocked_target"
        ? "danger"
        : matrix.allowedOrder === "core_first"
          ? "ready"
          : "";

    container.innerHTML = `
      <div class="scroll-view">
        <div class="eng-page">
          <header class="eng-project-header">
            <div style="min-width:0;flex:1">
              <div class="project-kicker" style="margin-bottom:4px">
                <button type="button" class="kicker-link" data-nav="engineering/desk">${icon("back")}Рабочий стол</button>
                <span>/</span>
                ${icon("space")}
                <span>Инженерный вид пространства</span>
              </div>
              <h1 class="eng-h1">${esc(sp.name)}</h1>
              <div class="eng-counts">
                <button type="button" class="btn sm" data-nav="engineering/project/maister">${icon("folder")}maister ↗</button>
                <button type="button" class="btn sm" data-nav="engineering/project/maister-plugins">${icon("folder")}maister-plugins ↗</button>
                ${
                  allInits.length > 1
                    ? `<select id="eng-init-select" aria-label="Выбрать инициативу" style="padding:4px 8px;border-radius:7px;border:1px solid var(--rim);background:var(--paper-warm);font-size:11.5px;max-width:100%;min-width:0">
                        ${allInits.map((i) => `<option value="${esc(i.id)}" ${i.id === init.id ? "selected" : ""}>${esc(i.id)} · ${esc(i.title.slice(0, 44))} (v${i.revision})</option>`).join("")}
                      </select>`
                    : `<span class="key init-key">${esc(init.id)} · v${init.revision}</span>`
                }
              </div>
            </div>
            <button type="button" class="btn sm" data-nav="product/initiative/${esc(init.id)}">Продуктовый вид ${esc(init.id)}</button>
          </header>

          <section aria-label="Матрица совместимости 2 на 2">
            <div class="eng-section-head">
              <h2>Матрица совместимости 2×2 · ${esc(init.id)} (v${init.revision})</h2>
              <span class="mono" style="font-size:11px;color:var(--mute)">старое/новое ядро × старый/новый пакет</span>
            </div>
            <div class="matrix-2x2">
              ${matrix.cells
                .map(
                  (cell) => `
                  <article class="matrix-cell ${cell.state}">
                    <div class="matrix-cell-head">
                      <div>
                        <div class="matrix-cell-kicker">${esc(cell.kicker)}</div>
                        <div class="matrix-cell-pair">${esc(cell.pair)}</div>
                      </div>
                      <span class="pill ${cell.state === "pass" ? "good" : cell.state === "fail" ? "danger" : cell.state === "guarded" ? "warn" : ""}">${esc(cell.badge)}</span>
                    </div>
                    <p>${esc(cell.detail)}</p>
                    ${
                      cell.diff
                        ? `<pre class="compat-diff">${cell.diff
                            .split("\n")
                            .map((line) =>
                              line.startsWith("-")
                                ? `<span class="diff-del">${esc(line)}</span>`
                                : `<span class="diff-add">${esc(line)}</span>`,
                            )
                            .join("")}</pre>`
                        : ""
                    }
                  </article>`,
                )
                .join("")}
            </div>
          </section>

          <section class="order-panel ${panelTone}" aria-label="Порядок выкладки и безопасное удержание">
            <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="pill ${matrix.allowedOrder === "core_first" ? "good" : matrix.allowedOrder === "pending" ? "" : "danger"}">${
                  matrix.allowedOrder === "core_first"
                    ? "Допустимый порядок: maister → maister-plugins"
                    : matrix.allowedOrder === "none"
                      ? "Нет безопасного порядка выкладки"
                      : matrix.allowedOrder === "blocked_target"
                        ? "Удержано · ошибка целевой пары"
                        : "Ожидает проверки 2×2"
                }</span>
                ${e.held ? `<span class="pill warn">${icon("shield")}Безопасное удержание</span>` : ""}
              </div>
              <span class="mono" style="font-size:11px;color:var(--quiet)">Проверено для: ${e.verifiedAtRev ? "v" + e.verifiedAtRev : "—"} / текущая v${init.revision}</span>
            </div>
            <p style="font-size:12.5px;color:var(--ink-2)">${esc(matrix.orderText)}</p>
            <div style="display:flex;flex-wrap:wrap;gap:8px">${orderActionsHtml}</div>

            <div class="release-steps">
              <div class="release-step ${rs.core}">
                <span class="step-num">${rs.core === "done" ? "✓" : "1"}</span>
                <div>
                  <b>Выпустить ${esc(e.newCoreLabel)}</b>
                  <p style="font-size:11.5px;color:var(--quiet);margin-top:2px">Первый шаг выкладки — безопасно только при зелёной паре «${esc(e.newCoreLabel)} × ${esc(e.oldPkgLabel)}».</p>
                </div>
                ${
                  rs.core === "done"
                    ? `<span class="pill good">${icon("tick")}Выпущено</span>`
                    : `<button type="button" class="btn primary sm" data-eng-release="${esc(init.id)}::core" ${rs.core !== "ready" ? "disabled" : ""}>${rs.core === "ready" ? "Выпустить ядро" : "Удержано"}</button>`
                }
              </div>

              <div class="release-step ${rs.plugins}">
                <span class="step-num">${rs.plugins === "done" ? "✓" : "2"}</span>
                <div>
                  <b>Опубликовать ${esc(e.newPkgLabel)}</b>
                  <p style="font-size:11.5px;color:var(--quiet);margin-top:2px">Второй шаг — заблокирован до выхода ${esc(e.newCoreLabel)}.</p>
                </div>
                ${
                  rs.plugins === "done"
                    ? `<span class="pill good">${icon("tick")}Опубликовано</span>`
                    : `<button type="button" class="btn primary sm" data-eng-release="${esc(init.id)}::plugins" ${rs.plugins !== "ready" ? "disabled" : ""}>${rs.plugins === "ready" ? "Опубликовать пакет" : "Заблокировано"}</button>`
                }
              </div>

              <div class="release-step ${rs.verify}">
                <span class="step-num">${rs.verify === "done" ? "✓" : "3"}</span>
                <div>
                  <b>Подтвердить сквозную проверку для v${init.revision}</b>
                  <p style="font-size:11.5px;color:var(--quiet);margin-top:2px">Закрывает проверку согласованных критериев и открывает приёмку PO.</p>
                </div>
                ${
                  rs.verify === "done"
                    ? `<span class="pill good">${icon("tick")}Передано PO</span>`
                    : `<button type="button" class="btn primary sm" data-eng-release="${esc(init.id)}::verify" ${rs.verify !== "ready" ? "disabled" : ""}>${rs.verify === "ready" ? "Подтвердить проверку" : "Ждёт шага 2"}</button>`
                }
              </div>
            </div>
          </section>
        </div>
      </div>`;
  }

  function renderEngineeringWorkPage(container) {
    const groups = ["maister", "maister-plugins", "pay", "club"]
      .map((pid) => ({ project: getProject(pid), rows: projectTasks(pid) }))
      .filter((g) => g.rows.length > 0);
    container.innerHTML = `
      <div class="scroll-view">
        <div class="eng-page">
          <header><div class="eng-eyebrow">Все проекты</div><h1 class="eng-h1">Таблица работ</h1></header>
          ${renderWorkRowsTable(groups, true)}
        </div>
      </div>`;
  }

  function renderInboxView(container, isEng) {
    const items = allPendingDecisions();
    container.innerHTML = `
      <div class="scroll-view">
        <header class="work-top">
          <div class="work-top-main">
            <div class="project-kicker">${icon("inbox")}<span>${isEng ? "Инженерный инбокс" : "Ожидают решения"}</span></div>
            <h1>Инбокс</h1>
          </div>
        </header>
        <div class="work-single">
          ${
            items.length
              ? items
                  .map(
                    (it) => `
                    <article class="init-card">
                      <div class="init-card-head">
                        <div class="init-card-main">
                          <div class="init-card-title">
                            <span class="pill ${it.kind === "acceptance" ? "good" : "needs"}">${it.kind === "draft" ? "Черновик" : it.kind === "acceptance" ? "Приёмка" : "Вопрос"}</span>
                            ${it.scope ? `<span class="key repo-key">${esc(it.scope)}</span>` : ""}
                          </div>
                          <h3 style="margin-top:6px;font-size:15px">${esc(it.title)}</h3>
                          <p class="init-goal">${esc(it.detail)}</p>
                        </div>
                        <button type="button" class="btn primary sm" ${it.nav ? `data-nav="${esc(it.nav)}"` : `data-open-task="${esc(it.taskId)}"`}>${esc(it.actionLabel)}</button>
                      </div>
                    </article>`,
                  )
                  .join("")
              : `<div class="init-card"><p style="color:var(--quiet)">Открытых решений нет.</p></div>`
          }
        </div>
      </div>`;
  }

  function renderActivityView(container) {
    state.activity.forEach((a) => (a.unread = false));
    save();
    container.innerHTML = `
      <div class="scroll-view">
        <header class="work-top">
          <div class="work-top-main">
            <div class="project-kicker">${icon("activity")}<span>События</span></div>
            <h1>Активность</h1>
          </div>
        </header>
        <div class="work-single">
          <section class="work-section">
            ${state.activity
              .map((a) => {
                const scopeName =
                  getSpace(a.scope)?.name || getProject(a.scope)?.name || a.scope;
                const attr = a.target
                  ? a.target.initId
                    ? `data-eng-space="${esc(a.target.initId)}"`
                    : `data-nav="${esc(a.target.mode)}/${esc(a.target.view)}/${esc(a.target.id)}"`
                  : "";
                return `
                  <button type="button" class="overview-row" ${attr}>
                    <span class="key repo-key">${esc(scopeName)}</span>
                    <span class="work-description"><b>${esc(a.actor)}</b><small>${esc(a.text)}</small></span>
                    <time>${esc(a.time)}</time>
                    <span class="go-run">Открыть →</span>
                  </button>`;
              })
              .join("")}
          </section>
        </div>
      </div>`;
    renderLeftRail();
  }

  // ── Top-Right Librarian Panel (Synced to Active Context!) ────
  function renderLibrarian() {
    const panel = $("librarian-panel");
    const isMedium = window.innerWidth <= 1180;
    panel.hidden = !state.librarianOpen;
    if (!state.librarianOpen) return;

    panel.className =
      "librarian-panel" +
      (state.librarianExpanded ? " expanded" : isMedium ? " overlay" : "");
    panel.setAttribute("role", state.librarianExpanded || isMedium ? "dialog" : "complementary");

    const ctx = state.librarianContext || { kind: "project", id: "maister" };
    let ctxLabel = "Общий контекст";
    let ctxCardHtml = "";

    if (ctx.kind === "chat") {
      const ch = getChat(ctx.id);
      ctxLabel = ch ? `Беседа «${ch.title}»` : "Беседа";
      if (ch?.draftProposal && !ch.linkedInitiativeId) {
        const p = ch.draftProposal;
        ctxCardHtml = `
          <div class="lib-context-card">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center">
              <b>Черновик v${p.revision}</b>
              <span class="pill accent">В обсуждении</span>
            </div>
            <div style="color:var(--ink)">${esc(p.title)}</div>
            <div style="color:var(--quiet)">Уточняйте критерии прямо здесь или в основной беседе — они синхронизированы.</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">
              <button type="button" class="btn primary sm" data-confirm-proposal="${esc(ch.id)}">${icon("tick")}Подтвердить и создать задачи</button>
              ${state.route.view !== "chat" || state.route.id !== ch.id ? `<button type="button" class="btn sm" data-nav="product/chat/${esc(ch.id)}">Вернуться в беседу</button>` : ""}
            </div>
          </div>`;
      } else if (ch?.linkedInitiativeId) {
        const init = getInitiative(ch.linkedInitiativeId);
        if (init) {
          ctxCardHtml = renderLibrarianInitSummary(init);
        }
      }
    } else if (ctx.kind === "initiative") {
      const init = getInitiative(ctx.id);
      ctxLabel = init ? `Инициатива ${init.id}` : "Инициатива";
      if (init) ctxCardHtml = renderLibrarianInitSummary(init);
    } else if (ctx.kind === "space") {
      const sp = getSpace(ctx.id);
      ctxLabel = sp ? `Пространство «${sp.name}»` : "Пространство";
      const drafts = pendingDraftChats(ctx.id);
      const active = activeSpaceInitiatives(ctx.id);
      if (drafts.length) {
        ctxCardHtml = `
          <div class="lib-context-card">
            <b>Открытый черновик в пространстве</b>
            <div>${esc(drafts[0].draftProposal.title)} (v${drafts[0].draftProposal.revision})</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">
              <button type="button" class="btn primary sm" data-nav="product/chat/${esc(drafts[0].id)}">Вернуться к обсуждению</button>
              <button type="button" class="btn sm" data-new-chat="space:${esc(ctx.id)}">Новая беседа</button>
            </div>
          </div>`;
      } else if (active.length) {
        ctxCardHtml = renderLibrarianInitSummary(active[0]);
      }
    } else if (ctx.kind === "project") {
      const p = getProject(ctx.id);
      ctxLabel = p ? `Проект ${p.name}` : "Проект";
      const drafts = p?.spaceId ? pendingDraftChats(p.spaceId) : [];
      const active = p?.spaceId ? activeSpaceInitiatives(p.spaceId) : [];
      if (active.length) {
        ctxCardHtml = renderLibrarianInitSummary(active[0]);
      } else if (drafts.length) {
        ctxCardHtml = `
          <div class="lib-context-card">
            <b>Открытое обсуждение в «Платформа MAIster»</b>
            <div>${esc(drafts[0].title)} (v${drafts[0].draftProposal.revision})</div>
            <button type="button" class="btn primary sm" data-nav="product/chat/${esc(drafts[0].id)}">Открыть беседу</button>
          </div>`;
      }
    }

    const activeChat = ctx.kind === "chat" ? getChat(ctx.id) : null;
    const activeSpaceChat =
      activeChat && activeChat.scopeKind === "space" ? activeChat : null;

    // Show the SAME conversation messages when attached to an active chat (never a detached second chat!)
    const threadMessages = activeChat
      ? activeChat.messages.slice(-6)
      : state.librarianNotes.quickThread;

    panel.innerHTML = `
      <header class="lib-head">
        <h2>${icon("book")}Библиотекарь</h2>
        <button type="button" class="tool" data-action="open-lib-memory">${icon("memory")}Память (${state.librarianNotes.memory.length})</button>
        <button type="button" class="icon" data-action="toggle-lib-expand" aria-label="${state.librarianExpanded ? "Свернуть" : "Развернуть"}">${icon(state.librarianExpanded ? "collapse" : "expand")}</button>
        <button type="button" class="icon" data-action="close-librarian" aria-label="Закрыть Библиотекаря">${icon("close")}</button>
        <div class="lib-subject-bar">
          <span class="lib-subject-pill"><span>Контекст:</span><b class="cut">${esc(ctxLabel)}</b></span>
        </div>
      </header>

      <div class="lib-body" role="log" aria-live="polite">
        ${ctxCardHtml}
        ${
          threadMessages.length
            ? threadMessages
                .map(
                  (m) => `
                  <article class="lib-msg ${m.role}">
                    <div class="lib-msg-who">${icon(m.role === "human" ? "user" : "book")}<b>${m.role === "human" ? "Вы" : "Библиотекарь"}</b><time>${esc(m.time)}</time></div>
                    <div class="lib-msg-text" style="white-space:pre-line">${esc(m.text)}</div>
                  </article>`,
                )
                .join("")
            : `<p style="font-size:12px;color:var(--quiet)">${
                activeSpaceChat
                  ? "Напишите уточнение — оно обновит открытую беседу и черновик."
                  : ctx.kind === "space"
                    ? "Задайте вопрос по репозиториям maister и maister-plugins — создастся беседа пространства с черновиком."
                    : "Спросите по текущему контексту или начните беседу пространства."
              }</p>`
        }
      </div>

      <form class="lib-compose" id="lib-form">
        <textarea id="lib-draft" aria-label="Сообщение библиотекарю" placeholder="${
          activeSpaceChat
            ? "Уточнить предложение текущей беседы…"
            : "Спросить Библиотекаря…"
        }">${esc(state.librarianNotes.draft || "")}</textarea>
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">
          <button type="button" class="btn ghost sm" data-new-chat="space:maister-platform">+ Беседа пространства</button>
          <button type="submit" class="btn primary sm" id="lib-send-btn" ${state.librarianNotes.draft?.trim() ? "" : "disabled"}>${icon("send")}Отправить</button>
        </div>
      </form>`;
  }

  function renderLibrarianInitSummary(init) {
    const meta = initiativeStatusMeta(init);
    return `
      <div class="lib-context-card">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center">
          <span class="key init-key">${esc(init.id)} · v${init.revision}</span>
          <span class="pill ${meta.cls}">${esc(meta.label)}</span>
        </div>
        <div style="color:var(--ink);font-weight:580">${esc(init.title)}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          <button type="button" class="btn primary sm" data-nav="product/initiative/${esc(init.id)}">Открыть ${esc(init.id)}</button>
          ${init.originChatId ? `<button type="button" class="btn sm" data-open-origin="${esc(init.originChatId)}::${esc(init.originMessageId || "")}">Исходная беседа</button>` : ""}
        </div>
      </div>`;
  }

  function sendLibrarianMessage(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return;
    state.librarianNotes.draft = "";

    // If Librarian is bound to an active conversation, route directly into THAT conversation (one unified thread!)
    const ctx = state.librarianContext;
    if (ctx?.kind === "chat") {
      const ch = getChat(ctx.id);
      if (ch) {
        sendChatMessage(ch.id, text);
        if (state.route.view !== "chat" || state.route.id !== ch.id) {
          navigate("product", "chat", ch.id);
        }
        return;
      }
    }

    // If on Space view OR asking a cross-repo compatibility question, open a Space conversation directly!
    if (
      ctx?.kind === "space" ||
      MODEL.buildProposalFromQuestion("probe", "p", text).subjectKind === "min_version"
    ) {
      createChatInContext("space", ctx?.kind === "space" ? ctx.id : "maister-platform");
      sendChatMessage(state.route.id, text);
      return;
    }

    // Otherwise answer strictly in the current context (never pulling unrelated topics!)
    state.librarianNotes.quickThread.push({ role: "human", time: nowTime(), text });

    let reply = "";
    if (ctx?.kind === "initiative") {
      const init = getInitiative(ctx.id);
      if (init) {
        const meta = initiativeStatusMeta(init);
        reply = `По инициативе ${init.id} («${init.title}», v${init.revision}): текущий статус — «${meta.label}». Согласованные критерии (${init.criteria.length}): ${init.criteria.map((c) => c.text).join(" · ")}`;
      }
    } else {
      const p = ctx?.kind === "project" ? getProject(ctx.id) : null;
      reply = p
        ? `Учёл вопрос по проекту «${p.name}». Если изменение затрагивает оба репозитория, нажмите «+ Беседа пространства» ниже.`
        : "Учёл ваш вопрос. Нажмите «+ Беседа пространства», чтобы обсудить новую инициативу на два репозитория.";
    }

    state.librarianNotes.quickThread.push({ role: "librarian", time: nowTime(), text: reply });
    save();
    renderLibrarian();
    const lb = document.querySelector(".lib-body");
    if (lb) lb.scrollTop = lb.scrollHeight;
  }

  // ── Modals ───────────────────────────────────────────────────
  function openModal(title, bodyHtml, footHtml = "") {
    const d = $("modal");
    d.innerHTML = `
      <div class="dialog-head">
        <h2 id="dialog-title">${esc(title)}</h2>
        <button type="button" class="icon" data-action="close-modal" aria-label="Закрыть">${icon("close")}</button>
      </div>
      <div class="dialog-body">${bodyHtml}</div>
      ${footHtml ? `<div class="dialog-foot">${footHtml}</div>` : ""}`;
    if (!d.open) d.showModal();
  }

  function openTaskModal(taskId) {
    const t = getTask(taskId);
    if (!t) return;
    const p = getProject(t.projectId);
    const sp = p?.spaceId ? getSpace(p.spaceId) : null;
    const init = t.initiativeId ? getInitiative(t.initiativeId) : null;
    const sm = STAGE_META[t.stage] || { label: t.stage, pill: "" };

    let hitlHtml = "";
    if (t.hitlQuestion && !t.hitlQuestion.answered) {
      hitlHtml = `
        <div class="hitl-inline">
          <b>Требуется ваш ответ</b>
          <p>${esc(t.hitlQuestion.prompt)}</p>
          <div class="hitl-options">
            ${t.hitlQuestion.options.map((o) => `<button type="button" class="btn primary sm" data-answer-hitl="${esc(t.id)}::${esc(o.id)}">${esc(o.label)}</button>`).join("")}
          </div>
        </div>`;
    }

    openModal(
      `${t.id} · ${t.title}`,
      `
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
          <span class="pill ${sm.pill}">${esc(sm.label)}</span>
          <span class="key repo-key">${esc(p.name)}</span>
          ${init ? `<button type="button" class="key init-key" data-nav="product/initiative/${esc(init.id)}" data-close-modal="1">${esc(init.id)} · v${init.revision}</button>` : ""}
        </div>
        <p>${esc(t.activity)}</p>
        ${renderSpine(t)}
        ${hitlHtml}
        ${
          t.dependsOn?.length || t.blocks?.length
            ? `<div style="display:grid;gap:6px;padding:10px 12px;border:1px solid var(--rim);border-radius:8px;background:var(--paper-warm)">
                <b style="font-size:12px;color:var(--ink)">Зависимости</b>
                ${t.dependsOn?.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><span style="color:var(--quiet);font-size:11.5px">Зависит от:</span>${t.dependsOn.map((id) => `<button type="button" class="key" data-open-task="${esc(id)}">${esc(id)}</button>`).join("")}</div>` : ""}
                ${t.blocks?.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><span style="color:var(--quiet);font-size:11.5px">Блокирует:</span>${t.blocks.map((id) => `<button type="button" class="key" data-open-task="${esc(id)}">${esc(id)}</button>`).join("")}</div>` : ""}
              </div>`
            : ""
        }
        <dl class="repo-meta-dl">
          <dt>Репозиторий</dt><dd>${esc(p.repoPath)}</dd>
          <dt>Раннер</dt><dd>${esc(t.runner || "—")}</dd>
        </dl>
      `,
      `
        ${init?.originChatId ? `<button type="button" class="btn" data-open-origin="${esc(init.originChatId)}::${esc(init.originMessageId || "")}" data-close-modal="1">${icon("chat")}Исходная беседа</button>` : ""}
        ${sp ? `<button type="button" class="btn" data-nav="${state.mode}/space/${esc(sp.id)}" data-close-modal="1">${icon("space")}Пространство</button>` : ""}
        <button type="button" class="btn primary" data-action="close-modal">Готово</button>
      `,
    );
  }

  function openReworkModal(initId) {
    const init = getInitiative(initId);
    if (!init) return;
    openModal(
      `Вернуть ${init.id} на доработку`,
      `
        <p>Опишите, что нужно поправить. После возврата версия инициативы обновится (v${init.revision} → v${init.revision + 1}) и потребуется повторная проверка.</p>
        <form id="rework-form" data-init-id="${esc(init.id)}">
          <label class="field">
            <span>Комментарий владельца продукта</span>
            <textarea id="rework-note-input" required placeholder="Например: уточнить текст предупреждения для старой версии"></textarea>
          </label>
          <div class="dialog-foot">
            <button type="button" class="btn" data-action="close-modal">Отмена</button>
            <button type="submit" class="btn danger">Вернуть на доработку</button>
          </div>
        </form>
      `,
    );
  }

  function openArchiveModal() {
    const items = state.archivedChats.map(getChat).filter(Boolean);
    openModal(
      "Архив бесед",
      items.length
        ? items
            .map(
              (c) => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 0;border-bottom:1px solid var(--rim)">
                <span class="cut">${esc(c.title)}</span>
                <button type="button" class="btn sm" data-restore-chat="${esc(c.id)}">${icon("restore")}Восстановить</button>
              </div>`,
            )
            .join("")
        : `<p style="color:var(--quiet)">В архиве пока пусто.</p>`,
    );
  }

  function openBindModal(chatId) {
    const ch = getChat(chatId);
    if (!ch) return;
    openModal(
      "Привязать беседу",
      `
        <form id="bind-form" data-chat-id="${esc(chatId)}">
          <label class="field">
            <span>Контекст</span>
            <select id="bind-target">
              <option value="space:maister-platform">Пространство · Платформа MAIster</option>
              <option value="project:maister">Проект · maister</option>
              <option value="project:maister-plugins">Проект · maister-plugins</option>
              <option value="project:pay">Проект · Стимулирующие выплаты</option>
              <option value="project:club">Проект · Книжный клуб</option>
              <option value="unbound" ${ch.scopeKind === "unbound" ? "selected" : ""}>Без привязки</option>
            </select>
          </label>
          <div class="dialog-foot">
            <button type="button" class="btn" data-action="close-modal">Отмена</button>
            <button type="submit" class="btn primary">Сохранить</button>
          </div>
        </form>
      `,
    );
  }

  function openLibMemoryModal() {
    openModal(
      "Память Библиотекаря",
      state.librarianNotes.memory
        .map(
          (m) => `
          <div class="check-row met">
            <span class="check-mark">${icon("memory")}</span>
            <div class="check-body"><b>${esc(m.scope)}</b><p>${esc(m.content)}</p></div>
          </div>`,
        )
        .join(""),
      `<button type="button" class="btn primary" data-action="close-modal">Закрыть</button>`,
    );
  }

  function openShortcutsModal() {
    openModal(
      "Клавиши",
      `
        <dl class="repo-meta-dl" style="gap:9px 18px">
          <dt><span class="kbd">Alt</span> + <span class="kbd">1</span></dt><dd style="font-family:var(--sans)">Продуктовый вид</dd>
          <dt><span class="kbd">Alt</span> + <span class="kbd">2</span></dt><dd style="font-family:var(--sans)">Инженерный вид</dd>
          <dt><span class="kbd">Alt</span> + <span class="kbd">L</span></dt><dd style="font-family:var(--sans)">Библиотекарь</dd>
          <dt><span class="kbd">Alt</span> + <span class="kbd">B</span></dt><dd style="font-family:var(--sans)">Левая панель</dd>
          <dt><span class="kbd">↑</span> / <span class="kbd">↓</span></dt><dd style="font-family:var(--sans)">Навигация по дереву «Беседы»</dd>
          <dt><span class="kbd">Esc</span></dt><dd style="font-family:var(--sans)">Закрыть панель или окно</dd>
        </dl>
      `,
      `<button type="button" class="btn primary" data-action="close-modal">Понятно</button>`,
    );
  }

  function render() {
    renderChrome();
    renderLeftRail();
    renderMain();
    renderLibrarian();
  }

  // ── Event Delegation ─────────────────────────────────────────
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (btn) {
      if (btn.dataset.closeModal && $("modal").open) $("modal").close();

      if (btn.dataset.mode) {
        switchMode(btn.dataset.mode);
        return;
      }
      if (btn.dataset.nav) {
        const [m, v, id, tab] = btn.dataset.nav.split("/");
        navigate(m, v, id || null, { tab: tab || null });
        return;
      }
      if (btn.dataset.openOrigin) {
        const [cid, mid] = btn.dataset.openOrigin.split("::");
        navigate("product", "chat", cid, { highlightMsg: mid || null });
        return;
      }
      if (btn.dataset.engSpace) {
        navigate("engineering", "space", "maister-platform", { initId: btn.dataset.engSpace });
        return;
      }
      if (btn.dataset.fold) {
        const k = btn.dataset.fold;
        state.folded[k] = !state.folded[k];
        save();
        renderLeftRail();
        document.querySelector(`[data-fold="${CSS.escape(k)}"]`)?.focus();
        return;
      }
      if (btn.dataset.newChat) {
        const val = btn.dataset.newChat;
        if (val === "unbound") createChatInContext("unbound", null);
        else if (val.startsWith("space:")) createChatInContext("space", val.slice(6));
        else if (val.startsWith("project:")) createChatInContext("project", val.slice(8));
        return;
      }
      if (btn.dataset.spaceGroup) {
        state.spaceGroupBy = btn.dataset.spaceGroup;
        save();
        renderMain();
        return;
      }
      if (btn.dataset.confirmProposal) {
        confirmChatProposal(btn.dataset.confirmProposal);
        return;
      }
      if (btn.dataset.demoAdvance) {
        demoAdvanceTeamForPO(btn.dataset.demoAdvance);
        return;
      }
      if (btn.dataset.acceptInit) {
        acceptInitiative(btn.dataset.acceptInit, $("accept-note-input")?.value?.trim() || "");
        return;
      }
      if (btn.dataset.openRework) {
        openReworkModal(btn.dataset.openRework);
        return;
      }
      if (btn.dataset.previewMode) {
        const [iid, mode] = btn.dataset.previewMode.split("::");
        state.previewModes[iid] = mode;
        save();
        renderMain();
        return;
      }
      if (btn.dataset.engRunChecks) {
        advanceToPartialProblem(btn.dataset.engRunChecks);
        return;
      }
      if (btn.dataset.engFix) {
        const [iid, what] = btn.dataset.engFix.split("::");
        engFixAndRecheck(iid, what);
        return;
      }
      if (btn.dataset.engHold) {
        engHoldRelease(btn.dataset.engHold);
        return;
      }
      if (btn.dataset.engSimFail) {
        const [iid, mode] = btn.dataset.engSimFail.split("::");
        setEngineeringFailureMode(iid, mode);
        return;
      }
      if (btn.dataset.engRelease) {
        const [iid, step] = btn.dataset.engRelease.split("::");
        engRunReleaseStep(iid, step);
        return;
      }
      if (btn.dataset.openTask) {
        openTaskModal(btn.dataset.openTask);
        return;
      }
      if (btn.dataset.answerHitl) {
        const [tid, oid] = btn.dataset.answerHitl.split("::");
        answerTaskHitl(tid, oid);
        return;
      }
      if (btn.dataset.deskStage !== undefined) {
        const next = btn.dataset.deskStage || null;
        state.deskStageFilter = state.deskStageFilter === next ? null : next;
        save();
        renderMain();
        return;
      }
      if (btn.dataset.archiveChat) {
        archiveChat(btn.dataset.archiveChat);
        return;
      }
      if (btn.dataset.restoreChat) {
        restoreChat(btn.dataset.restoreChat);
        return;
      }
      if (btn.dataset.chatSuggest) {
        const ta = $("chat-draft");
        if (ta) {
          ta.value = btn.dataset.chatSuggest;
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.focus();
        }
        return;
      }
      if (btn.dataset.toast) {
        notify(btn.dataset.toast);
        return;
      }
      if (btn.dataset.action) {
        handleAction(btn.dataset.action, btn);
        return;
      }
    }

    const back = e.target.closest("[data-action]");
    if (back && !btn) {
      handleAction(back.dataset.action, back);
      return;
    }

    const row = e.target.closest("tr[data-expand-row]");
    if (row && !e.target.closest("a,button,input,select,textarea")) {
      const id = row.dataset.expandRow;
      state.expandedDeskRows[id] = !state.expandedDeskRows[id];
      save();
      renderMain();
    }
  });

  function handleAction(action, el) {
    switch (action) {
      case "toggle-rail":
        if (window.innerWidth <= 720) mobileNavOpen = !mobileNavOpen;
        else state.railHidden = !state.railHidden;
        save();
        renderChrome();
        break;
      case "close-mobile-rail":
        mobileNavOpen = false;
        renderChrome();
        break;
      case "go-home":
        if (state.mode === "engineering") navigate("engineering", "desk");
        else navigate("product", "project", "maister");
        break;
      case "toggle-theme":
        state.theme = state.theme === "dark" ? "light" : "dark";
        save();
        renderChrome();
        break;
      case "toggle-librarian":
        state.librarianOpen = !state.librarianOpen;
        save();
        render();
        if (state.librarianOpen) {
          setTimeout(() => {
            const lb = document.querySelector(".lib-body");
            if (lb) lb.scrollTop = lb.scrollHeight;
            $("lib-draft")?.focus({ preventScroll: true });
          }, 20);
        } else {
          $("librarian-trigger")?.focus();
        }
        break;
      case "close-librarian":
        state.librarianOpen = false;
        state.librarianExpanded = false;
        save();
        render();
        $("librarian-trigger")?.focus();
        break;
      case "toggle-lib-expand":
        state.librarianExpanded = !state.librarianExpanded;
        save();
        render();
        break;
      case "open-lib-memory":
        openLibMemoryModal();
        break;
      case "toggle-chat-preview":
        chatPreviewOpen = !chatPreviewOpen;
        renderMain();
        break;
      case "open-archive":
        openArchiveModal();
        break;
      case "open-bind-modal":
        openBindModal(el.dataset.chatId);
        break;
      case "open-shortcuts":
        openShortcutsModal();
        break;
      case "reset-demo":
        localStorage.removeItem(STORAGE_KEY);
        state = MODEL.createInitialState();
        mobileNavOpen = false;
        chatPreviewOpen = false;
        if ($("modal").open) $("modal").close();
        history.replaceState(null, "", "#product/project/maister");
        save();
        render();
        notify("Демоданные сброшены.");
        break;
      case "close-modal":
        if ($("modal").open) $("modal").close();
        break;
    }
  }

  document.addEventListener("change", (e) => {
    if (e.target.id === "eng-init-select") {
      state.engSelectedInitiativeId = e.target.value;
      save();
      renderMain();
    }
  });

  document.addEventListener("input", (e) => {
    if (e.target.id === "chat-draft") {
      const ch = getChat(state.route.id);
      if (ch) {
        ch.draft = e.target.value;
        save();
      }
      const b = $("chat-send-btn");
      if (b) b.disabled = !e.target.value.trim();
    }
    if (e.target.id === "lib-draft") {
      state.librarianNotes.draft = e.target.value;
      save();
      const b = $("lib-send-btn");
      if (b) b.disabled = !e.target.value.trim();
    }
  });

  document.addEventListener("submit", (e) => {
    e.preventDefault();
    if (e.target.id === "chat-form") {
      const ta = $("chat-draft");
      if (ta?.value.trim()) sendChatMessage(e.target.dataset.chatId, ta.value);
    } else if (e.target.id === "lib-form") {
      const ta = $("lib-draft");
      if (ta?.value.trim()) sendLibrarianMessage(ta.value);
    } else if (e.target.id === "bind-form") {
      bindUnboundChat(e.target.dataset.chatId, $("bind-target").value);
    } else if (e.target.id === "rework-form") {
      const note = $("rework-note-input")?.value?.trim();
      if (note) returnInitiativeForRework(e.target.dataset.initId, note);
    }
  });

  // ── Keyboard & Resizer ───────────────────────────────────────
  document.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.target.id === "chat-draft" && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.target.value.trim()) sendChatMessage(state.route.id, e.target.value);
      return;
    }
    if (e.target.id === "lib-draft" && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.target.value.trim()) sendLibrarianMessage(e.target.value);
      return;
    }
    if (e.target.matches?.("tr[data-expand-row]") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      const id = e.target.dataset.expandRow;
      state.expandedDeskRows[id] = !state.expandedDeskRows[id];
      save();
      renderMain();
      document.querySelector(`tr[data-expand-row="${CSS.escape(id)}"]`)?.focus();
      return;
    }

    const railTree = $("product-rail-tree");
    if (
      railTree &&
      railTree.contains(document.activeElement) &&
      (e.key === "ArrowDown" || e.key === "ArrowUp")
    ) {
      const items = [
        ...railTree.querySelectorAll(
          ".entity-open, .rail-chat-btn, .rail-init-row, .rail-context-new",
        ),
      ];
      const idx = items.indexOf(document.activeElement);
      if (idx >= 0) {
        e.preventDefault();
        const next = items[(idx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
        next?.focus();
      }
      return;
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === "1") { e.preventDefault(); switchMode("product"); return; }
      if (e.key === "2") { e.preventDefault(); switchMode("engineering"); return; }
      if (e.key.toLowerCase() === "l" || e.code === "KeyL") { e.preventDefault(); handleAction("toggle-librarian"); return; }
      if (e.key.toLowerCase() === "b" || e.code === "KeyB") { e.preventDefault(); handleAction("toggle-rail"); return; }
    }

    if (e.key === "Escape") {
      if ($("modal").open) return;
      if (state.librarianOpen) { handleAction("close-librarian"); return; }
      if (mobileNavOpen) { mobileNavOpen = false; renderChrome(); $("nav-toggle")?.focus(); }
    }
  });

  const split = $("split");
  split.addEventListener("pointerdown", (e) => {
    split.setPointerCapture(e.pointerId);
    document.body.classList.add("dragging");
  });
  split.addEventListener("pointermove", (e) => {
    if (!split.hasPointerCapture(e.pointerId)) return;
    state.railWidth = Math.max(200, Math.min(360, e.clientX));
    document.body.style.setProperty("--rail", state.railWidth + "px");
    split.setAttribute("aria-valuenow", String(state.railWidth));
  });
  split.addEventListener("lostpointercapture", () => {
    document.body.classList.remove("dragging");
    save();
  });
  split.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      state.railWidth = Math.max(200, Math.min(360, state.railWidth + (e.key === "ArrowLeft" ? -14 : 14)));
      document.body.style.setProperty("--rail", state.railWidth + "px");
      split.setAttribute("aria-valuenow", String(state.railWidth));
      save();
    }
  });

  window.addEventListener("resize", () => {
    renderChrome();
    if (state.librarianOpen) renderLibrarian();
  });

  window.addEventListener("hashchange", () => {
    if (parseHash()) {
      save();
      render();
    }
  });

  // ── Init (Default = familiar `maister` project work screen!) ─
  if (!parseHash()) {
    const r = state.route || { mode: "product", view: "project", id: "maister" };
    const parts = [r.mode || "product", r.view || "project"];
    if (r.id) parts.push(encodeURIComponent(r.id));
    if (r.tab) parts.push(encodeURIComponent(r.tab));
    history.replaceState(null, "", "#" + parts.join("/"));
  } else {
    save();
  }
  render();
  if (state.route.highlightMsg) {
    setTimeout(() => {
      document
        .querySelector(`[data-msg-id="${CSS.escape(state.route.highlightMsg)}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 30);
  }
})();
