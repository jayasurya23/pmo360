import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useNavigate } from "react-router-dom";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { businessDaysBetween } from "@/lib/businessDays";
import { fmtMoney } from "@/lib/money";
import MoneyInput from "@/components/MoneyInput";
import PdfPagePreview from "@/components/PdfPagePreview";
import { useConfirm } from "@/components/ConfirmDialog";
import { useApp } from "@/lib/state";
import { useAuth } from "@/auth/useAuth";
import { ApiError, isStaleVersionError, isPriceOnlyPredecessorError } from "@/lib/api";
import {
  listProposals,
  fetchProposalBoard,
  uploadProposal,
  patchProposal,
  deleteProposal,
  putProposalTree,
  recomputeProposal,
  createProposalVersion,
  createProposalVersionFromUpload,
  activateProposalVersion,
  generateProposalPdf,
  fetchProposalPdfBlob,
  downloadProposalTemplate,
  downloadProposalBundle,
  importProposalTemplate,
  unlinkProposal,
  syncProposal,
  sendProposalToTimeline,
  fetchProposalLogos,
  updateProposalLogos,
  listChangeOrders,
  linkProposalProject,
  activateProposalForProject,
  listPortfolioProjects,
  createPortfolioProject,
} from "@/lib/api";
import type {
  ProposalBoard,
  ProposalListItem,
  ProposalItemNode,
  ProposalOut,
  ProposalLogos,
  ProposalTimelineOrphan,
  ProposalTimelineResync,
  PortfolioProject,
  SplitDepositMemory,
  SplitHistoryEntry,
} from "@/lib/types";
import { format, parseISO } from "date-fns";
import clsx from "clsx";

// ---------------- constants ----------------
const PRED_TYPES = ["FS", "FF", "SS", "SF"] as const;
type PredType = (typeof PRED_TYPES)[number];

// Deepest indent the schedule tree accepts. The Name cell pads 10 + 24×depth
// inside a column that is now pinned by the table's <colgroup> rather than
// growing with content, so an unbounded indent eventually crushes the name input
// to nothing. Capped here, on the depth itself, because indent_level is also what
// derives parent_id on save — clamping only the padding would leave rows nested
// deeper than they look. Eight levels is far past anything a proposal uses.
const MAX_INDENT = 8;

// Editable project-info fields live on the Proposal row (PATCH), not the
// version's info_json — matches the backend ProposalPatch shape.
const INFO_FIELDS: { key: keyof ProposalOut; label: string }[] = [
  { key: "title", label: "Project Name" },
  { key: "customer_name", label: "Customer" },
  { key: "project_location", label: "Location" },
  { key: "project_state", label: "State" },
  { key: "project_size_mw", label: "Size (MW)" },
];

// Standard engineering delivery-milestone names offered as a datalist on
// milestone rows (the client flagged these as dropdown candidates, esp. for
// electrical). A datalist keeps it a *suggestion* list — custom names still
// type freely, satisfying "open text boxes where custom entries are required".
const STANDARD_MILESTONE_NAMES = [
  "30% Design",
  "60% Design",
  "90% Design",
  "IFP (Issued for Permit)",
  "IFC (Issued for Construction)",
  "Record Drawings",
  "Studies",
  "Stage A",
  "Stage B",
  "Final Deliverables",
];

// Schedule-table render modes (info_json.schedule_table_mode) — values must
// match the backend exactly.
const SCHEDULE_TABLE_MODES: { value: string; label: string }[] = [
  { value: "price_only", label: "Schedule of Values (Price Only)" },
  { value: "dates_only", label: "Project Schedule (Dates Only)" },
  { value: "both", label: "Both (Dates + Prices)" },
  { value: "no_dates", label: "No Dates" },
  { value: "duration_only", label: "Duration only" },
];

// US federal holiday names — drives the disabled-holidays checklist in the
// Holidays modal (these are the names the backend scheduler recognizes).
const US_FEDERAL_HOLIDAYS = [
  "New Year's Day",
  "Birthday of Martin Luther King, Jr.",
  "Washington's Birthday",
  "Memorial Day",
  "Juneteenth National Independence Day",
  "Independence Day",
  "Labor Day",
  "Columbus Day",
  "Veterans Day",
  "Thanksgiving Day",
  "Christmas Day",
];

// ---------------- flat tree helpers ----------------
/** A node decorated with a stable client key + its position in the tree.
 *  New rows get id=null, so we can't key on id — `key` is a monotonic uid. */
interface FlatNode {
  key: string;
  node: ProposalItemNode;
  depth: number;
}

let _uid = 1;
const nextKey = () => `n${_uid++}`;

/** Walk the nested tree into a depth-tagged flat list for rendering + reorder.
 *  Keys are derived once and cached on a WeakMap so they stay stable across
 *  re-renders of the same node object. */
function flatten(tree: ProposalItemNode[], keyOf: (n: ProposalItemNode) => string): FlatNode[] {
  const out: FlatNode[] = [];
  const walk = (nodes: ProposalItemNode[], depth: number) => {
    for (const n of nodes) {
      out.push({ key: keyOf(n), node: n, depth });
      if (n.children?.length) walk(n.children, depth + 1);
    }
  };
  walk(tree, 0);
  return out;
}

/** Rebuild the nested `children` structure from a flat ordered list, using
 *  each row's `indent_level` to determine parenting (matches the desktop
 *  tree's indent-driven hierarchy). Also re-syncs parent_id. */
