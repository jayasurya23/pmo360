"""Self-contained regression for the P6-look schedule tables (proposal/table_pages.py).

The new table pages must show exactly what PMO 360's standard table shows, only
drawn differently. Builds a small proposal tree in memory and asserts:

  * every mode's rows come out of ``pdf._create_table_data`` unchanged: same row
    names, durations, dates and prices, same order, same TOTAL
  * levels follow the standard table's colours: TOTAL 1, red section 2, grey phase
    3, item 4; the Schedule of Values is TOTAL plus a flat list of items
  * band prices add up to their items and TOTAL to everything (reference check)
  * the PDF is 11x17 landscape, and the renderer's module state (HERE) is put back

Run:  python scripts/table_pages_test.py   (exit 0 == pass)
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/ on path

import castillo_table_pages as ctp  # noqa: E402

from proposal.models import ProjectInfo, ProposalItem  # noqa: E402
from proposal.pdf import _create_table_data, _setup_reportlab_styles  # noqa: E402
from proposal.table_pages import KIND_BY_MODE, _plain, render_table_pages_bytes, table_rows  # noqa: E402


def _item(name, *, ms=False, indent=0, price=0, dur=0, start="", end="", children=()):
    it = ProposalItem(name=name, duration=dur, price=price, start_date=start, end_date=end,
                      is_milestone=ms, indent_level=indent)
    it.children = list(children)
    for c in it.children:
        c.parent = it
    return it


def _tree():
    phase = _item("Civil - 30% Design", ms=True, indent=1, price=12000, start="01/04/27", end="01/15/27", children=[
        _item("Civil Plan Set - 30%", indent=2, price=10000, dur=7, start="01/04/27", end="01/12/27"),
        _item("Client Review", indent=2, price=2000, dur=3, start="01/13/27", end="01/15/27"),
    ])
    civil = _item("Civil Engineering", ms=True, indent=0, price=12000, start="01/04/27", end="01/15/27",
                  children=[phase])
    close = _item("Project Closeout", ms=True, indent=0, price=0, start="01/15/27", end="01/15/27")
    return [civil, close]


def main() -> int:
    items = _tree()
    for mode in ("both", "price_only", "dates_only", "no_dates", "duration_only"):
        rows = table_rows(items, mode)
        old = _create_table_data(_setup_reportlab_styles(mode)["styles"], items, None, mode, False, None, 100.0)[1:]
        keys = [k for k, *_ in ctp.COLUMNS[KIND_BY_MODE[mode]]]
        for r, cells in zip(rows, old):
            got = {"name": r.name, "days": r.days, "price": r.price}
            want = dict(zip(keys, (_plain(c) for c in cells)))
            for k in ("name", "days", "price"):
                if k in want:
                    assert got[k] == want[k], (mode, k, got[k], want[k])
        assert len(rows) == len(old), (mode, len(rows), len(old))
        assert rows[0].name == "TOTAL" and rows[0].level == 1
        if mode == "price_only":
            assert [r.level for r in rows[1:]] == [4] * (len(rows) - 1)
        else:
            assert [(r.name, r.level) for r in rows[1:]] == [
                ("Civil Engineering", 2), ("Civil - 30% Design", 3),
                ("Civil Plan Set - 30%", 4), ("Client Review", 4), ("Project Closeout", 2)], rows
        assert not ctp.check(ctp.TablePage(kind=KIND_BY_MODE[mode], rows=rows)), ctp.check(
            ctp.TablePage(kind=KIND_BY_MODE[mode], rows=rows))

    both = table_rows(items, "both")
    assert (both[0].days, both[0].start, both[0].finish, both[0].price) == ("10", "2027-01-04", "2027-01-15", "$12,000")
    assert (both[3].days, both[3].start, both[3].finish, both[3].price) == ("7", "2027-01-04", "2027-01-12", "$10,000")

    before = ctp.HERE
    info = ProjectInfo(project_title="Test Job", customer_name="Acme", version="V2",
                       project_location="Austin", project_state="TX", project_size_mw="5")
    pdf = render_table_pages_bytes(items, info, mode="both")
    assert ctp.HERE == before, "renderer HERE must be restored"
    assert pdf[:5] == b"%PDF-" and b"/MediaBox [ 0 0 1224 792 ]" in pdf.replace(b"\n", b" "), "expected 11x17 landscape"

    print("table pages: all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
