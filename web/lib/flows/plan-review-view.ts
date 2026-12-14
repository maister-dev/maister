// Client-safe presentation views of the Plan-review HITL rows (ADR-137). The
// server validates the stored records; these decoders only narrow them for
// rendering and never decide what an operator may submit.

export interface PlanReviewDecisionOptionView {
  id: string;
  label: string;
  consequences: string;
}

export interface PlanReviewDecisionView {
  decisionId?: string;
  question: string;
  options: PlanReviewDecisionOptionView[];
  recommendation?: string;
}

export interface PlanReviewAssumptionView {
  id: string;
  statement: string;
  defaultLabel: string;
  impact: string;
}

export interface PlanReviewParentDecisionView {
  id: string;
  question: string;
  /** The option an earlier round chose, when this round kept that answer. */
  carriedLabel?: string;
}

export interface PlanReviewParentView {
  assumptions: PlanReviewAssumptionView[];
  decisions: PlanReviewParentDecisionView[];
  decisionCount: number;
  documentArtifactId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decisionOption(value: unknown): PlanReviewDecisionOptionView | null {
  if (!isRecord(value)) return null;
  const { id, label, consequences } = value;

  return typeof id === "string" &&
    typeof label === "string" &&
    typeof consequences === "string"
    ? { id, label, consequences }
    : null;
}

export function planReviewDecisionFromSchema(
  schema: unknown,
): PlanReviewDecisionView | null {
  if (!isRecord(schema)) return null;
  if (schema.version !== 1 || typeof schema.question !== "string") return null;

  const options = Array.isArray(schema.options)
    ? schema.options
        .map(decisionOption)
        .filter(
          (option): option is PlanReviewDecisionOptionView => option !== null,
        )
    : [];

  if (options.length < 2) return null;

  const recommendation =
    typeof schema.recommendation === "string" &&
    options.some((option) => option.id === schema.recommendation)
      ? schema.recommendation
      : undefined;

  return {
    ...(typeof schema.decisionId === "string"
      ? { decisionId: schema.decisionId }
      : {}),
    question: schema.question,
    options,
    ...(recommendation ? { recommendation } : {}),
  };
}

function assumption(value: unknown): PlanReviewAssumptionView | null {
  if (!isRecord(value)) return null;
  const { id, statement, impact, defaultDecision } = value;
  const defaultLabel = isRecord(defaultDecision)
    ? defaultDecision.label
    : undefined;

  return typeof id === "string" &&
    typeof statement === "string" &&
    typeof impact === "string" &&
    typeof defaultLabel === "string"
    ? { id, statement, defaultLabel, impact }
    : null;
}

// A parent whose stored assumptions do not all decode is not shown as a Plan
// review: a partial list would hide defaults that approval records.
export function planReviewParentFromSchema(
  schema: unknown,
): PlanReviewParentView | null {
  const raw = isRecord(schema) ? schema.planReview : undefined;

  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.assumptions) || !Array.isArray(raw.decisions)) {
    return null;
  }

  const assumptions = raw.assumptions
    .map(assumption)
    .filter((item): item is PlanReviewAssumptionView => item !== null);

  if (assumptions.length !== raw.assumptions.length) return null;

  const carried = new Map<string, string>();

  for (const answer of Array.isArray(raw.carriedAnswers)
    ? raw.carriedAnswers
    : []) {
    if (
      isRecord(answer) &&
      typeof answer.decisionId === "string" &&
      typeof answer.optionId === "string"
    ) {
      carried.set(answer.decisionId, answer.optionId);
    }
  }

  const decisions = raw.decisions.flatMap(
    (decision): PlanReviewParentDecisionView[] => {
      if (
        !isRecord(decision) ||
        typeof decision.id !== "string" ||
        typeof decision.question !== "string"
      ) {
        return [];
      }
      const carriedOptionId = carried.get(decision.id);
      const carriedLabel =
        carriedOptionId !== undefined && Array.isArray(decision.options)
          ? decision.options
              .map(decisionOption)
              .find((option) => option?.id === carriedOptionId)?.label
          : undefined;

      return [
        {
          id: decision.id,
          question: decision.question,
          ...(carriedLabel ? { carriedLabel } : {}),
        },
      ];
    },
  );

  return {
    assumptions,
    decisions,
    decisionCount: raw.decisions.length,
    documentArtifactId:
      typeof raw.documentArtifactId === "string"
        ? raw.documentArtifactId
        : null,
  };
}

// Decision ids are `^[a-z][a-z0-9_-]{0,63}$` (PlanReviewV1), so the anchor is a
// valid fragment without escaping.
export function planDecisionAnchorId(decisionId: string): string {
  return `plan-decision-${decisionId}`;
}

