"""Castillo table pages: restyle the front tables of a proposal PDF to match its P6-style Gantt pages.

Standalone helper (no dependency on any other Castillo package).

Three table types are supported and detected automatically from the table's column headings:
    schedule  - Activity Name | Original Duration | Start | Finish
    sov       - Deliverable | Price                              (Schedule of Values)
    prices    - Activity Name | Original Duration | Start | Finish | Price

Command line
    python castillo_table_pages.py rebuild IN.pdf -o OUT.pdf      # restyle an existing PDF
    python castillo_table_pages.py extract IN.pdf -o rows.json    # dump the table data to JSON
    python castillo_table_pages.py render rows.json -o OUT.pdf    # draw table pages from JSON
          [--append GANTT.pdf]                                    #   and put Gantt pages after them

Python
    from castillo_table_pages import TablePage, render_table_pages
    render_table_pages(page: TablePage, "tables.pdf")

All colors, fonts and sizes are in THEME below; they were measured from the Gantt pages so both
halves of the PDF match. Change them there only.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import textwrap
from dataclasses import asdict, dataclass, field
from datetime import date, datetime
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
matplotlib.rcParams["pdf.fonttype"] = 42  # embed TrueType: sharp, searchable text
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib import font_manager  # noqa: E402
from matplotlib.backends.backend_pdf import PdfPages  # noqa: E402
from matplotlib.patches import Rectangle  # noqa: E402

HERE = Path(__file__).resolve().parent

# ---------------------------------------------------------------------------
# THEME - measured from the Gantt pages (Jackrabbit V1, 04-Dec-26)
# ---------------------------------------------------------------------------
THEME = {
    "page": (17.0, 11.0),            # inches, 11x17 landscape (same as Gantt)
    "margin": 0.40,
    "header_h": 1.15,
    "footer_h": 1.15,
    "row_h": 13.7 / 72,              # same row height as the Gantt
    "colhead_h": 0.45,
    "gutter": 0.30,                  # space between the two table panels
    "colors": {
        "title": "#ad1f2b",          # title, header labels, header rule
        "text": "#333132",
        "muted": "#4d4d4f",
        "colhead": "#4d4d4f",        # column header fill
        "border": "#333132",
        "sight": "#e6e7e8",          # row sight lines / column dividers
        "rev_line": "#bcbec0",
        "white": "#ffffff",
        "black": "#000000",
    },
    # level -> (fill, text color, name weight, name size, value weight, value size, indent in)
    "levels": {
        1: ("#333132", "#ffffff", "bold", 11, "bold", 8.5, 0.06),   # project / TOTAL
        2: ("#991f2b", "#ffffff", "bold", 10, "bold", 8.5, 0.20),   # discipline
        3: ("#d3d3d3", "#000000", "bold", 9, "bold", 8.5, 0.34),    # phase
        4: ("#ffffff", "#000000", "regular", 8, "regular", 8, 0.52),  # item
    },
    "date_format": "%d-%b-%y",       # 02-Nov-26, as on the Gantt
}

NOTES = {
    "schedule": ["PRELIMINARY - FOR DISCUSSION PURPOSES ONLY",
                 "Dates are planned and subject to change based on Notice to Proceed, client review durations "
                 "and receipt of required information.",
                 "Durations are in working days (5-day work week, holidays excluded)."],
    "prices": ["PRELIMINARY - FOR DISCUSSION PURPOSES ONLY",
               "Dates are planned and subject to change based on Notice to Proceed, client review durations "
               "and receipt of required information.",
               "Durations are in working days (5-day work week, holidays excluded).",
               "Prices are in U.S. dollars. Shaded rows show the total of the items below them."],
    "sov": ["SCHEDULE OF VALUES",
            "Prices are in U.S. dollars. TOTAL is the sum of the deliverables listed."],
}
TITLES = {"schedule": "Project Schedule", "sov": "Schedule of Values",
          "prices": "Project Schedule & Schedule of Values"}

# column key -> (heading, panel-width share, alignment)
COLUMNS = {
    "schedule": [("name", "Activity Name", None, "left"), ("days", "Original\nDuration", 0.80, "center"),
                 ("start", "Start", 0.95, "center"), ("finish", "Finish", 0.95, "center")],
    "prices": [("name", "Activity Name", None, "left"), ("days", "Original\nDuration", 0.80, "center"),
               ("start", "Start", 0.95, "center"), ("finish", "Finish", 0.95, "center"),
               ("price", "Price", 1.10, "right")],
    "sov": [("name", "Deliverable", None, "left"), ("price", "Price", 1.35, "right")],
}
PANEL_WIDTH = {"sov": 6.0}   # inches; tables not listed use half the page width


# ---------------------------------------------------------------------------
# Data
# ---------------------------------------------------------------------------
@dataclass
class Row:
    level: int                 # 1 project/TOTAL, 2 discipline, 3 phase, 4 item
    name: str
    days: str = ""
    start: str = ""            # ISO yyyy-mm-dd or ""
    finish: str = ""
    price: str = ""            # "$1,234" or ""


@dataclass
class Revision:
    rev: str
    date: str
    description: str
    by: str = ""
    checked: str = ""


@dataclass
class TablePage:
    kind: str                                  # schedule | sov | prices
    customer: str = ""
    project: str = ""
    location: str = ""
    size: str = ""
    schedule_date: str = ""                    # ISO
    revision: str = ""
    revisions: list = field(default_factory=list)
    rows: list = field(default_factory=list)
    title: str = ""
    notes: list = field(default_factory=list)

    @staticmethod
    def from_dict(d: dict) -> "TablePage":
        d = dict(d)
        d["rows"] = [Row(**r) for r in d.get("rows", [])]
        d["revisions"] = [Revision(**r) for r in d.get("revisions", [])]
        return TablePage(**d)


def _iso(s: str) -> str:
    s = (s or "").strip()
    for fmt in ("%m/%d/%y", "%m/%d/%Y", "%d-%b-%y", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return ""


def _fmt(iso: str) -> str:
    return datetime.fromisoformat(iso).strftime(THEME["date_format"]) if iso else ""


def _money(s: str) -> int | None:
    s = (s or "").replace("$", "").replace(",", "").strip()
    return int(float(s)) if s else None


# ---------------------------------------------------------------------------
# Extraction from an existing PDF (Letter-size table pages + 11x17 Gantt pages)
# ---------------------------------------------------------------------------
_FILL_LEVEL = {(0, 0, 0): 1, (153, 31, 43): 2, (211, 211, 211): 3}


def _rgb(c):
    if c is None:
        return None
    if isinstance(c, (int, float)):
        c = (c,)
    if len(c) == 1:
        c = (c[0],) * 3
    return tuple(round(v * 255) for v in c[:3])


def extract(pdf_path) -> tuple[TablePage, list[int]]:
    """Read the front table pages and the Gantt header. Returns (TablePage, indexes of Gantt pages)."""
    import pdfplumber

    rows: list[Row] = []
    kind = None
    gantt_pages: list[int] = []
    header_text = ""
    with pdfplumber.open(str(pdf_path)) as pdf:
        for pi, page in enumerate(pdf.pages):
            if page.width > page.height:           # landscape = Gantt page, keep as-is
                gantt_pages.append(pi)
                if not header_text:
                    left = page.crop((0, 0, page.width * 0.25, 110)).extract_text() or ""
                    mid = page.crop((page.width * 0.3, 0, page.width * 0.7, 110)).extract_text() or ""
                    rev = page.crop((page.width - 375, page.height - 95, page.width, page.height)).extract_text() or ""
                    header_text = left + "\n" + mid + "\nRev Date\n" + rev
                continue
            words = page.extract_words()
            # The heading row is the line holding the most column headings (avoids "Civil Start - ...").
            cand = [w for w in words if w["text"] in ("Days", "Start", "Finish", "Price")]
            by_top: dict[int, list] = {}
            for w in cand:
                by_top.setdefault(round(w["top"]), []).append(w)
            best = max(by_top.values(), key=len) if by_top else []
            heads = {w["text"]: w for w in best} if len(best) >= 1 else {}
            if "Price" in heads and "Start" in heads:
                kind = kind or "prices"
            elif "Start" in heads:
                kind = kind or "schedule"
            elif "Price" in heads:
                kind = kind or "sov"
            else:
                continue
            head_top = min(w["top"] for w in heads.values())
            x_days = heads["Days"]["x0"] - 8 if "Days" in heads else None
            x_start = heads["Start"]["x0"] - 8 if "Start" in heads else None
            x_finish = heads["Finish"]["x0"] - 8 if "Finish" in heads else None
            x_price = heads["Price"]["x1"] - 60 if "Price" in heads else None
            bounds = [(k, x) for k, x in (("days", x_days), ("start", x_start), ("finish", x_finish),
                                          ("price", x_price)) if x is not None]

            def col_of(x):
                col = "name"
                for k, bx in bounds:
                    if x >= bx:
                        col = k
                return col

            bands = [(r["top"], r["bottom"], _rgb(r.get("non_stroking_color"))) for r in page.rects
                     if r["width"] > page.width * 0.5]
            lines: dict[int, list] = {}
            for ch in page.chars:
                if ch["top"] <= head_top + 4:
                    continue
                lines.setdefault(round(ch["top"]), []).append(ch)
            for top in sorted(lines):
                chars = sorted(lines[top], key=lambda c: c["x0"])
                cells: dict[str, str] = {}
                prev = None
                for c in chars:
                    k = col_of(c["x0"])
                    gap = prev is not None and prev[0] == k and c["x0"] - prev[1] > c["size"] * 0.22
                    cells[k] = cells.get(k, "") + (" " if gap else "") + c["text"]
                    prev = (k, c["x1"])
                cells = {k: v.strip() for k, v in cells.items()}
                name = cells.get("name", "")
                if not name or name in ("Project Schedule", "Deliverables"):
                    continue
                mid = top + 4
                fill = next((f for t0, t1, f in bands if t0 - 1 <= mid <= t1 + 1), None)
                level = _FILL_LEVEL.get(fill, 4)
                if name.upper() == "TOTAL":
                    level = 1
                rows.append(Row(level, name, cells.get("days", ""), _iso(cells.get("start", "")),
                                _iso(cells.get("finish", "")), cells.get("price", "")))

    tp = TablePage(kind=kind or "schedule", rows=rows)
    m = lambda pat: (re.search(pat, header_text, re.M) or [None, ""])[1].strip()  # noqa: E731
    tp.customer = m(r"^Customer\s*:\s*(.+)$")
    tp.project = m(r"^Project\s*:\s*(.+)$")
    tp.location = m(r"^Location\s*:\s*(.+)$")
    tp.size = m(r"^Size\s*:\s*(.+)$")
    tp.schedule_date = _iso(m(r"Schedule Date:\s*([0-9]{2}-[A-Za-z]{3}-[0-9]{2})"))
    tp.revision = m(r"Revision:\s*(\S+)")
    for rm in re.finditer(r"^(\S+)\s+(\d{2}-[A-Za-z]{3}-\d{2})\s+(.+)$", header_text.split("Rev Date")[-1], re.M):
        tp.revisions.append(Revision(rm[1], _iso(rm[2]), rm[3].strip()))
    return tp, gantt_pages


def check(tp: TablePage) -> list[str]:
    """Checks the data and returns findings (subtotals, duplicate names in a phase)."""
    out = []
    if any(r.price for r in tp.rows) and tp.kind == "prices":
        for i, r in enumerate(tp.rows):
            if r.level >= 4 or _money(r.price) is None:
                continue
            j = i + 1          # a band's price = the sum of the item prices beneath it
            while j < len(tp.rows) and (tp.rows[j].level > r.level or r.level == 1):
                j += 1
            total = sum(_money(x.price) or 0 for x in tp.rows[i + 1:j] if x.level == 4)
            if total != _money(r.price):
                out.append(f"Subtotal mismatch: {r.name} shows {r.price}, items add up to ${total:,}")
    if tp.kind == "sov":
        tot = next((r for r in tp.rows if r.level == 1), None)
        s = sum(_money(r.price) or 0 for r in tp.rows if r.level == 4)
        if tot and _money(tot.price) != s:
            out.append(f"TOTAL shows {tot.price}, deliverables add up to ${s:,}")
    phase, seen = None, set()
    for r in (tp.rows if tp.kind != "sov" else []):   # SOV is a flat list; repeats are normal there
        if r.level < 4:
            phase, seen = r.name, set()
        elif r.name in seen:
            out.append(f"Duplicate item in '{phase}': {r.name}")
        else:
            seen.add(r.name)
    return out


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------
class _Fonts:
    def __init__(self):
        self.fp = {}
        for w, f in (("regular", "Jost-Regular.ttf"), ("semibold", "Jost-SemiBold.ttf"), ("bold", "Jost-Bold.ttf")):
            p = HERE / "fonts" / f
            if p.exists():
                font_manager.fontManager.addfont(str(p))
                self.fp[w] = font_manager.FontProperties(fname=str(p))
            else:
                self.fp[w] = font_manager.FontProperties(family="DejaVu Sans",
                                                         weight="normal" if w == "regular" else "bold")

    def __call__(self, weight, size):
        f = self.fp[weight].copy()
        f.set_size(size)
        return f


def _context(rows, i):
    """Parent bands of rows[i] (excluding the project/TOTAL row), repeated as '(cont.)' rows."""
    chain, lvl = [], rows[i].level
    for j in range(i - 1, -1, -1):
        if rows[j].level < lvl:
            lvl = rows[j].level
            if lvl == 1:
                break
            chain.append(Row(rows[j].level, rows[j].name + " (cont.)"))
    return list(reversed(chain))


def _split_panels(rows, per_panel):
    """Split rows into panels. A continued panel starts with its parent bands marked '(cont.)',
    and a band row is never left as the last row of a panel."""
    panels, i = [], 0
    while i < len(rows):
        ctx = _context(rows, i) if i else []
        end = min(i + per_panel - len(ctx), len(rows))
        while end < len(rows) and end - i > 1 and rows[end - 1].level < 4:
            end -= 1
        panels.append(ctx + rows[i:end])
        i = end
    return panels


def render_table_pages(tp: TablePage, out_path) -> Path:
    T, C = THEME, THEME["colors"]
    W, H = T["page"]
    m = T["margin"]
    F = _Fonts()
    kind = tp.kind
    cols = COLUMNS[kind]
    title = tp.title or TITLES[kind]
    notes = tp.notes or NOTES[kind]

    grid_top = m + T["header_h"]
    footer_top = H - m - T["footer_h"]
    body_top = grid_top + T["colhead_h"]
    body_bottom = footer_top - 0.12
    per_panel = int((body_bottom - body_top) / T["row_h"])
    panel_w = (W - 2 * m - T["gutter"]) / 2
    fixed = sum(c[2] for c in cols if c[2])
    widths = [c[2] if c[2] else PANEL_WIDTH.get(kind, panel_w) - fixed for c in cols]

    panels = _split_panels(tp.rows, per_panel)
    pages = [panels[i:i + 2] for i in range(0, len(panels), 2)]

    def text(ax, x, y, s, weight="regular", size=8, color=None, ha="left", va="center", **kw):
        ax.text(x, y, s, fontproperties=F(weight, size), color=color or C["text"], ha=ha, va=va, zorder=5, **kw)

    def rect(ax, x, y, w, h, fc, ec="none", lw=0.0, z=1):
        ax.add_patch(Rectangle((x, y), w, h, facecolor=fc, edgecolor=ec, linewidth=lw, zorder=z))

    def line(ax, xs, ys, color, lw, z=2):
        ax.plot(xs, ys, color=color, linewidth=lw, zorder=z, solid_capstyle="butt")

    def header(ax):
        fields = [(k, v) for k, v in (("Customer", tp.customer), ("Project", tp.project),
                                      ("Location", tp.location), ("Size", tp.size)) if v]
        if fields:
            from matplotlib.textpath import TextPath
            lab_w = max(TextPath((0, 0), k, prop=F("bold", 11)).get_extents().width for k, _ in fields) / 72
            for i, (k, v) in enumerate(fields):
                y = m + 0.12 + i * 0.21
                text(ax, m, y, k, "bold", 11, C["title"])
                text(ax, m + lab_w + 0.08, y, ":", "bold", 11, C["title"])
                text(ax, m + lab_w + 0.22, y, v, "semibold", 11)
        cx = W / 2
        text(ax, cx, m + 0.22, title, "bold", 18, C["title"], ha="center")
        text(ax, cx, m + 0.50, tp.project, "semibold", 10.5, ha="center")
        sub = " | ".join(s for s in (f"Schedule Date: {_fmt(tp.schedule_date)}" if tp.schedule_date else "",
                                     f"Revision: {tp.revision}" if tp.revision else "") if s)
        text(ax, cx, m + 0.72, sub.replace(" | ", "   |   "), "regular", 9, C["muted"], ha="center")
        logo = HERE / "castillo_logo.png"
        if logo.exists():
            img = plt.imread(str(logo))
            lh = 0.78
            lw = lh * img.shape[1] / img.shape[0]
            ax.imshow(img, extent=(W - m - lw, W - m, m + lh, m), zorder=5, interpolation="antialiased")
        line(ax, [m, W - m], [grid_top - 0.10] * 2, C["title"], 1.6)

    def panel(ax, x0, rows):
        pw = sum(widths)
        rh = T["row_h"]
        # column header
        rect(ax, x0, grid_top, pw, T["colhead_h"], C["colhead"])
        x = x0
        for i, ((key, head, _, _), w) in enumerate(zip(cols, widths)):
            text(ax, x + w / 2, grid_top + T["colhead_h"] / 2, head, "bold", 8.5, C["white"], ha="center",
                 linespacing=1.05)
            if i:
                line(ax, [x, x], [grid_top, grid_top + T["colhead_h"]], C["white"], 0.6, z=3)
            x += w
        # rows
        for i, r in enumerate(rows):
            y = body_top + i * rh
            yc = y + rh / 2
            fill, fc, nw, ns, vw, vs, indent = T["levels"].get(r.level, T["levels"][4])
            rect(ax, x0, y, pw, rh, fill)
            x = x0
            vals = {"name": r.name, "days": r.days, "start": _fmt(r.start), "finish": _fmt(r.finish),
                    "price": r.price}
            for (key, _, _, align), w in zip(cols, widths):
                v = vals.get(key, "")
                if key == "name":
                    text(ax, x + indent, yc, v, nw, ns, fc)
                elif v:
                    hx = {"center": x + w / 2, "right": x + w - 0.08, "left": x + 0.06}[align]
                    text(ax, hx, yc, v, vw, vs, fc, ha=align)
                x += w
            if r.level == 4:
                x = x0
                for w in widths[:-1]:
                    x += w
                    line(ax, [x, x], [y, y + rh], C["sight"], 0.6, z=2.4)
            line(ax, [x0, x0 + pw], [y + rh] * 2, C["sight"] if r.level == 4 else C["white"], 0.5, z=2.5)
        y1 = body_top + len(rows) * rh
        ax.add_patch(Rectangle((x0, grid_top), pw, y1 - grid_top, fill=False, edgecolor=C["border"],
                               linewidth=0.9, zorder=7))

    def footer(ax, page_no, n_pages):
        fh = T["footer_h"]
        y0 = footer_top
        rev_w = 4.6
        nx0, nx1 = m, W - m - rev_w - 0.12
        rect(ax, nx0, y0, nx1 - nx0, fh, "none", C["border"], 0.8, z=3)
        rect(ax, nx0, y0, nx1 - nx0, 0.22, C["colhead"], z=2)
        text(ax, nx0 + 0.08, y0 + 0.11, "Notes", "bold", 8.5, C["white"])
        text(ax, nx0 + 0.08, y0 + 0.38, notes[0], "bold", 8.5, C["title"])
        max_chars = int((nx1 - nx0 - 0.2) / (8 / 72 * 0.48))
        lines = [ln for n in notes[1:] for ln in textwrap.wrap(n, max_chars)]
        for i, ln in enumerate(lines[:4]):
            text(ax, nx0 + 0.08, y0 + 0.54 + i * 0.13, ln, "regular", 7.5)
        printed = _fmt(tp.schedule_date) if tp.schedule_date else date.today().strftime(THEME["date_format"])
        text(ax, nx0 + 0.08, y0 + fh - 0.12, f"Table: {title}   |   Printed: {printed}", "regular", 7, C["muted"])
        text(ax, nx1 - 0.08, y0 + fh - 0.12, f"Page {page_no} of {n_pages}", "semibold", 8, ha="right")

        rx0 = W - m - rev_w
        rcols = [("Rev", 0.45), ("Date", 0.85), ("Description", 2.1), ("By", 0.6), ("Chk", 0.6)]
        rect(ax, rx0, y0, rev_w, fh, "none", C["border"], 0.8, z=3)
        rect(ax, rx0, y0, rev_w, 0.22, C["colhead"], z=2)
        x = rx0
        for name, w in rcols:
            text(ax, x + w / 2, y0 + 0.11, name, "bold", 8, C["white"], ha="center")
            x += w
        rh = (fh - 0.22) / 4
        revs = list(tp.revisions)[-4:]
        for i in range(4):
            ry = y0 + 0.22 + i * rh
            line(ax, [rx0, rx0 + rev_w], [ry + rh] * 2, C["rev_line"], 0.4, z=3)
            if i < len(revs):
                rv = revs[i]
                x = rx0
                for (name, w), v in zip(rcols, [rv.rev, _fmt(rv.date), rv.description, rv.by, rv.checked]):
                    left = name == "Description"
                    text(ax, x + (0.06 if left else w / 2), ry + rh / 2, v, "regular", 7.5,
                         ha="left" if left else "center")
                    x += w
        x = rx0
        for _, w in rcols[:-1]:
            x += w
            line(ax, [x, x], [y0 + 0.22, y0 + fh], C["rev_line"], 0.4, z=3)

    out = Path(out_path)
    with PdfPages(out, metadata={"Title": f"{title} - {tp.project}", "Author": "Castillo Engineering"}) as pdf:
        for pno, page_panels in enumerate(pages, 1):
            fig = plt.figure(figsize=(W, H))
            ax = fig.add_axes([0, 0, 1, 1])
            ax.set_xlim(0, W)
            ax.set_ylim(H, 0)
            ax.axis("off")
            header(ax)
            if len(page_panels) == 1:            # single panel: center it
                panel(ax, (W - sum(widths)) / 2, page_panels[0])
            else:
                panel(ax, m, page_panels[0])
                panel(ax, m + panel_w + T["gutter"], page_panels[1])
            footer(ax, pno, len(pages))
            pdf.savefig(fig)
            plt.close(fig)
    return out


# ---------------------------------------------------------------------------
# Assembly
# ---------------------------------------------------------------------------
def assemble(table_pdf, gantt_source_pdf, gantt_pages, out_pdf) -> Path:
    from pypdf import PdfReader, PdfWriter
    w = PdfWriter()
    for p in PdfReader(str(table_pdf)).pages:
        w.add_page(p)
    src = PdfReader(str(gantt_source_pdf))
    for i in gantt_pages:
        w.add_page(src.pages[i])
    with open(out_pdf, "wb") as f:
        w.write(f)
    return Path(out_pdf)


def rebuild(in_pdf, out_pdf) -> tuple[TablePage, list[str]]:
    tp, gantt = extract(in_pdf)
    findings = check(tp)
    tmp = Path(out_pdf).with_suffix(".tables.tmp.pdf")
    render_table_pages(tp, tmp)
    if gantt:
        assemble(tmp, in_pdf, gantt, out_pdf)
        tmp.unlink()
    else:
        tmp.replace(out_pdf)
    return tp, findings


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("rebuild", help="restyle the table pages of an existing PDF")
    a.add_argument("input")
    a.add_argument("-o", "--output", required=True)
    b = sub.add_parser("extract", help="write the table data of a PDF to JSON")
    b.add_argument("input")
    b.add_argument("-o", "--output", required=True)
    c = sub.add_parser("render", help="draw table pages from JSON")
    c.add_argument("input")
    c.add_argument("-o", "--output", required=True)
    c.add_argument("--append", help="PDF whose landscape (Gantt) pages are added after the tables")
    args = ap.parse_args(argv)

    if args.cmd == "rebuild":
        tp, findings = rebuild(args.input, args.output)
        print(f"{tp.kind}: {len(tp.rows)} rows -> {args.output}")
    elif args.cmd == "extract":
        tp, _ = extract(args.input)
        findings = check(tp)
        Path(args.output).write_text(json.dumps(asdict(tp), indent=2))
        print(f"{tp.kind}: {len(tp.rows)} rows -> {args.output}")
    else:
        tp = TablePage.from_dict(json.loads(Path(args.input).read_text()))
        findings = check(tp)
        if args.append:
            from pypdf import PdfReader
            gantt = [i for i, p in enumerate(PdfReader(args.append).pages)
                     if float(p.mediabox.width) > float(p.mediabox.height)]
            tmp = Path(args.output).with_suffix(".tables.tmp.pdf")
            render_table_pages(tp, tmp)
            assemble(tmp, args.append, gantt, args.output)
            tmp.unlink()
        else:
            render_table_pages(tp, args.output)
        print(f"{tp.kind}: {len(tp.rows)} rows -> {args.output}")
    for f in findings:
        print("CHECK:", f, file=sys.stderr)


if __name__ == "__main__":
    main()