function rebuild(flat: ProposalItemNode[]): ProposalItemNode[] {
  const roots: ProposalItemNode[] = [];
  const stack: ProposalItemNode[] = [];
  for (const raw of flat) {
    const node: ProposalItemNode = { ...raw, children: [] };
    const lvl = node.indent_level;
    while (stack.length > lvl) stack.pop();
    const parent = stack[stack.length - 1] || null;
    node.parent_id = parent ? parent.id : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

// ---------------------------------------------------------------------------
// "No Price Only row as a predecessor" — the client half of the rule enforced
// in backend/proposal/scheduling.py (find_price_only_predecessor_links). Read
// that docstring for WHY; keep the two in step if either moves.
//
// Mirrored here rather than fetched because the PM has to see the problem WHILE
// editing — the tint and the disabled options have to react to an unsaved toggle,
// not to the last server response. The server stays the authority: it re-checks
// the whole tree on save and refuses it (put_tree / recompute), so a stale tab or
// a scripted client cannot slip one past.
// ---------------------------------------------------------------------------

/** Mirror of backend is_schedulable_task — a row the date pass actually dates. */
function isSchedulableTask(n: ProposalItemNode): boolean {
  return !n.is_milestone && n.enabled && !n.price_only;
}

/** Mirror of the backend's _pi_name_key — punctuation-insensitive section match. */
function isProjectInitiationSection(n: ProposalItemNode): boolean {
  const key = (n.name || "")
    .toLowerCase()
    .split("")
    .filter((c) => /[a-z0-9]/.test(c))
    .join("");
  return key.includes("projectinitiation");
}

/**
 * Ids of every row inside a top-level "Project Initiation" section (the root
 * included), mirroring the backend's project_initiation_roots.
 *
 * Walks indent_level exactly like `rebuild` above, because indent_level IS the
 * hierarchy in this flat working array — `children` is only rebuilt at save
 * time, so a parent-pointer walk would read stale nesting mid-edit.
 *
 * PI price-only rows are legal predecessors: that section IS day one, so a
 * successor starting on day one is the intended schedule rather than a dropped
 * link. Matched loosely (and without requiring the milestone flag) for the
 * reason spelled out on the server's is_project_initiation_section — an exact
 * match refuses saves after a harmless rename without moving any date. Keep the
 * two predicates in step: if they disagree the editor tints rows the server
 * accepts, or stays silent about ones it refuses.
 */
function projectInitiationIds(flat: ProposalItemNode[]): Set<number> {
  const ids = new Set<number>();
  let inside = false;
  for (const n of flat) {
    if (n.indent_level === 0) inside = isProjectInitiationSection(n);
    if (inside && n.id != null) ids.add(n.id);
  }
  return ids;
}

/** Can `cand` legally be the predecessor of `row`? (false only for the rule.) */
function predecessorAllowed(
  cand: ProposalItemNode,
  row: ProposalItemNode,
  piIds: Set<number>,
): boolean {
  // Scoped to what the scheduler actually dates, same as the server: a link
  // between two unscheduled rows (the Project Initiation chain, Additional
  // Services) is inert and stays allowed.
  if (!isSchedulableTask(row)) return true;
  if (!cand.price_only) return true;
  return cand.id != null && piIds.has(cand.id);
}

export interface PriceOnlyLinkView {
  successor: ProposalItemNode;
  predecessor: ProposalItemNode;
  /** The predecessor's top-level section — what the "renamed PI" hint names. */
  section: ProposalItemNode | null;
}

/** Every offending link in the working tree, for the banner + the row tint. */
function findPriceOnlyPredecessorLinks(flat: ProposalItemNode[]): PriceOnlyLinkView[] {
  const piIds = projectInitiationIds(flat);
  const byId = new Map<number, ProposalItemNode>();
  const idxById = new Map<number, number>();
  flat.forEach((n, i) => {
    if (n.id != null) {
      byId.set(n.id, n);
      idxById.set(n.id, i);
    }
  });

  const out: PriceOnlyLinkView[] = [];
  for (const n of flat) {
    if (n.predecessor_id == null || !isSchedulableTask(n)) continue;
    const pred = byId.get(n.predecessor_id);
    // A predecessor id pointing at nothing is the separate missing-dependency
    // defect, already tinted gold — not this one.
    if (!pred) continue;
    if (!predecessorAllowed(pred, n, piIds)) {
      const pi = idxById.get(pred.id!);
      out.push({
        successor: n,
        predecessor: pred,
        section: pi == null ? null : indentZeroAncestor(flat, pi),
      });
    }
  }
  return out;
}

/** Does this tree still have a section the scheduler recognises as kickoff?
 *
 *  Mirrors the server's project_initiation_roots. When the answer is NO, every
 *  pre-existing "30% task keys off a PI Due-Diligence row" link in the standard
 *  structure turns into a violation — 10 of the 50 production workbooks carry
 *  exactly one — and the generic advice ("pick a different predecessor") is
 *  wrong for all of them. The banner has to say the section is the cause, or the
 *  PM is hunting a defect that isn't there. */
function hasProjectInitiationSection(flat: ProposalItemNode[]): boolean {
  return flat.some((n) => n.indent_level === 0 && isProjectInitiationSection(n));
}

/** Rows that would depend on `row` once it becomes price-only.
 *
 *  Only the ones that would actually BREAK: a dependent inside Project
 *  Initiation stays legal, so refusing the toggle for it would be an
 *  over-block. `locked` rides along because a locked dependent can't be
 *  repointed at all (predecessor_id is in _LOCKED_PROTECTED_FIELDS server-side),
 *  which changes the instruction we give. */
function schedulableDependentsOf(
  row: ProposalItemNode,
  flat: ProposalItemNode[],
  piIds: Set<number>,
): ProposalItemNode[] {
  if (row.id == null) return [];
  const asPriceOnly = { ...row, price_only: true };
  return flat.filter(
    (n) =>
      n.predecessor_id === row.id &&
      isSchedulableTask(n) &&
      !predecessorAllowed(asPriceOnly, n, piIds),
  );
}

/** The illegal predecessor `row` would end up with once `patch` is applied.
 *
 *  The OTHER two ways into this violation: `On` and `MS`. A disabled row, or a
 *  milestone, may legally point at a Price Only row (isSchedulableTask is false,
 *  so nothing is scheduled) — ticking On or unticking MS makes that dormant link
 *  live. Both went straight through onUpdate while the neighbouring `$ only`
 *  checkbox refused loudly, so the PM got a fresh blocking error with no
 *  connection to the click that caused it. */
function illegalPredecessorAfter(
  row: ProposalItemNode,
  patch: Partial<ProposalItemNode>,
  flat: ProposalItemNode[],
  piIds: Set<number>,
): ProposalItemNode | undefined {
  const next = { ...row, ...patch };
  if (isSchedulableTask(row) || !isSchedulableTask(next)) return undefined;
  if (next.predecessor_id == null) return undefined;
  const pred = flat.find((n) => n.id === next.predecessor_id);
  return pred && !predecessorAllowed(pred, next, piIds) ? pred : undefined;
}

/** Refusal copy for the MS / On toggles: the row itself would become the
 *  offender, so it names the PREDECESSOR (the thing to repoint), not dependents. */
function armsPriceOnlyMsg(
  row: ProposalItemNode,
  pred: ProposalItemNode,
  what: string,
): string {
  return (
    `Can't switch “${row.name || `#${row.id}`}” ${what} — it would then be scheduled, ` +
    `and its predecessor “${pred.name || `#${pred.id}`}” is Price Only, which has no ` +
    `schedule dates to follow. Pick a different predecessor for this row first, or ` +
    `switch Price Only off on that one.`
  );
}

/** "A", "A and B", "A, B and C" — 2 names then a count, so the banner stays one line. */
function nameList(nodes: ProposalItemNode[]): string {
  const names = nodes.map((n) => `“${n.name || `#${n.id}`}”`);
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** "Electrical Engineering · IFC" for each stranded Timeline bar. The
 *  (discipline, milestone) pair is all that ties a bar to a phase, so it is
 *  also the only handle the PM has for finding it on the board. */
function orphanNames(list: ProposalTimelineOrphan[]): string {
  return list
    .map((o) => (o.milestone ? `${o.discipline} · ${o.milestone}` : o.discipline))
    .join(", ");
}

function blankNode(
  indent: number,
  type: "section" | "milestone" | "task" = "task",
): ProposalItemNode {
  const base: ProposalItemNode = {
    id: null,
    name: "New task",
    duration: 0,
    price: 0,
    start_date: "",
    end_date: "",
    is_milestone: false,
    indent_level: indent,
    predecessor_id: null,
    predecessor_type: "FS",
    predecessor_type_user_set: false,
    lag: 0,
    targeted_hours: null,
    is_start_pinned: false,
    enabled: true,
    price_only: false,
    show_start_date: true,
    show_end_date: true,
    task_utilization: null,
    parent_id: null,
    children: [],
  };
  if (type === "section") {
    return { ...base, is_milestone: true, indent_level: 0, name: "New Section" };
  }
  if (type === "milestone") {
    return { ...base, is_milestone: true, indent_level: indent, name: "New Milestone" };
  }
  return base; // task
}

const fmtDate = (iso: string | null | undefined) =>
  iso ? format(parseISO(iso), "MMM d, yyyy") : "—";

/** ` · active` / ` · history` for a project-linked proposal — several proposals
 *  may share a Project (revisions, re-bids) but only one is live. History rows
 *  stay in the picker, badged rather than hidden, or they'd be unreachable.
 *  Renders nothing while the field is absent, so a server that doesn't send it
 *  yet can't label every proposal "history". */
const activeSuffix = (p: {
  project_id: number | null;
  is_active_for_project: boolean;
}) =>
  p.project_id == null
    ? ""
    : p.is_active_for_project === true
      ? " · active"
      : p.is_active_for_project === false
        ? " · history"
        : "";

// ---------------- mm/dd/yy date math (tree dates, NOT ISO) ----------------
/** Parse a `mm/dd/yy` string into a Date (local midnight). Returns null on
 *  empty / unparseable input — the tree dates are server-rendered strings. */
function parseMdy(s: string | null | undefined): Date | null {
  if (!s) return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s.trim());
  if (!m) return null;
  let yr = Number(m[3]);
  if (yr < 100) yr += 2000;
  const d = new Date(yr, Number(m[1]) - 1, Number(m[2]));
  return isNaN(d.getTime()) ? null : d;
}

/** Convert an ISO `yyyy-mm-dd` (HTML date input value) → `mm/dd/yy`. */
function isoToMdy(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return "";
  return `${m[2]}/${m[3]}/${m[1].slice(2)}`;
}

/** Convert a `mm/dd/yy` → ISO `yyyy-mm-dd` for the HTML date input value. */
function mdyToIso(mdy: string): string {
  const d = parseMdy(mdy);
  if (!d) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Inclusive whole-day count between two dates (day-diff + 1). */
function inclusiveDays(start: Date, end: Date): number {
  const ms = end.getTime() - start.getTime();
  return Math.round(ms / 86400000) + 1;
}

// ---------------- project summary (client-side, mirrors desktop) ----------------
interface DisciplineLine {
  name: string;
  present: boolean;
  amount: number;
  start: Date | null;
  end: Date | null;
  // Working days = the discipline milestone's rolled-up duration (business days),
  // i.e. the exact value shown in the Schedule tree's Dur column.
  workingDays: number | null;
}
interface ProjectSummary {
  total: number;
  depositAmount: number;
  depositPct: number;
  net: number;
  start: Date | null;
  end: Date | null;
  calendarDays: number | null;
  /** Weekdays in the span minus holidays — counted the same way the backend
   *  scheduler counts the Schedule table's Dur column, so the two agree. */
  businessDays: number | null;
  disciplines: DisciplineLine[];
}

const SUMMARY_DISCIPLINES = [
  "Civil Engineering",
  "Electrical Engineering",
  "Structural Engineering",
] as const;

/** Root sections that are NOT a discipline. Mirrors — deliberately, verbatim —
 *  the deny-list in backend proposal/scheduling.py build_tree, down to the
 *  substring test on the lowered name. That list decides which root sections get
 *  Client Review injected, i.e. which ones the backend already treats as real
 *  engineering; a second list that drifted from it would put a section on this
 *  card that the scheduler considers administrative. Keep the two in step. */
const NON_DISCIPLINE_SECTIONS = [
  "project initiation",
  "project closeout",
  "additional services",
  "record drawings",
  "client review",
  "assumptions",
  "exclusions",
];

/** Recompute the client-side summary from the working flat tree. Mirrors the
 *  desktop "Project Summary" panel: total = Σ price over enabled top-level
 *  nodes; deposit = the enabled "Deposit" node's price; dates = earliest /
 *  latest enabled tree date (mm/dd/yy). Disciplines match top-level nodes by
 *  exact name (only when present + enabled). */
function computeSummary(
  flat: ProposalItemNode[],
  info: Record<string, any>,
  config: Record<string, any> = {},
): ProjectSummary {
  const enabled = flat.filter((n) => n.enabled);

  const total = enabled
    .filter((n) => n.indent_level === 0)
    .reduce((s, n) => s + (Number(n.price) || 0), 0);

  const depositNode = enabled.find(
    (n) => (n.name || "").trim().toLowerCase() === "deposit",
  );
  const depositAmount = depositNode ? Number(depositNode.price) || 0 : 0;
  const depositPct =
    depositAmount > 0 && total > 0
      ? (depositAmount / total) * 100
      : Number(info?.deposit_percent ?? 30);
  const net = total - depositAmount;

  // earliest / latest enabled tree date (consider both start + end columns,
  // since milestones may carry only one)
  let start: Date | null = null;
  let end: Date | null = null;
  for (const n of enabled) {
    for (const d of [parseMdy(n.start_date), parseMdy(n.end_date)]) {
      if (!d) continue;
      if (!start || d < start) start = d;
      if (!end || d > end) end = d;
    }
  }
  const calendarDays = start && end ? inclusiveDays(start, end) : null;
  // Honour the same holiday config the scheduler used, so this figure matches
  // the Dur values in the Schedule table rather than offering a second opinion.
  const businessDays = businessDaysBetween(start, end, {
    disabled: config?.disabled_holidays,
    custom: config?.custom_holidays,
  });

  const line = (name: string, node?: ProposalItemNode): DisciplineLine =>
    node
      ? {
          name,
          present: true,
          amount: Number(node.price) || 0,
          start: parseMdy(node.start_date),
          end: parseMdy(node.end_date),
          // Same rolled-up business-day duration the Schedule tree shows for this
          // milestone (node.duration), so the two views agree.
          workingDays: node.duration != null ? Number(node.duration) : null,
        }
      : { name, present: false, amount: 0, start: null, end: null, workingDays: null };

  // The three standard disciplines always hold a slot, in this order, even when
  // the proposal has none of them — the greyed line is how a PM notices one is
  // missing. Everything else Castillo sections a proposal by (Substation, BESS,
  // whatever is invented next) is appended in schedule order, so the card reads
  // like the tree rather than going stale the day a new discipline appears.
  // Matching is case-insensitive on BOTH sides: if the fixed lookup and the
  // append filter disagreed on what counts as the same discipline, an oddly
  // cased "Civil engineering" would be listed twice or dropped entirely.
  const claimed = new Set<string>(SUMMARY_DISCIPLINES.map((d) => d.toLowerCase()));
  const disciplines: DisciplineLine[] = SUMMARY_DISCIPLINES.map((name) =>
    line(
      name,
      enabled.find(
        (n) =>
          n.indent_level === 0 &&
          (n.name || "").trim().toLowerCase() === name.toLowerCase(),
      ),
    ),
  );
  for (const n of enabled) {
    const name = (n.name || "").trim();
    const key = name.toLowerCase();
    // `is_milestone` is what makes a root row a *section* (a bare top-level task
    // is not a discipline), matching build_tree's own root test. Deposit is
    // excluded by the same exact-name rule that finds it above — it is a payment
    // line, not work.
    if (
      !name ||
      key === "deposit" ||
      n.indent_level !== 0 ||
      !n.is_milestone ||
      NON_DISCIPLINE_SECTIONS.some((k) => key.includes(k))
    )
      continue;
    // Two sections sharing a name would collide on the card's `key={d.name}`.
    if (claimed.has(key)) continue;
    claimed.add(key);
    disciplines.push(line(name, n));
  }

  return {
    total,
    depositAmount,
    depositPct,
    net,
    start,
    end,
    calendarDays,
    businessDays,
    disciplines,
  };
}

const fmtSummaryDate = (d: Date | null) =>
  d ? format(d, "MM/dd/yy") : "—";

// ---------------- milestone cumulative cost (client-side roll-up) ----------------
/** Sum `price` over all ENABLED non-milestone descendants of the row at
 *  `index` in the flat list — the contiguous block of rows after it whose
 *  indent_level is strictly greater. Mirrors the desktop rule: milestones /
 *  sections show the live roll-up of their child task costs, never an editable
 *  value. */
function milestoneRollup(flat: ProposalItemNode[], index: number): number {
  const ms = flat[index];
  if (!ms) return 0;
  let sum = 0;
  for (let i = index + 1; i < flat.length; i++) {
    if (flat[i].indent_level <= ms.indent_level) break;
    const n = flat[i];
    if (!n.is_milestone && n.enabled) sum += Number(n.price) || 0;
  }
  return sum;
}

/** True when the row at `index` is a descendant of a "Project Initiation"
 *  milestone. Mirrors backend calendar.adjusted_duration / scheduling
 *  is_in_project_initiation: those tasks are exempt from utilization scaling. */
function isUnderProjectInitiation(flat: ProposalItemNode[], index: number): boolean {
  const cur = flat[index];
  if (!cur) return false;
  let targetIndent = cur.indent_level;
  for (let i = index - 1; i >= 0 && targetIndent > 0; i--) {
    const n = flat[i];
    if (n.indent_level < targetIndent) {
      if (n.is_milestone && (n.name || "").trim().toLowerCase() === "project initiation")
        return true;
      targetIndent = n.indent_level; // climb to this ancestor's parent next
    }
  }
  return false;
}

/** Utilization-adjusted (effective) working-day duration a leaf task will take,
 *  = ceil(duration / (util/100)). Faithful to backend calendar.adjusted_duration:
 *  milestones, Project-Initiation and Client-Review tasks are never adjusted,
 *  a per-task utilization overrides the project rate, and adjustment only
 *  applies when 0 < util < 100. Returns the base duration otherwise. */
function effectiveDuration(
  node: ProposalItemNode,
  index: number,
  flat: ProposalItemNode[],
  projectUtil: number,
): number {
  const base = Number(node.duration) || 0;
  if (node.is_milestone || base <= 0) return base;
  if ((node.name || "").toLowerCase().includes("client review")) return base;
  if (isUnderProjectInitiation(flat, index)) return base;
  let util: number;
  if (node.task_utilization != null && String(node.task_utilization) !== "") {
    const t = Number(node.task_utilization);
    util = t > 0 ? t : 100;
  } else {
    util = projectUtil > 0 ? projectUtil : 100;
  }
  if (util <= 0 || util >= 100) return base;
  return Math.ceil(base / (util / 100));
}

// ---------------- Split Deposit helpers (pure, on the flat tree) ----------------
/** Stable per-node key for split memory: id-bearing nodes only. New unsaved
 *  rows (id null) are NOT eligible — keeps memory round-trip-safe. */
const memKey = (n: ProposalItemNode) => String(n.id);

// Python round() semantics — round half to even ("banker's rounding") — to
// match the desktop's int(round(...)) in the split-deposit math exactly.
const round_half_to_int = (x: number) => {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1; // exactly .5 -> nearest even
};
const ceil10 = (x: number) => Math.ceil(x / 10) * 10;

/** First node named exactly "deposit" or whose name includes "30% deposit"
 *  (case-insensitive). Found, never created. */
function findDepositItem(flat: ProposalItemNode[]): ProposalItemNode | null {
  for (const n of flat) {
    const name = (n.name || "").trim().toLowerCase();
    if (name === "deposit" || name.includes("30% deposit")) return n;
  }
  return null;
}

/** Walk upward in the flat list from `index` to the nearest indent_level===0
 *  row (the engineering-discipline ancestor). */
function indentZeroAncestor(
  flat: ProposalItemNode[],
  index: number,
): ProposalItemNode | null {
  for (let i = index; i >= 0; i--) {
    if (flat[i].indent_level === 0) return flat[i];
  }
  return null;
}

/** Enabled Due Diligence nodes in [civil, electrical] order. A node qualifies
 *  iff its name includes "due diligence"/"due dilligence", it's enabled, AND
 *  its indent-0 engineering ancestor ("civil engineering"/"electrical
 *  engineering") exists + is enabled. Returns at most one per discipline,
 *  civil first. */
function findDueDiligenceItems(flat: ProposalItemNode[]): ProposalItemNode[] {
  // Port of desktop find_due_diligence_items (Full_proposal_V9.py:6418-6473):
  // a DD item is a valid allocation target iff the corresponding TOP-LEVEL
  // engineering section ("Civil/Electrical Engineering") exists AND is enabled.
  // The discipline is decided by the DD item's OWN name ("civil"/"electrical"),
  // NOT by where it's nested — the canonical DD rows ("Civil Start - Civil Due
  // Diligence") live under Project Initiation, not under the engineering
  // sections, so an ancestor-walk would wrongly find nothing.
  let civilSectionEnabled = false;
  let electricalSectionEnabled = false;
  for (const n of flat) {
    if (n.indent_level !== 0 || !n.name) continue;
    const top = n.name.trim().toLowerCase();
    if (top === "civil engineering") civilSectionEnabled = !!n.enabled;
    else if (top === "electrical engineering") electricalSectionEnabled = !!n.enabled;
  }
  let civil: ProposalItemNode | null = null;
  let electrical: ProposalItemNode | null = null;
  for (const n of flat) {
    if (!n.enabled || !n.name) continue;
    const name = n.name.toLowerCase();
    if (!name.includes("due diligence") && !name.includes("due dilligence"))
      continue;
    if (name.includes("civil") && civil === null && civilSectionEnabled) civil = n;
    else if (
      name.includes("electrical") &&
      electrical === null &&
      electricalSectionEnabled
    )
      electrical = n;
  }
  const out: ProposalItemNode[] = [];
  if (civil) out.push(civil);
  if (electrical) out.push(electrical);
  return out;
}

/** Σ price over enabled indent_level===0 nodes. */
function proposalTotalOf(flat: ProposalItemNode[]): number {
  return flat
    .filter((n) => n.enabled && n.indent_level === 0)
    .reduce((s, n) => s + (Number(n.price) || 0), 0);
}

const roundTo2 = (x: number) => Math.round(x * 100) / 100;

/** Compute per-task starting percentages (desktop safeSplit). */
function safeSplit(
  selected: ProposalItemNode[],
  mode: "percent_of_each" | "percent_of_deposit",
  globalPct: number,
  calcDeposit: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  const N = selected.length;
  if (N === 0) return out;
  if (mode === "percent_of_each") {
    for (const t of selected) out[memKey(t)] = globalPct;
    return out;
  }
  const totalAvailable = selected.reduce((s, t) => s + (Number(t.price) || 0), 0);
  if (totalAvailable > 0 && calcDeposit <= totalAvailable) {
    const equalPct = roundTo2(100 / N);
    const equalAmt = (equalPct / 100) * calcDeposit;
    const allCanAfford = selected.every((t) => (Number(t.price) || 0) >= equalAmt);
    if (allCanAfford) {
      for (const t of selected) out[memKey(t)] = equalPct;
      return out;
    }
    // per-task safe percentage, then normalize so Σ === 100
    let total = 0;
    for (const t of selected) {
      const price = Number(t.price) || 0;
      const p = roundTo2(
        Math.min((price / totalAvailable) * 100, (price / calcDeposit) * 100),
      );
      out[memKey(t)] = p;
      total += p;
    }
    if (total > 0) {
      for (const t of selected) {
        out[memKey(t)] = roundTo2((out[memKey(t)] * 100) / total);
      }
    }
    return out;
  }
  const eq = roundTo2(100 / N);
  for (const t of selected) out[memKey(t)] = eq;
  return out;
}

const SPLIT_DEFAULTS: SplitDepositMemory = {
  deposit_percentage: 30.0,
  split_mode: "percent_of_each",
  deposit_target: "deposit",
  has_been_applied: false,
  task_percentages: {},
  original_task_prices: {},
  original_target_prices: {},
  selected_task_keys: [],
};

// ---------------- main ----------------
export default function Proposals() {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { isAuthenticated } = useAuth();
  const { currentProject, selectedSubProject } = useApp();

  const [list, setList] = useState<ProposalListItem[]>([]);
  // Project tier (sites under the header's portfolio) for the proposal link picker.
  const [projectsForPortfolio, setProjectsForPortfolio] = useState<PortfolioProject[]>([]);
  const [newProjectName, setNewProjectName] = useState("");
  const [board, setBoard] = useState<ProposalBoard | null>(null);
  const [loading, setLoading] = useState(true);
  const [boardLoading, setBoardLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [calcError, setCalcError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // What the last save / recompute did to the proposal's Timeline bars. Null
  // whenever the proposal has never been sent to the Timeline (the resync is a
  // no-op then) or the server predates the feature.
  const [timelineResync, setTimelineResync] =
    useState<ProposalTimelineResync | null>(null);

  // working copy of the tree (flat, ordered) — edits mutate this; saves send
  // the rebuilt nested tree and replace it with the server's recomputed result.
  const [flat, setFlat] = useState<ProposalItemNode[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  // last-focused/clicked row key — drives where typed Add inserts AND the
  // predecessor/successor row highlight. Stays the last-clicked key. undefined
  // when nothing is selected (typed Add then appends / makes top-level).
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  // multi-select set (desktop Ctrl/Shift click model) — every key in here gets
  // the selection ring. `selectedKey` above remains the single last-clicked key
  // that drives the +Add anchor + predecessor/successor highlight.
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  // range-select anchor (Shift+Click extends from here to the clicked row).
  const [anchorKey, setAnchorKey] = useState<string | undefined>(undefined);
  // view-only collapse: keys of parent rows whose descendants are hidden. Never
  // touches `flat` / the saved tree — only filters what's rendered.
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(new Set());
  // Alt+Click "link predecessor" arming: the row whose predecessor we're about
  // to set on the next Alt+Click. undefined when not arming.
  const [linkSourceKey, setLinkSourceKey] = useState<string | undefined>(undefined);
  // transient banner shown while a predecessor link is being armed/committed.
  const [linkBanner, setLinkBanner] = useState<{ tone: "amber" | "green"; msg: string } | null>(null);
  // Every banner on this page renders ABOVE a table that routinely runs to 200
  // rows, while the controls that raise one live in a sticky toolbar or far down
  // that table — so a refusal fired at row 150 (the `$ only` checkbox simply not
  // ticking, Save just re-enabling) landed ~2000px off-screen and read as a dead
  // control. Pull the stack into view whenever a NEW refusal arrives.
  const bannerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (calcError || linkBanner) {
      bannerRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [calcError, linkBanner]);

  // working copies of the version's info_json + config (save-only / recompute
  // drivers). Seeded from the board; flushed back on every board response.
  const [infoDraft, setInfoDraft] = useState<Record<string, any>>({});
  const [configDraft, setConfigDraft] = useState<Record<string, any>>({});
  const [showHolidays, setShowHolidays] = useState(false);
  // Collapsible header sections (Project Information open by default).
  const [openInfo, setOpenInfo] = useState(true);
  const [openPdfOpts, setOpenPdfOpts] = useState(false);
  // Deliverable branding logos (data URLs) — loaded per proposal, not on the
  // board/list responses. company_logo null => bundled Castillo default.
  const [logos, setLogos] = useState<ProposalLogos>({
    company_logo: null,
    client_logo: null,
  });
  const [logoBusy, setLogoBusy] = useState(false);
  const [sendingToTimeline, setSendingToTimeline] = useState(false);

  // Patch a single info/config field + mark dirty so Save lights up.
  const updateInfo = (patch: Record<string, any>) => {
    setInfoDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };
  const updateConfig = (patch: Record<string, any>) => {
    setConfigDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };

  // stable per-node keys for the flat list (recomputed when board reloads)
  const keyMap = useRef(new WeakMap<ProposalItemNode, string>());
  const keyOf = useCallback((n: ProposalItemNode) => {
    let k = keyMap.current.get(n);
    if (!k) {
      k = nextKey();
      keyMap.current.set(n, k);
    }
    return k;
  }, []);
  // Clone a row for the flat list, carrying its key onto the copy. keyOf() mints
  // a FRESH key for an object it has never seen, so a plain `{ ...n }` remounts
  // the row (dropping focus, caret and any in-progress MoneyInput draft) and
  // strands every key the page holds elsewhere — the selection set, the collapse
  // set, the armed predecessor link. Every mutator clones through here so the
  // next one added can't forget.
  const cloneRow = useCallback(
    (n: ProposalItemNode, patch?: Partial<ProposalItemNode>) => {
      const next = { ...n, ...patch };
      keyMap.current.set(next, keyOf(n));
      return next;
    },
    [keyOf],
  );

  // Ids for rows minted in the browser. A predecessor link is stored as the
  // TARGET row's id, so a row without one cannot be offered as a predecessor —
  // which is why a milestone added by hand was missing from every dropdown until
  // a save round-trip let the server name it (serialization._adopt_unsaved_rows).
  // Naming it here closes that gap inside the editing session; the server keeps
  // whatever id the client already assigned.
  const nextIdRef = useRef(1);

  // Adopt a tree that came back from the server: fresh row keys, plus the id
  // counter re-seeded above every id in that tree. EVERY path that replaces
  // `flat` from a server response goes through here — a counter left over from
  // the previously open board would re-issue an id this tree already uses, and a
  // duplicate id silently re-points the older row's dependents at the new row.
  const adoptServerTree = useCallback(
    (tree: ProposalItemNode[]) => {
      keyMap.current = new WeakMap();
      const rows = flatten(tree, keyOf).map((f) => f.node);
      nextIdRef.current =
        rows.reduce((hi, n) => (n.id != null && n.id > hi ? n.id : hi), 0) + 1;
      setFlat(rows);
    },
    [keyOf],
  );

  // The one way to create a row. blankNode leaves `id` null and mints no key, and
  // a row missing either is broken in ways that only surface later — unpickable
  // as a predecessor, remounted (losing focus) on the next edit. Routing all of
  // the add/seed actions through here means the next one added can't forget.
  const newRow = useCallback(
    (
      indent: number,
      type?: "section" | "milestone" | "task",
      patch?: Partial<ProposalItemNode>,
    ) => {
      const node: ProposalItemNode = {
        ...blankNode(indent, type),
        ...patch,
        id: nextIdRef.current++,
      };
      keyOf(node);
      return node;
    },
    [keyOf],
  );

  // dialogs
  const [showUpload, setShowUpload] = useState(false);
  const [showNewVersion, setShowNewVersion] = useState(false);
  const [showPdf, setShowPdf] = useState(false);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfKind, setPdfKind] = useState<"sov" | "schedule" | "both">("schedule");
  const [showPdfChooser, setShowPdfChooser] = useState(false);
  const [showSync, setShowSync] = useState(false);

  // Approved change orders on this proposal's owning portfolio — drives the
  // "revised contract value" rollup (original proposal total + approved COs).
  // `portfolioProjects` is how many Project-tier sites share that portfolio, and
  // decides whether the total can be read as this proposal's (see `coScope`);
  // null means we couldn't establish it.
  const [coApproved, setCoApproved] = useState<{
    total: number;
    count: number;
    portfolioProjects: number | null;
  } | null>(null);
  // Monotonic token so a slow approved-CO fetch from a previously-open proposal
  // can't land on top of the one now displayed (fire-and-forget has no abort).
  const coReqRef = useRef(0);
  // `projectsForPortfolio` mirrored for loadBoard, tagged with the portfolio it
  // was fetched for. Held in a ref rather than read as state so the board loader
  // doesn't take a dependency on the picker and re-run every time it refreshes.
  const pfProjectsRef = useRef<{ portfolioId: number; count: number } | null>(null);

  const proposalId = board?.proposal.id ?? null;
  const activeVersion = board?.version ?? null;
  const activeVersionId = activeVersion?.id ?? null;

  const flashToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 6000);
  };

  // ---- loaders ----
  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      // Inherit the header's portfolio selection: when a portfolio is picked in
      // the top context bar, scope the list to it; otherwise show every proposal
      // (standalone + across all portfolios).
      const rows = await listProposals(currentProject?.id ?? undefined);
      setList(rows);
      setError(null);
      return rows;
    } catch (e: any) {
      setError(e?.message || "Failed to load proposals");
      return [];
    } finally {
      setLoading(false);
    }
  }, [currentProject?.id]);

  useEffect(() => {
    void loadList();
  }, [loadList, isAuthenticated]);

  // Projects (sites) under the header's portfolio — drives the proposal's
  // Project link picker. Re-fetched whenever the portfolio selection changes,
  // and also whenever the portfolio list is refreshed (keying on the
  // currentProject object, not just its id) so a project created via the header
  // "＋ New project" dialog shows up here without a reload.
  useEffect(() => {
    if (!currentProject) {
      setProjectsForPortfolio([]);
      pfProjectsRef.current = null;
      return;
    }
    const pfId = currentProject.id;
    let cancelled = false;
    void listPortfolioProjects(pfId)
      .then((rows) => {
        if (cancelled) return;
        setProjectsForPortfolio(rows);
        pfProjectsRef.current = { portfolioId: pfId, count: rows.length };
      })
      .catch(() => {
        if (cancelled) return;
        setProjectsForPortfolio([]);
        // An empty picker is a fine fallback; an empty COUNT is not — it would
        // read as "no sibling projects" to the CO rollup. Leave it unknown.
        pfProjectsRef.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [currentProject]);

  // Re-seed the info/config working copies from a freshly-fetched version.
  const seedDrafts = useCallback((v: { info?: Record<string, any>; config?: Record<string, any> }) => {
    setInfoDraft({ ...(v.info ?? {}) });
    setConfigDraft({ ...(v.config ?? {}) });
  }, []);

  const loadBoard = useCallback(
    async (id: number) => {
      setBoardLoading(true);
      setCalcError(null);
      setConflict(null);
      try {
        const b = await fetchProposalBoard(id);
        setBoard(b);
        // Approved change orders on this proposal's portfolio → contract-value
        // rollup. Best-effort + non-blocking; standalone proposals (no portfolio)
        // have no COs to tie in. The token invalidates any earlier in-flight
        // fetch so switching proposals can't show a stale portfolio's figure.
        // The Project count rides along because change orders are still filed
        // against the PORTFOLIO: with sibling sites under it the total covers
        // more than this proposal, and the panel has to say so.
        const coToken = ++coReqRef.current;
        setCoApproved(null);
        const pfId = b.proposal.portfolio_id;
        if (pfId != null) {
          // The Project-link picker already fetched this same list whenever the
          // board's portfolio is the header's. Reuse its count instead of asking
          // twice — and fall back to it if the fetch fails, because a transient
          // error otherwise downgrades a legitimate single-project portfolio to
          // "portfolio-wide" and silently withholds its Revised value. Unknown
          // still has to read as "can't attribute", never "no sibling projects".
          const cachedCount = () => {
            const c = pfProjectsRef.current;
            return c && c.portfolioId === pfId ? c.count : null;
          };
          const cached = cachedCount();
          void Promise.all([
            listChangeOrders(pfId, "approved"),
            cached != null
              ? Promise.resolve<number | null>(cached)
              : listPortfolioProjects(pfId).then(
                  (rows) => rows.length as number | null,
                  cachedCount,
                ),
          ])
            .then(([cos, portfolioProjects]) => {
              if (coReqRef.current !== coToken) return; // superseded
              setCoApproved({
                total: cos.reduce(
                  (s, c) => s + (Number(c.total_amount) || 0),
                  0,
                ),
                count: cos.length,
                portfolioProjects,
              });
            })
            .catch(() => {
              /* stale or failed; the sync setCoApproved(null) above stands */
            });
        }
        // Logos live off the board response — fetch them alongside, non-blocking.
        setLogos({ company_logo: null, client_logo: null });
        void fetchProposalLogos(id)
          .then(setLogos)
          .catch(() => setLogos({ company_logo: null, client_logo: null }));
        adoptServerTree(b.version.tree);
        seedDrafts(b.version);
        setDirty(false);
        setError(null);
        // keys are re-minted on reload — drop any selection/collapse/link state
        // so we never leave a stale ring or armed link pointing at a dead key.
        setSelectedKey(undefined);
        setSelectedKeys(new Set());
        setAnchorKey(undefined);
        setCollapsedKeys(new Set());
        setLinkSourceKey(undefined);
        setLinkBanner(null);
      } catch (e: any) {
        setError(e?.message || "Failed to load proposal");
      } finally {
        setBoardLoading(false);
      }
    },
    [adoptServerTree, seedDrafts],
  );

  // Default the open proposal to the one matching the project picked in the
  // global header (Client › Portfolio › Project) — proposal titles mirror the
  // sub-project name (e.g. "Gonzo", "Nesler Rd"). The dropdown stays available
  // as an optional manual override.
  useEffect(() => {
    if (!selectedSubProject || list.length === 0) return;
    const sub = selectedSubProject.trim().toLowerCase();
    const match = list.find((p) => {
      const t = (p.title || "").trim().toLowerCase();
      return t === sub || t.startsWith(sub) || sub.startsWith(t);
    });
    if (match && match.id !== proposalId) void loadBoard(match.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSubProject, list]);

  // After any version-board response, refresh local tree + list metadata.
  const applyBoard = useCallback(
    (b: ProposalBoard) => {
      setBoard(b);
      adoptServerTree(b.version.tree);
      seedDrafts(b.version);
      setDirty(false);
      setCalcError(null);
      setSelectedKey(undefined);
      setSelectedKeys(new Set());
      setAnchorKey(undefined);
      setCollapsedKeys(new Set());
      setLinkSourceKey(undefined);
      setLinkBanner(null);
      // Activate / new version / from-upload resync the Timeline too; a plain
      // board read carries null, which also clears the previous save's report.
      setTimelineResync(b.timeline_resync ?? null);
    },
    [adoptServerTree, seedDrafts],
  );

  // ---- project-info PATCH (optimistic + 409 reload) ----
  async function patchInfo(patch: Partial<ProposalOut>) {
    if (!board) return;
    const prev = board.proposal;
    setBoard({ ...board, proposal: { ...prev, ...patch } });
    try {
      const updated = await patchProposal(prev.id, {
        ...patch,
        expected_version: prev.version,
      });
      setBoard((b) => (b ? { ...b, proposal: updated } : b));
      setConflict(null);
      void loadList();
    } catch (e) {
      if (isStaleVersionError(e)) {
        setConflict(
          "Someone else edited this proposal while you were editing — reloading the latest.",
        );
      }
      await loadBoard(prev.id);
    }
  }

  // ---- logos: upload / replace / clear (independent of the identity lock) ----
  async function saveLogos(patch: {
    company_logo?: string | null;
    client_logo?: string | null;
  }) {
    if (!board) return;
    setLogoBusy(true);
    try {
      const next = await updateProposalLogos(board.proposal.id, patch);
      setLogos(next);
      setToast("Logo updated");
    } catch (e: any) {
      setError(e?.message || "Failed to update logo");
    } finally {
      setLogoBusy(false);
    }
  }

  // ---- tree edits (local only until Save) ----
  // Render straight from the working `flat` array (stable node objects, so
  // keys + input focus survive re-renders). Depth = indent_level; we only
  // rebuild the nested `children` structure at save time.
  const flatNodes = useMemo(
    () => flat.map((node) => ({ key: keyOf(node), node, depth: node.indent_level })),
    [flat, keyOf],
  );

  // Price-only-predecessor detection, live against the working tree so an
  // existing violation is visible the moment the proposal opens — the PM has to
  // be able to get IN and find the row, not just be refused on save. Computed
  // once per edit and handed down; a per-row scan would be O(rows²).
  const piIds = useMemo(() => projectInitiationIds(flat), [flat]);
  const priceOnlyLinks = useMemo(() => findPriceOnlyPredecessorLinks(flat), [flat]);
  const hasPiSection = useMemo(() => hasProjectInitiationSection(flat), [flat]);

  // Take the PM to a named row. Without this the banner is a list of names and
  // nothing else: the gold tint is the only locator, and a row inside a
  // collapsed section is filtered out of visibleNodes entirely, so for that row
  // the locator does not exist at all. Selecting it is a second win — isPredOfSel
  // green-tints its predecessor, which IS the Price Only row the message says to
  // open.
  const revealRow = useCallback(
    (target: ProposalItemNode) => {
      const idx = flat.indexOf(target);
      if (idx < 0) return;
      const key = keyOf(target);
      // Every ancestor of the target = the rows above it whose indent_level
      // steps down, nearest first (same shape as visibleNodes' filter, read in
      // reverse). Un-collapse them or the row never mounts.
      const ancestors: string[] = [];
      let want = flat[idx].indent_level;
      for (let i = idx - 1; i >= 0 && want > 0; i--) {
        if (flat[i].indent_level < want) {
          ancestors.push(keyOf(flat[i]));
          want = flat[i].indent_level;
        }
      }
      setCollapsedKeys((s) => {
        if (!ancestors.some((k) => s.has(k))) return s;   // no-op keeps the ref stable
        const next = new Set(s);
        ancestors.forEach((k) => next.delete(k));
        return next;
      });
      setSelectedKey(key);
      setSelectedKeys(new Set([key]));
      // One frame later: the un-collapse above has to render before the row exists.
      requestAnimationFrame(() => {
        document
          .getElementById(`prow-${key}`)
          ?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    },
    [flat, keyOf],
  );

  // Which of the offending links the "next issue" control is pointing at.
  // Reset whenever the set changes so it can't dangle past a repair.
  const [issueCursor, setIssueCursor] = useState(0);
  useEffect(() => setIssueCursor(0), [priceOnlyLinks.length]);

  // A row "has children" when the NEXT flat row sits at a greater indent_level.
  const hasChildren = useCallback(
    (idx: number) =>
      idx + 1 < flatNodes.length &&
      flatNodes[idx + 1].node.indent_level > flatNodes[idx].node.indent_level,
    [flatNodes],
  );

  // View-only collapse: drop every descendant row of a collapsed parent (the
  // contiguous block after it whose indent_level is strictly greater). This only
  // filters what's RENDERED — `flat`/the saved tree is untouched, and predecessor
  // options below still key off the full `flatNodes`.
  const visibleNodes = useMemo(() => {
    if (collapsedKeys.size === 0) return flatNodes;
    const out: typeof flatNodes = [];
    let hideBelowLevel: number | null = null;
    for (let i = 0; i < flatNodes.length; i++) {
      const f = flatNodes[i];
      if (hideBelowLevel != null) {
        if (f.node.indent_level > hideBelowLevel) continue; // still inside hidden subtree
        hideBelowLevel = null; // back at / above the collapsed parent's level
      }
      out.push(f);
      if (collapsedKeys.has(f.key) && hasChildren(i)) {
        hideBelowLevel = f.node.indent_level;
      }
    }
    return out;
  }, [flatNodes, collapsedKeys, hasChildren]);

  const toggleCollapse = useCallback((key: string) => {
    setCollapsedKeys((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // ---- multi / range / link selection ----
  // Plain click → single select; Ctrl/Cmd toggles; Shift extends a contiguous
  // range (in flatNodes order) from the anchor. `selectedKey` always becomes the
  // last-clicked key (drives +Add anchor + predecessor/successor highlight).
  const selectRow = useCallback(
    (key: string, e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
      const order = flatNodes.map((f) => f.key);
      if (e.shiftKey && anchorKey) {
        const a = order.indexOf(anchorKey);
        const b = order.indexOf(key);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          setSelectedKeys(new Set(order.slice(lo, hi + 1)));
        } else {
          setSelectedKeys(new Set([key]));
        }
        setSelectedKey(key); // don't move the anchor on shift
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        setSelectedKeys((s) => {
          const next = new Set(s);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
        setAnchorKey(key);
        setSelectedKey(key);
        return;
      }
      setSelectedKeys(new Set([key]));
      setAnchorKey(key);
      setSelectedKey(key);
    },
    [flatNodes, anchorKey],
  );

  // Alt+Click "link predecessor" — two-click arm/commit adaptation of the
  // desktop alt-drag (on_link_drop: start.predecessor_id = end.id).
  const linkClick = useCallback(
    (key: string) => {
      const node = flat.find((n) => keyOf(n) === key);
      if (!node) return;
      if (!linkSourceKey) {
        // arm: source must be a linkable task (not a milestone)
        if (node.is_milestone) return; // milestones can't be a link source
        setLinkSourceKey(key);
        setLinkBanner({
          tone: "amber",
          msg: `Linking “${node.name || "task"}” — Alt+Click its predecessor (Esc to cancel)`,
        });
        return;
      }
      // commit on a DIFFERENT row
      if (key === linkSourceKey) return;
      const source = flat.find((n) => keyOf(n) === linkSourceKey);
      if (!source || source.id == null) {
        setLinkSourceKey(undefined);
        setLinkBanner(null);
        return;
      }
      // predecessorAllowed is the SHARED half — the same predicate the dropdown
      // and the server apply, so the price-only rule can't mean two things.
      // `is_milestone` is NOT shared: the dropdown offers milestones (styled red
      // precisely because they are pickable) and the server accepts them; only
      // Alt+Click refuses them, which is a deliberate restriction of this
      // gesture, not the rule. Which is why the branches below are ordered
      // milestone-first: a Project Initiation section row is BOTH a milestone
      // and price-only, and blaming Price Only for it would be a flat lie — that
      // row is a legal predecessor from the dropdown and saves 200.
      const milestoneBlocked = node.is_milestone || node.id == null;
      if (milestoneBlocked || !predecessorAllowed(node, source, piIds)) {
        setLinkBanner({
          tone: "amber",
          msg: milestoneBlocked
            ? `“${node.name || `#${node.id}`}” is a section/milestone — Alt+Click can't link to one. Pick it from the Predecessor dropdown instead.`
            : `“${node.name || `#${node.id}`}” is Price Only — it's excluded from the schedule, so it has no dates to link to`,
        });
        return; // keep armed
      }
      const predType: PredType = (source.name || "").toLowerCase().includes("study")
        ? "FF"
        : "FS";
      updateNode(linkSourceKey, {
        predecessor_id: node.id,
        predecessor_type: predType,
        predecessor_type_user_set: true,
      });
      setLinkBanner({
        tone: "green",
        msg: `Linked “${source.name || "task"}” → predecessor “${node.name || `#${node.id}`}” (${predType})`,
      });
      setLinkSourceKey(undefined);
    },
    [flat, keyOf, linkSourceKey, piIds],
  );

  // delete every selected row (each with its subtree) after one confirm.
  async function deleteSelected() {
    if (selectedKeys.size === 0) return;
    // Count the rows the filter below will actually match, not the size of the
    // selection: promising "4" and removing 3 is worse than naming the real
    // number if a key ever outlives the row it was minted for.
    const matched = flat.filter((n) => selectedKeys.has(keyOf(n))).length;
    if (matched === 0) {
      // Keys outlive their rows across a re-parse. Say so rather than let a
      // Delete keypress do nothing at all and read as a dead shortcut.
      flashToast("Nothing removed — that selection is no longer on the schedule.");
      return;
    }
    const ok = await confirm({
      title: `Remove ${matched} selected row(s)?`,
      body: "This removes the selected rows (and their sub-tasks) from the schedule. Save to persist.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!ok) return;
    setFlat((rows) => {
      const keys = new Set(selectedKeys);
      const toRemove = new Set<number>();
      for (let i = 0; i < rows.length; i++) {
        if (!keys.has(keyOf(rows[i]))) continue;
        toRemove.add(i);
        // include the whole subtree (rows after it at a deeper indent)
        const lvl = rows[i].indent_level;
        let end = i + 1;
        while (end < rows.length && rows[end].indent_level > lvl) {
          toRemove.add(end);
          end++;
        }
      }
      return rows.filter((_, i) => !toRemove.has(i));
    });
    setSelectedKeys(new Set());
    setSelectedKey(undefined);
    setAnchorKey(undefined);
    setDirty(true);
  }

  // Esc clears link-arming; Delete/Backspace removes the multi-selection (never
  // when typing in a field). Bound to the window so it works from anywhere on
  // the page while the schedule is open.
  useEffect(() => {
    if (!board) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing =
        !!t &&
        (t.tagName === "INPUT" ||
          t.tagName === "SELECT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable);
      if (e.key === "Escape" && linkSourceKey) {
        setLinkSourceKey(undefined);
        setLinkBanner(null);
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && !typing && selectedKeys.size > 0) {
        e.preventDefault();
        void deleteSelected();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board, linkSourceKey, selectedKeys]);

  function updateNode(key: string, patch: Partial<ProposalItemNode>) {
    setFlat((rows) =>
      rows.map((n) => (keyOf(n) === key ? cloneRow(n, patch) : n)),
    );
    setDirty(true);
  }

  /**
   * Turn a row Price Only, healing the date chain instead of dead-ending.
   *
   * The rule is real — a Price Only row carries a price and no dates, so
   * anything scheduled off it has nothing to follow, and the server refuses the
   * save. But refusing here and telling the PM to "repoint those tasks first"
   * made the checkbox unusable: in a normal finish-to-start schedule nearly
   * every task is the predecessor of the next one, so ~90% of rows dead-ended
   * and only milestones (which nothing follows) could be ticked at all.
   *
   * What the PM means by Price Only is "this line is a price, not a scheduled
   * task" — and the correct schedule edit for that is to splice the row out of
   * the chain: whatever followed it now follows whatever it followed. That is
   * exactly the repoint the old message asked for by hand, so we offer to do it
   * rather than describe it.
   *
   * Still refused when a dependent is LOCKED: predecessor_id is in the server's
   * _LOCKED_PROTECTED_FIELDS, so a repoint we applied there would be silently
   * discarded on save and the PM would be left with the same broken link and no
   * error. Better to say so up front.
   */
  async function setPriceOnly(key: string, node: ProposalItemNode) {
    const dependents = schedulableDependentsOf(node, flat, piIds);
    if (dependents.length === 0) {
      updateNode(key, { price_only: true });
      return;
    }

    const locked = dependents.filter((d) => d.locked);
    if (locked.length) {
      setLinkBanner({
        tone: "amber",
        msg:
          `Can't set “${node.name || `#${node.id}`}” to Price Only — ` +
          `${nameList(locked)} ${locked.length === 1 ? "is" : "are"} locked, and a locked row's ` +
          `predecessor can't be changed. Unlock ${locked.length === 1 ? "it" : "them"} first.`,
      });
      return;
    }

    // Splice target: whatever THIS row follows — but walking PAST any anchor
    // that is itself Price Only, because repointing onto one of those just
    // moves the violation instead of clearing it. That happens for real: a
    // milestone or a disabled row may legally sit behind a Price Only row
    // (nothing schedules off it), and turning THAT row Price Only would hand
    // its live dependents the illegal anchor.
    //
    // Walking is also the honest reading of "splice out": a run of Price Only
    // rows carries no dates at all, so the first thing downstream can actually
    // follow is the first dated row above them.
    //
    // Null is a legitimate outcome — the chain above is entirely price-only or
    // the row was its head, so the dependents become heads and start at the
    // project start. Named in the prompt either way, because it moves dates.
    const byId = new Map<number, ProposalItemNode>();
    for (const n of flat) if (n.id != null) byId.set(n.id, n);
    let target: ProposalItemNode | undefined;
    {
      const seen = new Set<number>();   // a malformed tree must not hang the UI
      let cursor = node.predecessor_id ?? null;
      while (cursor != null && !seen.has(cursor)) {
        seen.add(cursor);
        const cand = byId.get(cursor);
        if (!cand) break;
        // Legal for EVERY dependent, not just the first — they can differ in
        // schedulability, and one illegal link is one refused save.
        if (dependents.every((d) => predecessorAllowed(cand, d, piIds))) {
          target = cand;
          break;
        }
        cursor = cand.predecessor_id ?? null;
      }
    }
    const targetLabel = target
      ? `“${target.name || `#${target.id}`}”`
      : "the project start";

    const ok = await confirm({
      title: `Set “${node.name || `#${node.id}`}” to Price Only?`,
      body:
        `${nameList(dependents)} ${dependents.length === 1 ? "follows" : "follow"} this row. ` +
        `A Price Only row has no dates to follow, so ${dependents.length === 1 ? "it" : "they"} ` +
        `will be repointed to ${targetLabel}.

` +
        `This changes ${dependents.length === 1 ? "that task's" : "those tasks'"} dates. ` +
        `Recompute to see the new schedule.`,
      confirmLabel: "Set Price Only",
    });
    if (!ok) return;

    // One pass, so the flag and every repoint land in a single render and a
    // single undo step — a half-applied splice is the broken state the guard
    // exists to prevent.
    const depKeys = new Set(dependents.map((d) => keyOf(d)));
    setFlat((rows) =>
      rows.map((n) => {
        const k = keyOf(n);
        if (k === key) return cloneRow(n, { price_only: true });
        if (depKeys.has(k)) return cloneRow(n, { predecessor_id: target?.id ?? null });
        return n;
      }),
    );
    setDirty(true);
    setLinkBanner({
      tone: "green",
      msg:
        `“${node.name || `#${node.id}`}” is now Price Only. ` +
        `${nameList(dependents)} now ${dependents.length === 1 ? "follows" : "follow"} ${targetLabel}. ` +
        `Recompute to refresh the dates.`,
    });
  }

  // Client Review Days is an action, not a stored display field: it stamps the
  // duration onto every "client review" node, then persists the value in
  // infoDraft so it survives reloads. 0 and any positive number are valid
  // (0 = no client-review time); an empty field just clears the input without
  // stamping. Dates refresh on Recompute / Save (same as any duration edit).
  function applyClientReviewDays(raw: string) {
    // Allow the field to go blank while editing without snapping back.
    if (raw.trim() === "") {
      setInfoDraft((d) => ({ ...d, client_review_days: null }));
      return;
    }
    const value = Number(raw);
    // Ignore only invalid or negative input — 0 is explicitly allowed.
    if (!Number.isFinite(value) || value < 0) return;
    setFlat((rows) =>
      rows.map((n) =>
        (n.name || "").toLowerCase().includes("client review")
          ? cloneRow(n, { duration: value })
          : n,
      ),
    );
    setInfoDraft((d) => ({ ...d, client_review_days: value }));
    setDirty(true);
  }

  function addRow(afterKey: string, mode: "child" | "sibling") {
    setFlat((rows) => {
      const idx = rows.findIndex((n) => keyOf(n) === afterKey);
      if (idx < 0) return rows;
      const ref = rows[idx];
      const indent =
        mode === "child" ? ref.indent_level + 1 : ref.indent_level;
      const node = newRow(indent);
      // insert right after the ref's whole subtree
      let insertAt = idx + 1;
      while (
        insertAt < rows.length &&
        rows[insertAt].indent_level > ref.indent_level
      )
        insertAt++;
      const next = [...rows];
      next.splice(insertAt, 0, node);
      return next;
    });
    setDirty(true);
  }

  // ---- typed create (Section / Milestone / Task) ----
  // Mirrors the desktop "Add Section / Milestone / Task" actions. Sections are
  // forced to top-level milestones; milestones nest under the selected row;
  // tasks delegate to the existing addRow logic.
  function addTyped(
    type: "section" | "milestone" | "task",
    afterKey?: string,
  ) {
    if (type === "task") {
      if (afterKey) {
        addRow(afterKey, "sibling");
      } else {
        // append a top-level task at the end
        setFlat((rows) => {
          const node = newRow(0, "task");
          return [...rows, node];
        });
        setDirty(true);
      }
      return;
    }

    setFlat((rows) => {
      const next = [...rows];
      if (type === "section") {
        const node = newRow(0, "section");
        if (afterKey) {
          const idx = rows.findIndex((n) => keyOf(n) === afterKey);
          if (idx >= 0) {
            // walk up to the start of the selected row's top-level block,
            // then down past that whole block — insert the new section after it
            let blockStart = idx;
            while (blockStart > 0 && rows[blockStart].indent_level !== 0)
              blockStart--;
            let insertAt = blockStart + 1;
            while (insertAt < rows.length && rows[insertAt].indent_level > 0)
              insertAt++;
            next.splice(insertAt, 0, node);
            return next;
          }
        }
        next.push(node); // append at end
        return next;
      }

      // milestone
      if (afterKey) {
        const idx = rows.findIndex((n) => keyOf(n) === afterKey);
        if (idx >= 0) {
          const ref = rows[idx];
          const node = newRow(ref.indent_level + 1, "milestone");
          // insert right after the ref's whole subtree (like addRow "child")
          let insertAt = idx + 1;
          while (
            insertAt < rows.length &&
            rows[insertAt].indent_level > ref.indent_level
          )
            insertAt++;
          next.splice(insertAt, 0, node);
          return next;
        }
      }
      // no selection → top-level milestone (== section) appended at end
      const node = newRow(0, "milestone");
      node.indent_level = 0;
      next.push(node);
      return next;
    });
    setDirty(true);
  }

  // One-click canonical structure: each discipline as a section with the
  // standard 30/60/IFP/90/IFC delivery milestones + a disabled Record Drawings
  // final deliverable. Lets a PM start a proposal without a workbook (#4).
  function seedStandardStructure() {
    const PHASES = ["30%", "60%", "IFP", "90%", "IFC"];
    const DISCIPLINES = ["Civil Engineering", "Electrical Engineering"];
    setFlat((rows) => {
      const next = [...rows];
      for (const disc of DISCIPLINES) {
        const section = newRow(0, "section", { name: disc });
        next.push(section);
        for (const ph of PHASES) {
          const ms = newRow(1, "milestone", { name: `${disc} — ${ph} Design` });
          next.push(ms);
        }
        const rec = newRow(1, "milestone", { name: "Record Drawings", enabled: false });
        next.push(rec);
      }
      return next;
    });
    setDirty(true);
  }

  async function deleteRow(key: string) {
    const target = flat.find((n) => keyOf(n) === key);
    if (!target) return;
    const ok = await confirm({
      title: `Delete “${target.name || "task"}”?`,
      body: "This removes the row (and its sub-tasks) from the schedule. Save to persist.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    setFlat((rows) => {
      const idx = rows.findIndex((n) => keyOf(n) === key);
      if (idx < 0) return rows;
      let end = idx + 1;
      while (end < rows.length && rows[end].indent_level > rows[idx].indent_level)
        end++;
      const next = [...rows];
      next.splice(idx, end - idx);
      return next;
    });
    setDirty(true);
  }

  function moveRow(key: string, dir: -1 | 1) {
    setFlat((rows) => {
      const idx = rows.findIndex((n) => keyOf(n) === key);
      if (idx < 0) return rows;
      // move the node + its subtree as a block among same-level siblings
      const lvl = rows[idx].indent_level;
      let blockEnd = idx + 1;
      while (blockEnd < rows.length && rows[blockEnd].indent_level > lvl)
        blockEnd++;
      const block = rows.slice(idx, blockEnd);
      if (dir === -1) {
        // find previous sibling start
        let p = idx - 1;
        while (p >= 0 && rows[p].indent_level > lvl) p--;
        if (p < 0 || rows[p].indent_level < lvl) return rows;
        const next = [...rows];
        next.splice(idx, block.length);
        next.splice(p, 0, ...block);
        return next;
      } else {
        // next sibling must exist at the same level right after this block
        const q = blockEnd;
        if (q >= rows.length || rows[q].indent_level !== lvl) return rows;
        // walk past the next sibling's whole subtree
        let sibEnd = q + 1;
        while (sibEnd < rows.length && rows[sibEnd].indent_level > lvl) sibEnd++;
        // remove our block, then insert it after the next sibling's subtree
        const without = [...rows];
        without.splice(idx, block.length);
        const insertAt = sibEnd - block.length;
        without.splice(insertAt, 0, ...block);
        return without;
      }
    });
    setDirty(true);
  }

  function indentRow(key: string, delta: -1 | 1) {
    setFlat((rows) => {
      const idx = rows.findIndex((n) => keyOf(n) === key);
      if (idx < 0) return rows;
      const cur = rows[idx];
      if (delta === 1 && idx === 0) return rows; // can't indent the first row
      const newLvl = cur.indent_level + delta;
      if (newLvl < 0 || newLvl > MAX_INDENT) return rows;
      // shift the node + its subtree by delta
      let end = idx + 1;
      while (end < rows.length && rows[end].indent_level > cur.indent_level)
        end++;
      // Refuse the whole move if it would push a descendant past the cap, rather
      // than clamping per row: a clamp would fold two levels into one and so
      // reparent the deeper rows the next time parent_id is derived.
      if (
        delta === 1 &&
        rows.slice(idx, end).some((n) => n.indent_level + delta > MAX_INDENT)
      )
        return rows;
      return rows.map((n, i) =>
        i >= idx && i < end
          ? cloneRow(n, { indent_level: Math.max(0, n.indent_level + delta) })
          : n,
      );
    });
    setDirty(true);
  }

  // ---- drag-to-reorder (dnd-kit over the flat list) ----
  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function onDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    // dnd-kit restores focus to the drag-handle button when the drag ends, and
    // .focus() scrolls that element into view — which yanked the window to the
    // top on every drop. Capture the scroll position and restore it on the next
    // frame (after dnd-kit's focus + React's re-render, before paint).
    const prevScrollY = window.scrollY;

    setFlat((rows) => {
      const fromIdx = rows.findIndex((n) => keyOf(n) === active.id);
      const overIdx = rows.findIndex((n) => keyOf(n) === over.id);
      if (fromIdx < 0 || overIdx < 0) return rows;

      const snapshot = rows; // revert target on a rule violation
      const dragged = rows[fromIdx];
      const draggedLvl = dragged.indent_level;
      const origParentId = dragged.parent_id;

      // contiguous subtree block (the dragged node + deeper descendants)
      let blockEnd = fromIdx + 1;
      while (blockEnd < rows.length && rows[blockEnd].indent_level > draggedLvl)
        blockEnd++;
      const blockLen = blockEnd - fromIdx;

      // can't drop onto your own subtree
      if (overIdx > fromIdx && overIdx < blockEnd) return snapshot;

      const block = rows.slice(fromIdx, blockEnd);
      // arrayMove the whole block: remove it, then re-insert at the drop slot
      const without = [...rows];
      without.splice(fromIdx, blockLen);
      // index of the drop target inside the block-removed array
      let insertAt = without.findIndex((n) => keyOf(n) === over.id);
      if (insertAt < 0) return snapshot;
      // dropping below the original position lands *after* the over-row
      if (overIdx > fromIdx) insertAt += 1;
      const next = [...without];
      next.splice(insertAt, 0, ...block);
      // Capture each row's key from the ORIGINAL node objects (in the new
      // order) before the indent shift / rebuild below clone them. We re-bind
      // these onto the rebuilt nodes so React reorders the existing rows in
      // place rather than remounting the whole table — a full remount dropped
      // scroll position (page jumped to top) and input focus on every drop.
      const orderedKeys = next.map((n) => keyOf(n));

      // re-derive the moved block's indent from the new neighbour above it
      // (desktop "drop onto X" semantics)
      const blockStart = insertAt;
      const above = next[blockStart - 1];
      let targetLvl: number;
      if (!above) {
        targetLvl = 0; // dropped at the very top
      } else if (above.is_milestone) {
        targetLvl = above.indent_level + 1; // right under a milestone → its child
      } else {
        targetLvl = above.indent_level; // among tasks → same level as neighbour
      }
      const shift = targetLvl - draggedLvl;
      if (shift !== 0) {
        for (let i = blockStart; i < blockStart + blockLen; i++) {
          next[i] = {
            ...next[i],
            indent_level: Math.max(0, next[i].indent_level + shift),
          };
        }
      }

      // rebuild → recompute parent_id from indent. rebuild() clones every node
      // into a fresh object, so re-bind each rebuilt node to its original key
      // (flatten preserves order → positions line up 1:1 with orderedKeys). This
      // both keeps row identity stable (no remount/scroll-jump) AND lets us find
      // the moved node by position (its old drag key is on a stale object).
      const rebuilt = flatten(rebuild(next), keyOf).map((f) => f.node);
      rebuilt.forEach((n, i) => keyMap.current.set(n, orderedKeys[i]));
      const movedNow = rebuilt[blockStart];
      if (!movedNow) return snapshot;

      if (dragged.is_milestone) {
        // milestones may only reorder among their original siblings
        if (movedNow.parent_id !== origParentId) return snapshot;
      } else {
        // tasks may never become top-level
        if (movedNow.indent_level === 0) return snapshot;
      }

      return rebuilt;
    });
    setDirty(true);
    requestAnimationFrame(() => window.scrollTo({ top: prevScrollY }));
  }

  // ---- save (PUT full tree + info + config) + recompute ----
  /** Returns whether the tree actually reached the server — callers that build a
   *  deliverable from the PERSISTED version must not carry on after a refusal, or
   *  the PM gets an .xlsx/.zip/Timeline of the PREVIOUS version with only an
   *  off-screen banner to say so. Latent before; the price-only-predecessor guard
   *  makes a refused save something PMs will actually hit. */
  async function save(opts?: {
    treeNodes?: ProposalItemNode[];
    infoPatch?: Record<string, any>;
  }): Promise<boolean> {
    if (!proposalId || !activeVersionId || !activeVersion || !board) return false;
    setSaving(true);
    setCalcError(null);
    try {
      // CRITICAL sync: the PDF header reads project title/customer/etc. from
      // info_json, but those are edited on the proposal row via patchInfo. Merge
      // the current row values into the info payload so the PDF stays in sync.
      // `opts` lets callers pass freshly-mutated tree/info synchronously — React
      // state (flat / infoDraft) isn't updated yet in the same tick as setFlat/
      // updateInfo, so split-deposit & friends must hand the new values directly.
      const p = board.proposal;
      const mergedInfo: Record<string, any> = {
        ...infoDraft,
        ...(opts?.infoPatch ?? {}),
        project_title: p.title ?? "",
        customer_name: p.customer_name ?? "",
        project_location: p.project_location ?? "",
        project_state: p.project_state ?? "",
        project_size_mw: p.project_size_mw ?? "",
      };
      const detail = await putProposalTree(proposalId, activeVersionId, {
        tree: rebuild(opts?.treeNodes ?? flat),
        info: mergedInfo,
        config: configDraft,
        expected_version: activeVersion.version,
      });
      // server returns the recomputed version; splice it back onto the board
      setBoard((b) =>
        b
          ? {
              ...b,
              version: detail,
              versions: b.versions.map((v) => (v.id === detail.id ? detail : v)),
            }
          : b,
      );
      adoptServerTree(detail.tree);
      seedDrafts(detail);
      // Saving the active version re-projects its dates onto the Timeline; the
      // server reports what moved so the PM sees it without opening that board.
      setTimelineResync(detail.timeline_resync ?? null);
      setDirty(false);
      setConflict(null);
      // tree re-keyed by the server response — clear transient row UI state.
      setSelectedKeys(new Set());
      setAnchorKey(undefined);
      setLinkSourceKey(undefined);
      void loadList();
      return true;
    } catch (e) {
      if (isStaleVersionError(e)) {
        setConflict(
          "This proposal version changed elsewhere — reloading the latest. Re-apply your edits.",
        );
        await loadBoard(proposalId);
      } else if (isPriceOnlyPredecessorError(e)) {
        // Its own branch, ahead of the generic 422: that fallback below asserts
        // "circular dependency", which would be a confidently wrong diagnosis
        // here. The server's sentence already names the rows.
        setCalcError(e instanceof ApiError ? e.message : "Fix the Price Only predecessors.");
      } else if (e instanceof ApiError && e.status === 422) {
        setCalcError(
          e.message ||
            "Circular dependency in predecessors — fix the loop and try again.",
        );
      } else {
        setCalcError(
          (e as any)?.message || "Could not save / recompute the schedule.",
        );
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function recompute(unpinAll = false) {
    if (!proposalId || !activeVersionId || !activeVersion) return;
    if (dirty) {
      // persist current edits first so recompute sees them
      await save();
      return;
    }
    setSaving(true);
    setCalcError(null);
    try {
      const detail = await recomputeProposal(proposalId, activeVersionId, {
        unpin_all: unpinAll,
        expected_version: activeVersion.version,
      });
      setBoard((b) =>
        b
          ? {
              ...b,
              version: detail,
              versions: b.versions.map((v) => (v.id === detail.id ? detail : v)),
            }
          : b,
      );
      adoptServerTree(detail.tree);
      setTimelineResync(detail.timeline_resync ?? null);
      setDirty(false);
    } catch (e) {
      if (isStaleVersionError(e)) {
        setConflict("Version changed elsewhere — reloading.");
        await loadBoard(proposalId);
      } else if (isPriceOnlyPredecessorError(e)) {
        // See save() — recompute re-dates the STORED tree, so this fires on a
        // violation the PM may not have touched in this session.
        setCalcError(e instanceof ApiError ? e.message : "Fix the Price Only predecessors.");
      } else if (e instanceof ApiError && e.status === 422) {
        setCalcError(e.message || "Circular dependency in predecessors.");
      } else {
        setCalcError((e as any)?.message || "Recompute failed.");
      }
    } finally {
      setSaving(false);
    }
  }

  // ---- versions ----
  async function switchVersion(vid: number) {
    if (!proposalId || vid === activeVersionId) return;
    try {
      applyBoard(await activateProposalVersion(proposalId, vid));
    } catch (e: any) {
      setError(e?.message || "Could not switch version");
    }
  }
  // Two ways to mint the next version, both offered by NewVersionDialog: copy
  // the active tree forward, or re-parse a fresh Excel. Errors propagate to the
  // dialog, which shows them inline — the page's error banner sits behind the
  // open modal where nobody would see it.
  async function duplicateVersion() {
    if (!proposalId) return;
    applyBoard(await createProposalVersion(proposalId));
    setShowNewVersion(false);
    flashToast("New version created — it's now active.");
    void loadList();
  }
  async function versionFromUpload(
    file: File,
    opts: {
      source: "workbook" | "template";
      project_start?: string;
      utilization_percent?: number;
      update_identity?: boolean;
    },
  ) {
    if (!proposalId) return;
    const b = await createProposalVersionFromUpload(proposalId, file, opts);
    applyBoard(b);
    setShowNewVersion(false);
    flashToast(`${b.version.label} parsed from “${file.name}” — it's now active.`);
    void loadList();
  }

  /** Refuse to build a deliverable out of a proposal that is in violation.
   *
   *  The four buttons below all render the STORED version, and they were gated
   *  on `dirty` alone — which is false in exactly the case that matters: a
   *  proposal imported (or opened) already violating, where loadBoard has just
   *  set dirty=false. No save was attempted, no error was shown, and the PM got
   *  a client PDF / .xlsx / .zip — or Timeline bars other people plan against —
   *  built on a schedule the engine silently dropped a link out of. State check
   *  first, THEN the save, so both holes are closed by one line each. */
  function blockedByPriceOnly(): boolean {
    if (priceOnlyLinks.length === 0) return false;
    const l = priceOnlyLinks[0];
    setCalcError(
      `${priceOnlyLinks.length} ${
        priceOnlyLinks.length === 1 ? "task depends" : "tasks depend"
      } on a Price Only row (e.g. “${l.successor.name || `#${l.successor.id}`}” → “${
        l.predecessor.name || `#${l.predecessor.id}`
      }”), so this schedule's dates are wrong. Fix the gold rows before exporting or sending it.`,
    );
    return true;
  }

  // ---- pdf ----
  // `kind` picks the deliverable: "sov" (Schedule of Values table only),
  // "schedule" (dated Project Schedule + Gantt), or "both" (SOV + schedule).
  async function openPdf(kind: "sov" | "schedule" | "both") {
    if (!proposalId || !activeVersionId) return;
    if (blockedByPriceOnly()) return;
    // The PDF is built from the STORED version, so flush pending edits first —
    // the same contract as saveExcel. Without it a changed export option (Gantt
    // style, milestones only…) silently didn't show until Save / Recompute.
    if (dirty && !(await save())) return;
    setShowPdfChooser(false);
    setPdfKind(kind);
    setShowPdf(true);
    setPdfBusy(true);
    setPdfUrl(null);
    try {
      // Best-effort. This POST persists a stored copy and is gated on the
      // `proposals` permission, so a member whose box is unticked gets a 403 —
      // which must not cost them the preview. The GET below renders the PDF on
      // the fly when there is nothing usable stored, so reading still works
      // exactly as it should: unticking a box never blanks a screen.
      try {
        await generateProposalPdf(proposalId, activeVersionId, kind);
      } catch {
        /* read-only caller — the GET builds it live */
      }
      const blob = await fetchProposalPdfBlob(proposalId, activeVersionId, kind);
      setPdfUrl(URL.createObjectURL(blob));
    } catch (e: any) {
      setError(e?.message || "Could not generate the PDF");
      setShowPdf(false);
    } finally {
      setPdfBusy(false);
    }
  }
  const pdfKindLabel =
    pdfKind === "sov"
      ? "Schedule of Values"
      : pdfKind === "both"
        ? "SOV + Project Schedule"
        : "Project Schedule";
  function closePdf() {
    setShowPdf(false);
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    setPdfUrl(null);
  }
  function downloadPdf() {
    if (!pdfUrl || !board) return;
    const suffix =
      pdfKind === "sov"
        ? "Schedule-of-Values"
        : pdfKind === "both"
          ? "Proposal"
          : "Project-Schedule";
    const a = document.createElement("a");
    a.href = pdfUrl;
    a.download = `${board.proposal.title || "Proposal"}-${
      activeVersion?.label || "V1"
    }-${suffix}.pdf`;
    a.click();
  }

  // ---- Save Excel (desktop "Save Template") ----
  // The .xlsx is built server-side from the persisted version, so flush any
  // pending edits first (same contract the PDF serve relies on).
  async function saveExcel() {
    if (!proposalId || !activeVersionId || !board) return;
    if (blockedByPriceOnly()) return;
    try {
      // Bail on a refused save — the server builds this from the STORED version,
      // so carrying on would hand the PM an export of the previous one.
      if (dirty && !(await save())) return;
      const blob = await downloadProposalTemplate(proposalId, activeVersionId);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${board.proposal.title || "Proposal"}_${
        activeVersion?.label || "V1"
      }.xlsx`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e: any) {
      setError(e?.message || "Could not save the Excel template");
    }
  }

  // ---- ZIP bundle (branded PDF + Excel template) ----
  async function saveZip() {
    if (!proposalId || !activeVersionId || !board) return;
    if (blockedByPriceOnly()) return;
    try {
      if (dirty && !(await save())) return;   // see saveExcel
      const blob = await downloadProposalBundle(proposalId, activeVersionId);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${board.proposal.title || "Proposal"}_${
        activeVersion?.label || "V1"
      }.zip`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e: any) {
      setError(e?.message || "Could not build the ZIP bundle");
    }
  }

  // ---- send schedule to the Timeline capacity module ----
  async function sendToTimeline() {
    if (!proposalId || !activeVersionId || !board || sendingToTimeline) return;
    // Ahead of the confirm dialog: asking "Send to Timeline?" and then refusing
    // is worse than not asking. The server refuses this one too (send_to_timeline
    // guards on the stored version), so a stale tab can't get round it either.
    if (blockedByPriceOnly()) return;
    const ok = await confirm({
      title: "Send to Timeline?",
      body:
        "Adds this proposal's design phases to the Timeline as unassigned bars you can drag onto engineers. Re-importing refreshes those unassigned bars to the latest schedule and keeps any phases you've already staffed onto people.",
      confirmLabel: "Send to Timeline",
    });
    if (!ok) return;
    setSendingToTimeline(true);
    try {
      // Worse than a stale download: this WRITES the stale geometry onto the
      // Timeline board other people plan against.
      if (dirty && !(await save())) return;
      const r = await sendProposalToTimeline(proposalId, {
        version_id: activeVersionId,
        replace_existing: true,
      });
      // Jump to the board focused on the imported span so the bars are visible
      // (the board's default window is only the next 8 weeks).
      const qs = new URLSearchParams();
      if (r.start_date) qs.set("start", r.start_date);
      if (r.end_date) qs.set("end", r.end_date);
      navigate(`/timeline${qs.toString() ? `?${qs}` : ""}`);
    } catch (e: any) {
      setError(e?.message || "Could not send to the Timeline");
    } finally {
      setSendingToTimeline(false);
    }
  }

  // ---- unlink (clears both project + portfolio) ----
  async function doUnlink() {
    if (!proposalId) return;
    try {
      const updated = await unlinkProposal(proposalId);
      setBoard((b) => (b ? { ...b, proposal: updated } : b));
      flashToast("Unlinked.");
      void loadList();
    } catch (e: any) {
      setError(e?.message || "Could not unlink");
    }
  }

  // ---- project link (the tier under a portfolio; portfolio derived) ----
  async function doLinkProject(projectId: number) {
    if (!proposalId) return;
    try {
      const updated = await linkProposalProject(proposalId, projectId);
      setBoard((b) => (b ? { ...b, proposal: updated } : b));
      // Linking promotes by default, so it can file the project's incumbent —
      // often a signed proposal — as history. Name it: the only other signal is
      // a badge moving on a row the PM may not even be looking at.
      const demoted = updated.demoted_proposal;
      flashToast(
        `Linked to project “${updated.project_name || ""}”.` +
          (demoted ? ` “${demoted.title}” is now history.` : ""),
      );
      void loadList();
    } catch (e: any) {
      setError(e?.message || "Could not link to project");
    }
  }
  // Promote this proposal to the project's live one. The incumbent is demoted
  // server-side, so refresh the list too — its badge just changed as well.
  async function doActivateForProject() {
    if (!proposalId) return;
    try {
      const updated = await activateProposalForProject(proposalId);
      setBoard((b) => (b ? { ...b, proposal: updated } : b));
      flashToast("This proposal is now the active one for the project.");
      void loadList();
    } catch (e: any) {
      setError(e?.message || "Could not make this proposal active");
    }
  }
  async function doCreateAndLinkProject() {
    if (!proposalId || !currentProject) return;
    const name = newProjectName.trim();
    if (!name) return;
    try {
      const proj = await createPortfolioProject({
        portfolio_id: currentProject.id,
        name,
      });
      setProjectsForPortfolio((ps) =>
        [...ps, proj].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setNewProjectName("");
      await doLinkProject(proj.id);
    } catch (e: any) {
      setError(e?.message || "Could not create project");
    }
  }

  const linkedPortfolioName =
    board && list.find((p) => p.id === board.proposal.id)?.portfolio_name;

  // What the approved-CO total actually describes. Change orders are filed
  // against the PORTFOLIO — there is no Project column on them — so
  // "proposal total + approved COs" is only this proposal's revised contract
  // when nothing else under that portfolio can own part of the total. Two ways
  // it can't: sibling Projects share the portfolio and their COs are in the same
  // rollup, or this proposal is history and corresponds to no live contract.
  // Either way the panel states the scope and withholds the sum — a figure that
  // silently folds in another site's change order is worse than no figure.
  const coScope = useMemo<"project" | "portfolio" | "history">(() => {
    if (!board || coApproved == null) return "portfolio";
    if (
      board.proposal.project_id != null &&
      board.proposal.is_active_for_project === false
    )
      return "history";
    if (coApproved.portfolioProjects == null) return "portfolio";
    // 0 projects = the legacy portfolio-is-the-contract shape this rollup was
    // built for; 1 = this proposal's own Project, with no sibling to confuse it
    // with. An unlinked proposal alongside any Project is ambiguous either way.
    return coApproved.portfolioProjects <=
      (board.proposal.project_id == null ? 0 : 1)
      ? "project"
      : "portfolio";
  }, [board, coApproved]);

  // enabled leaf count (rough sync preview)
  const syncItemCount = flat.filter((n) => n.enabled).length;

  // client-side project summary (mirrors the desktop summary panel).
  // configDraft feeds the business-day count its holiday rules.
  const summary = useMemo(
    () => computeSummary(flat, infoDraft, configDraft),
    [flat, infoDraft, configDraft],
  );

  // ---- Split Deposit dialog ----
  const [showSplit, setShowSplit] = useState(false);
  // undo history is COMPONENT state only — never persisted.
  const [splitHistory, setSplitHistory] = useState<SplitHistoryEntry[]>([]);

  // Seed memory on open: overlay infoDraft.split_deposit_memory over defaults,
  // force "deposit" if DD target has no items, prune stale selected ids.
  const seedSplitMemory = useCallback((): SplitDepositMemory => {
    const saved = (infoDraft.split_deposit_memory ?? {}) as Partial<SplitDepositMemory>;
    const mem: SplitDepositMemory = {
      ...SPLIT_DEFAULTS,
      ...saved,
      task_percentages: { ...(saved.task_percentages ?? {}) },
      original_task_prices: { ...(saved.original_task_prices ?? {}) },
      original_target_prices: { ...(saved.original_target_prices ?? {}) },
      selected_task_keys: [...(saved.selected_task_keys ?? [])],
    };
    if (
      mem.deposit_target === "due_diligence" &&
      findDueDiligenceItems(flat).length === 0
    ) {
      mem.deposit_target = "deposit";
    }
    // prune selected ids that no longer exist (id-bearing eligible nodes)
    const existing = new Set(
      flat.filter((n) => n.id != null).map((n) => memKey(n)),
    );
    mem.selected_task_keys = mem.selected_task_keys.filter((k) => existing.has(k));
    return mem;
  }, [infoDraft, flat]);

  // capture a pre-mutation snapshot of all non-milestone enabled nodes + the
  // deposit/DD target prices into history (max 10).
  const captureHistory = useCallback(() => {
    const task_states: Record<string, number> = {};
    for (const n of flat) {
      if (!n.is_milestone && n.enabled && n.id != null)
        task_states[memKey(n)] = Number(n.price) || 0;
    }
    const target_states: Record<string, number> = {};
    const dep = findDepositItem(flat);
    if (dep && dep.id != null) target_states[memKey(dep)] = Number(dep.price) || 0;
    for (const dd of findDueDiligenceItems(flat)) {
      if (dd.id != null) target_states[memKey(dd)] = Number(dd.price) || 0;
    }
    setSplitHistory((h) => {
      const next = [...h, { timestamp: new Date().toISOString(), task_states, target_states }];
      if (next.length > 10) next.shift();
      return next;
    });
  }, [flat]);

  // Apply a deposit split (1:1 port of the desktop math).
  async function applyDepositSplit(
    selected: ProposalItemNode[],
    percents: Record<string, number>,
    mode: "percent_of_each" | "percent_of_deposit",
    targetKind: "deposit" | "due_diligence",
    calcDeposit: number,
    mem: SplitDepositMemory,
  ) {
    // 1 — percent_of_deposit must sum to 100
    if (mode !== "percent_of_each") {
      const sum = selected.reduce((s, t) => s + (percents[memKey(t)] || 0), 0);
      if (Math.abs(sum - 100) > 0.01) {
        setCalcError("Task percentages must equal 100% in 'Percent of deposit' mode.");
        return;
      }
    }
    // 2 — resolve target items
    let targets: ProposalItemNode[];
    if (targetKind === "due_diligence") {
      targets = findDueDiligenceItems(flat);
      if (targets.length === 0) {
        setCalcError("No Due Diligence items found to allocate to.");
        return;
      }
    } else {
      const dep = findDepositItem(flat);
      if (!dep) {
        setCalcError("No 'Deposit' item found in the schedule to allocate to.");
        return;
      }
      targets = [dep];
    }
    // 3 — capture originals (first apply only)
    if (!mem.has_been_applied) {
      mem.original_task_prices = {};
      for (const t of selected) mem.original_task_prices[memKey(t)] = Number(t.price) || 0;
      mem.original_target_prices = {};
      for (const ti of targets) mem.original_target_prices[memKey(ti)] = Number(ti.price) || 0;
    }
    // 4 — snapshot BEFORE mutation
    captureHistory();
    // 5 — validate no negative results
    const errs: string[] = [];
    for (const t of selected) {
      const p = percents[memKey(t)] || 0;
      const sub = round_half_to_int(
        (mode === "percent_of_each" ? Number(t.price) || 0 : calcDeposit) * p / 100,
      );
      if ((Number(t.price) || 0) - sub < 0) {
        errs.push(`${t.name || `#${t.id}`}: subtracting ${fmtMoney(sub)} would go negative`);
      }
    }
    if (errs.length) {
      setCalcError("Split would make tasks negative:\n" + errs.join("\n"));
      return;
    }
    // 6 — confirm
    const globalPct = mem.deposit_percentage;
    const ok = await confirm({
      title: "Apply deposit split?",
      body: `This subtracts the computed amounts from ${selected.length} task(s) and adds the total to the ${
        targetKind === "due_diligence" ? "Due Diligence" : "Deposit"
      } item(s). Save runs after.`,
      confirmLabel: "Apply split",
    });
    if (!ok) return;
    // 7 — persist allocation to memory
    mem.task_percentages = {};
    for (const t of selected) mem.task_percentages[memKey(t)] = percents[memKey(t)] || 0;
    mem.deposit_percentage = globalPct;
    mem.split_mode = mode;
    mem.deposit_target = targetKind;
    mem.selected_task_keys = selected.map(memKey);
    // 8 — CORE mutation: subtract from each task (collected = post-round-up delta)
    const idById = new Map<string, ProposalItemNode>();
    const nextFlat = flat.map((n) => {
      const copy = cloneRow(n);
      if (n.id != null) idById.set(memKey(n), copy);
      return copy;
    });
    let totalSubtracted = 0;
    for (const t of selected) {
      const ref = idById.get(memKey(t));
      if (!ref) continue;
      const orig = Number(ref.price) || 0;
      const p = percents[memKey(t)] || 0;
      const sub = round_half_to_int(
        (mode === "percent_of_each" ? orig : calcDeposit) * p / 100,
      );
      ref.price = ceil10(orig - sub);
      totalSubtracted += orig - ref.price;
    }
    // 9 — write the collected total onto the target(s) additively
    if (targets.length === 1) {
      const ref = idById.get(memKey(targets[0]));
      if (ref) ref.price = (Number(ref.price) || 0) + totalSubtracted;
    } else {
      const share = Math.floor(totalSubtracted / targets.length);
      const rem = totalSubtracted - share * targets.length;
      targets.forEach((ti, i) => {
        const ref = idById.get(memKey(ti));
        if (!ref) return;
        ref.price = (Number(ref.price) || 0) + share + (i === 0 ? rem : 0);
      });
    }
    // 10 — commit + persist memory + save (server recomputes roll-ups)
    mem.has_been_applied = true;
    setFlat(nextFlat);
    updateInfo({ split_deposit_memory: mem });
    setDirty(true);
    await save({ treeNodes: nextFlat, infoPatch: { split_deposit_memory: mem } });
  }

  // Reset selected tasks + all targets back to captured originals.
  async function resetToOriginalPrices(
    selected: ProposalItemNode[],
    mem: SplitDepositMemory,
  ) {
    if (selected.length === 0) {
      setCalcError("Select at least one task to reset.");
      return;
    }
    if (Object.keys(mem.original_task_prices).length === 0) {
      setCalcError("No original prices captured yet — apply a split first.");
      return;
    }
    const ok = await confirm({
      title: "Reset to original prices?",
      body: "Restores the original task + target prices captured before the first split. Save runs after.",
      confirmLabel: "Reset",
      destructive: true,
    });
    if (!ok) return;
    const nextFlat = flat.map((n) => {
      const copy = cloneRow(n);
      if (n.id == null) return copy;
      const k = memKey(n);
      const isSelected = selected.some((s) => memKey(s) === k);
      if (isSelected && k in mem.original_task_prices) {
        copy.price = mem.original_task_prices[k];
      }
      if (k in mem.original_target_prices) {
        copy.price = mem.original_target_prices[k];
      }
      return copy;
    });
    mem.task_percentages = {};
    mem.has_been_applied = false; // do NOT clear history / originals
    setFlat(nextFlat);
    updateInfo({ split_deposit_memory: mem });
    setDirty(true);
    await save({ treeNodes: nextFlat, infoPatch: { split_deposit_memory: mem } });
  }

  // Undo the most recent split (restore prior history snapshot or originals).
  async function undoLastSplit(mem: SplitDepositMemory) {
    if (splitHistory.length === 0) {
      setCalcError("Nothing to undo.");
      return;
    }
    let restore: { task_states: Record<string, number>; target_states: Record<string, number> };
    if (splitHistory.length >= 2) {
      restore = splitHistory[splitHistory.length - 2];
    } else if (Object.keys(mem.original_task_prices).length > 0) {
      restore = {
        task_states: mem.original_task_prices,
        target_states: mem.original_target_prices,
      };
    } else {
      setCalcError("Nothing to undo.");
      return;
    }
    const ok = await confirm({
      title: "Undo last split?",
      body: "Restores the prices from before the most recent split. Save runs after.",
      confirmLabel: "Undo",
    });
    if (!ok) return;
    const nextFlat = flat.map((n) => {
      const copy = cloneRow(n);
      if (n.id == null) return copy;
      const k = memKey(n);
      if (!n.is_milestone && n.enabled && k in restore.task_states) {
        copy.price = restore.task_states[k];
      }
      if (k in restore.target_states) {
        copy.price = restore.target_states[k];
      }
      return copy;
    });
    setSplitHistory((h) => h.slice(0, -1));
    setFlat(nextFlat);
    setDirty(true);
    await save({ treeNodes: nextFlat });
  }

  // Kicker above the page title: what the open proposal is tied to, or — with
  // nothing open — how the picker list is currently scoped.
  const headerKicker = board
    ? [
        board.proposal.project_id
          ? `Linked to 🔗 ${board.proposal.project_name || `#${board.proposal.project_id}`}${
              // Only a definite `false` demotes the title — an absent flag stays quiet.
              board.proposal.is_active_for_project === false ? " (history)" : ""
            }`
          : "Standalone proposal",
        linkedPortfolioName || null,
        activeVersion?.label || null,
      ]
        .filter(Boolean)
        .join(" · ")
    : `${list.length} proposal${list.length === 1 ? "" : "s"} · ${
        currentProject ? currentProject.name : "all portfolios"
      }`;

  return (
    /* Cards stay at the page content width; only the Schedule table is allowed
       to exceed it (see its `w-max min-w-full` below).
       We briefly sized this wrapper to max-content so every card's right edge
       lined up with the Schedule table's. Don't: max-content resolves to the
       TABLE's intrinsic width, so the whole page — header, panels, dialogs —
       inflates to it and scrolls sideways at every viewport. Flush right edges
       and a non-scrolling page are mutually exclusive while the table is
       intrinsically wider than the viewport; the fix belongs in the table's own
       column widths, not out here. */
    <div className="space-y-4">
      <PageHeader
        kicker={headerKicker}
        title={board ? board.proposal.title || "Untitled proposal" : "Proposals"}
        subtitle={
          board
            ? undefined
            : "Upload a Castillo cost workbook, edit the computed schedule, version it, and generate the branded Project Schedule PDF. Works standalone — link to a portfolio only when you want to project it into the schedule."
        }
        actions={
          board && !boardLoading ? (
            <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
              <HeaderStat
                label="Start"
                value={fmtDate(activeVersion?.computed_start_date)}
              />
              <HeaderStat
                label="Finish"
                value={fmtDate(activeVersion?.computed_end_date)}
              />
              <HeaderStat
                label="Total"
                // An em-dash, not "$0", when the version has no computed total:
                // "we haven't priced this yet" and "this is worth nothing" are
                // very different claims to make on a contract figure.
                value={
                  activeVersion?.total_price != null
                    ? fmtMoney(activeVersion.total_price)
                    : "—"
                }
                accent
              />
              <div className="flex items-center gap-2">
                <ExportMenu
                  onExcel={() => void saveExcel()}
                  onZip={() => void saveZip()}
                  onPdf={() => setShowPdfChooser(true)}
                />
                <button
                  className="btn-ghost text-[13px] px-3.5 disabled:opacity-50"
                  onClick={() => void sendToTimeline()}
                  disabled={sendingToTimeline}
                  title="Add this schedule to the Timeline capacity board as unassigned phase bars"
                >
                  {sendingToTimeline ? "Sending…" : "📊 Send to Timeline"}
                </button>
              </div>
            </div>
          ) : null
        }
      />

      {/* Context rail — proposal picker, version, and the create/delete actions.
          The redesign draws these in the app-level context row; they stay on the
          page because Layout's context row is shared chrome with no proposal
          state, so moving them there would mean lifting the board out of here. */}
      <div className="card flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
        <span className="micro-label">Proposal</span>
        <select
          className={clsx(railSelectCls, "max-w-[380px]")}
          value={proposalId ?? ""}
          onChange={(e) => e.target.value && void loadBoard(Number(e.target.value))}
          disabled={loading || list.length === 0}
        >
          <option value="">— pick a proposal —</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
              {p.current_label ? ` · ${p.current_label}` : ""}
              {p.portfolio_name ? ` · ${p.portfolio_name}` : ""}
              {activeSuffix(p)}
            </option>
          ))}
        </select>
        <span className="text-xs text-brand-gray">
          {currentProject ? (
            <>
              Scoped to{" "}
              <b className="font-semibold text-brand-black">{currentProject.name}</b>
            </>
          ) : (
            <>All portfolios</>
          )}
          {" · "}
          {list.length} proposal{list.length === 1 ? "" : "s"}
        </span>
        {board && (
          <>
            <span className="h-[18px] w-px shrink-0 bg-surface-border" />
            <span className="micro-label">Version</span>
            <select
              className={railSelectCls}
              value={activeVersionId ?? ""}
              onChange={(e) => void switchVersion(Number(e.target.value))}
            >
              {board.versions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                  {v.id === board.proposal.current_version_id ? " (active)" : ""}
                </option>
              ))}
            </select>
            <button className={railPillCls} onClick={() => setShowNewVersion(true)}>
              + New version
            </button>
          </>
        )}
        <div className="flex-1" />
        {board && (
          <button
            className="text-xs font-semibold text-brand-gray transition hover:text-brand-red"
            onClick={async () => {
              const ok = await confirm({
                title: `Delete proposal “${board.proposal.title}”?`,
                body: "Removes the proposal and all of its versions + generated PDFs. This can't be undone.",
                confirmLabel: "Delete proposal",
                destructive: true,
              });
              if (!ok) return;
              await deleteProposal(board.proposal.id);
              setBoard(null);
              setFlat([]);
              void loadList();
            }}
          >
            🗑 Delete proposal
          </button>
        )}
        <button
          className="btn-primary text-xs px-3.5 py-1.5"
          onClick={() => setShowUpload(true)}
        >
          + New / Upload
        </button>
      </div>

      {loading && <div className="text-sm text-brand-gray">Loading proposals…</div>}
      {error && <div className="text-sm text-brand-red">{error}</div>}
      {/* Anchor for the scroll-into-view above — every banner has to be inside
          it, or a refusal raised from the bottom of the table still lands
          off-screen. Rendered only when it holds something, so an empty wrapper
          can't leave a stray space-y gap under the header. `scroll-mt-20`
          clears the sticky app header the page scrolls under. */}
      {(conflict || calcError || priceOnlyLinks.length > 0 || toast || linkBanner) && (
      <div ref={bannerRef} className="space-y-4 scroll-mt-20">
      {conflict && (
        <Banner tone="amber" onDismiss={() => setConflict(null)}>
          ⚠️ {conflict}
        </Banner>
      )}
      {calcError && (
        <Banner tone="red" onDismiss={() => setCalcError(null)}>
          ⚠️ {calcError}
        </Banner>
      )}
      {/* Detection half of the price-only-predecessor rule: shown as soon as the
          proposal opens, so a violation saved before this rule existed (or by a
          stale tab) is findable BEFORE the PM does an hour of work and hits a
          refused save. Not dismissible — it is a blocking defect, and the rows it
          names are tinted gold in the table. */}
      {priceOnlyLinks.length > 0 && (
        <Banner tone="amber">
          ⚠️ {priceOnlyLinks.length}{" "}
          {priceOnlyLinks.length === 1 ? "task depends" : "tasks depend"} on a Price
          Only row, which has no schedule dates to follow — this must be fixed
          before the schedule can be saved:{" "}
          {/* Each name is a BUTTON, not text: the gold tint was the only way to
              find these rows, and a row inside a collapsed section isn't
              rendered, so for that one the tint doesn't exist. */}
          {priceOnlyLinks.slice(0, 3).map((l, i) => (
            <span key={`${l.successor.id}-${l.predecessor.id}-${i}`}>
              {i > 0 ? ", " : ""}
              <button
                type="button"
                className="underline underline-offset-2 font-semibold hover:opacity-80"
                title="Go to this task"
                onClick={() => revealRow(l.successor)}
              >
                “{l.successor.name || `#${l.successor.id}`}”
              </button>{" "}
              (predecessor “{l.predecessor.name || `#${l.predecessor.id}`}”)
            </span>
          ))}
          {priceOnlyLinks.length > 3 ? ` +${priceOnlyLinks.length - 3} more` : ""}.{" "}
          {priceOnlyLinks.length > 1 && (
            <button
              type="button"
              className="underline underline-offset-2 font-semibold hover:opacity-80"
              title="Jump to the next offending row"
              onClick={() => {
                const n = issueCursor % priceOnlyLinks.length;
                revealRow(priceOnlyLinks[n].successor);
                setIssueCursor(n + 1);
              }}
            >
              Next issue ▸
            </button>
          )}{" "}
          {hasPiSection ? (
            <>
              On each gold row below, pick a different predecessor — or switch Price
              Only off on the row it points at.
            </>
          ) : (
            // The over-block the server also diagnoses: with no section named
            // exactly "Project Initiation" the standard 30%→Due-Diligence link
            // every workbook ships with becomes a violation, and BOTH fixes above
            // are wrong for it. Say what actually changed.
            <>
              No top-level section of this proposal is named “Project Initiation”,
              so Price Only rows no longer count as project-start rows anywhere in
              it
              {priceOnlyLinks[0].section
                ? ` — if “${priceOnlyLinks[0].section!.name}” is your Project Initiation section, put “Project Initiation” back in its name and move it back to the top level`
                : ""}
              . Otherwise, on each gold row below pick a different predecessor, or
              switch Price Only off on the row it points at.
            </>
          )}
        </Banner>
      )}
      {toast && (
        <Banner tone="green" onDismiss={() => setToast(null)}>
          ✓ {toast}
        </Banner>
      )}
      {linkBanner && (
        <Banner tone={linkBanner.tone} onDismiss={() => setLinkBanner(null)}>
          🔗 {linkBanner.msg}
        </Banner>
      )}
      </div>
      )}
      {/* What the save just did to the Timeline. Suppressed when the resync
          moved nothing and stranded nothing the PM can act on — otherwise every
          save of a Timeline-linked proposal would pop an all-zeroes banner.
          `orphaned_auto` is deliberately NOT a trigger: an implicit resync never
          deletes, so one leftover auto bar would nag on every save until the PM
          hunted it down on the board. It rides along when the banner is already
          up for another reason, and is silent otherwise. */}
      {timelineResync &&
        (timelineResync.bars_added +
          timelineResync.bars_updated +
          timelineResync.bars_removed >
          0 ||
          timelineResync.orphaned_manual.length > 0) && (
          <Banner tone="amber" onDismiss={() => setTimelineResync(null)}>
            📊 Timeline re-synced from {timelineResync.version_label} —{" "}
            {timelineResync.bars_added} bar
            {timelineResync.bars_added === 1 ? "" : "s"} added,{" "}
            {timelineResync.bars_updated} re-dated
            {/* A save-triggered resync only ever adds and re-dates now, so this
                count is 0 — printing "0 removed" told PMs their bars had been
                deleted. Rendered only if some path really does report one. */}
            {timelineResync.bars_removed > 0
              ? `, ${timelineResync.bars_removed} removed`
              : ""}
            {timelineResync.preserved_manual > 0
              ? `; ${timelineResync.preserved_manual} hand-scheduled bar${
                  timelineResync.preserved_manual === 1 ? "" : "s"
                } left as-is`
              : ""}
            .
            {/* Two kinds of stranded bar, and only one of them is the PM's
                problem: a bar THEY staffed wants relinking, whereas one this
                projection placed is just left behind. Both used to share a
                sentence that told the PM to go fix all of them. */}
            {timelineResync.orphaned_manual.length > 0 && (
              <div className="mt-1">
                ⚠️ These phases were staffed by hand and this version no longer
                has them: {orphanNames(timelineResync.orphaned_manual)}. Their
                bars are untouched on the Timeline board — repoint or remove
                them there.
              </div>
            )}
            {timelineResync.orphaned_auto.length > 0 && (
              <div className="mt-1">
                ℹ️ These auto-placed bars match no phase in this version and were
                left in place rather than deleted:{" "}
                {orphanNames(timelineResync.orphaned_auto)}.
              </div>
            )}
          </Banner>
        )}

      {!loading && !board && list.length === 0 && (
        <EmptyState
          title="No proposals yet"
          hint="Upload a Castillo cost workbook (.xlsx / .xlsm) to build a schedule."
          action={
            <button className="btn-primary mt-2" onClick={() => setShowUpload(true)}>
              + Upload a workbook
            </button>
          }
        />
      )}

      {boardLoading && (
        <div className="card p-6 text-sm text-brand-gray">Loading proposal…</div>
      )}

      {board && !boardLoading && (
        <>
          {/* project information (collapsible) */}
          <CollapsibleCard
            title="Project Information"
            open={openInfo}
            onToggle={() => setOpenInfo((o) => !o)}
            right={dirty ? <UnsavedPill /> : null}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-3">
              {INFO_FIELDS.map((f) => (
                <InfoField
                  key={f.key}
                  label={f.label}
                  value={(board.proposal[f.key] as string | null) ?? ""}
                  onCommit={(v) =>
                    patchInfo({ [f.key]: v || null } as Partial<ProposalOut>)
                  }
                />
              ))}
            </div>
          </CollapsibleCard>

          {/* project / portfolio tie-in (proposal → Project → Portfolio) */}
          <section className="card flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 text-[13px]">
            <span className="micro-label">Project</span>
            {board.proposal.project_id ? (
              <>
                <span className="font-medium text-brand-black">
                  🔗 {board.proposal.project_name || `#${board.proposal.project_id}`}
                  {linkedPortfolioName ? (
                    <span className="font-normal text-brand-gray">
                      {" · in "}
                      {linkedPortfolioName}
                    </span>
                  ) : null}
                </span>
                {/* Which of the project's proposals is live. Nothing renders
                    until the server sends the flag, so an older backend can't
                    make every proposal look like history. */}
                {board.proposal.is_active_for_project === true ? (
                  <span
                    className="pill-completed text-[11px]"
                    title="This is the live proposal for the project — the others are history"
                  >
                    Active
                  </span>
                ) : board.proposal.is_active_for_project === false ? (
                  <>
                    <span className="pill-pending text-[11px]" title="Another proposal is the live one for this project">
                      History
                    </span>
                    <button
                      className={railPillCls}
                      onClick={() => void doActivateForProject()}
                      title="Make this the live proposal for the project (demotes the current one)"
                    >
                      ✓ Make this one active
                    </button>
                  </>
                ) : null}
                <button
                  className="text-xs font-semibold text-brand-gray transition hover:text-brand-red"
                  onClick={() => void doUnlink()}
                >
                  Unlink
                </button>
                <button className={railPillCls} onClick={() => setShowSync(true)}>
                  ⇄ Sync to portfolio schedule
                </button>
              </>
            ) : currentProject ? (
              <>
                <span className="text-brand-gray">
                  Assign to a project in “{currentProject.name}”:
                </span>
                <select
                  className={railSelectCls}
                  value=""
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (v) void doLinkProject(v);
                  }}
                >
                  <option value="">Select a project…</option>
                  {projectsForPortfolio.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <span className="text-brand-gray">or</span>
                <input
                  className={clsx(railSelectCls, "w-40")}
                  placeholder="New project name"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void doCreateAndLinkProject();
                  }}
                />
                <button
                  className={clsx(railPillCls, "disabled:opacity-50")}
                  disabled={!newProjectName.trim()}
                  onClick={() => void doCreateAndLinkProject()}
                >
                  ＋ Create + link
                </button>
                {board.proposal.portfolio_id ? (
                  <button
                    className="text-xs font-semibold text-brand-gray transition hover:text-brand-red"
                    onClick={() => void doUnlink()}
                    title="This proposal is linked at the portfolio level only (no project)"
                  >
                    (portfolio-only — unlink)
                  </button>
                ) : null}
              </>
            ) : (
              <span className="text-brand-gray">
                Pick a client + portfolio in the header to assign this proposal to a project — a proposal works fully standalone without one.
              </span>
            )}
          </section>

          {/* pdf + pricing options (collapsible) */}
          <CollapsibleCard
            title="PDF + pricing options"
            open={openPdfOpts}
            onToggle={() => setOpenPdfOpts((o) => !o)}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-x-5 gap-y-4 items-start">
              <Field label="Version">
                <input
                  type="text"
                  className={inputCls}
                  value={infoDraft.version ?? ""}
                  onChange={(e) => updateInfo({ version: e.target.value })}
                />
              </Field>
              {/* schedule table mode — multi-select checkboxes; every checked
                  mode gets its own PDF, all bundled together in the ZIP. */}
              <div className="sm:col-span-2">
                <div className="text-[11px] uppercase tracking-wider text-brand-gray mb-1">
                  Schedule table mode{" "}
                  <span className="normal-case text-brand-gray/70">
                    — each checked mode is a separate PDF in the ZIP
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  {SCHEDULE_TABLE_MODES.map((m) => {
                    const modes: string[] =
                      infoDraft.schedule_table_modes ?? ["price_only", "dates_only", "both"];
                    const checked = modes.includes(m.value);
                    return (
                      <label
                        key={m.value}
                        className="flex items-center gap-2 text-sm text-brand-black"
                      >
                        <input
                          type="checkbox"
                          className="accent-brand-red"
                          checked={checked}
                          onChange={() =>
                            updateInfo({
                              schedule_table_modes: checked
                                ? modes.filter((x) => x !== m.value)
                                : [...modes, m.value],
                            })
                          }
                        />
                        {m.label}
                      </label>
                    );
                  })}
                </div>
              </div>
              <div className="flex flex-col gap-2 pb-1">
                <label className="flex items-center gap-2 text-sm text-brand-black">
                  <input
                    type="checkbox"
                    className="accent-brand-red"
                    checked={!!infoDraft.include_gantt}
                    onChange={(e) => updateInfo({ include_gantt: e.target.checked })}
                  />
                  Include Gantt
                </label>
                <label
                  className="flex items-center gap-2 text-sm text-brand-black"
                  title="Same schedule either way. P6 look draws the tables and the Gantt as Castillo's 11x17 Primavera P6 pages; Standard is PMO 360's original table and Gantt."
                >
                  Schedule style
                  <select
                    className="input h-8 w-auto py-0 text-sm"
                    value={infoDraft.gantt_style === "standard" ? "standard" : "p6"}
                    disabled={saving}
                    onChange={(e) => {
                      // Applies at once: save the choice, then redraw the
                      // preview if it is open, so no Save / Recompute is needed.
                      const style = e.target.value;
                      updateInfo({ gantt_style: style });
                      void (async () => {
                        if (await save({ infoPatch: { gantt_style: style } }) && showPdf) {
                          await openPdf(pdfKind);
                        }
                      })();
                    }}
                  >
                    <option value="p6">P6 look</option>
                    <option value="standard">Standard</option>
                  </select>
                </label>
                <label className="flex items-center gap-2 text-sm text-brand-black">
                  <input
                    type="checkbox"
                    className="accent-brand-red"
                    checked={!!infoDraft.milestones_only_pdf}
                    onChange={(e) =>
                      updateInfo({ milestones_only_pdf: e.target.checked })
                    }
                  />
                  Milestones Only (PDF)
                </label>
              </div>
            </div>

            {/* logos — upload company + client images for the PDF header band */}
            <div className="mt-4 border-t border-surface-hairline pt-3">
              <div className="text-[11px] uppercase tracking-wider text-brand-gray mb-2">
                Deliverable logos
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-4">
                <LogoUploader
                  label="Company logo"
                  value={logos.company_logo}
                  defaultSrc="/assets/logo/Castillo_logo_color.png"
                  emptyHint="Using the Castillo logo by default"
                  clearLabel="Reset to Castillo default"
                  busy={logoBusy}
                  onPick={(dataUrl) => void saveLogos({ company_logo: dataUrl })}
                  onClear={() => void saveLogos({ company_logo: null })}
                />
                <LogoUploader
                  label="Client logo"
                  value={logos.client_logo}
                  emptyHint="Optional — shown only if uploaded"
                  clearLabel="Remove client logo"
                  busy={logoBusy}
                  onPick={(dataUrl) => void saveLogos({ client_logo: dataUrl })}
                  onClear={() => void saveLogos({ client_logo: null })}
                />
              </div>
            </div>
          </CollapsibleCard>

          {/* three summary cards — project money, disciplines, and the
              recompute drivers, sitting directly above the schedule they
              describe. */}
          <div className="grid gap-4 lg:grid-cols-3 items-stretch">
            <SummaryPanel
              summary={summary}
              coApproved={coApproved}
              coScope={coScope}
              versionLabel={activeVersion?.label}
            />
            <DisciplinesPanel disciplines={summary.disciplines} />
            <section className="card p-4">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="section-title text-sm">Schedule drivers</h3>
                <span className="text-[11px] text-brand-gray">
                  Save / Recompute to apply
                </span>
              </div>
              <div className="mt-2.5 grid grid-cols-2 gap-x-2.5 gap-y-3">
                <Field label="Start date">
                  <input
                    type="date"
                    className={inputCls}
                    value={mdyToIso(configDraft.project_start ?? "")}
                    onChange={(e) =>
                      updateConfig({
                        project_start: e.target.value ? isoToMdy(e.target.value) : "",
                      })
                    }
                  />
                </Field>
                <Field label="Utilization %">
                  <input
                    type="number"
                    className={inputCls}
                    value={configDraft.utilization_percent ?? ""}
                    onChange={(e) =>
                      updateConfig({
                        utilization_percent:
                          e.target.value === "" ? null : Number(e.target.value),
                      })
                    }
                  />
                </Field>
                <Field label="Client review days">
                  <input
                    type="number"
                    min={0}
                    className={inputCls}
                    value={infoDraft.client_review_days ?? ""}
                    onChange={(e) => applyClientReviewDays(e.target.value)}
                    title="Stamps this duration onto every “client review” task (0 allowed). Recompute to refresh dates."
                  />
                </Field>
                <div className="flex flex-col justify-end gap-1.5 pb-0.5">
                  <label className="flex items-center gap-2 text-[12.5px] text-brand-black">
                    <input
                      type="checkbox"
                      className="accent-brand-red"
                      checked={!!configDraft.fs_start_next_day}
                      onChange={(e) =>
                        updateConfig({ fs_start_next_day: e.target.checked })
                      }
                    />
                    FS start next day
                  </label>
                  <button
                    type="button"
                    className="text-left text-xs font-semibold text-brand-gray transition hover:text-brand-red"
                    onClick={() => setShowHolidays(true)}
                  >
                    🗓 Holidays ({configDraft.disabled_holidays?.length ?? 0} off ·{" "}
                    {configDraft.custom_holidays?.length ?? 0} custom)
                  </button>
                </div>
              </div>
            </section>
          </div>

          {/* schedule tree — from xl up the card is exactly page-width so its
              right edge lines up with every other card on the page; the table
              inside declares its columns (see the colgroup) instead of deriving
              them from content. The gate is xl (1280px), not 2xl: a 1366/1440
              laptop is the common case here, and gating at 1536 would have made
              the alignment a no-op on exactly those machines. Below xl there
              isn't enough room for a usable Name column, so it falls back to
              w-max: the card grows to the table's width, its border still wraps
              the whole schedule and the horizontal scrolling happens at the page
              level, never in a nested scrollbar (which would break the sticky
              toolbar + thead below). */}
          <section className="card p-0 w-max min-w-full xl:w-full">
            {/* Toolbar pins below the app header while scrolling the rows. The
                header height is read from --app-header-h (set by Layout) so this
                keeps working if the shell's header grows; 4rem is today's value. */}
            <div className="sticky top-[var(--app-header-h,4rem)] z-20 flex items-center gap-2.5 px-4 py-3 border-b border-surface-hairline bg-surface-card rounded-t-[10px]">
              <h3 className="section-title">Schedule</h3>
              {dirty && <UnsavedPill />}
              <span className="hidden xl:inline text-[11px] text-brand-lightgray">
                Ctrl+click multi-select · Shift range · Alt link predecessor · Del remove
              </span>
              <div className="flex-1" />
              {/* Controls stay pinned to the right edge even when the table is
                  wider than the viewport and scrolled horizontally. */}
              <div className="sticky right-4 flex items-center gap-2 bg-surface-card pl-3">
                {/* Preview leads the cluster: it answers "what will the client
                    see" about the table right below it, so it belongs with the
                    schedule controls rather than up with the export menu. */}
                <button
                  className="btn-ghost text-xs py-1"
                  onClick={() => void openPdf("schedule")}
                  title="Preview the Project Schedule PDF — deliverables with dates and prices"
                >
                  👁 Preview
                </button>
                <AddMenu onAdd={(type) => addTyped(type, selectedKey)} onSeed={seedStandardStructure} />
                <button
                  className="btn-ghost text-xs py-1"
                  onClick={() => setShowSplit(true)}
                  title="Split a deposit (or due-diligence) amount out of selected tasks"
                >
                  ✂ Split deposit
                </button>
                <button
                  className="btn-ghost text-xs py-1"
                  onClick={() => void recompute()}
                  disabled={saving}
                  title="Re-run the scheduler from the project start date"
                >
                  ↻ Recompute
                </button>
                <button
                  className="btn-primary text-sm"
                  onClick={() => void save()}
                  disabled={saving || !dirty}
                  title="Save edits + recompute dates server-side"
                >
                  {saving ? "Saving…" : "Save / Recompute"}
                </button>
              </div>
            </div>

            {/* Same shortcuts, spelled out for narrow viewports where the
                toolbar's inline hint is hidden. */}
            <div className="xl:hidden px-4 py-2 text-[11px] text-brand-lightgray border-b border-surface-hairline">
              💡 Shortcuts: Ctrl+Click = Multi-select · Shift+Click = Range select · Alt+Click = Link predecessor · Delete = Remove selected
            </div>

            {/* Standard milestone-name suggestions (datalist) — referenced by
                the name input on milestone rows; custom names still type freely. */}
            <datalist id="ms-name-options">
              {STANDARD_MILESTONE_NAMES.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>

            {/* No inner scroll box — the table flows in the page like before
                (older style). The header row floats on its own via the sticky
                <thead>, which pins just below the sticky toolbar (app header +
                the toolbar's own 61px). */}
            <div>
              <table className="min-w-full text-[12.5px] xl:w-full xl:table-fixed">
                {/* Column budget — declared, not content-derived, so the table
                    is exactly as wide as the card and its right edge lines up
                    with every other card by construction. Only ONE col is left
                    auto (Name): under table-layout:fixed the width-less columns
                    "equally divide the remaining space", so with a single one it
                    absorbs the whole remainder and the total is always exactly
                    100% — no percentages, no browser-dependent surplus split.
                    Widths are xl-gated because a <col width> acts as a *minimum*
                    under table-layout:auto, so below the gate it has to be absent
                    rather than merely ignored.

                    Widths are in rem, not px, to stay in the same unit as the
                    cell controls they budget (w-9, px-1, gap-0 are all rem). A
                    browser font-size of Large scales rem but not px, so a px
                    budget would be overflowed by its own contents and the last
                    column (Actions) would spill past the card.

                    Fixed columns sum to 66rem / 1056px; the content box is
                    min(vw,1560) − 74 (max-w-shell 1560, px-9 72, the card's 1px
                    border ×2), so Name gets 150px at 1280, 310px at 1440 and
                    430px from 1560 up. */}
                <colgroup>
                  {/* drag handle: px-1 + w-5 */}
                  <col className="xl:w-[1.75rem]" />
                  {/* Name: the one width-less col — takes the whole remainder */}
                  <col />
                  {/* Dur: px-1 + w-9 input */}
                  <col className="xl:w-[2.75rem]" />
                  {/* Hrs: px-1 + w-10 input — wider than Dur/Util because hours
                      run to four digits (1200) where days and % do not. */}
                  <col className="xl:w-[3.25rem]" />
                  {/* Price: px-1 + w-24 MoneyInput ("12,345,678" needs 65.7px) */}
                  <col className="xl:w-[6.5rem]" />
                  {/* Start: px-2.5 + "07/29/26" 56.4px */}
                  <col className="xl:w-[4.875rem]" />
                  {/* Finish: same */}
                  <col className="xl:w-[4.875rem]" />
                  {/* Predecessor: select truncates, full name is on hover. Funds
                      the extra Hrs width — the header (~103px) is the real floor
                      here, so 134px still clears it. */}
                  <col className="xl:w-[8.375rem]" />
                  {/* Type: FS/SS/FF/SF + UA arrow */}
                  <col className="xl:w-[3.5rem]" />
                  {/* Lag: px-1 + w-9 input */}
                  <col className="xl:w-[2.875rem]" />
                  {/* MS — header-bound */}
                  <col className="xl:w-[2.5rem]" />
                  {/* On — header-bound */}
                  <col className="xl:w-[2.5rem]" />
                  {/* $ only — widest toggle header */}
                  <col className="xl:w-[4.125rem]" />
                  {/* St — header-bound */}
                  <col className="xl:w-[2.25rem]" />
                  {/* Fn — header-bound */}
                  <col className="xl:w-[2.375rem]" />
                  {/* Util: px-1 + w-9 input */}
                  <col className="xl:w-[2.75rem]" />
                  {/* Actions: px-1 + 8 × w-5 at gap-0 = 10.5rem, +0.25rem slack.
                      Last column, so anything that outgrows this escapes the
                      card and brings the page scrollbar back — keep the slack. */}
                  <col className="xl:w-[10.75rem]" />
                </colgroup>
                {/* The header keeps an explicit bottom border: while pinned it
                    floats over white rows, where the light fill alone wouldn't
                    separate it. nowrap protects the tight header-governed columns
                    (St has under 2px of slack): a header wrapping to two lines
                    would desynchronise the hardcoded +61px sticky offset below. */}
                <thead className="sticky top-[calc(var(--app-header-h,4rem)_+_61px)] z-10 bg-brand-red text-[10.5px] uppercase tracking-[0.08em] text-white [&_th]:bg-brand-red [&_th]:text-white [&_th]:font-semibold xl:[&_th]:whitespace-nowrap">
                  <tr>
                    <th className="px-1.5 py-2.5 w-6" title="Drag to reorder"></th>
                    <th className="text-left px-2.5 py-2.5 min-w-[280px] xl:min-w-0">Name</th>
                    {/* px-1 from xl up on the three narrow numeric headers: at
                        px-2.5 "DUR"/"UTIL" are wider than the 2.75rem their
                        column is budgeted at, and a nowrap header in a fixed
                        table overflows into its neighbour instead of growing. */}
                    <th
                      className="text-center px-2.5 xl:px-1 py-2.5"
                      title="Duration in working days (Mon–Fri, excluding holidays). The Project Summary shows calendar days, which are larger."
                    >
                      Dur
                    </th>
                    <th className="text-center px-2.5 xl:px-1 py-2.5">Hrs</th>
                    <th className="text-right px-2.5 py-2.5">Price</th>
                    <th className="text-center px-2.5 py-2.5">Start</th>
                    <th className="text-center px-2.5 py-2.5">Finish</th>
                    <th className="text-left px-2.5 py-2.5 min-w-[170px] xl:min-w-0">Predecessor</th>
                    <th className="text-center px-2.5 py-2.5">Type</th>
                    <th className="text-center px-2.5 py-2.5">Lag</th>
                    <th className="text-center px-2.5 py-2.5" title="Milestone">MS</th>
                    <th className="text-center px-2.5 py-2.5" title="Enabled">On</th>
                    {/* Label stays "$ only" on purpose: the header comment above
                        pins the sticky <thead> offset to a single line, and
                        "Price only" overflows this column's 4.125rem at xl. The
                        term the error copy uses is tied to the control by the
                        tooltip here AND by the "$ only" pill now rendered in the
                        Name cell of every price-only row. */}
                    <th
                      className="text-center px-2.5 py-2.5"
                      title="Price Only — the row carries a price but is excluded from the schedule, so it has no dates"
                    >
                      $ only
                    </th>
                    <th className="text-center px-2.5 py-2.5" title="Show start date">St</th>
                    <th className="text-center px-2.5 py-2.5" title="Show end date">Fn</th>
                    <th className="text-center px-2.5 xl:px-1 py-2.5" title="Task utilization %">Util</th>
                    <th className="px-2.5 py-2.5">Actions</th>
                  </tr>
                </thead>
                <DndContext
                  sensors={dndSensors}
                  collisionDetection={closestCenter}
                  onDragEnd={onDragEnd}
                >
                  <SortableContext
                    items={visibleNodes.map((f) => f.key)}
                    strategy={verticalListSortingStrategy}
                  >
                    <tbody>
                      {visibleNodes.length === 0 && (
                        <tr>
                          {/* 17, not 18: the table model grows to fit a colSpan,
                              so an over-long one invents an 18th column that the
                              colgroup doesn't declare — under table-fixed that
                              phantom is also auto-width and would halve Name. */}
                          <td colSpan={17} className="px-4 py-6 text-center text-brand-gray">
                            <div>Empty schedule.</div>
                            <button
                              type="button"
                              className="btn-ghost text-xs py-1 mt-2"
                              onClick={() => addTyped("section")}
                            >
                              + Add Section
                            </button>
                          </td>
                        </tr>
                      )}
                      {visibleNodes.map(({ key, node, depth }) => {
                        // index in the FULL flat list (roll-ups + has-children
                        // must consider hidden rows, not just visible ones)
                        const flatIdx = flatNodes.findIndex((f) => f.key === key);
                        return (
                          <Row
                            key={key}
                            rowKey={key}
                            node={node}
                            depth={depth}
                            rowIndex={flatIdx}
                            flat={flat}
                            selected={selectedKeys.has(key)}
                            selectedKey={selectedKey}
                            isLinkSource={linkSourceKey === key}
                            hasChildren={hasChildren(flatIdx)}
                            collapsed={collapsedKeys.has(key)}
                            onToggleCollapse={toggleCollapse}
                            onSelect={selectRow}
                            onLinkClick={linkClick}
                            allNodes={flatNodes}
                            keyOf={keyOf}
                            onUpdate={updateNode}
                            onAdd={addRow}
                            onDelete={deleteRow}
                            onMove={moveRow}
                            onIndent={indentRow}
                            onRefuse={(msg) => setLinkBanner({ tone: "amber", msg })}
                            onSetPriceOnly={setPriceOnly}
                            piIds={piIds}
                            projectUtil={Number(configDraft.utilization_percent) || 100}
                          />
                        );
                      })}
                    </tbody>
                  </SortableContext>
                </DndContext>
              </table>
            </div>
          </section>
        </>
      )}

      {showUpload && (
        <UploadDialog
          currentPortfolio={currentProject}
          onClose={() => setShowUpload(false)}
          onUploaded={(b) => {
            setShowUpload(false);
            applyBoard(b);
            void loadList();
            flashToast(`Parsed “${b.proposal.title}” — V1 ready to edit.`);
          }}
        />
      )}

      {showNewVersion && board && (
        <NewVersionDialog
          currentLabel={activeVersion?.label || "this version"}
          // The SAVED config, not configDraft: from-upload reads the stored
          // version, so an unsaved panel edit is not what it would inherit.
          inheritedUtil={Number(activeVersion?.config?.utilization_percent) || null}
          onClose={() => setShowNewVersion(false)}
          onDuplicate={duplicateVersion}
          onUpload={versionFromUpload}
        />
      )}

      {showPdfChooser && (
        <Modal title="Generate PDF" onClose={() => setShowPdfChooser(false)}>
          <p className="text-sm text-brand-gray mb-3">
            Which deliverable do you want to generate?
          </p>
          <div className="space-y-2">
            <button
              type="button"
              className="w-full rounded-lg border border-surface-border p-3 text-left transition hover:border-brand-red hover:bg-surface-rowhover"
              onClick={() => void openPdf("sov")}
            >
              <div className="font-semibold text-brand-black">
                📄 Schedule of Values
              </div>
              <div className="text-xs text-brand-gray">
                The price / value table only — no schedule or Gantt.
              </div>
            </button>
            <button
              type="button"
              className="w-full rounded-lg border border-surface-border p-3 text-left transition hover:border-brand-red hover:bg-surface-rowhover"
              onClick={() => void openPdf("schedule")}
            >
              <div className="font-semibold text-brand-black">
                📅 Project Schedule
              </div>
              <div className="text-xs text-brand-gray">
                The dated schedule table + Gantt chart.
              </div>
            </button>
            <button
              type="button"
              className="w-full rounded-lg border border-surface-border p-3 text-left transition hover:border-brand-red hover:bg-surface-rowhover"
              onClick={() => void openPdf("both")}
            >
              <div className="font-semibold text-brand-black">📑 Both</div>
              <div className="text-xs text-brand-gray">
                Schedule of Values + Project Schedule in one PDF.
              </div>
            </button>
          </div>
        </Modal>
      )}

      {showPdf && (
        <Modal title={`${pdfKindLabel} PDF`} onClose={closePdf} wide>
          {pdfBusy && (
            <div className="py-10 text-center text-sm text-brand-gray">
              Generating PDF…
            </div>
          )}
          {pdfUrl && !pdfBusy && (
            <>
              <div className="flex justify-end mb-3">
                <button className="btn-primary text-sm" onClick={downloadPdf}>
                  ⬇️ Download PDF
                </button>
              </div>
              <PdfPagePreview url={pdfUrl} scale={1.4} />
            </>
          )}
        </Modal>
      )}

      {showSync && board && (
        <SyncDialog
          proposalId={board.proposal.id}
          versionId={activeVersionId}
          portfolioName={linkedPortfolioName || "the linked portfolio"}
          itemCount={syncItemCount}
          onClose={() => setShowSync(false)}
          onDone={(r) => {
            setShowSync(false);
            flashToast(
              `Synced ${r.item_count} item(s) → ${r.schedule_version}` +
                (r.deliverable_count ? ` · ${r.deliverable_count} deliverable(s)` : ""),
            );
            void loadList();
          }}
          onError={(m) => setError(m)}
        />
      )}

      {showSplit && board && (
        <SplitDepositDialog
          flat={flat}
          seedMemory={seedSplitMemory}
          historyLength={splitHistory.length}
          onApply={applyDepositSplit}
          onResetOriginal={resetToOriginalPrices}
          onUndo={undoLastSplit}
          onClose={() => setShowSplit(false)}
        />
      )}

      {showHolidays && (
        <HolidaysModal
          disabled={configDraft.disabled_holidays ?? []}
          custom={configDraft.custom_holidays ?? []}
          onClose={() => setShowHolidays(false)}
          onApply={(disabledHolidays, customHolidays) => {
            updateConfig({
              disabled_holidays: disabledHolidays,
              custom_holidays: customHolidays,
            });
            setShowHolidays(false);
          }}
        />
      )}
    </div>
  );
}

// ---------------- editable project-info field ----------------
function InfoField({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: string;
  onCommit: (v: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    setEditing(false);
    if (draft.trim() !== (value || "")) onCommit(draft.trim());
  };
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-brand-gray mb-0.5">
        {label}
      </div>
      {editing ? (
        <input
          autoFocus
          className="w-full rounded-[7px] border border-surface-border px-2 py-1 text-sm focus:border-brand-red focus:outline-none"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              setDraft(value);
              setEditing(false);
            }
          }}
        />
      ) : (
        <button
          className="text-left text-sm text-brand-black hover:text-brand-red truncate w-full"
          title="Click to edit"
          onClick={() => setEditing(true)}
        >
          {value || <span className="text-brand-gray italic">— set —</span>}
        </button>
      )}
    </div>
  );
}

// ---------------- collapsible section card (header + body) ----------------
function CollapsibleCard({
  title,
  open,
  onToggle,
  right,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="card p-0">
      <button
        type="button"
        className="w-full flex items-center gap-2 px-4 py-3 text-left"
        onClick={onToggle}
      >
        <h3 className="section-title">{title}</h3>
        <span className="text-brand-gray text-xs">{open ? "▾" : "▸"}</span>
        <div className="flex-1" />
        {right}
      </button>
      {open && <div className="px-4 pb-4">{children}</div>}
    </section>
  );
}

/** One logo slot: thumbnail preview + Upload/Replace + clear. `value` is the
 *  uploaded data URL (null => show `defaultSrc` dimmed, or an empty box). Reads
 *  the picked file to a data URL client-side and hands it to `onPick`. */
function LogoUploader({
  label,
  value,
  defaultSrc,
  emptyHint,
  clearLabel,
  busy,
  onPick,
  onClear,
}: {
  label: string;
  value: string | null;
  defaultSrc?: string;
  emptyHint: string;
  clearLabel: string;
  busy?: boolean;
  onPick: (dataUrl: string) => void;
  onClear: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState<string | null>(null);
  const onFile = (file?: File) => {
    setErr(null);
    if (!file) return;
    if (!/^image\/(png|jpe?g)$/.test(file.type)) {
      setErr("PNG or JPEG only");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setErr("Max 2 MB");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => onPick(String(reader.result));
    reader.onerror = () => setErr("Could not read file");
    reader.readAsDataURL(file);
  };
  const preview = value || defaultSrc || "";
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-brand-gray mb-1">
        {label}
      </div>
      <div className="flex items-center gap-3">
        <div className="flex h-16 w-28 shrink-0 items-center justify-center rounded-md border border-surface-border bg-surface-card p-1">
          {preview ? (
            <img
              src={preview}
              alt={label}
              className={clsx(
                "max-h-full max-w-full object-contain",
                !value && "opacity-40",
              )}
            />
          ) : (
            <span className="px-1 text-center text-[10px] italic text-brand-gray">
              none
            </span>
          )}
        </div>
        <div className="flex flex-col items-start gap-1">
          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/jpeg"
            className="hidden"
            onChange={(e) => onFile(e.target.files?.[0])}
          />
          <button
            type="button"
            className="btn-ghost text-xs py-1"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
          >
            {value ? "Replace…" : "Upload…"}
          </button>
          {value ? (
            <button
              type="button"
              className="text-left text-xs text-brand-red hover:underline disabled:opacity-50"
              disabled={busy}
              onClick={onClear}
            >
              {clearLabel}
            </button>
          ) : (
            <span className="text-[10px] text-brand-gray">{emptyHint}</span>
          )}
          {err && <span className="text-[10px] text-brand-red">{err}</span>}
        </div>
      </div>
    </div>
  );
}

// ---------------- project summary card ----------------
function SummaryPanel({
  summary,
  coApproved,
  coScope,
  versionLabel,
}: {
  summary: ProjectSummary;
  coApproved: { total: number; count: number } | null;
  /** Whether the approved-CO total describes this proposal's contract, the
   *  whole portfolio's, or a superseded one. Only the first can be summed. */
  coScope: "project" | "portfolio" | "history";
  versionLabel?: string;
}) {
  const hasCOs = !!coApproved && coApproved.count > 0;
  const revisedTotal = summary.total + (coApproved?.total ?? 0);
  return (
    <section className="card p-4">
      <div className="flex items-center gap-2">
        <h3 className="section-title text-sm">Project summary</h3>
        {versionLabel && (
          <span className="text-[11px] text-brand-gray">· {versionLabel}</span>
        )}
      </div>
      <div className="mt-2.5 flex flex-col gap-1 text-[13px]">
        <SummaryRow label="Total" value={fmtMoney(summary.total)} />
        <SummaryRow
          label={`Deposit (${summary.depositPct.toFixed(1)}%)`}
          value={fmtMoney(summary.depositAmount)}
        />
        <SummaryRow label="Net" value={fmtMoney(summary.net)} />
        {hasCOs && (
          <>
            <SummaryRow
              label={`Approved COs (${coApproved!.count})${
                coScope === "portfolio" ? " · portfolio-wide" : ""
              }`}
              value={`+ ${fmtMoney(coApproved!.total)}`}
              tone="green"
              title={
                coScope === "portfolio"
                  ? "Change orders are filed against the portfolio, so this total can cover sibling projects too."
                  : undefined
              }
            />
            {coScope === "project" ? (
              <SummaryRow
                label="Revised value"
                value={fmtMoney(revisedTotal)}
                tone="red"
                ruled
              />
            ) : (
              <p className="border-t border-surface-hairline pt-1 text-[11px] text-brand-gray">
                {coScope === "history"
                  ? "No revised value — this proposal is history for its project, so a revised contract figure would describe no live contract."
                  : "No revised value — these change orders belong to the portfolio, not to this project alone, so they can't be added to this proposal's total."}
              </p>
            )}
          </>
        )}
        <SummaryRow label="Project start" value={fmtSummaryDate(summary.start)} />
        <SummaryRow label="Project end" value={fmtSummaryDate(summary.end)} />
        <SummaryRow
          label="Duration"
          value={
            summary.calendarDays != null
              ? `${summary.calendarDays} calendar days`
              : "—"
          }
          title="Every day from project start to project end, weekends and holidays included."
        />
        <SummaryRow
          label="Working time"
          value={
            summary.businessDays != null
              ? `${summary.businessDays} business days`
              : "—"
          }
          title="Weekdays in the same span, minus holidays — counted exactly the way the Schedule table's Dur column is."
        />
      </div>
    </section>
  );
}

function SummaryRow({
  label,
  value,
  tone,
  ruled,
  title,
}: {
  label: string;
  value: string;
  tone?: "green" | "red";
  ruled?: boolean;
  title?: string;
}) {
  return (
    <div
      className={clsx(
        "flex items-baseline gap-2",
        ruled && "border-t border-surface-hairline pt-1",
      )}
      title={title}
    >
      <span className="shrink-0 text-brand-gray">{label}</span>
      {/* Dotted leader between label and value. `items-baseline` on the row
          would drop the rule onto the text baseline, so nudge it down to sit
          in the visual gap under the type. */}
      <span
        aria-hidden
        className="min-w-[1rem] flex-1 translate-y-[-0.28em] border-b border-dotted border-surface-ghost"
      />
      <span
        className={clsx(
          "shrink-0 font-bold tabular-nums",
          tone === "green"
            ? "text-brand-green"
            : tone === "red"
              ? "text-brand-red"
              : "text-brand-black",
        )}
      >
        {value}
      </span>
    </div>
  );
}

// ---------------- disciplines card ----------------
// Letter badges match the discipline tags used across the deliverables:
// Electrical red, Civil blue, Structural brown.
//
// Civil's #185fa5 stays a literal (same call as NextAgenda's discipline
// badges): it is a solid saturated fill under a white letter, so it reads on
// both themes, and it is the exact blue printed on the PDF/DOCX discipline tag.
// Both blue tokens lighten in dark mode, which would strand the white letter.
const DISCIPLINE_BADGES: Record<string, { letter: string; cls: string }> = {
  "Electrical Engineering": { letter: "E", cls: "bg-brand-red" },
  "Civil Engineering": { letter: "C", cls: "bg-[#185fa5]" },
  "Structural Engineering": { letter: "S", cls: "bg-brand-brown" },
};

// Fills available to a discipline Castillo adds later. Short on purpose: the
// badge is a solid fill under a WHITE letter, and most brand tokens invert to a
// light step in dark mode (gold, blue, brightgreen, brown) which would strand
// that letter — the same trap the Civil note above describes. These two stay
// dark in both themes. Three others are deliberately absent: brightred is the
// app's destructive colour and would read as a warning here, while red and brown
// already ARE the Electrical and Structural badges — reusing one would put two
// identical chips on the same card.
const NEW_DISCIPLINE_FILLS = [
  "bg-brand-green",
  "bg-brand-darkred",
];

/** Badge for a discipline that isn't one of the three standard ones.
 *
 *  Letter: the name's first alphanumeric. Single letters, because that is what
 *  the standard badges use and the full name is rendered right beside it — the
 *  badge is a colour marker, not an identifier, and mixing "E" with two-letter
 *  initials just reads ragged at 9px.
 *
 *  Fill: hashed from the name, not taken from the row's position, so a
 *  discipline keeps the same colour across reloads and no matter how its
 *  neighbours are reordered, added or removed. */
function derivedBadge(name: string): { letter: string; cls: string } {
  const key = name.trim().toLowerCase();
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  const first = key.match(/[a-z0-9]/)?.[0] ?? key.charAt(0);
  return {
    letter: (first || "?").toUpperCase(),
    cls: NEW_DISCIPLINE_FILLS[h % NEW_DISCIPLINE_FILLS.length],
  };
}

function DisciplinesPanel({ disciplines }: { disciplines: DisciplineLine[] }) {
  const datesLabel = (start: Date | null, end: Date | null) =>
    start || end ? `${fmtSummaryDate(start)} → ${fmtSummaryDate(end)}` : "—";
  return (
    <section className="card p-4">
      <h3 className="section-title text-sm">Disciplines</h3>
      <div className="mt-2.5 flex flex-col gap-2 text-[12.5px]">
        {disciplines.map((d, i) => {
          // hasOwnProperty, not a bare index: d.name is now arbitrary PM-typed
          // text, and a section called "constructor" would otherwise resolve to
          // Object.prototype's member — truthy, so the fallback never fires and
          // the chip renders empty and unstyled.
          const badge = Object.prototype.hasOwnProperty.call(
            DISCIPLINE_BADGES,
            d.name,
          )
            ? DISCIPLINE_BADGES[d.name]
            : derivedBadge(d.name);
          const days =
            d.present && d.start && d.end ? inclusiveDays(d.start, d.end) : null;
          return (
            <div
              key={d.name}
              className={clsx(
                i > 0 && "border-t border-surface-hairline pt-2",
                !d.present && "opacity-55",
              )}
            >
              <div className="flex items-center gap-2">
                {badge && (
                  <span
                    className={clsx(
                      "inline-block rounded-[3px] px-1.5 py-px text-[9px] font-bold text-white",
                      badge.cls,
                    )}
                  >
                    {badge.letter}
                  </span>
                )}
                <b className="text-brand-black">{d.name.replace(" Engineering", "")}</b>
                <span className="ml-auto font-bold tabular-nums text-brand-red">
                  {fmtMoney(d.present ? d.amount : 0)}
                </span>
              </div>
              <div className="mt-0.5 text-brand-gray">
                {d.present ? (
                  <>
                    <span>{datesLabel(d.start, d.end)}</span>
                    <span
                      title="Working days = the same Dur shown for this discipline in the Schedule table (business days: Mon–Fri, excluding holidays)."
                      className="ml-1"
                    >
                      · {d.workingDays != null ? d.workingDays : "—"} working days
                    </span>
                    {days != null && (
                      <span title="Calendar days count every day between the start and finish dates.">
                        {" "}
                        · {days} calendar days
                      </span>
                    )}
                  </>
                ) : (
                  "Not in this proposal"
                )}
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-3 border-t border-surface-hairline pt-2 text-[11px] leading-snug text-brand-gray">
        <b className="text-brand-black">Working days</b> match each discipline&apos;s{" "}
        <b className="text-brand-black">Dur</b> in the Schedule table (Mon–Fri, excluding
        holidays). <b className="text-brand-black">Calendar days</b> count every day in
        the span, so they read larger.
      </p>
    </section>
  );
}

// ---------------- holidays modal ----------------
function HolidaysModal({
  disabled,
  custom,
  onClose,
  onApply,
}: {
  disabled: string[];
  custom: string[];
  onClose: () => void;
  onApply: (disabled: string[], custom: string[]) => void;
}) {
  const [disabledSet, setDisabledSet] = useState<Set<string>>(
    () => new Set(disabled),
  );
  const [customList, setCustomList] = useState<string[]>([...custom]);
  const [newDate, setNewDate] = useState("");

  const toggle = (name: string) =>
    setDisabledSet((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const addCustom = () => {
    const mdy = newDate ? isoToMdy(newDate) : "";
    if (!mdy || customList.includes(mdy)) return;
    setCustomList((l) => [...l, mdy]);
    setNewDate("");
  };

  return (
    <Modal title="Holidays" onClose={onClose}>
      <div className="space-y-4">
        <div>
          <div className="text-[11px] uppercase tracking-wider text-brand-gray mb-2">
            Disabled US federal holidays
            <span className="normal-case text-brand-gray/80">
              {" "}— checked = treated as a working day
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-1">
            {US_FEDERAL_HOLIDAYS.map((h) => (
              <label key={h} className="flex items-center gap-2 text-sm text-brand-black">
                <input
                  type="checkbox"
                  className="accent-brand-red"
                  checked={disabledSet.has(h)}
                  onChange={() => toggle(h)}
                />
                {h}
              </label>
            ))}
          </div>
        </div>

        <div className="border-t border-surface-hairline pt-3">
          <div className="text-[11px] uppercase tracking-wider text-brand-gray mb-2">
            Custom holiday dates
          </div>
          {customList.length === 0 && (
            <div className="text-sm text-brand-gray italic mb-2">None added.</div>
          )}
          <div className="space-y-1 mb-2">
            {customList.map((d) => (
              <div key={d} className="flex items-center gap-2 text-sm">
                <span className="tabular-nums text-brand-black">{d}</span>
                <button
                  type="button"
                  className="text-xs text-brand-gray hover:text-brand-red hover:underline"
                  onClick={() => setCustomList((l) => l.filter((x) => x !== d))}
                >
                  remove
                </button>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <input
              type="date"
              className={inputCls}
              value={newDate}
              onChange={(e) => setNewDate(e.target.value)}
            />
            <button
              type="button"
              className="btn-ghost text-sm"
              onClick={addCustom}
              disabled={!newDate}
            >
              + Add
            </button>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn-primary"
            onClick={() => onApply(Array.from(disabledSet), customList)}
          >
            Apply
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- one schedule row ----------------
function Row({
  rowKey,
  node,
  depth,
  rowIndex,
  flat,
  selected,
  selectedKey,
  isLinkSource,
  hasChildren,
  collapsed,
  onToggleCollapse,
  onSelect,
  onLinkClick,
  allNodes,
  keyOf,
  onUpdate,
  onSetPriceOnly,
  onAdd,
  onDelete,
  onMove,
  onIndent,
  onRefuse,
  piIds,
  projectUtil,
}: {
  rowKey: string;
  node: ProposalItemNode;
  depth: number;
  rowIndex: number;
  flat: ProposalItemNode[];
  selected: boolean;
  selectedKey?: string;
  isLinkSource: boolean;
  hasChildren: boolean;
  collapsed: boolean;
  onToggleCollapse: (key: string) => void;
  onSelect: (
    key: string,
    e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => void;
  onLinkClick: (key: string) => void;
  allNodes: { key: string; node: ProposalItemNode; depth: number }[];
  keyOf: (n: ProposalItemNode) => string;
  onUpdate: (key: string, patch: Partial<ProposalItemNode>) => void;
  /** Turning Price Only ON goes through the parent: it may need to repoint
   *  dependents, which is a multi-row edit this component cannot make. */
  onSetPriceOnly: (key: string, node: ProposalItemNode) => void;
  onAdd: (key: string, mode: "child" | "sibling") => void;
  onDelete: (key: string) => void;
  onMove: (key: string, dir: -1 | 1) => void;
  onIndent: (key: string, delta: -1 | 1) => void;
  /** Explain a refused row edit (transient banner), e.g. an illegal predecessor. */
  onRefuse: (msg: string) => void;
  /** Rows inside "Project Initiation" — price-only there is a legal predecessor. */
  piIds: Set<number>;
  projectUtil: number;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    isOver,
  } = useSortable({ id: rowKey });

  // dnd-kit refocuses the drag handle when a drag ends; the browser's default
  // focus-scroll then yanked the page to the top on every drop. Patch this
  // node's focus() to preventScroll so the restore never moves the viewport.
  const setActivatorRef = useCallback(
    (node: HTMLElement | null) => {
      setActivatorNodeRef(node);
      if (node) {
        const orig = node.focus.bind(node);
        node.focus = (opts?: FocusOptions) => orig({ ...opts, preventScroll: true });
      }
    },
    [setActivatorNodeRef],
  );

  // Row classification, in precedence order:
  //   disabled     → muted fill, struck name + a "not contracted" pill
  //   section      → a top-level milestone; red band, bold name
  //   milestone    → red diamond + dark-red bold name on white
  //   regular task → white
  //
  // Sections use a red tint rather than the solid red of the column header:
  // a proposal has several disciplines, and solid bands that heavy would
  // out-shout the header they sit under. The tint still reads as red and
  // separates a discipline from its tasks at a glance.
  const milestone = node.is_milestone;
  const disabled = !node.enabled;
  const isSection = milestone && node.indent_level === 0;
  const base = disabled
    ? clsx("bg-surface-mute text-brand-gray", milestone && "font-bold")
    : isSection
      ? "bg-brand-red/[0.12] font-bold"
      : "bg-surface-card";
  // Dynamic interaction-highlight tags, which override the base fill. Same
  // signals as the desktop tree — selecting a row tints its predecessor green
  // and its successors red, a task whose predecessor is missing/disabled tints
  // gold, drag states gold/blue — restated in the brand palette so they sit with
  // the rest of the table instead of the old Bootstrap-era tints.
  //
  // The two tints with no status token (drag target blue, predecessor green)
  // are translucent brand fills rather than pale literals: over the light card
  // they land on the same pale wash as before, and over the dark card they
  // become a dark tint instead of a white-hot band.
  const selNode = selectedKey
    ? allNodes.find((o) => o.key === selectedKey)?.node
    : undefined;
  const isPredOfSel =
    !!selNode && node.id != null && selNode.predecessor_id === node.id;
  const isSuccOfSel =
    !!selNode &&
    selNode.id != null &&
    node.id !== selNode.id &&
    node.predecessor_id === selNode.id;
  const missingDep =
    !node.is_milestone &&
    node.predecessor_id != null &&
    !flat.some((n) => n.id === node.predecessor_id && n.enabled);
  // Same family of defect as missingDep — a predecessor that can't supply a date
  // — so it earns the same gold "this link is broken" tint rather than a new
  // colour. Separate flag because the fix is different (repoint the link OR clear
  // Price Only, vs re-enable the row), and the title below has to say which.
  const priceOnlyPred = (() => {
    if (node.predecessor_id == null || !isSchedulableTask(node)) return undefined;
    const pred = flat.find((n) => n.id === node.predecessor_id);
    return pred && !predecessorAllowed(pred, node, piIds) ? pred : undefined;
  })();
  const rowFill = isDragging
    ? "bg-surface-mute"                   // dragging_item
    : isOver
      ? "bg-brand-blue/15"                // drag_target
      : isPredOfSel
        ? "bg-brand-green/15"             // predecessor_highlight
        : isSuccOfSel
          ? "bg-status-open-bg"           // successor_highlight
          : missingDep || priceOnlyPred
            ? "bg-status-pending-bg"      // missing_dependency / price-only predecessor
            : base;

  const rowCls = clsx(
    "border-t border-surface-hairline align-middle",
    rowFill,
    selected && "ring-2 ring-inset ring-brand-red/40",
    isLinkSource && "ring-2 ring-inset ring-brand-gold",
  );
  const rowStyle: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: 1,
  };

  // predecessor options: any other node that has a real id
  const predOptions = allNodes.filter(
    (o) => o.node.id != null && o.key !== rowKey,
  );
  // The select is clipped to its budgeted column, so a long predecessor name is
  // only fully discoverable on hover. Branch on the *id*, not the resolved name:
  // an id pointing at a deleted row resolves to "" exactly like "no predecessor"
  // does, and asserting "No predecessor" on a row the missing-dependency rule has
  // just tinted gold sends the PM hunting in the wrong place.
  const predOption = predOptions.find((o) => o.node.id === node.predecessor_id);
  const predTitle =
    node.predecessor_id == null
      ? "No predecessor"
      : priceOnlyPred
        ? // The row is tinted gold and the save will be refused, so the tooltip
          // has to carry the fix, not just the name.
          `“${priceOnlyPred.name || `#${priceOnlyPred.id}`}” is Price Only — excluded from the schedule, so it has no dates for this task to start from. ` +
          `Pick a different predecessor, or switch Price Only off on that row.`
        : predOption
          ? // same blank-name fallback the option list renders
            predOption.node.name || `#${predOption.node.id}`
          : `Predecessor #${node.predecessor_id} no longer exists — pick a new one or clear it`;

  // Editable cells read as plain text until you point at them — the border only
  // appears on hover/focus, so a dense schedule stays legible.
  const cellBase =
    "rounded-[5px] border border-transparent bg-transparent px-1 py-0.5 text-[12.5px] transition hover:border-surface-border focus:border-brand-red focus:outline-none disabled:hover:border-transparent";
  // w-9, not w-11: Dur/Util are budgeted at 2.75rem in the schedule <colgroup>
  // (w-9 + the td's px-1), which is what buys the Name column enough room to
  // stay usable once the table is pinned to the card at xl.
  const cellNum = clsx(cellBase, "w-9 text-center tabular-nums");
  // Hours gets its own width: a w-9 content box holds three tabular digits, and
  // targeted_hours routinely runs to four (1200). Days and % never do, so only
  // this column pays the extra 8px — funded out of Predecessor, not Name.
  const cellNumHrs = clsx(cellBase, "w-10 text-center tabular-nums");
  const cellSelect =
    "rounded-[5px] border border-surface-border bg-surface-card px-1.5 py-[3px] text-[11.5px] text-brand-gray transition focus:border-brand-red focus:outline-none";

  // Feature 1: only non-milestone (task/leaf) rows carry an editable cost,
  // predecessor, duration + lag. Milestones / sections show read-only roll-ups.
  const isLeaf = !node.is_milestone;
  const rollupCost = isLeaf ? 0 : milestoneRollup(flat, rowIndex);
  // Protected row: editable data cells become read-only until unlocked (#6/#8).
  const isLocked = !!node.locked;

  return (
    <tr
      ref={setNodeRef}
      // Plain id, addressed with getElementById by the banner's jump-to-row —
      // no CSS.escape needed (and the CSS in scope here is dnd-kit's, not the
      // DOM one). rowKey is `n<seq>`, so it is already selector-safe.
      id={`prow-${rowKey}`}
      style={rowStyle}
      className={rowCls}
      onClick={(e) => {
        // Don't hijack clicks that land on an editable cell / control — those
        // belong to inline editing + must NOT reset the (multi-)selection.
        const t = e.target as HTMLElement | null;
        if (t && t.closest("input, select, textarea, button")) return;
        if (e.altKey) {
          onLinkClick(rowKey);
          return;
        }
        onSelect(rowKey, e);
      }}
    >
      <td className="px-1 py-1.5 text-center align-middle">
        <button
          type="button"
          ref={setActivatorRef}
          {...attributes}
          {...listeners}
          aria-label="Drag to reorder"
          title="Drag to reorder"
          className="inline-flex items-center justify-center w-5 h-5 text-brand-lightgray hover:text-brand-red cursor-grab active:cursor-grabbing focus:outline-none touch-none"
        >
          <svg width="12" height="12" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="3" r="1.2" />
            <circle cx="9" cy="3" r="1.2" />
            <circle cx="5" cy="7" r="1.2" />
            <circle cx="9" cy="7" r="1.2" />
            <circle cx="5" cy="11" r="1.2" />
            <circle cx="9" cy="11" r="1.2" />
          </svg>
        </button>
      </td>
      {/* The indent is clamped for *display* as well as in indentRow: rows can
          also arrive over-indented from an import or a repeated Add-child, and
          the Name column no longer grows to absorb the padding. */}
      <td
        className="px-2 py-1.5"
        style={{ paddingLeft: 10 + Math.min(depth, MAX_INDENT) * 24 }}
      >
        {/* min-w-0: the name input is a flex item, and its default min-width:auto
            is its intrinsic (~20ch) size — without this it refuses to shrink and
            overflows the declared Name column at deep indents. */}
        <div className="flex items-center gap-1 min-w-0">
          {/* disclosure caret on parent rows; equal-width spacer otherwise so
              the (N) ids + names stay vertically aligned across levels. */}
          {hasChildren ? (
            <button
              type="button"
              title={collapsed ? "Expand" : "Collapse"}
              aria-label={collapsed ? "Expand" : "Collapse"}
              onClick={(e) => {
                e.stopPropagation();
                onToggleCollapse(rowKey);
              }}
              className="inline-flex w-4 shrink-0 items-center justify-center text-[10px] leading-none text-brand-gray hover:text-brand-red"
            >
              {collapsed ? "▶" : "▾"}
            </button>
          ) : (
            <span className="inline-block w-4 shrink-0" aria-hidden="true" />
          )}
          <span className="text-brand-lightgray mr-1 tabular-nums shrink-0">
            ({node.id ?? "•"})
          </span>
          {/* Nested milestones carry the red diamond that marks a delivery
              milestone in the PDF too; sections (indent 0) don't. */}
          {milestone && !isSection && !disabled && (
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rotate-45 rounded-[2px] bg-brand-red"
            />
          )}
          <input
            className={clsx(
              cellBase,
              "w-full min-w-0 text-left",
              isSection && !disabled && "font-bold tracking-[0.04em] text-brand-darkred",
              isSection && disabled && "font-bold tracking-[0.04em]",
              milestone && !isSection && !disabled && "font-bold text-brand-darkred",
              disabled && "line-through",
            )}
            value={node.name}
            // An <input> clips with no ellipsis, so a name too long for the
            // column looks complete — and these names ship in the client PDF.
            title={node.name || undefined}
            disabled={isLocked}
            list={milestone ? "ms-name-options" : undefined}
            onChange={(e) => onUpdate(rowKey, { name: e.target.value })}
          />
          {node.price_only && (
            /* The Name column marks `disabled`, `milestone` and `section` — but
               had nothing for price_only, the one flag every error message in
               this feature names. The only signal was a tick in a column headed
               "$ only", twelve columns right and off-screen below xl, so the PM
               was told to "switch Price Only off" on a row that looked exactly
               like every other row. Same tokens as the gold link tint, so the
               marker and the rows it explains read as one thing. */
            <span
              title="Price Only — carries a price but is excluded from the schedule, so it has no dates"
              className="shrink-0 rounded-[3px] bg-status-pending-bg px-1 text-[9.5px] font-semibold leading-[14px] text-status-pending-text"
            >
              $ only
            </span>
          )}
          {disabled && (
            /* A dot, not the old "not contracted" pill: the pill was shrink-0 and
               so took ~87px out of the single column that absorbs the table's
               whole remainder. Same wording, now on hover. */
            <span
              role="img"
              aria-label="Not contracted"
              title="Not contracted"
              className="h-2.5 w-2.5 shrink-0 rounded-full bg-brand-gray"
            />
          )}
        </div>
      </td>
      <td className="px-1 py-1.5 text-center">
        {isLeaf ? (
          <div className="flex flex-col items-center gap-0.5">
            <input
              type="number"
              className={cellNum}
              value={node.duration}
              disabled={isLocked}
              onChange={(e) =>
                onUpdate(rowKey, { duration: Number(e.target.value) || 0 })
              }
            />
            {(() => {
              const eff = effectiveDuration(node, rowIndex, flat, projectUtil);
              return eff !== (Number(node.duration) || 0) ? (
                <span
                  className="text-[10px] leading-none text-brand-lightgray tabular-nums"
                  title={`Effective ${eff} working days at the applied utilization (base ${node.duration}). Recompute to roll the dates.`}
                >
                  {eff} d
                </span>
              ) : null;
            })()}
          </div>
        ) : (
          <span className="block w-9 text-center tabular-nums px-1 text-brand-gray">
            {node.duration}
          </span>
        )}
      </td>
      <td className="px-1 py-1.5 text-center">
        <input
          type="number"
          className={cellNumHrs}
          value={node.targeted_hours ?? ""}
          disabled={isLocked}
          onChange={(e) =>
            onUpdate(rowKey, {
              targeted_hours: e.target.value === "" ? null : Number(e.target.value),
            })
          }
        />
      </td>
      <td className="px-1 py-1.5 text-center">
        {isLeaf ? (
          <div className="relative inline-block">
            <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-[12.5px] text-brand-lightgray">
              $
            </span>
            {/* Thousands separators as you type — a type="number" control
                refuses to display a value containing commas, so MoneyInput is
                a text field that hands back a bare number. The node keeps a JS
                number: a comma on the wire 422s the whole tree save. */}
            <MoneyInput
              className="w-24 pl-4 text-right tabular-nums"
              value={node.price}
              disabled={isLocked}
              onChange={(n) => onUpdate(rowKey, { price: n })}
            />
          </div>
        ) : (
          <span
            className="block w-24 px-1 text-right font-bold tabular-nums"
            title="Cumulative cost of enabled child tasks"
          >
            {fmtMoney(rollupCost)}
          </span>
        )}
      </td>
      {/* Server-computed dates — read only, and a size smaller than the rest of
          the table on purpose.

          The budget is tight: the column is 4.875rem (78px) and px-2.5 takes 20
          of it, leaving 58px, while the backend's "%m/%d/%y" measures ~56.4px at
          the table's 12.5px. 1.6px is not slack — sub-pixel rounding, a slightly
          wider font fallback before Jost loads, or a browser zoom that is not a
          whole multiple all spend it, and `truncate` then clips a date that is
          only eight characters long. It was reported cut off in exactly that way.
          (An earlier comment here claimed ~22px spare, which the colgroup's own
          measurement contradicts. Corrected rather than left to mislead again.)

          11.5px scales the string to ~51.9px and buys ~6px, which absorbs all of
          the above. tabular-nums means every date is exactly this wide, so the
          margin is uniform rather than best-case. Kept as a local override on
          these two cells: the columns either side are inputs whose own widths
          budget the table's 12.5px, so shrinking the table would move them too.

          No title attribute — it could only ever repeat text now shown in full. */}
      <td className="px-2.5 py-1.5 text-center text-[11.5px] tabular-nums text-brand-gray xl:truncate">
        {node.start_date || "—"}
      </td>
      <td className="px-2.5 py-1.5 text-center text-[11.5px] tabular-nums text-brand-gray xl:truncate">
        {node.end_date || "—"}
      </td>
      <td className="px-1 py-1.5">
        {isLeaf ? (
          <select
            className={clsx(cellSelect, "w-full min-w-0")}
            value={node.predecessor_id ?? ""}
            title={predTitle}
            disabled={isLocked}
            onChange={(e) =>
              onUpdate(rowKey, {
                predecessor_id: e.target.value ? Number(e.target.value) : null,
              })
            }
          >
            <option value="">— none —</option>
            {predOptions.map((o) => {
              // Price-only rows stay LISTED but disabled, with the reason in the
              // label. Dropping them silently would leave the PM hunting for a
              // task they can see in the table and swear was there a moment ago;
              // this way the list explains itself and matches both the Alt+Click
              // rule and the server's refusal.
              const blocked = !predecessorAllowed(o.node, node, piIds);
              return (
                <option
                  key={o.key}
                  value={o.node.id!}
                  disabled={blocked}
                  // Section headings + milestones in Castillo red (bold) so they
                  // stand out from leaf tasks and are easier to pick. Read via
                  // the variable: `color-scheme: dark` paints the native option
                  // popup dark, where the light-theme red is unreadable.
                  // `&& !blocked` — an inline colour beats the UA's disabled
                  // grey, so a blocked milestone (an Additional Services fee row
                  // is one) rendered MORE emphasised than the options you can
                  // actually pick.
                  style={
                    o.node.is_milestone && !blocked
                      ? { color: "rgb(var(--brand-red))", fontWeight: 600 }
                      : undefined
                  }
                >
                  {o.node.name || `#${o.node.id}`}
                  {blocked ? " — Price Only, no schedule dates" : ""}
                </option>
              );
            })}
          </select>
        ) : (
          <span
            className="block text-center text-brand-lightgray"
            title="Milestones derive dates from children, not predecessor chaining"
          >
            —
          </span>
        )}
      </td>
      <td className="px-1 py-1.5 text-center">
        {isLeaf ? (
          <select
            // w-full min-w-0 like the Predecessor select: without a declared
            // width the intrinsic size is the platform's dropdown-arrow width
            // plus the text, which the budgeted column then cannot clamp.
            className={clsx(cellSelect, "w-full min-w-0")}
            value={node.predecessor_type}
            disabled={isLocked}
            onChange={(e) =>
              onUpdate(rowKey, {
                predecessor_type: e.target.value as PredType,
                predecessor_type_user_set: true,
              })
            }
          >
            {PRED_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-brand-lightgray">—</span>
        )}
      </td>
      <td className="px-1 py-1.5 text-center">
        {isLeaf ? (
          <input
            type="number"
            className={clsx(cellBase, "w-9 text-center tabular-nums")}
            value={node.lag}
            disabled={isLocked}
            onChange={(e) => onUpdate(rowKey, { lag: Number(e.target.value) || 0 })}
          />
        ) : (
          <span className="block w-9 px-1 text-center tabular-nums text-brand-gray">
            {node.lag}
          </span>
        )}
      </td>
      {/* MS and On are the OTHER two doors into the same violation: both make a
          dormant link live (isSchedulableTask gates on !is_milestone && enabled
          && !price_only, so all three flags are entry points). They used to go
          straight through onUpdate while the `$ only` checkbox next door refused
          loudly — so the PM got a new blocking banner with no connection to the
          click that caused it, and learned the wrong model of the rule. */}
      <ToggleCell
        on={node.is_milestone}
        onToggle={() => {
          const bad = illegalPredecessorAfter(
            node, { is_milestone: !node.is_milestone }, flat, piIds,
          );
          if (bad) return onRefuse(armsPriceOnlyMsg(node, bad, "a task"));
          onUpdate(rowKey, { is_milestone: !node.is_milestone });
        }}
      />
      <ToggleCell
        on={node.enabled}
        onToggle={() => {
          const bad = illegalPredecessorAfter(
            node, { enabled: !node.enabled }, flat, piIds,
          );
          if (bad) return onRefuse(armsPriceOnlyMsg(node, bad, "on"));
          onUpdate(rowKey, { enabled: !node.enabled });
        }}
      />
      {/* The SAME violation, arriving from the predecessor end: switching a row
          to Price Only strips its dates out from under everything that already
          depends on it. Refused here naming the dependents, because a successor-
          side check can never see this edit — and silently letting it through
          would leave the PM with rows that fail to save and no idea why. Rows
          inside Project Initiation are exempt (they are the project-start block),
          so only real breakage is blocked. */}
      <ToggleCell
        on={node.price_only}
        onToggle={() => {
          // Turning OFF is always safe — the row regains dates, so nothing that
          // follows it loses an anchor. Turning ON may have to repoint whatever
          // follows this row, which is a multi-row edit, so it goes to the
          // parent (setPriceOnly) where the whole tree is in scope.
          if (node.price_only) return onUpdate(rowKey, { price_only: false });
          onSetPriceOnly(rowKey, node);
        }}
      />
      <ToggleCell
        on={node.show_start_date}
        onToggle={() => onUpdate(rowKey, { show_start_date: !node.show_start_date })}
      />
      <ToggleCell
        on={node.show_end_date}
        onToggle={() => onUpdate(rowKey, { show_end_date: !node.show_end_date })}
      />
      <td className="px-1 py-1.5 text-center">
        <input
          type="number"
          className={clsx(cellBase, "w-9 text-center tabular-nums placeholder:text-brand-lightgray")}
          value={node.task_utilization ?? ""}
          placeholder={String(projectUtil)}
          title={
            node.task_utilization == null
              ? `Inheriting project utilization (${projectUtil}%). Type a number to override just this task.`
              : "Per-task utilization override"
          }
          disabled={isLocked}
          onChange={(e) =>
            onUpdate(rowKey, {
              task_utilization: e.target.value === "" ? null : Number(e.target.value),
            })
          }
        />
      </td>
      {/* Actions is the LAST column and is budgeted to 10.75rem by the schedule
          <colgroup>; anything wider than that escapes the card instead of just
          crowding a neighbour. Adding a button or padding here means editing
          that <col> too. */}
      <td className="px-1 py-1.5 whitespace-nowrap">
        <div className="flex items-center gap-0">
          <IconBtn title="Move up" onClick={() => onMove(rowKey, -1)}>↑</IconBtn>
          <IconBtn title="Move down" onClick={() => onMove(rowKey, 1)}>↓</IconBtn>
          <IconBtn title="Outdent" onClick={() => onIndent(rowKey, -1)}>⇤</IconBtn>
          <IconBtn title="Indent" onClick={() => onIndent(rowKey, 1)}>⇥</IconBtn>
          <IconBtn title="Add sibling" onClick={() => onAdd(rowKey, "sibling")}>＋</IconBtn>
          <IconBtn title="Add child" onClick={() => onAdd(rowKey, "child")}>↳</IconBtn>
          <IconBtn
            title={isLocked ? "Unlock row (allow edits)" : "Lock row (protect edits)"}
            onClick={() => onUpdate(rowKey, { locked: !node.locked })}
          >
            {isLocked ? "🔒" : "🔓"}
          </IconBtn>
          <IconBtn title="Delete" destructive onClick={() => onDelete(rowKey)}>🗑</IconBtn>
        </div>
      </td>
    </tr>
  );
}

// ---------------- typed-add dropdown menu ----------------
function AddMenu({
  onAdd,
  onSeed,
}: {
  onAdd: (type: "section" | "milestone" | "task") => void;
  onSeed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  const pick = (type: "section" | "milestone" | "task") => {
    onAdd(type);
    setOpen(false);
  };
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="btn-ghost text-xs py-1"
        onClick={() => setOpen((o) => !o)}
        title="Add a Section, Milestone, or Task (after the selected row)"
      >
        + Add ▾
      </button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 w-40 rounded-[10px] border border-surface-border bg-surface-card shadow-page py-1 text-sm">
          <button
            type="button"
            className="block w-full text-left px-3 py-1.5 text-brand-black hover:bg-surface-rowhover"
            onClick={() => pick("section")}
          >
            Section
          </button>
          <button
            type="button"
            className="block w-full text-left px-3 py-1.5 text-brand-black hover:bg-surface-rowhover"
            onClick={() => pick("milestone")}
          >
            Milestone
          </button>
          <button
            type="button"
            className="block w-full text-left px-3 py-1.5 text-brand-black hover:bg-surface-rowhover"
            onClick={() => pick("task")}
          >
            Task
          </button>
          {onSeed && (
            <>
              <div className="my-1 border-t border-surface-hairline" />
              <button
                type="button"
                className="block w-full text-left px-3 py-1.5 text-brand-black hover:bg-surface-rowhover"
                onClick={() => {
                  onSeed();
                  setOpen(false);
                }}
                title="Add Civil + Electrical sections with standard 30/60/IFP/90/IFC milestones + Record Drawings"
              >
                Standard structure…
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ToggleCell({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <td className="px-1 py-1.5 text-center">
      <input
        type="checkbox"
        className="accent-brand-red"
        checked={on}
        onChange={onToggle}
      />
    </td>
  );
}
// h-5/w-5 is load-bearing: eight of these at gap-0 are what the Actions <col>
// in the schedule colgroup (10.75rem) is sized from. Widen one and that col has
// to grow with it, or the row overflows the card.
function IconBtn({
  children,
  title,
  onClick,
  destructive,
}: {
  children: ReactNode;
  title: string;
  onClick: () => void;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={clsx(
        "h-5 w-5 inline-flex items-center justify-center rounded text-[11px] leading-none text-brand-lightgray transition hover:bg-surface-rowhover hover:text-brand-red",
        destructive && "hover:bg-status-open-bg hover:text-brand-brightred",
      )}
    >
      {children}
    </button>
  );
}

// ---------------- banner ----------------
function Banner({
  tone,
  children,
  onDismiss,
}: {
  tone: "amber" | "red" | "green";
  children: ReactNode;
  /** Omit for a banner the PM must not be able to wave away — one derived from
   *  the tree's current state, where dismissing would only hide a live defect
   *  (and the next keystroke would bring it straight back anyway). */
  onDismiss?: () => void;
}) {
  const cls = {
    amber: "border-status-pending-border bg-status-pending-bg text-status-pending-text",
    red: "border-brand-red bg-status-open-bg text-status-open-text",
    green: "border-status-completed-border bg-status-completed-bg text-status-completed-text",
  }[tone];
  return (
    <div
      className={clsx(
        "flex items-center gap-2 rounded-lg border px-3 py-2 text-[13px]",
        cls,
      )}
    >
      <span className="flex-1">{children}</span>
      {onDismiss && (
        <button
          className="text-xs font-semibold uppercase tracking-wider opacity-70 hover:opacity-100"
          onClick={onDismiss}
        >
          dismiss
        </button>
      )}
    </div>
  );
}

// ---------------- modal ----------------
function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-brand-black/40 p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className={clsx("card w-full mt-12 p-5", wide ? "max-w-4xl" : "max-w-lg")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="section-title">{title}</h3>
          <button
            className="text-brand-gray hover:text-brand-red text-xl leading-none"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const inputCls = "input rounded-[7px] px-2.5 py-[7px] text-[13px]";
const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="block">
    <span className="mb-1 block text-[10px] font-semibold uppercase tracking-[0.08em] text-brand-gray">
      {label}
    </span>
    {children}
  </label>
);

// Context-rail controls (proposal + version pickers and their pill buttons),
// sized to the compact rail rather than the standard form controls.
const railSelectCls =
  "rounded-md border border-surface-border bg-surface-card px-2.5 py-[5px] text-[13px] text-brand-black transition focus:border-brand-red focus:outline-none";
const railPillCls =
  "rounded-full border border-surface-border bg-surface-card px-3 py-[5px] text-xs font-semibold text-brand-gray transition hover:border-brand-red hover:text-brand-red";

/** Gold "unsaved edits" flag — shown wherever the working tree has drifted from
 *  the saved version (Project Information header + the Schedule toolbar). */
function UnsavedPill() {
  return <span className="pill-pending text-[11px]">unsaved edits</span>;
}

/** One of the Start / Finish / Total figures that sit beside the page title. */
function HeaderStat({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div>
      <div className="text-[11px] font-semibold uppercase tracking-[0.1em] text-brand-gray">
        {label}
      </div>
      <div
        className={clsx(
          "text-lg font-bold tabular-nums",
          accent ? "text-brand-red" : "text-brand-black",
        )}
      >
        {value}
      </div>
    </div>
  );
}

/** The three download actions collapsed into one header control, per the
 *  redesign. Each entry calls the same handler its standalone button did. */
function ExportMenu({
  onExcel,
  onZip,
  onPdf,
}: {
  onExcel: () => void;
  onZip: () => void;
  onPdf: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  const item = (label: string, run: () => void) => (
    <button
      type="button"
      className="block w-full px-3 py-1.5 text-left text-brand-black hover:bg-surface-rowhover"
      onClick={() => {
        setOpen(false);
        run();
      }}
    >
      {label}
    </button>
  );
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="btn-ghost text-[13px] px-3.5"
        onClick={() => setOpen((o) => !o)}
        title="Download the Excel template, the ZIP bundle, or a branded PDF"
      >
        ⬇ Excel · ZIP · PDF ▾
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-48 rounded-[10px] border border-surface-border bg-surface-card py-1 text-sm shadow-page">
          {item("⬇ Save Excel", onExcel)}
          {item("🗜 ZIP bundle", onZip)}
          {item("📄 PDF…", onPdf)}
        </div>
      )}
    </div>
  );
}

// ---------------- upload dialog ----------------
function UploadDialog({
  currentPortfolio,
  onClose,
  onUploaded,
  initialMode = "workbook",
}: {
  currentPortfolio: { id: number; name: string } | null;
  onClose: () => void;
  onUploaded: (b: ProposalBoard) => void;
  initialMode?: "workbook" | "template";
}) {
  // "workbook" = parse a Castillo cost workbook; "template" = load a saved
  // proposal template .xlsx (the desktop "Load Template" round-trip).
  const [mode, setMode] = useState<"workbook" | "template">(initialMode);
  const [file, setFile] = useState<File | null>(null);
  const [linkPortfolio, setLinkPortfolio] = useState(false);
  const [projectStart, setProjectStart] = useState("");
  const [util, setUtil] = useState(100);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const pick = (f: File | null | undefined) => {
    if (!f) return;
    const n = f.name.toLowerCase();
    if (!n.endsWith(".xlsx") && !n.endsWith(".xlsm")) {
      setErr("Only Excel files (.xlsx / .xlsm) are accepted.");
      return;
    }
    setErr(null);
    setFile(f);
  };

  function switchMode(m: "workbook" | "template") {
    setMode(m);
    setErr(null);
  }

  async function submit() {
    if (!file) {
      setErr("Pick a file first.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const portfolio_id =
        linkPortfolio && currentPortfolio ? currentPortfolio.id : undefined;
      const b =
        mode === "template"
          ? await importProposalTemplate(file, { portfolio_id })
          : await uploadProposal(file, {
              portfolio_id,
              project_start: projectStart || undefined,
              utilization_percent: util,
            });
      onUploaded(b);
    } catch (e: any) {
      setErr(e?.message || (mode === "template" ? "Load failed" : "Upload failed"));
      setBusy(false);
    }
  }

  const isTemplate = mode === "template";

  return (
    <Modal
      title={isTemplate ? "Load proposal template" : "New proposal from workbook"}
      onClose={onClose}
    >
      <div className="space-y-3">
        {/* mode toggle — cost workbook vs saved template */}
        <div className="flex gap-2 text-sm">
          <button
            className={clsx(
              "btn-ghost text-xs py-1",
              !isTemplate &&
                "border-brand-red bg-brand-red text-white hover:border-brand-red hover:text-white",
            )}
            onClick={() => switchMode("workbook")}
          >
            Cost workbook
          </button>
          <button
            className={clsx(
              "btn-ghost text-xs py-1",
              isTemplate &&
                "border-brand-red bg-brand-red text-white hover:border-brand-red hover:text-white",
            )}
            onClick={() => switchMode("template")}
          >
            Saved template (.xlsx)
          </button>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            pick(e.dataTransfer.files?.[0]);
          }}
          className={clsx(
            "rounded-lg border-2 border-dashed p-6 text-center transition",
            dragOver ? "border-brand-red bg-brand-red/5" : "border-surface-ghost",
          )}
        >
          {file ? (
            <div className="text-sm text-brand-black font-medium">
              📄 {file.name}
              <button
                className="ml-2 text-xs text-brand-gray hover:text-brand-red hover:underline"
                onClick={() => setFile(null)}
              >
                change
              </button>
            </div>
          ) : (
            <>
              <div className="text-sm text-brand-gray mb-2">
                {isTemplate ? (
                  <>
                    Drag a previously <b>Saved Excel</b> template here, or
                  </>
                ) : (
                  <>
                    Drag a <b>.xlsx</b> / <b>.xlsm</b> workbook here, or
                  </>
                )}
              </div>
              <label className="btn-ghost text-sm cursor-pointer inline-block">
                Choose file
                <input
                  type="file"
                  accept=".xlsx,.xlsm"
                  className="hidden"
                  onChange={(e) => pick(e.target.files?.[0])}
                />
              </label>
            </>
          )}
        </div>

        {/* project-start / utilization only apply to a fresh workbook parse —
            a saved template carries its own start + utilization in Project Info. */}
        {!isTemplate && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Project start (optional)">
              <input
                type="date"
                className={inputCls}
                value={projectStart}
                onChange={(e) => setProjectStart(e.target.value)}
              />
            </Field>
            <Field label="Utilization %">
              <input
                type="number"
                className={inputCls}
                value={util}
                onChange={(e) => setUtil(Number(e.target.value) || 100)}
              />
            </Field>
          </div>
        )}

        {currentPortfolio && (
          <label className="flex items-center gap-2 text-sm text-brand-gray">
            <input
              type="checkbox"
              className="accent-brand-red"
              checked={linkPortfolio}
              onChange={(e) => setLinkPortfolio(e.target.checked)}
            />
            Link to current portfolio “{currentPortfolio.name}”
          </label>
        )}

        {err && <div className="text-sm text-brand-red">{err}</div>}
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn-primary" onClick={() => void submit()} disabled={busy || !file}>
            {busy
              ? isTemplate
                ? "Loading…"
                : "Parsing…"
              : isTemplate
                ? "Load + recompute"
                : "Upload + parse"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- new-version dialog ----------------
/** The two ways to mint the next version. Duplicating carries the saved version
 *  forward untouched; uploading re-parses an Excel, which builds a brand-new
 *  tree with brand-new row ids — so anything keyed to the old ids (row locks,
 *  hand edits) cannot follow it. That trade-off is spelled out in the dialog
 *  rather than buried here, because it is not recoverable after the fact. */
function NewVersionDialog({
  currentLabel,
  inheritedUtil,
  onClose,
  onDuplicate,
  onUpload,
}: {
  currentLabel: string;
  /** Utilization the superseded version was computed at, so the field can show
   *  what the server will carry forward. null => the version never stated one. */
  inheritedUtil: number | null;
  onClose: () => void;
  onDuplicate: () => Promise<void>;
  onUpload: (
    file: File,
    opts: {
      source: "workbook" | "template";
      project_start?: string;
      utilization_percent?: number;
      update_identity?: boolean;
    },
  ) => Promise<void>;
}) {
  const [choice, setChoice] = useState<"duplicate" | "upload" | null>(null);
  const [source, setSource] = useState<"workbook" | "template">("workbook");
  const [file, setFile] = useState<File | null>(null);
  const [projectStart, setProjectStart] = useState("");
  // Seeded from the version being superseded, and the EDIT is tracked, not just
  // the value: a re-bid that leaves this alone must send nothing at all, which
  // is the only way the server carries the PM's utilization forward. Posting a
  // defaulted 100 snapped every 60%-utilization schedule back to full rate.
  const [util, setUtil] = useState(inheritedUtil ?? 100);
  const [utilTouched, setUtilTouched] = useState(false);
  const [updateIdentity, setUpdateIdentity] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const pick = (f: File | null | undefined) => {
    if (!f) return;
    const n = f.name.toLowerCase();
    if (!n.endsWith(".xlsx") && !n.endsWith(".xlsm")) {
      setErr("Only Excel files (.xlsx / .xlsm) are accepted.");
      return;
    }
    setErr(null);
    setFile(f);
  };

  // On success the parent closes the dialog, so `busy` only ever needs
  // clearing on the failure path (same contract as UploadDialog).
  async function run(fn: () => Promise<void>, fallback: string) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e: any) {
      setErr(e?.message || fallback);
      setBusy(false);
    }
  }

  const isUpload = choice === "upload";
  const isTemplate = source === "template";

  return (
    <Modal title={`New version after ${currentLabel}`} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-brand-gray">
          How should the next version be built?
        </p>

        <VersionChoice
          selected={choice === "duplicate"}
          onSelect={() => {
            setChoice("duplicate");
            setErr(null);
          }}
          title="📋 Duplicate this version"
          body={`Copies ${currentLabel}'s schedule, prices, row locks and settings forward. Nothing is re-parsed — carry on editing from where you left off.`}
        />
        <VersionChoice
          selected={isUpload}
          onSelect={() => {
            setChoice("upload");
            setErr(null);
          }}
          title="⬆ Upload a new Excel"
          body="Re-parses a cost workbook (or a saved template) into a fresh schedule tree for the next version."
        />

        {isUpload && (
          <div className="space-y-3 rounded-lg border border-surface-border p-3">
            {/* Same two sources the create-proposal dialog offers. */}
            <div className="flex gap-2 text-sm">
              <button
                className={clsx(
                  "btn-ghost text-xs py-1",
                  !isTemplate &&
                    "border-brand-red bg-brand-red text-white hover:border-brand-red hover:text-white",
                )}
                onClick={() => setSource("workbook")}
              >
                Cost workbook
              </button>
              <button
                className={clsx(
                  "btn-ghost text-xs py-1",
                  isTemplate &&
                    "border-brand-red bg-brand-red text-white hover:border-brand-red hover:text-white",
                )}
                onClick={() => setSource("template")}
              >
                Saved template (.xlsx)
              </button>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                pick(e.dataTransfer.files?.[0]);
              }}
              className={clsx(
                "rounded-lg border-2 border-dashed p-5 text-center transition",
                dragOver ? "border-brand-red bg-brand-red/5" : "border-surface-ghost",
              )}
            >
              {file ? (
                <div className="text-sm font-medium text-brand-black">
                  📄 {file.name}
                  <button
                    className="ml-2 text-xs text-brand-gray hover:text-brand-red hover:underline"
                    onClick={() => setFile(null)}
                  >
                    change
                  </button>
                </div>
              ) : (
                <>
                  <div className="mb-2 text-sm text-brand-gray">
                    {isTemplate ? (
                      <>
                        Drag a previously <b>Saved Excel</b> template here, or
                      </>
                    ) : (
                      <>
                        Drag a <b>.xlsx</b> / <b>.xlsm</b> workbook here, or
                      </>
                    )}
                  </div>
                  <label className="btn-ghost inline-block cursor-pointer text-sm">
                    Choose file
                    <input
                      type="file"
                      accept=".xlsx,.xlsm"
                      className="hidden"
                      onChange={(e) => pick(e.target.files?.[0])}
                    />
                  </label>
                </>
              )}
            </div>

            {/* A template carries its own utilization; its stored start is only
                overridden when a date is typed here. */}
            <div className="grid grid-cols-2 gap-3">
              <Field
                label={isTemplate ? "Override project start" : "Project start (optional)"}
              >
                <input
                  type="date"
                  className={inputCls}
                  value={projectStart}
                  onChange={(e) => setProjectStart(e.target.value)}
                />
              </Field>
              {!isTemplate && (
                <Field label="Utilization %">
                  <input
                    type="number"
                    className={inputCls}
                    value={util}
                    onChange={(e) => {
                      setUtil(Number(e.target.value) || 100);
                      setUtilTouched(true);
                    }}
                  />
                  {!utilTouched && (
                    <span className="mt-1 block text-[11.5px] text-brand-gray">
                      {inheritedUtil != null
                        ? `Carried over from ${currentLabel} — leave it to keep ${inheritedUtil}%.`
                        : `${currentLabel} set none; the schedule computes at 100%.`}
                    </span>
                  )}
                </Field>
              )}
            </div>

            <label className="flex items-start gap-2 text-[13px] text-brand-gray">
              <input
                type="checkbox"
                className="mt-0.5 accent-brand-red"
                checked={updateIdentity}
                onChange={(e) => setUpdateIdentity(e.target.checked)}
              />
              Also refresh the project name, customer, location, state and size
              from the file
            </label>

            <div className="rounded-lg border border-status-pending-border bg-status-pending-bg px-3 py-2 text-[12.5px] text-status-pending-text">
              ⚠️ Row locks and manual tree edits from {currentLabel} do not carry
              over — the parse builds brand-new rows. Your PDF / export settings
              do carry over.
            </div>
          </div>
        )}

        {err && <div className="text-sm text-brand-red">{err}</div>}
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn-primary"
            disabled={busy || choice === null || (isUpload && !file)}
            onClick={() =>
              void (isUpload
                ? run(
                    () =>
                      onUpload(file!, {
                        // A template carries its own; an untouched workbook
                        // field must go over the wire OMITTED so the server
                        // inherits rather than defaults (see the field's hint).
                        source,
                        project_start: projectStart || undefined,
                        utilization_percent:
                          isTemplate || !utilTouched ? undefined : util,
                        update_identity: updateIdentity,
                      }),
                    "Could not build a version from that file",
                  )
                : run(onDuplicate, "Could not create a version"))
            }
          >
            {busy
              ? isUpload
                ? "Parsing…"
                : "Creating…"
              : isUpload
                ? "Upload + create version"
                : "Create version"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** One of NewVersionDialog's two option cards — selected state mirrors the
 *  PDF-kind chooser's hover treatment so the two modals read the same. */
function VersionChoice({
  selected,
  onSelect,
  title,
  body,
}: {
  selected: boolean;
  onSelect: () => void;
  title: string;
  body: string;
}) {
  return (
    <button
      type="button"
      className={clsx(
        "w-full rounded-lg border p-3 text-left transition",
        selected
          ? "border-brand-red bg-surface-rowhover"
          : "border-surface-border hover:border-brand-red hover:bg-surface-rowhover",
      )}
      onClick={onSelect}
    >
      <div className="font-semibold text-brand-black">{title}</div>
      <div className="mt-0.5 text-[12.5px] text-brand-gray">{body}</div>
    </button>
  );
}

// ---------------- sync dialog ----------------
function SyncDialog({
  proposalId,
  versionId,
  portfolioName,
  itemCount,
  onClose,
  onDone,
  onError,
}: {
  proposalId: number;
  versionId: number | null;
  portfolioName: string;
  itemCount: number;
  onClose: () => void;
  onDone: (r: {
    schedule_id: number;
    schedule_version: string;
    item_count: number;
    deliverable_count: number;
  }) => void;
  onError: (m: string) => void;
}) {
  const [seedDeliverables, setSeedDeliverables] = useState(false);
  const [busy, setBusy] = useState(false);

  async function go() {
    setBusy(true);
    try {
      const r = await syncProposal(proposalId, {
        version_id: versionId ?? undefined,
        seed_deliverables: seedDeliverables,
      });
      onDone(r);
    } catch (e: any) {
      onError(e?.message || "Sync failed");
      setBusy(false);
      onClose();
    }
  }

  return (
    <Modal title="Sync to portfolio schedule" onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-brand-black">
          Projects <b>~{itemCount}</b> schedule item(s) into{" "}
          <b>{portfolioName}</b> and creates a <b>new schedule version</b> there
          (reusing the standard schedule-save pipeline). Your proposal is
          unchanged.
        </p>
        <label className="flex items-start gap-2 text-sm text-brand-black">
          <input
            type="checkbox"
            className="mt-0.5 accent-brand-red"
            checked={seedDeliverables}
            onChange={(e) => setSeedDeliverables(e.target.checked)}
          />
          <span>
            Also create deliverables — adds a Deliverable row for each leaf task
            with a finish date. <span className="text-brand-gray">(off by default)</span>
          </span>
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn-primary" onClick={() => void go()} disabled={busy}>
            {busy ? "Syncing…" : "Sync"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- split deposit dialog ----------------
function SplitDepositDialog({
  flat,
  seedMemory,
  historyLength,
  onApply,
  onResetOriginal,
  onUndo,
  onClose,
}: {
  flat: ProposalItemNode[];
  seedMemory: () => SplitDepositMemory;
  historyLength: number;
  onApply: (
    selected: ProposalItemNode[],
    percents: Record<string, number>,
    mode: "percent_of_each" | "percent_of_deposit",
    targetKind: "deposit" | "due_diligence",
    calcDeposit: number,
    mem: SplitDepositMemory,
  ) => Promise<void>;
  onResetOriginal: (
    selected: ProposalItemNode[],
    mem: SplitDepositMemory,
  ) => Promise<void>;
  onUndo: (mem: SplitDepositMemory) => Promise<void>;
  onClose: () => void;
}) {
  // memory seeded once on open; we mutate a copy via setMem
  const [mem, setMem] = useState<SplitDepositMemory>(() => seedMemory());
  const [phase, setPhase] = useState<0 | 1>(0);

  // eligible nodes: parsed leaf tasks with positive price (id-bearing)
  const eligible = useMemo(
    () =>
      flat.filter(
        (n) => !n.is_milestone && n.enabled && (Number(n.price) || 0) > 0 && n.id != null,
      ),
    [flat],
  );

  // selection set of memKeys
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => {
    if (mem.selected_task_keys.length > 0) {
      return new Set(mem.selected_task_keys);
    }
    return new Set(eligible.map((n) => memKey(n)));
  });

  const selected = useMemo(
    () => eligible.filter((n) => selectedKeys.has(memKey(n))),
    [eligible, selectedKeys],
  );

  const [mode, setMode] = useState<"percent_of_each" | "percent_of_deposit">(
    mem.split_mode,
  );
  const [targetKind, setTargetKind] = useState<"deposit" | "due_diligence">(
    mem.deposit_target,
  );
  const [globalPct, setGlobalPct] = useState<number>(mem.deposit_percentage);
  // per-task percent entry fields (memKey -> value)
  const [percents, setPercents] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);

  const proposalTotal = useMemo(() => proposalTotalOf(flat), [flat]);
  const ddItems = useMemo(() => findDueDiligenceItems(flat), [flat]);
  // Discipline is decided by the DD item's own name (matches findDueDiligenceItems).
  const civilCount = ddItems.filter((n) =>
    (n.name || "").toLowerCase().includes("civil"),
  ).length;
  const electricalCount = ddItems.length - civilCount;

  const selectedTotal = selected.reduce((s, t) => s + (Number(t.price) || 0), 0);

  // target deposit amount (live)
  const calculatedDeposit =
    mode === "percent_of_each"
      ? (selectedTotal * globalPct) / 100
      : (proposalTotal * globalPct) / 100;

  // seed per-task percents whenever selection / mode / pct changes meaningfully
  const recalc = useCallback(() => {
    const seeded = safeSplit(selected, mode, globalPct, calculatedDeposit);
    setPercents(seeded);
  }, [selected, mode, globalPct, calculatedDeposit]);

  // on entering phase 1 (or mode/selection change), seed the % fields
  useEffect(() => {
    if (phase === 1) recalc();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, mode, selectedKeys, selected.length]);

  const toggleSel = (k: string) =>
    setSelectedKeys((s) => {
      const next = new Set(s);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const ddDisabled = ddItems.length === 0;
  const ddLabel =
    ddItems.length === 0
      ? "Due Diligence (none found)"
      : civilCount === 1 && electricalCount === 0
        ? "Due Diligence (Civil only)"
        : electricalCount === 1 && civilCount === 0
          ? "Due Diligence (Electrical only)"
          : "Due Diligence";

  // Effective per-task percentages. In percent_of_each mode every selected
  // task mirrors the live global %; in percent_of_deposit it's the edited map.
  const effectivePercents = useMemo(() => {
    if (mode === "percent_of_each") {
      const out: Record<string, number> = {};
      for (const t of selected) out[memKey(t)] = globalPct;
      return out;
    }
    return percents;
  }, [mode, selected, globalPct, percents]);

  // total of the per-task % fields (percent_of_deposit summary)
  const pctTotal = selected.reduce(
    (s, t) => s + (effectivePercents[memKey(t)] || 0),
    0,
  );
  const totalOk = Math.abs(pctTotal - 100) < 0.01;

  // count of tasks that would go negative
  const atRisk = selected.filter((t) => {
    const p = effectivePercents[memKey(t)] || 0;
    const sub = round_half_to_int(
      (mode === "percent_of_each" ? Number(t.price) || 0 : calculatedDeposit) * p / 100,
    );
    return (Number(t.price) || 0) - sub < 0;
  }).length;

  const overWarning = calculatedDeposit > selectedTotal;

  const buildMem = (): SplitDepositMemory => ({
    ...mem,
    deposit_percentage: globalPct,
    split_mode: mode,
    deposit_target: targetKind,
  });

  const doApply = async () => {
    setBusy(true);
    const m = buildMem();
    await onApply(selected, effectivePercents, mode, targetKind, calculatedDeposit, m);
    setMem(m); // keep mutated originals/has_been_applied
    setBusy(false);
  };
  const doResetOriginal = async () => {
    setBusy(true);
    const m = buildMem();
    await onResetOriginal(selected, m);
    setMem(m);
    setBusy(false);
  };
  const doResetEqual = () => {
    // only rewrites the % entry fields — no price mutation, no save
    if (mode === "percent_of_each") {
      const out: Record<string, number> = {};
      for (const t of selected) out[memKey(t)] = globalPct;
      setPercents(out);
    } else {
      setPercents(safeSplit(selected, mode, globalPct, calculatedDeposit));
    }
  };
  const doUndo = async () => {
    setBusy(true);
    await onUndo(buildMem());
    setBusy(false);
  };

  const pctHeader = mode === "percent_of_each" ? "% of Task" : "% of Deposit";

  return (
    <Modal
      title={
        phase === 0
          ? "Select Tasks to Split Deposit Across"
          : "Split Deposit from Tasks"
      }
      onClose={onClose}
      wide
    >
      {phase === 0 ? (
        <div className="space-y-3">
          {eligible.length === 0 && (
            <div className="text-sm text-brand-gray">
              No eligible tasks. Only saved, enabled, non-milestone tasks with a
              price &gt; 0 can be split. New unsaved rows aren&apos;t eligible —
              save the schedule first.
            </div>
          )}
          <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-surface-border">
            {eligible.map((n) => (
              <label
                key={memKey(n)}
                className="flex items-center gap-2 border-b border-surface-hairline px-3 py-1.5 text-sm last:border-0 hover:bg-surface-rowhover"
                style={{ paddingLeft: 12 + n.indent_level * 16 }}
              >
                <input
                  type="checkbox"
                  className="accent-brand-red"
                  checked={selectedKeys.has(memKey(n))}
                  onChange={() => toggleSel(memKey(n))}
                />
                <span className="text-brand-black">
                  [{n.id}] {n.name}
                </span>
                <span className="ml-auto tabular-nums text-brand-gray">
                  {fmtMoney(Number(n.price) || 0)}
                </span>
              </label>
            ))}
          </div>
          <div className="flex justify-between gap-2 pt-1">
            <button className="btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button
              className="btn-primary"
              disabled={eligible.length === 0}
              onClick={() => {
                if (selected.length === 0) {
                  // warn but allow phase change is blocked
                  return;
                }
                setPhase(1);
              }}
              title={selected.length === 0 ? "Select at least one task" : undefined}
            >
              Next →
            </button>
          </div>
          {selected.length === 0 && eligible.length > 0 && (
            <div className="text-xs text-brand-red text-right">
              Select at least one task to continue.
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {/* split mode */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <div className="text-[11px] uppercase tracking-wider text-brand-gray mb-1">
                Split Mode
              </div>
              <label className="flex items-center gap-2 text-sm text-brand-black">
                <input
                  type="radio"
                  className="accent-brand-red"
                  name="split-mode"
                  checked={mode === "percent_of_each"}
                  onChange={() => setMode("percent_of_each")}
                />
                Percent of each task (default)
              </label>
              <label className="flex items-center gap-2 text-sm text-brand-black">
                <input
                  type="radio"
                  className="accent-brand-red"
                  name="split-mode"
                  checked={mode === "percent_of_deposit"}
                  onChange={() => setMode("percent_of_deposit")}
                />
                Percent of deposit (split across tasks)
              </label>
            </div>
            <div>
              <div className="text-[11px] uppercase tracking-wider text-brand-gray mb-1">
                Allocate To
              </div>
              <label className="flex items-center gap-2 text-sm text-brand-black">
                <input
                  type="radio"
                  className="accent-brand-red"
                  name="split-target"
                  checked={targetKind === "deposit"}
                  onChange={() => setTargetKind("deposit")}
                />
                Deposit
              </label>
              <label
                className={clsx(
                  "flex items-center gap-2 text-sm",
                  ddDisabled ? "text-brand-gray" : "text-brand-black",
                )}
              >
                <input
                  type="radio"
                  className="accent-brand-red"
                  name="split-target"
                  disabled={ddDisabled}
                  checked={targetKind === "due_diligence"}
                  onChange={() => setTargetKind("due_diligence")}
                />
                {ddLabel}
              </label>
            </div>
          </div>

          {/* deposit pct + recalc */}
          <div className="flex items-end gap-2">
            <Field label="Deposit Percentage">
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  className={clsx(inputCls, "w-28")}
                  value={globalPct}
                  onChange={(e) => setGlobalPct(Number(e.target.value) || 0)}
                />
                <span className="text-sm text-brand-gray">%</span>
              </div>
            </Field>
            <button className="btn-ghost text-sm" onClick={recalc}>
              Recalculate
            </button>
          </div>

          {/* live preview */}
          <div className="space-y-1 rounded-lg border border-surface-border bg-surface-rowhover px-3 py-2 text-sm">
            <div>
              Target Deposit Amount{" "}
              <b className="text-brand-darkred tabular-nums">{fmtMoney(calculatedDeposit)}</b>
            </div>
            <div>
              Total Proposal{" "}
              <b className="text-brand-black tabular-nums">{fmtMoney(proposalTotal)}</b>
            </div>
            <div className="text-brand-gray">
              Tasks to subtract from: {selected.length}
            </div>
            <div className="text-brand-gray text-xs">
              {mode === "percent_of_each"
                ? "Each task contributes the deposit % of its own price."
                : "The deposit is split across tasks by the per-task % (must total 100%)."}
            </div>
            {overWarning && (
              <div className="text-brand-red text-xs">
                ⚠️ Target deposit ({fmtMoney(calculatedDeposit)}) exceeds the total of
                selected tasks ({fmtMoney(selectedTotal)}).
              </div>
            )}
          </div>

          {/* per-task table */}
          <div className="max-h-[36vh] overflow-y-auto rounded-lg border border-surface-border">
            <table className="min-w-full text-xs">
              <thead className="sticky top-0 bg-surface-rowhover text-[10.5px] uppercase tracking-[0.08em] text-brand-gray [&_th]:bg-surface-rowhover [&_th]:font-semibold">
                <tr>
                  <th className="text-left px-2 py-2">Task</th>
                  <th className="px-2 py-2">Current $</th>
                  <th className="px-2 py-2">{pctHeader}</th>
                  <th className="px-2 py-2">Subtract $</th>
                  <th className="px-2 py-2">Result $</th>
                  <th className="px-2 py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {selected.map((t) => {
                  const k = memKey(t);
                  const price = Number(t.price) || 0;
                  const p = effectivePercents[k] ?? 0;
                  const sub = round_half_to_int(
                    (mode === "percent_of_each" ? price : calculatedDeposit) * p / 100,
                  );
                  const result = price - sub;
                  return (
                    <tr key={k} className="border-t border-surface-hairline">
                      <td className="px-2 py-1 text-brand-black">
                        [{t.id}] {t.name}
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums">
                        {fmtMoney(price)}
                      </td>
                      <td className="px-2 py-1 text-center">
                        <input
                          type="number"
                          className="w-16 rounded-[5px] border border-surface-border px-1 py-0.5 text-xs text-right tabular-nums focus:border-brand-red focus:outline-none disabled:bg-surface-mute disabled:text-brand-gray"
                          disabled={mode === "percent_of_each"}
                          value={
                            mode === "percent_of_each" ? globalPct : (percents[k] ?? 0)
                          }
                          onChange={(e) =>
                            setPercents((prev) => ({
                              ...prev,
                              [k]: Number(e.target.value) || 0,
                            }))
                          }
                        />
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums text-brand-darkred">
                        {fmtMoney(sub)}
                      </td>
                      <td
                        className={clsx(
                          "px-2 py-1 text-right tabular-nums",
                          result >= 0 ? "text-brand-green" : "text-brand-red",
                        )}
                      >
                        {fmtMoney(result)}
                      </td>
                      <td className="px-2 py-1 text-center">
                        {result >= 0 ? "✓" : "⚠️"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* summary */}
          <div className="rounded-lg border border-surface-border px-3 py-2 text-sm">
            {mode === "percent_of_each" ? (
              <div className="flex flex-wrap gap-x-6">
                <span>
                  Deposit %:{" "}
                  <b className="tabular-nums">{globalPct.toFixed(2)}%</b>
                </span>
                <span>
                  Total Deposit:{" "}
                  <b className="tabular-nums">{fmtMoney(calculatedDeposit)}</b>
                </span>
              </div>
            ) : (
              <div className="flex flex-wrap gap-x-6">
                <span>
                  Total:{" "}
                  <b
                    className={clsx(
                      "tabular-nums",
                      totalOk ? "text-brand-green" : "text-brand-red",
                    )}
                  >
                    {pctTotal.toFixed(2)}%
                  </b>
                </span>
                <span>
                  Total:{" "}
                  <b className="tabular-nums">{fmtMoney(calculatedDeposit)}</b>
                </span>
              </div>
            )}
            <div className="mt-1 text-xs">
              {mode === "percent_of_deposit" && !totalOk ? (
                <span className="text-brand-red">⚠️ Total ≠ 100%</span>
              ) : atRisk > 0 ? (
                <span className="text-brand-red">⚠️ {atRisk} at risk</span>
              ) : (
                <span className="text-brand-green">✓ All tasks safe</span>
              )}
            </div>
          </div>

          {/* buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex gap-2">
              <button className="btn-ghost" onClick={() => setPhase(0)} disabled={busy}>
                ← Back
              </button>
              <button className="btn-ghost" onClick={onClose} disabled={busy}>
                Cancel
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                className="btn-primary text-sm"
                onClick={() => void doApply()}
                disabled={busy || selected.length === 0}
              >
                Apply Split
              </button>
              <button
                className="btn-ghost text-sm"
                onClick={doResetEqual}
                disabled={busy}
              >
                Reset to Equal
              </button>
              <button
                className="btn-ghost text-sm"
                onClick={() => void doResetOriginal()}
                disabled={busy || selected.length === 0}
              >
                Reset to Original
              </button>
              <button
                className="btn-ghost text-sm"
                onClick={() => void doUndo()}
                disabled={busy || historyLength === 0}
              >
                ↶ Undo Last Split ({historyLength})
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
