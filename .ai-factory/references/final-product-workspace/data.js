"use strict";

/* ═══════════════════════════════════════════════════════════════
   MAIster Final Product Workspace — Identity-Safe Demo Data,
   Intent/Refinement Parser, and Dynamic Outcome Previews
   ═══════════════════════════════════════════════════════════════ */

window.MAISTER_FINAL = (function () {
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);

  // ── Version Math Helper ──────────────────────────────────────
  function computeOlderVersion(minVersion) {
    const m = String(minVersion || "3.8").match(/^(\d+)\.(\d+)/);
    if (!m) return "3.6";
    const major = Number(m[1]);
    const minor = Number(m[2]);
    if (minor >= 2) return `${major}.${minor - 2}`;
    if (minor === 1) return `${major}.0`;
    return `${Math.max(1, major - 1)}.8`;
  }

  // ── Dynamic Question Classifier & Fact Extractor ─────────────
  const STOP_PKG_WORDS = new Set([
    "требует",
    "нужен",
    "нужна",
    "должен",
    "может",
    "новой",
    "старой",
    "версии",
    "версия",
    "минимальная",
    "совместимую",
    "платформы",
    "ядра",
    "до",
    "для",
    "при",
    "что",
    "как",
    "это",
    "если",
    "не",
    "из",
    "на",
    "по",
    "от",
    "со",
    "во",
    "об",
    "без",
    "под",
    "над",
    "уже",
    "ещё",
    "еще",
    "или",
    "был",
    "была",
    "будет",
    "станет",
    "имеет",
    "работает",
    "показывает",
    "запускается",
    "блокируется",
    "открывается",
    "остаётся",
    "остается",
    "плагина",
    "пакета",
    "флоу",
    "репозитория",
  ]);

  function isMinVersionTopic(text) {
    const t = String(text || "").toLowerCase();
    const hasCompatOrVersion =
      /минимальн\S*\s+(?:совместим\S*\s+)?верси|верси\S*\s+maister|более\s+(?:нов|свеж)\S*\s+верси|совместим\S*\s+верси|несовместим\S*\s+верси|требует\s+(?:более\s+(?:нов|свеж)|верси|maister)|engine_min/iu.test(
        t,
      );
    const hasPackageOrLaunch =
      /пакет|maister-plugins|плагин|до\s+запуска/iu.test(t);
    return hasCompatOrVersion && hasPackageOrLaunch;
  }

  function extractFactsFromText(text, currentFacts) {
    const raw = String(text || "").trim();
    const next = structuredClone(
      currentFacts || {
        packageName: "maister-plugins",
        minVersion: "3.8",
        oldPlatformVersion: "3.6",
        oldRunsRule: null,
        extraNotes: [],
      },
    );
    const changes = [];

    // 1. Package name (e.g., "Для пакета atlas", "пакет «atlas»", "пакета feature-delivery")
    const pkgMatches = [
      ...raw.matchAll(
        /пакет(?:а|у|е|ом)?\s+[«"']?([a-zA-Zа-яА-ЯёЁ0-9][a-zA-Zа-яА-ЯёЁ0-9._-]{1,36})[»"']?/giu,
      ),
    ];
    for (const m of pkgMatches) {
      const candidate = m[1].replace(/[.,:;!?]+$/, "");
      if (
        candidate &&
        !STOP_PKG_WORDS.has(candidate.toLowerCase()) &&
        candidate.toLowerCase() !== next.packageName.toLowerCase()
      ) {
        const prev = next.packageName;
        next.packageName = candidate;
        changes.push(`Пакет уточнён: «${prev}» → «${candidate}»`);
      }
    }

    // 2. Minimum version (e.g., "минимальная версия 4.2", "версия: 4.2", "maister 4.2", ">= 4.2")
    const verMatch =
      raw.match(
        /(?:минимальн\S*\s+(?:совместим\S*\s+)?верси\S*(?:\s+maister)?|верси\S*\s+maister|maister|>=|≥|от)\s*[:—–-]?\s*v?(\d+\.\d+(?:\.\d+)?)/iu,
      ) || raw.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/u);
    if (verMatch) {
      const ver = verMatch[1];
      if (ver !== next.minVersion) {
        const prev = next.minVersion;
        next.minVersion = ver;
        next.oldPlatformVersion = computeOlderVersion(ver);
        changes.push(`Минимальная версия maister: ${prev} → ${ver}`);
      }
    }

    // 3. Old / existing runs rule (e.g., "Старые запуски остаются доступны только для просмотра")
    const oldRunsMatch = raw.match(
      /(?:^|[.!?;,\n]\s*(?:а|и|но)?\s*)((?:(?:стар\S*|прошл\S*|существующ\S*|прежн\S*)|(?:уже|ранее)\s+созданн\S*)\s+запуск\S*[^.!?\n]*)/iu,
    );
    if (oldRunsMatch) {
      const rule = oldRunsMatch[1].trim().replace(/^[—–-]\s*/, "");
      if (rule && rule !== next.oldRunsRule) {
        const capRule = rule.charAt(0).toUpperCase() + rule.slice(1);
        next.oldRunsRule = capRule;
        changes.push(`Добавлено правило для старых запусков: «${capRule}»`);
      }
    }

    return { facts: next, changes };
  }

  function buildMinVersionCriteria(facts, prevCriteria, rev) {
    const pkg = facts.packageName;
    const ver = facts.minVersion;
    const oldVer = facts.oldPlatformVersion;
    const criteria = [
      {
        id: "cr-prelaunch",
        text: `До создания запуска на maister ${oldVer} пользователь видит, что пакет «${pkg}» требует maister ${ver} или новее, и запуск безопасно блокируется.`,
        source: rev > 1 ? "refined" : "initial",
        addedAtRev: rev > 1 ? rev : 1,
      },
      {
        id: "cr-compatible",
        text: `На совместимом maister ${ver} пакет «${pkg}» доступен для запуска без предупреждений о несовместимости.`,
        source: rev > 1 ? "refined" : "initial",
        addedAtRev: rev > 1 ? rev : 1,
      },
    ];

    if (facts.oldRunsRule) {
      criteria.push({
        id: "cr-old-runs",
        text: facts.oldRunsRule,
        source: "refined",
        addedAtRev: rev,
      });
    }

    for (const note of facts.extraNotes || []) {
      criteria.push({
        id: note.id,
        text: note.text,
        source: "refined",
        addedAtRev: note.rev,
      });
    }

    // Preserve previous met flags if any
    if (prevCriteria?.length) {
      const byId = new Map(prevCriteria.map((c) => [c.id, c]));
      for (const c of criteria) {
        const prev = byId.get(c.id);
        if (prev && prev.text === c.text) {
          c.addedAtRev = prev.addedAtRev;
          c.source = prev.source;
        }
      }
    }
    return criteria;
  }

  function buildProposalFromQuestion(chatId, messageId, questionText) {
    const raw = String(questionText || "").trim();
    if (isMinVersionTopic(raw)) {
      const { facts } = extractFactsFromText(raw, null);
      const criteria = buildMinVersionCriteria(facts, [], 1);
      const pkg = facts.packageName;
      const ver = facts.minVersion;
      return {
        subjectKind: "min_version",
        revision: 1,
        originChatId: chatId,
        originMessageId: messageId,
        rawQuestion: raw,
        title: `Проверка минимальной версии maister для пакета ${pkg}`,
        goal: `До запуска показать пользователю, что пакет «${pkg}» требует более новую версию maister (от ${ver}), не допуская сбоя при старте, и открыть запуск на совместимой платформе.`,
        facts,
        criteria,
        repos: {
          maister: `Проверка совместимости пакета до создания запуска и понятное сообщение с минимальной версией ${ver}${facts.oldRunsRule ? ` (${facts.oldRunsRule.toLowerCase()})` : ""}.`,
          "maister-plugins": `Декларация минимальной совместимой версии maister ${ver} в манифесте пакета «${pkg}».`,
        },
        dependency: `Задача в maister-plugins опирается на формат проверки минимальной версии в maister; финальная проверка требует оба репозитория.`,
        changeLog: [],
        needsClarification: false,
      };
    }

    // Honest local draft for ANY arbitrary user question — never fabricates unrelated domain outcomes!
    const shortTitle =
      raw.length > 68 ? raw.slice(0, 68).replace(/\s+\S*$/, "") + "…" : raw;
    return {
      subjectKind: "custom",
      revision: 1,
      originChatId: chatId,
      originMessageId: messageId,
      rawQuestion: raw,
      title: shortTitle,
      goal: raw,
      facts: {
        expectedBehavior: null,
        extraNotes: [],
      },
      criteria: [
        {
          id: "cr-custom-1",
          text: `Сценарий соответствует исходному запросу: «${shortTitle}»`,
          source: "initial",
          addedAtRev: 1,
        },
      ],
      repos: {
        maister: `Изменения на стороне платформы по запросу «${shortTitle}» (уточняются по критериям).`,
        "maister-plugins": `Согласование пакетов и манифестов maister-plugins, если изменение затрагивает поставляемые флоу.`,
      },
      dependency: `Порядок задач между maister и maister-plugins фиксируется после уточнения ожидаемого поведения.`,
      changeLog: [],
      needsClarification: true,
    };
  }

  function refineProposalWithMessage(proposal, messageText, messageId) {
    const raw = String(messageText || "").trim();
    const next = structuredClone(proposal);
    next.revision += 1;
    const rev = next.revision;
    const added = [];
    const updated = [];

    if (next.subjectKind === "min_version") {
      const prevPkg = next.facts.packageName;
      const prevVer = next.facts.minVersion;
      const prevOldRule = next.facts.oldRunsRule;
      const { facts, changes } = extractFactsFromText(raw, next.facts);
      next.facts = facts;

      // Capture any sentence that didn't map to pkg/ver/oldRuns so owner ALWAYS sees their own words
      const sentences = raw
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const residual = sentences.filter((s) => {
        const isPkgVer =
          /пакет|минимальн\S*\s+верси|верси\S*\s+maister|\d+\.\d+/iu.test(s);
        const isOldRuns =
          /(?:стар\S*|прошл\S*|существующ\S*|прежн\S*)\s+запуск/iu.test(s);
        return !isPkgVer && !isOldRuns && s.length >= 6;
      });
      for (const line of residual) {
        if (!next.facts.extraNotes.some((n) => n.text === line)) {
          next.facts.extraNotes.push({ id: "cr-extra-" + rev + "-" + next.facts.extraNotes.length, text: line, rev });
          added.push(`Критерий: «${line}»`);
        }
      }

      if (facts.packageName !== prevPkg || facts.minVersion !== prevVer) {
        next.title = `Проверка минимальной версии maister (${facts.minVersion}) для пакета ${facts.packageName}`;
        next.goal = `До запуска показать пользователю, что пакет «${facts.packageName}» требует maister ${facts.minVersion} или новее, и обеспечить запуск на совместимой версии.${facts.oldRunsRule ? " " + facts.oldRunsRule + "." : ""}`;
        updated.push(
          `Цель и задачи обновлены под пакет «${facts.packageName}» и версию ${facts.minVersion}`,
        );
      } else if (facts.oldRunsRule && facts.oldRunsRule !== prevOldRule) {
        next.goal = `${next.goal.replace(/\.$/, "")}. ${facts.oldRunsRule}.`;
      }

      if (facts.oldRunsRule && facts.oldRunsRule !== prevOldRule) {
        added.push(`Правило: «${facts.oldRunsRule}»`);
      }

      // If user wrote a general refinement without explicit package/version keywords, keep it verbatim!
      if (!changes.length && !added.length) {
        next.facts.extraNotes.push({ id: "cr-extra-" + rev, text: raw, rev });
        added.push(`Уточнение: «${raw}»`);
      }

      next.criteria = buildMinVersionCriteria(next.facts, next.criteria, rev);
      next.repos = {
        maister: `Проверка совместимости пакета «${facts.packageName}» до запуска с указанием минимальной версии ${facts.minVersion}${facts.oldRunsRule ? `; ${facts.oldRunsRule.toLowerCase()}` : ""}.`,
        "maister-plugins": `Декларация compat.engine_min: "${facts.minVersion}" в манифесте пакета «${facts.packageName}» и проверка совместимости.`,
      };
      next.dependency = `Сначала контракт проверки версии ${facts.minVersion} в maister, затем обновление пакета «${facts.packageName}» в maister-plugins и проверка целевой пары.`;

      const summary = [...changes, ...added, ...updated].join(" · ") || `Учтено уточнение: «${raw}»`;
      next.changeLog.push({ rev, summary, added, updated, messageId });
      return { proposal: next, reply: `Обновил черновик до v${rev}: ${summary}.` };
    }

    // Custom arbitrary question refinement: store owner's exact words honestly
    next.needsClarification = false;
    next.facts.expectedBehavior = next.facts.expectedBehavior
      ? `${next.facts.expectedBehavior} ${raw}`
      : raw;
    const newCriterion = {
      id: "cr-custom-" + rev,
      text: raw,
      source: "refined",
      addedAtRev: rev,
    };
    next.criteria.push(newCriterion);
    next.repos = {
      maister: `Реализация поведения в ядре maister по уточнению: «${raw}».`,
      "maister-plugins": `Обновление связанных пакетов maister-plugins в рамках согласованных критериев (v${rev}).`,
    };
    const summary = `Добавлен критерий владельца: «${raw}»`;
    next.changeLog.push({ rev, summary, added: [raw], updated: [], messageId });
    return {
      proposal: next,
      reply: `Добавил ваше уточнение в черновик (v${rev}). Оно сохранится в критериях приёмки и после подтверждения.`,
    };
  }

  // ── Dynamic Engineering 2x2 Matrix Builder (Per-Initiative!) ──
  function createInitialEngineering(proposal) {
    if (proposal.subjectKind === "min_version") {
      const pkg = proposal.facts.packageName;
      const minVer = proposal.facts.minVersion;
      const oldVer = proposal.facts.oldPlatformVersion;
      return {
        oldCoreLabel: `maister ${oldVer}`,
        newCoreLabel: `maister ${minVer}`,
        oldPkgLabel: `${pkg} 1.4`,
        newPkgLabel: `${pkg} 2.0 (min ${minVer})`,
        phase: "in_progress", // "in_progress" | "target_error" | "no_safe_order" | "compatible"
        held: false,
        coreFixed: false,
        targetFixed: false,
        releaseSteps: {
          core: "locked",
          plugins: "locked",
          verify: "locked",
        },
        verifiedAtRev: 0,
      };
    }

    return {
      oldCoreLabel: "maister 4.0",
      newCoreLabel: "maister 4.1-rc.1",
      oldPkgLabel: "plugins 2.3",
      newPkgLabel: "plugins 2.4-rc.1",
      phase: "in_progress",
      held: false,
      coreFixed: false,
      targetFixed: false,
      releaseSteps: {
        core: "locked",
        plugins: "locked",
        verify: "locked",
      },
      verifiedAtRev: 0,
    };
  }

  function compute2x2Matrix(init) {
    const e = init.engineering;
    const isMinVer = init.subjectKind === "min_version";
    const pkg = init.facts?.packageName || "пакет";
    const minVer = init.facts?.minVersion || "3.8";
    const oldRule = init.facts?.oldRunsRule;

    const baseline = {
      id: "old-old",
      kicker: "Исходная пара",
      pair: `${e.oldCoreLabel} × ${e.oldPkgLabel}`,
      state: "pass",
      badge: "Совместимо",
      detail: "Текущая рабочая пара в эксплуатации. Изменений не требует.",
    };

    if (e.phase === "in_progress") {
      return {
        cells: [
          baseline,
          {
            id: "new-old",
            kicker: "Промежуточная · ядро первым",
            pair: `${e.newCoreLabel} × ${e.oldPkgLabel}`,
            state: "wait",
            badge: "Ожидает сборки",
            detail: "Проверится после готовности ветки maister.",
          },
          {
            id: "old-new",
            kicker: "Промежуточная · пакет первым",
            pair: `${e.oldCoreLabel} × ${e.newPkgLabel}`,
            state: "wait",
            badge: "Ожидает сборки",
            detail: "Проверится после объявления минимальной версии в maister-plugins.",
          },
          {
            id: "new-new",
            kicker: "Целевая пара",
            pair: `${e.newCoreLabel} × ${e.newPkgLabel}`,
            state: "wait",
            badge: "Ожидает оба репо",
            detail: "Проверится после готовности задач в обоих репозиториях.",
          },
        ],
        allowedOrder: "pending",
        orderText: "Порядок выкладки определится после проверки промежуточных и целевой пар.",
      };
    }

    if (e.phase === "no_safe_order") {
      return {
        cells: [
          baseline,
          {
            id: "new-old",
            kicker: "Промежуточная · ядро первым",
            pair: `${e.newCoreLabel} × ${e.oldPkgLabel}`,
            state: "fail",
            badge: "Несовместимо",
            detail: oldRule
              ? `Сбой: новое ядро ${e.newCoreLabel} отклоняет старый манифест ${e.oldPkgLabel} и нарушает правило «${oldRule}».`
              : `Сбой: новое ядро ${e.newCoreLabel} требует новое поле compat и падает на старом пакете ${e.oldPkgLabel}.`,
            diff: `- requireEngineMin: true\n+ requireEngineMin: false // fallback для ${e.oldPkgLabel}`,
          },
          {
            id: "old-new",
            kicker: "Промежуточная · пакет первым",
            pair: `${e.oldCoreLabel} × ${e.newPkgLabel}`,
            state: "fail",
            badge: "Несовместимо",
            detail: `${e.oldCoreLabel} не поддерживает новый пакет ${e.newPkgLabel} (требуется ${minVer}): нельзя публиковать пакет раньше ядра.`,
          },
          {
            id: "new-new",
            kicker: "Целевая пара",
            pair: `${e.newCoreLabel} × ${e.newPkgLabel}`,
            state: e.targetFixed ? "pass" : "fail",
            badge: e.targetFixed ? "Совместимо" : "Ошибка пары",
            detail: e.targetFixed
              ? `Целевая пара согласована, но выкладка всё равно заблокирована: обе промежуточные пары несовместимы.`
              : `Ошибка в манифесте ${pkg}/manifest.yaml: указан ключ min_maister_version вместо compat.engine_min: "${minVer}".`,
            diff: e.targetFixed
              ? null
              : `- min_maister_version: "${minVer}"\n+ compat:\n+   engine_min: "${minVer}"`,
          },
        ],
        allowedOrder: "none",
        orderText:
          "Нет безопасного порядка выкладки: обе промежуточные комбинации несовместимы. Выпуск переведён в безопасное удержание.",
      };
    }

    if (e.phase === "target_error") {
      return {
        cells: [
          baseline,
          {
            id: "new-old",
            kicker: "Промежуточная · ядро первым",
            pair: `${e.newCoreLabel} × ${e.oldPkgLabel}`,
            state: "pass",
            badge: "Совместимо",
            detail: oldRule
              ? `${e.newCoreLabel} обратно совместимо с ${e.oldPkgLabel}; «${oldRule}» подтверждено.`
              : `${e.newCoreLabel} обратно совместимо с ${e.oldPkgLabel} — ядро можно выкатывать первым.`,
          },
          {
            id: "old-new",
            kicker: "Промежуточная · пакет первым",
            pair: `${e.oldCoreLabel} × ${e.newPkgLabel}`,
            state: "guarded",
            badge: "Пакет первым нельзя",
            detail: isMinVer
              ? `${e.oldCoreLabel} не соответствует минимальной версии ${minVer} для «${pkg}» — пакет нельзя публиковать до ядра.`
              : `${e.oldCoreLabel} не поддерживает изменения пакета — пакет нельзя публиковать раньше ядра.`,
          },
          {
            id: "new-new",
            kicker: "Целевая пара",
            pair: `${e.newCoreLabel} × ${e.newPkgLabel}`,
            state: "fail",
            badge: "Ошибка целевой пары",
            detail: isMinVer
              ? `Ошибка контракта в ${pkg}/flow.yaml: объявлено поле min_maister_version вместо compat.engine_min: "${minVer}" — проверка до запуска не распознаёт минимальную версию.`
              : `Контрактная проверка целевой пары не прошла: расхождение формата между maister и maister-plugins.`,
            diff: isMinVer
              ? `- min_maister_version: "${minVer}"\n+ compat:\n+   engine_min: "${minVer}"`
              : `- schema_ref: draft-v1\n+ schema_ref: agreed-v${init.revision}`,
          },
        ],
        allowedOrder: "blocked_target",
        orderText:
          "Промежуточная совместимость допускает порядок «сначала maister, затем maister-plugins», но выпуск удержан из-за ошибки целевой пары.",
      };
    }

    // compatible!
    return {
      cells: [
        baseline,
        {
          id: "new-old",
          kicker: "Промежуточная · ядро первым",
          pair: `${e.newCoreLabel} × ${e.oldPkgLabel}`,
          state: "pass",
          badge: "Совместимо",
          detail: oldRule
            ? `${e.newCoreLabel} работает со старым пакетом; правило «${oldRule}» подтверждено.`
            : `${e.newCoreLabel} полностью совместимо с ${e.oldPkgLabel} — безопасный первый шаг выкладки.`,
        },
        {
          id: "old-new",
          kicker: "Промежуточная · пакет первым",
          pair: `${e.oldCoreLabel} × ${e.newPkgLabel}`,
          state: "guarded",
          badge: "Запрещён порядок",
          detail: isMinVer
            ? `До запуска на ${e.oldCoreLabel} пакет «${pkg}» безопасно блокируется с указанием минимальной версии ${minVer}. Публиковать пакет раньше ядра нельзя.`
            : `Пакет требует новое ядро — допустим только порядок «сначала maister, затем maister-plugins».`,
        },
        {
          id: "new-new",
          kicker: "Целевая пара",
          pair: `${e.newCoreLabel} × ${e.newPkgLabel}`,
          state: "pass",
          badge: "Совместимо",
          detail: isMinVer
            ? `Подтверждено для v${init.revision}: «${pkg}» корректно объявляет compat.engine_min: "${minVer}", запуск доступен на ${e.newCoreLabel}${oldRule ? `, «${oldRule}» соблюдено` : ""}.`
            : `Целевая пара прошла повторную проверку для редакции v${init.revision}.`,
        },
      ],
      allowedOrder: "core_first",
      orderText: `Допустимый порядок выкладки: 1) ${e.newCoreLabel} → 2) ${e.newPkgLabel} → 3) подтверждение сквозной проверки.`,
    };
  }

  // ── Dynamic PO Acceptance Outcome Preview (Bound to Initiative & Revision!) ──
  function buildOutcomePreviewHtml(init, previewTab) {
    const mode = previewTab || "old"; // "old" | "compatible"
    const rev = init.revision;

    if (init.subjectKind === "min_version") {
      const pkg = init.facts.packageName;
      const minVer = init.facts.minVersion;
      const oldVer = init.facts.oldPlatformVersion;
      const oldRunsRule = init.facts.oldRunsRule;
      const extraNotes = init.facts.extraNotes || [];

      const oldPlatformHtml = `
        <div class="banner warn">
          <div class="b-title">Запуск пакета «${esc(pkg)}» недоступен на maister ${esc(oldVer)}</div>
          <p class="b-desc">Пакет <b>${esc(pkg)}</b> требует <b>maister ${esc(minVer)}</b> или новее. Проверка сработала до создания запуска — рабочая копия не создавалась.</p>
          <div class="b-meta">
            <span>Текущая платформа: <b>maister ${esc(oldVer)}</b></span>
            <span>Минимальная совместимая: <b>maister ${esc(minVer)}</b></span>
          </div>
        </div>
        <div class="row">
          <div>
            <b>Новый запуск · пакет «${esc(pkg)}»</b>
            <small>Требуется обновление платформы до ${esc(minVer)}</small>
          </div>
          <span class="btn disabled">Запустить недоступно</span>
        </div>
        ${
          oldRunsRule
            ? `<div class="row readonly">
                <div>
                  <b>Прошлый запуск #184 · пакет «${esc(pkg)}»</b>
                  <small>${esc(oldRunsRule)}</small>
                </div>
                <span class="btn ro">Только просмотр</span>
              </div>`
            : ""
        }`;

      const compatPlatformHtml = `
        <div class="banner ok">
          <div class="b-title">Пакет «${esc(pkg)}» совместим с maister ${esc(minVer)}</div>
          <p class="b-desc">Минимальная версия платформы (${esc(minVer)}) соблюдена. Доступны создание новых запусков и просмотр истории.</p>
        </div>
        <div class="row">
          <div>
            <b>Новый запуск · пакет «${esc(pkg)}»</b>
            <small>Совместимость подтверждена · редакция инициативы v${rev}</small>
          </div>
          <span class="btn prim">Запустить</span>
        </div>
        ${
          oldRunsRule
            ? `<div class="row">
                <div>
                  <b>Прошлый запуск #184 · пакет «${esc(pkg)}»</b>
                  <small>Сохранён · ${esc(oldRunsRule)}</small>
                </div>
                <span class="btn">Открыть историю</span>
              </div>`
            : ""
        }`;

      return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f4f6f3;color:#142117;font:13px/1.48 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:16px}
  .card{max-width:680px;margin:0 auto;background:#fff;border:1px solid #d5dcd2;border-radius:12px;overflow:hidden;box-shadow:0 8px 24px -16px rgba(15,30,18,.15)}
  .head{padding:11px 16px;background:#17271c;color:#edf2ec;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
  .head strong{font-size:13px}
  .tag{font:600 10.5px/1 ui-monospace,Menlo,monospace;padding:3px 8px;border-radius:99px;background:#263c2d;color:#cfe2d3}
  .body{padding:15px;display:grid;gap:11px}
  .banner{padding:12px 14px;border-radius:9px;border:1px solid #dce2da}
  .banner.warn{background:#fdf6e7;border-color:#e9cd96}
  .banner.ok{background:#edf7f0;border-color:#b8dec3}
  .b-title{font-weight:650;font-size:14px;margin-bottom:4px;color:#142117}
  .b-desc{margin:0;font-size:12.5px;color:#3d5041}
  .b-meta{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:8px;font-size:11.5px;color:#5a481e}
  .row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:11px 13px;border:1px solid #e0e6de;border-radius:8px;background:#fafbfa}
  .row.readonly{background:#f3f6f9;border-color:#cfdbe8}
  .row b{display:block;font-size:12.5px}
  .row small{display:block;font-size:11.5px;color:#586a5c;margin-top:2px}
  .btn{padding:6px 11px;border-radius:7px;font-size:11.5px;font-weight:600;border:1px solid #c6d0c4;background:#fff;color:#1e3023;white-space:nowrap}
  .btn.prim{background:#2d5a3b;border-color:#2d5a3b;color:#fff}
  .btn.disabled{background:#eef1ed;color:#7c8a7e;border-color:#d8dfd6}
  .btn.ro{background:#e4eef8;color:#234f7d;border-color:#bdd3ea}
  .extra{font-size:11.5px;color:#4a5d4e;border-top:1px solid #e5eae4;padding-top:8px}
</style>
</head>
<body>
  <div class="card">
    <div class="head">
      <strong>${mode === "old" ? `Старая платформа · maister ${esc(oldVer)}` : `Совместимая платформа · maister ${esc(minVer)}`}</strong>
      <span class="tag">${esc(init.id)} · v${rev}</span>
    </div>
    <div class="body">
      ${mode === "old" ? oldPlatformHtml : compatPlatformHtml}
      ${extraNotes.length ? `<div class="extra"><b>Дополнительные уточнения владельца:</b> ${extraNotes.map((n) => esc(n.text)).join(" · ")}</div>` : ""}
    </div>
  </div>
</body>
</html>`;
    }

    // Honest custom preview for arbitrary initiatives
    return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f4f6f3;color:#142117;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:16px}
  .card{max-width:680px;margin:0 auto;background:#fff;border:1px solid #d5dcd2;border-radius:12px;overflow:hidden}
  .head{padding:11px 16px;background:#17271c;color:#edf2ec;display:flex;justify-content:space-between;align-items:center;gap:8px}
  .body{padding:16px;display:grid;gap:10px}
  ul{margin:0;padding-left:18px;display:grid;gap:5px}
  .note{font-size:11.5px;color:#556859;border-top:1px solid #e5eae4;padding-top:8px}
</style>
</head>
<body>
  <div class="card">
    <div class="head"><strong>Сводка проверенного результата · ${esc(init.id)}</strong><span>v${rev}</span></div>
    <div class="body">
      <p style="margin:0"><b>Согласованная цель:</b> ${esc(init.goal)}</p>
      <div><b>Подтверждённые критерии:</b><ul>${init.criteria.map((c) => `<li>${esc(c.text)}</li>`).join("")}</ul></div>
      <div class="note">Локальный демонстрационный итог сформирован строго по тексту этой инициативы.</div>
    </div>
  </div>
</body>
</html>`;
  }

  function buildPayPreviewHtml(view) {
    const money = (n) =>
      view?.compact
        ? `${n / 1000} тыс. ₽`
        : `${new Intl.NumberFormat("ru-RU").format(n)} ₽`;
    return `<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  *{box-sizing:border-box}body{margin:0;background:#f4f6fa;color:#162744;font:13.5px/1.46 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  header{padding:11px 22px;display:flex;align-items:center;gap:10px;background:#192f51;color:#fff}
  header .mark{display:grid;place-items:center;background:#e6efff;color:#1d4380;border-radius:6px;width:24px;height:24px;font:800 13px/1 sans-serif}
  main{max-width:900px;margin:auto;padding:20px}h1{margin:0;font-size:26px;letter-spacing:-.04em}
  .metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border:1px solid #d9e0e9;border-radius:10px;background:#fff;margin:14px 0}
  .metric{padding:14px}.metric+.metric{border-left:1px solid #e2e7ef}.sum{display:block;margin-top:6px;font-weight:650;font-size:20px}
</style></head>
<body>
  <header><span class="mark">С</span><strong>СтимВыплата</strong></header>
  <main><h1>Октябрь 2026</h1>
  <div class="metrics">
    <div class="metric"><b>Лимит периода</b><span class="sum">${money(350000)}</span></div>
    <div class="metric"><b>Факт по приказам</b><span class="sum">${money(205000)}</span></div>
    <div class="metric"><b>Остаток лимита</b><span class="sum">${money(145000)}</span></div>
  </div></main>
</body></html>`;
  }

  // ── Clean Initial State (Entry = Project Work of `maister`!) ──
  function createInitialState() {
    return {
      version: 2,
      mode: "product",
      theme: "dark",
      railWidth: 284,
      railHidden: false,
      librarianOpen: false,
      librarianExpanded: false,
      // Dynamic Librarian context follows active chat/initiative/space/project!
      librarianContext: { kind: "project", id: "maister" },

      // ENTRY POINT = familiar Project Work screen of `maister`!
      route: {
        mode: "product",
        view: "project",
        id: "maister",
        tab: null,
        highlightMsg: null,
      },
      lastProductProject: "maister",
      spaceGroupBy: "initiatives", // "initiatives" | "projects"
      engSelectedInitiativeId: null,
      deskStageFilter: null,
      expandedDeskRows: {},
      previewModes: {}, // initId -> "old" | "compatible"
      folded: {
        "space:maister-platform": false,
        "proj:maister": false,
        "proj:maister-plugins": true,
        "proj:pay": true,
        "proj:club": true,
      },
      archivedChats: [],

      counters: {
        initiative: 4, // next allocated = И-4
        MAI: 141, // next allocated = MAI-142
        PLG: 37, // next allocated = PLG-38
      },

      spaces: {
        "maister-platform": {
          id: "maister-platform",
          name: "Платформа MAIster",
          subtitle: "Общий контур для репозиториев maister и maister-plugins",
          projectIds: ["maister", "maister-plugins"],
          sharedDecisions: [
            {
              id: "sd-1",
              title: "Один проект соответствует одному репозиторию",
              note: "Задачи и ветки ведутся внутри своего репозитория, а общий результат собирается в инициативе пространства.",
              date: "14 ноя",
            },
            {
              id: "sd-2",
              title: "Совместимость пакетов проверяется до запуска и до выкладки",
              note: "Каждый пакет в maister-plugins объявляет минимальную версию движка в манифесте.",
              date: "22 ноя",
            },
          ],
        },
      },

      projects: {
        maister: {
          id: "maister",
          slug: "maister",
          name: "maister",
          abbr: "MAI",
          spaceId: "maister-platform",
          roleInSpace: "Ядро движка флоу, веб-интерфейс и проверки до запуска",
          repoPath: "~/repos/maister",
          defaultBranch: "main",
          currentVersion: "v4.0.0",
          defaultRunner: "Claude Code · claude-team",
          flows: ["feature-delivery", "bugfix", "review-only"],
        },
        "maister-plugins": {
          id: "maister-plugins",
          slug: "maister-plugins",
          name: "maister-plugins",
          abbr: "PLG",
          spaceId: "maister-platform",
          roleInSpace: "Пакеты флоу, манифесты совместимости и навыки",
          repoPath: "~/repos/maister-plugins",
          defaultBranch: "main",
          currentVersion: "v1.4.2",
          defaultRunner: "Codex · codex-sol",
          flows: ["package-release", "manifest-check"],
        },
        pay: {
          id: "pay",
          slug: "pay",
          name: "Стимулирующие выплаты",
          abbr: "СВ",
          spaceId: null,
          roleInSpace: null,
          repoPath: "~/repos/incentive-pay",
          defaultBranch: "main",
          currentVersion: "v1.4.0",
          defaultRunner: "Codex · codex-sol",
          flows: ["feature-delivery", "bugfix"],
        },
        club: {
          id: "club",
          slug: "club",
          name: "Книжный клуб",
          abbr: "КК",
          spaceId: null,
          roleInSpace: null,
          repoPath: "~/repos/book-club",
          defaultBranch: "main",
          currentVersion: "v0.9.1",
          defaultRunner: "Claude Code · claude-team",
          flows: ["editorial"],
        },
      },

      // One active cross-repo initiative И-3 (shows PO what Space adds immediately) + completed И-2.
      // New user questions create fresh isolated drafts & initiatives (И-4, И-5...).
      initiatives: [
        {
          id: "И-3",
          spaceId: "maister-platform",
          subjectKind: "custom",
          revision: 1,
          originChatId: "space-chat-context",
          originMessageId: "msg-ctx-1",
          title: "Передача контекста проекта при запуске пакетов",
          goal: "Передавать в запускаемые пакеты единый снимок настроек проекта, чтобы пакеты не дублировали разбор конфигурации.",
          facts: { expectedBehavior: null, extraNotes: [] },
          criteria: [
            { id: "c-i3-1", text: "Ядро maister передаёт единый снимок настроек проекта при старте флоу.", source: "initial", addedAtRev: 1 },
            { id: "c-i3-2", text: "Пакеты maister-plugins читают переданный снимок и сохраняют обратную совместимость.", source: "initial", addedAtRev: 1 },
          ],
          taskIds: ["MAI-136", "PLG-34", "PLG-37"],
          engineering: {
            oldCoreLabel: "maister 4.0",
            newCoreLabel: "maister 4.1-rc.1",
            oldPkgLabel: "core-pack 1.4",
            newPkgLabel: "core-pack 1.5-rc.1",
            phase: "in_progress",
            held: false,
            coreFixed: false,
            targetFixed: false,
            releaseSteps: { core: "locked", plugins: "locked", verify: "locked" },
            verifiedAtRev: 0,
          },
          acceptance: {
            status: "not_ready",
            acceptedAt: null,
            acceptedRev: null,
            note: "",
            reworkComment: null,
            reworkHistory: [],
          },
        },
        {
          id: "И-2",
          spaceId: "maister-platform",
          subjectKind: "custom",
          revision: 1,
          originChatId: "space-history-i2",
          originMessageId: "msg-i2-1",
          title: "Единые вопросы шагов флоу в Инбоксе",
          goal: "Агент может задать структурированный вопрос пользователю и продолжить работу с контрольной точки.",
          facts: { extraNotes: [] },
          criteria: [
            { id: "c-i2-1", text: "Вопрос узла отображается в Инбоксе и возвращает запуск в работу.", source: "initial", addedAtRev: 1 },
            { id: "c-i2-2", text: "Стандартный пакет feature-delivery использует новый формат вопросов.", source: "initial", addedAtRev: 1 },
          ],
          taskIds: ["MAI-131", "PLG-29"],
          engineering: {
            oldCoreLabel: "maister 3.9",
            newCoreLabel: "maister 4.0",
            oldPkgLabel: "feature-delivery 1.3",
            newPkgLabel: "feature-delivery 1.4",
            phase: "compatible",
            held: false,
            coreFixed: true,
            targetFixed: true,
            releaseSteps: { core: "done", plugins: "done", verify: "done" },
            verifiedAtRev: 1,
          },
          acceptance: {
            status: "accepted",
            acceptedAt: "24 ноя, 18:10",
            acceptedRev: 1,
            note: "Принято по обоим репозиториям.",
            reworkComment: null,
            reworkHistory: [],
          },
        },
      ],

      tasks: [
        // Live work in maister (entry screen!)
        {
          id: "MAI-136",
          projectId: "maister",
          title: "Передавать снимок настроек проекта в запуск пакета",
          stage: "Executing",
          productGroup: "working",
          agent: "Кодер ядра",
          runner: "Claude Code",
          flow: "feature-delivery",
          activity: "Собирает единый снимок настроек перед стартом флоу",
          since: "10:18",
          spine: ["done", "done", "active", "todo"],
          step: "Контракт снимка",
          host: "eu-build-02",
          prNumber: 419,
          prState: "open",
          initiativeId: "И-3",
          dependsOn: [],
          blocks: ["PLG-34", "PLG-37"],
        },
        {
          id: "MAI-138",
          projectId: "maister",
          title: "Ускорить повторное открытие диффа в ревью",
          stage: "Executing",
          productGroup: "working",
          agent: "Кодер",
          runner: "Claude Code",
          flow: "feature-delivery",
          activity: "Кэширует подсветку неизменённых файлов",
          since: "10:08",
          spine: ["done", "done", "active", "todo"],
          step: "Реализация кэша",
          host: "eu-build-02",
          prNumber: 417,
          prState: "open",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "MAI-139",
          projectId: "maister",
          title: "Уточнить подпись контрольной точки в Инбоксе",
          stage: "Review",
          productGroup: "review",
          agent: "Ревьюер",
          runner: "Claude Code",
          flow: "bugfix",
          activity: "Готово к проверке PR #418",
          since: "09:42",
          spine: ["done", "done", "done", "active"],
          step: "Проверка диффа",
          host: "eu-build-02",
          prNumber: 418,
          prState: "open",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "MAI-140",
          projectId: "maister",
          title: "Обновить аудит-события при смене раннера",
          stage: "Queued",
          productGroup: "queued",
          agent: "Кодер",
          runner: "Codex",
          flow: "feature-delivery",
          activity: "Ждёт свободный слот · запуск уже создан",
          since: "10:22",
          kind: "run",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "MAI-131",
          projectId: "maister",
          title: "Карточка вопроса узла в Инбоксе и продолжение с чекпоинта",
          stage: "Promoted",
          productGroup: "done",
          agent: "Кодер",
          runner: "Claude Code",
          flow: "feature-delivery",
          activity: "Влито в main (PR #404)",
          since: "24 ноя",
          prNumber: 404,
          prState: "merged",
          initiativeId: "И-2",
          dependsOn: [],
          blocks: ["PLG-29"],
        },

        // Live work in maister-plugins
        {
          id: "PLG-34",
          projectId: "maister-plugins",
          title: "Чтение снимка настроек проекта в пакетах",
          stage: "Queued",
          productGroup: "queued",
          agent: "Редактор пакетов",
          runner: "Codex",
          flow: "package-release",
          activity: "Ждёт контракт из MAI-136",
          since: "10:19",
          kind: "request",
          initiativeId: "И-3",
          dependsOn: ["MAI-136"],
          blocks: ["PLG-37"],
        },
        {
          id: "PLG-37",
          projectId: "maister-plugins",
          title: "Совместная проверка снимка настроек для И-3",
          stage: "Ready",
          productGroup: "backlog",
          agent: "Валидатор",
          runner: "Codex",
          flow: "manifest-check",
          activity: "Ждёт готовности MAI-136 и PLG-34",
          since: "10:19",
          initiativeId: "И-3",
          dependsOn: ["MAI-136", "PLG-34"],
          blocks: [],
        },
        {
          id: "PLG-35",
          projectId: "maister-plugins",
          title: "Уточнить формулировки шага ревью в пакете bugfix",
          stage: "Executing",
          productGroup: "working",
          agent: "Редактор пакетов",
          runner: "Codex",
          flow: "manifest-check",
          activity: "Обновляет критерии в flow.yaml",
          since: "10:15",
          spine: ["done", "active", "todo"],
          step: "Проверка манифеста",
          host: "eu-build-03",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "PLG-36",
          projectId: "maister-plugins",
          title: "Проверить шаблоны навыков для новых пакетов",
          stage: "Queued",
          productGroup: "queued",
          agent: "Валидатор",
          runner: "Codex",
          flow: "package-release",
          activity: "Заявка принята · запуск ещё не создан",
          since: "10:25",
          kind: "request",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "PLG-29",
          projectId: "maister-plugins",
          title: "Поддержка структурированных вопросов в пакете feature-delivery",
          stage: "Promoted",
          productGroup: "done",
          agent: "Редактор пакетов",
          runner: "Codex",
          flow: "package-release",
          activity: "Опубликовано в v1.4.2",
          since: "24 ноя",
          prNumber: 88,
          prState: "merged",
          initiativeId: "И-2",
          dependsOn: ["MAI-131"],
          blocks: [],
        },

        // Standalone project «Стимулирующие выплаты» (visual continuity with project-work.png)
        {
          id: "СВ-17",
          projectId: "pay",
          title: "Согласовать округление выплат",
          stage: "WaitingOnHuman",
          productGroup: "working",
          phase: "needs",
          agent: "Аналитик",
          runner: "Claude Code",
          flow: "feature-delivery",
          activity: "Округлять каждую выплату или итог по сотруднику?",
          since: "10:24",
          spine: ["done", "done", "active", "todo"],
          step: "Согласование правила",
          host: "eu-build-03",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
          hitlQuestion: {
            prompt: "Округлять каждую выплату до целого рубля или итог по сотруднику?",
            options: [
              { id: "each", label: "Округлять каждую выплату" },
              { id: "total", label: "Округлять итог по сотруднику" },
            ],
            answered: null,
          },
        },
        {
          id: "СВ-18",
          projectId: "pay",
          title: "Сверка сумм по источникам",
          stage: "Executing",
          productGroup: "working",
          agent: "Расчётчик",
          runner: "Codex",
          flow: "feature-delivery",
          activity: "Сверяет субсидию и договор",
          since: "10:12",
          spine: ["done", "active", "todo", "todo"],
          step: "Сверка источников",
          host: "eu-build-02",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "СВ-19",
          projectId: "pay",
          title: "Исправить подписи в ведомости",
          stage: "WaitingOnHuman",
          productGroup: "working",
          phase: "human",
          owner: "Анна К.",
          agent: null,
          runner: "Claude Code",
          flow: "bugfix",
          activity: "Исправляет формулировки в ведомости",
          since: "10:20",
          host: "eu-build-02",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
        {
          id: "СВ-14",
          projectId: "pay",
          title: "Сборка отчёта за октябрь",
          stage: "Queued",
          productGroup: "queued",
          agent: "Расчётчик",
          runner: "Codex",
          flow: "feature-delivery",
          activity: "Ждёт свободный слот · запуск уже создан",
          since: "10:19",
          kind: "run",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },

        // Standalone project «Книжный клуб»
        {
          id: "КК-7",
          projectId: "club",
          title: "Приглашение на встречу",
          stage: "Executing",
          productGroup: "working",
          agent: "Редактор",
          runner: "Claude Code",
          flow: "editorial",
          activity: "Готовит текст для участников",
          since: "10:15",
          spine: ["done", "active", "todo"],
          step: "Черновик приглашения",
          host: "eu-build-03",
          initiativeId: null,
          dependsOn: [],
          blocks: [],
        },
      ],

      chats: [
        // Space conversations (tied to real historical/active initiatives — no duplicate pre-seeded min-version draft!)
        {
          id: "space-chat-context",
          scopeKind: "space",
          scopeId: "maister-platform",
          title: "Передача контекста проекта в пакеты",
          linkedInitiativeId: "И-3",
          draftProposal: null,
          taskId: null,
          runner: "Claude Code · claude-team",
          messages: [
            {
              id: "msg-ctx-1",
              role: "human",
              time: "10:12",
              text: "Хочу передавать в запускаемые пакеты единый снимок настроек проекта, чтобы пакеты не разбирали конфиг повторно.",
            },
            {
              id: "msg-ctx-2",
              role: "librarian",
              time: "10:14",
              text: "Создана инициатива И-3 и задачи MAI-136, PLG-34, PLG-37 в обоих репозиториях.",
              createdReceipt: {
                initId: "И-3",
                tasks: [
                  { id: "MAI-136", repo: "maister" },
                  { id: "PLG-34", repo: "maister-plugins" },
                  { id: "PLG-37", repo: "maister-plugins" },
                ],
              },
            },
          ],
          draft: "",
        },
        {
          id: "space-history-i2",
          scopeKind: "space",
          scopeId: "maister-platform",
          title: "Единые вопросы шагов флоу в Инбоксе",
          linkedInitiativeId: "И-2",
          draftProposal: null,
          taskId: null,
          runner: "Claude Code · claude-team",
          messages: [
            {
              id: "msg-i2-1",
              role: "human",
              time: "24 ноя",
              text: "Хочу, чтобы вопросы шагов флоу из пакетов приходили в общий Инбокс и возвращали запуск с контрольной точки.",
            },
            {
              id: "msg-i2-2",
              role: "librarian",
              time: "24 ноя",
              text: "Инициатива И-2 выполнена и принята по обоим репозиториям.",
            },
          ],
          draft: "",
        },

        // Project chats in maister
        {
          id: "chat-maister-diff",
          scopeKind: "project",
          scopeId: "maister",
          title: "Скорость открытия ревью диффа",
          linkedInitiativeId: null,
          draftProposal: null,
          taskId: "MAI-138",
          runner: "Claude Code · claude-team",
          messages: [
            {
              id: "msg-md-1",
              role: "human",
              time: "09:50",
              text: "На больших PR повторный переход между вкладками диффа подтормаживает. Что можно ускорить?",
            },
            {
              id: "msg-md-2",
              role: "librarian",
              time: "09:52",
              text: "Достаточно кэшировать разобранные блоки подсветки неизменённых файлов. Передано в MAI-138.",
            },
          ],
          draft: "",
        },

        // Project chats in maister-plugins
        {
          id: "chat-plugins-bugfix",
          scopeKind: "project",
          scopeId: "maister-plugins",
          title: "Формулировки шага ревью в bugfix",
          linkedInitiativeId: null,
          draftProposal: null,
          taskId: "PLG-35",
          runner: "Codex · codex-sol",
          messages: [
            {
              id: "msg-pb-1",
              role: "human",
              time: "10:10",
              text: "Сделаем подсказки на шаге ревью в пакете bugfix короче.",
            },
            {
              id: "msg-pb-2",
              role: "librarian",
              time: "10:12",
              text: "Подготовил формулировки для flow.yaml, задача PLG-35 в работе.",
            },
          ],
          draft: "",
        },

        // Standalone project chats: Стимулирующие выплаты
        {
          id: "period",
          scopeKind: "project",
          scopeId: "pay",
          title: "Экран расчётного периода",
          linkedInitiativeId: null,
          draftProposal: null,
          taskId: "СВ-18",
          runner: "Codex · codex-sol",
          previewKind: "pay",
          payView: { compact: false },
          messages: [
            {
              id: "msg-pay-1",
              role: "human",
              time: "10:12",
              text: "Хочу одним взглядом понять, сколько начислено за месяц и сколько осталось.",
            },
            {
              id: "msg-pay-2",
              role: "librarian",
              time: "10:14",
              text: "Собрал экран октября: сверху лимит, факт по приказам и остаток.",
              hasArtifact: true,
            },
          ],
          draft: "",
        },

        // Standalone project chat: Книжный клуб
        {
          id: "books",
          scopeKind: "project",
          scopeId: "club",
          title: "Приглашение на встречу",
          linkedInitiativeId: null,
          draftProposal: null,
          taskId: "КК-7",
          runner: "Claude Code · claude-team",
          messages: [
            {
              id: "msg-club-1",
              role: "librarian",
              time: "Вчера",
              text: "Кого приглашаем на ноябрьскую встречу и какую книгу обсудим?",
            },
          ],
          draft: "",
        },

        // Unbound conversations (без привязки)
        {
          id: "unbound-notes",
          scopeKind: "unbound",
          scopeId: null,
          title: "Заметки к планированию релиза",
          linkedInitiativeId: null,
          draftProposal: null,
          taskId: null,
          runner: "Claude Code · claude-team",
          messages: [
            {
              id: "msg-unb-1",
              role: "human",
              time: "09:15",
              text: "Запиши короткий чек-лист: перед показом команде проверить совместимость пакетов и режим просмотра старых запусков.",
            },
            {
              id: "msg-unb-2",
              role: "librarian",
              time: "09:16",
              text: "Сохранил в этой беседе без привязки. При необходимости её можно привязать к пространству или конкретному проекту.",
            },
          ],
          draft: "",
        },
      ],

      librarianNotes: {
        draft: "",
        memory: [
          {
            id: "mem-1",
            scope: "Платформа MAIster",
            content: "При изменении требований совместимости пакетов сначала проверять все 4 комбинации ядра и пакета, затем согласовывать порядок выкладки.",
          },
        ],
        quickThread: [],
      },

      activity: [
        {
          id: "act-1",
          time: "10:24",
          scope: "pay",
          actor: "Аналитик",
          text: "Запросил ответ по задаче СВ-17 «Согласовать округление выплат»",
          target: { mode: "product", view: "project", id: "pay" },
          unread: true,
        },
        {
          id: "act-2",
          time: "10:15",
          scope: "maister-plugins",
          actor: "Редактор пакетов",
          text: "Обновляет критерии в PLG-35",
          target: { mode: "product", view: "project", id: "maister-plugins" },
          unread: true,
        },
        {
          id: "act-3",
          time: "10:18",
          scope: "maister-platform",
          actor: "Кодер ядра",
          text: "Работает над MAI-136 в рамках инициативы И-3",
          target: { mode: "product", view: "initiative", id: "И-3" },
          unread: true,
        },
      ],
    };
  }

  return {
    createInitialState,
    buildProposalFromQuestion,
    refineProposalWithMessage,
    createInitialEngineering,
    compute2x2Matrix,
    buildOutcomePreviewHtml,
    buildPayPreviewHtml,
  };
})();
