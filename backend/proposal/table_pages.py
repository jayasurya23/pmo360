"""The proposal's schedule tables in the Castillo P6 look (castillo_table_pages).

LOOK ONLY, like proposal/p6_gantt.py. The rows are read from PMO 360's own
table builder, ``pdf._create_table_data`` — the function that already decides
which rows appear in each mode, their durations, dates, prices, the TOTAL row
and the milestones-only filter — so every value is exactly what the standard
table prints. This module only redraws them as the 11x17 table pages that match
the P6 Gantt: same header, bands, Jost fonts, dd-Mmm-yy dates, two panels per
page and the Notes / Revision footer.

Row levels come from the same place the standard table takes its colours (the
row's style in ``_create_table_data``): the TOTAL row is level 1 (charcoal), a
top-level section — a discipline, or Project Initiation / Closeout — is level 2
(red), a phase under it is level 3 (grey), everything else an item.

``castillo_table_pages`` is vendored unchanged (backend/castillo_table_pages.py,
from the Castillo table-pages reference, Jackrabbit V1, 04-Dec-26). It finds its
fonts and logo next to itself through the module-level ``HERE``; that is pointed
at backend/templates for each render (or at a temporary folder holding the
proposal's uploaded company logo), under a lock because it is module state.
"""
from __future__ import annotations

import re
import shutil
import tempfile
import threading
from contextlib import contextmanager
from datetime import date, datetime
from html import unescape
from pathlib import Path
from typing import Optional

import castillo_table_pages as ctp

from .models import ProjectInfo
from .pdf import VALID_MODES, _create_table_data, _setup_reportlab_styles

TEMPLATES = Path(__file__).resolve().parent.parent / "templates"

# PMO 360 table mode -> table kind. The reference covers the three Castillo
# deliverables; the two other PMO 360 modes get the same look with their own
# columns, registered below without editing the vendored file.
KIND_BY_MODE = {
    "price_only": "sov",
    "dates_only": "schedule",
    "both": "prices",
    "no_dates": "no_dates",
    "duration_only": "duration_only",
}
ctp.COLUMNS.setdefault("no_dates", [
    ("name", "Activity Name", None, "left"), ("days", "Original\nDuration", 0.80, "center"),
    ("price", "Price", 1.10, "right"),
])
ctp.COLUMNS.setdefault("duration_only", [
    ("name", "Activity Name", None, "left"), ("days", "Original\nDuration", 0.80, "center"),
])
ctp.TITLES.setdefault("no_dates", "Project Schedule & Schedule of Values")
ctp.TITLES.setdefault("duration_only", "Project Schedule")
ctp.NOTES.setdefault("no_dates", [
    ctp.NOTES["prices"][0], ctp.NOTES["prices"][2], ctp.NOTES["prices"][3],
])
ctp.NOTES.setdefault("duration_only", [ctp.NOTES["schedule"][0], ctp.NOTES["schedule"][2]])
ctp.PANEL_WIDTH.setdefault("no_dates", 7.5)
ctp.PANEL_WIDTH.setdefault("duration_only", 6.0)

_TAGS = re.compile(r"<[^>]+>")


def _plain(cell) -> str:
    """A table cell (a ReportLab Paragraph or plain text) as plain text."""
    raw = getattr(cell, "text", cell)
    s = unescape(_TAGS.sub("", str(raw or ""))).replace("\xa0", " ")
    return re.sub(r"\s+", " ", s).strip()


def _iso(mdy: str) -> str:
    s = (mdy or "").strip()
    for fmt in ("%m/%d/%y", "%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return ""


def table_rows(template_items, mode: str, *, milestones_only: bool = False,
               disabled_holidays: Optional[frozenset] = None,
               project_utilization: float = 100.0) -> list:
    """The standard table's rows, as castillo_table_pages Rows."""
    mode = mode if mode in VALID_MODES else "both"
    styles = _setup_reportlab_styles(mode)["styles"]
    data = _create_table_data(styles, template_items, None, mode, milestones_only,
                              disabled_holidays, project_utilization)
    level_by_style = {
        styles["table_bold_white"].name: 2,   # top-level section (red in the standard table)
        styles["table_bold"].name: 3,         # phase under it (grey)
        styles["table_text"].name: 4,         # item
    }
    keys = [k for k, *_ in ctp.COLUMNS[KIND_BY_MODE[mode]]]
    rows = []
    for i, cells in enumerate(data[1:]):      # data[0] is the column header row
        texts = [_plain(c) for c in cells]
        level = 1 if i == 0 else level_by_style.get(getattr(getattr(cells[0], "style", None), "name", ""), 4)
        if mode == "price_only" and i:
            level = 4                          # the Schedule of Values is a flat list under TOTAL
        vals = dict(zip(keys, texts))
        rows.append(ctp.Row(level=level, name=vals.get("name", ""), days=vals.get("days", ""),
                            start=_iso(vals.get("start", "")), finish=_iso(vals.get("finish", "")),
                            price=vals.get("price", "")))
    return rows


_here_lock = threading.Lock()


@contextmanager
def _assets(logo_path: str = ""):
    """Point the renderer's ``HERE`` at the fonts + logo to use for one render."""
    with _here_lock:
        saved = ctp.HERE
        tmp = None
        try:
            if logo_path and Path(logo_path).exists() and Path(logo_path).resolve() != (TEMPLATES / "castillo_logo.png").resolve():
                tmp = Path(tempfile.mkdtemp(prefix="pmo360_tables_"))
                shutil.copytree(TEMPLATES / "fonts", tmp / "fonts")
                shutil.copyfile(logo_path, tmp / "castillo_logo.png")
                ctp.HERE = tmp
            else:
                ctp.HERE = TEMPLATES
            yield
        finally:
            ctp.HERE = saved
            if tmp is not None:
                shutil.rmtree(tmp, ignore_errors=True)


def render_table_pages_bytes(
    template_items,
    info: ProjectInfo,
    *,
    mode: str = "both",
    milestones_only: bool = False,
    disabled_holidays: Optional[frozenset] = None,
    project_utilization: float = 100.0,
    schedule_date: Optional[date] = None,
) -> bytes:
    """The table pages for one mode, as PDF bytes."""
    mode = (mode or "both").strip().lower()
    mode = mode if mode in VALID_MODES else "both"
    location = (info.project_location or "").strip()
    state = (info.project_state or "").strip()
    if state and location and not location.upper().endswith(state.upper()):
        location = f"{location}, {state}"
    size = str(info.project_size_mw or "").strip()
    if size and not size.lower().endswith("mw"):
        size = f"{size} MW"
    today = (schedule_date or date.today()).isoformat()
    rev = (info.version or "V1").strip()
    tp = ctp.TablePage(
        kind=KIND_BY_MODE[mode],
        customer=info.customer_name or "", project=info.project_title or "",
        location=location or state, size=size,
        schedule_date=today, revision=rev,
        revisions=[ctp.Revision(rev, today, "Issued with proposal")],
        rows=table_rows(template_items, mode, milestones_only=milestones_only,
                        disabled_holidays=disabled_holidays,
                        project_utilization=project_utilization),
    )
    with tempfile.TemporaryDirectory(prefix="pmo360_tbl_") as d:
        out = Path(d) / "tables.pdf"
        with _assets(info.logo_path or ""):
            ctp.render_table_pages(tp, out)
        return out.read_bytes()