// Walks `text` outside inline code spans, so a `?` or `;` inside backticks
// never splits the prose around it.
function outsideCode(
  text: string,
  visit: (char: string, index: number, depth: number) => boolean,
): void {
  let inCode = false;
  let depth = 0;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (char === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (char === "(" || char === "[" || char === "{") depth += 1;
    if ((char === ")" || char === "]" || char === "}") && depth > 0) {
      depth -= 1;
    }
    if (visit(char, index, depth)) return;
  }
}

// The planner writes "<question>? <constraints and context>". The question is
// what the reviewer answers, so it leads; the context follows as detail.
export function splitPlanDecisionQuestion(question: string): {
  headline: string;
  details: string | null;
} {
  const text = question.trim();
  let split = -1;

  outsideCode(text, (char, index) => {
    if (char !== "?") return false;
    const next = text[index + 1];

    if (next !== undefined && !/\s/.test(next)) return false;
    split = index;

    return true;
  });

  if (split < 0) return { headline: text, details: null };

  const details = text.slice(split + 1).trim();

  return {
    headline: text.slice(0, split + 1).trim(),
    details: details.length > 0 ? details : null,
  };
}

function splitClauses(text: string): string[] {
  const clauses: string[] = [];
  let start = 0;

  outsideCode(text, (char, index, depth) => {
    if (char === ";" && depth === 0) {
      clauses.push(text.slice(start, index));
      start = index + 1;
    }

    return false;
  });
  clauses.push(text.slice(start));

  return clauses
    .map((clause) => clause.trim().replace(/(?<!\.)\.$/, ""))
    .filter((clause) => clause.length > 0);
}

export type InlineSegment = { code: boolean; text: string };

// Agent-written plan text marks identifiers and paths with backticks. Only
// closed code spans are styled; everything else stays verbatim text, so no
// markdown construct can restructure the operator's view of the decision.
export function inlineCodeSegments(text: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  let rest = text;

  while (rest.length > 0) {
    const open = rest.indexOf("`");
    const close = open < 0 ? -1 : rest.indexOf("`", open + 1);

    if (open < 0 || close < 0) {
      segments.push({ code: false, text: rest });
      break;
    }
    if (open > 0) segments.push({ code: false, text: rest.slice(0, open) });
    if (close > open + 1) {
      segments.push({ code: true, text: rest.slice(open + 1, close) });
    }
    rest = rest.slice(close + 1);
  }

  return segments;
}

function plainHeadingText(text: string): string {
  return text
    .replace(/\s+#+\s*$/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .trim();
}

// Second-level ATX headings outside fenced code (the plan's own `#[derive]`
// lines live in code fences). Used to offer jump links into a long plan.
export function markdownSectionTitles(markdown: string): string[] {
  const titles: string[] = [];
  let fence: string | null = null;

  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];

    if (marker) {
      if (fence === null) fence = marker[0];
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;

    const heading = /^\s{0,3}##\s+(.+)$/.exec(line)?.[1];
    const title = heading ? plainHeadingText(heading) : "";

    if (title) titles.push(title);
  }

  return titles;
}

export interface PlanConsequencesView {
  summary: string | null;
  pros: string[];
  cons: string[];
}

const PROS_MARKER = /(?:^|\s)(?:pros|плюсы)\s*:/i;
const CONS_MARKER = /(?:^|\s)(?:cons|минусы)\s*:/i;

function markerAt(
  text: string,
  marker: RegExp,
): { start: number; end: number } | null {
  const match = marker.exec(text);

  if (!match) return null;
  const start = match.index + (match[0].length - match[0].trimStart().length);

  return { start, end: match.index + match[0].length };
}

// Options usually read "Pros: a; b; c. Cons: d; e." Splitting them into two
// lists is presentation only; text without both-or-either marker stays prose.
export function parsePlanConsequences(
  text: string,
): PlanConsequencesView | null {
  const pros = markerAt(text, PROS_MARKER);
  const cons = markerAt(text, CONS_MARKER);

  if (!pros && !cons) return null;

  const markers = [
    ...(pros ? [{ kind: "pros" as const, ...pros }] : []),
    ...(cons ? [{ kind: "cons" as const, ...cons }] : []),
  ].sort((left, right) => left.start - right.start);
  const view: PlanConsequencesView = {
    summary: text.slice(0, markers[0].start).trim() || null,
    pros: [],
    cons: [],
  };

  markers.forEach((marker, index) => {
    const body = text.slice(
      marker.end,
      markers[index + 1]?.start ?? text.length,
    );

    view[marker.kind] = splitClauses(body);
  });

  return view.pros.length > 0 || view.cons.length > 0 ? view : null;
}
