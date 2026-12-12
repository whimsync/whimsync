import unicodedata

import pymupdf

from ..schemas.parsing import PageComplexity

# --- Vector table / grid detection tuning ---
_MIN_RULE_LENGTH = 20.0  # minimum stroke span (pt) to count as a grid rule
_CLUSTER_TOL = 3.0  # pt tolerance when merging nearly-collinear rules
_MIN_GRID_LINES = 3  # a grid needs >= 3 distinct horizontal AND vertical rules
_FRAME_TOL = 0.06  # a drawing within this fraction of every page edge is a frame
# A vector region made only of boxes and straight rules whose area is at least
# this fraction text is decoration around text (highlights, shaded callouts,
# zebra stripes, framed notes), not a chart or diagram.
_DECORATION_TEXT_FRACTION = 0.4

# Above this many drawings, clustering is skipped and the whole page is treated
# as one vector region.
MAX_DRAWINGS_FOR_CLUSTERING = 5000


def _is_page_frame(rect: pymupdf.Rect, page_rect: pymupdf.Rect, tol: float = _FRAME_TOL) -> bool:
    """True for page borders / full-page background fills that hug every page edge."""
    return (
        rect.x0 <= tol * page_rect.width
        and rect.y0 <= tol * page_rect.height
        and rect.x1 >= (1 - tol) * page_rect.width
        and rect.y1 >= (1 - tol) * page_rect.height
    )


def _is_near_white(color: tuple[float, ...] | list[float] | None, tol: float = 0.98) -> bool:
    """True for RGB or grayscale colors that are effectively white on paper."""
    return bool(color) and len(color) in (1, 3) and all(c >= tol for c in color)


def _is_visible_drawing(d: dict) -> bool:
    """
    True when a drawing paints a visible stroke or non-white fill.

    HTML-to-PDF and SEC filing generators emit white-filled background boxes and
    zero-opacity layout paths that carry no visual content on a white page.
    """
    stroke_op = d.get("stroke_opacity")
    fill_op = d.get("fill_opacity")
    has_stroke = d.get("color") is not None and (stroke_op is None or stroke_op > 0)
    fill = d.get("fill")
    has_nonwhite_fill = (
        fill is not None and (fill_op is None or fill_op > 0) and not _is_near_white(fill)
    )
    return has_stroke or has_nonwhite_fill


def _garble_ratio(text: str) -> float:
    """Fraction of characters that are non-printable, replacement, or control characters."""
    if not text:
        return 0.0
    bad = sum(
        1
        for c in text
        if (unicodedata.category(c) in ("Cc", "Cf", "Cs", "Co", "Cn") and c not in "\n\r\t")
        or c == "\ufffd"
    )
    return bad / len(text)


def _cluster_positions(values: list[float], tol: float = _CLUSTER_TOL) -> list[float]:
    """Merge nearly-identical coordinates (page rules drawn as many short strokes)."""
    clusters: list[list[float]] = []
    for v in sorted(values):
        if clusters and v - clusters[-1][-1] <= tol:
            clusters[-1].append(v)
        else:
            clusters.append([v])
    return [sum(c) / len(c) for c in clusters]


def _collect_rule_positions(
    drawings: list[dict],
) -> tuple[list[float], list[float]]:
    """
    Collect y positions of long horizontal strokes and x positions of long vertical strokes.

    Rectangles only contribute an edge when the same coordinate is shared by at least
    two distinct rectangles (as table cell borders are). A page border or a lone
    callout box contributes each coordinate exactly once, so it never qualifies.
    Rectangles are counted individually, not per drawing: generators often emit
    every cell of a table as one path.
    """
    h_ys: list[float] = []
    v_xs: list[float] = []
    rect_ys: list[tuple[float, int]] = []
    rect_xs: list[tuple[float, int]] = []

    rect_idx = 0
    for d in drawings:
        for item in d.get("items", []):
            op = item[0]
            if op == "l":
                p1, p2 = item[1], item[2]
                if abs(p1.y - p2.y) <= _CLUSTER_TOL / 2 and abs(p1.x - p2.x) >= _MIN_RULE_LENGTH:
                    h_ys.append((p1.y + p2.y) / 2)
                elif abs(p1.x - p2.x) <= _CLUSTER_TOL / 2 and abs(p1.y - p2.y) >= _MIN_RULE_LENGTH:
                    v_xs.append((p1.x + p2.x) / 2)
            elif op == "re":
                r = item[1]
                r = r if isinstance(r, pymupdf.Rect) else pymupdf.Rect(r)
                if not r.is_empty:
                    rect_idx += 1
                    if r.width >= _MIN_RULE_LENGTH:
                        rect_ys.extend(((r.y0, rect_idx), (r.y1, rect_idx)))
                    if r.height >= _MIN_RULE_LENGTH:
                        rect_xs.extend(((r.x0, rect_idx), (r.x1, rect_idx)))

    def _shared_rect_coords(coords: list[tuple[float, int]]) -> list[float]:
        # Cluster by coordinate, keep clusters backed by >= 2 distinct rects.
        out: list[float] = []
        for _, group in _group_by_position(coords):
            if len({owner for _, owner in group}) >= 2:
                out.append(sum(v for v, _ in group) / len(group))
        return out

    h_ys.extend(_shared_rect_coords(rect_ys))
    v_xs.extend(_shared_rect_coords(rect_xs))
    return h_ys, v_xs


def _group_by_position(
    coords: list[tuple[float, int]],
    tol: float = _CLUSTER_TOL,
) -> list[tuple[float, list[tuple[float, int]]]]:
    """Group (position, owner) pairs into clusters within `tol` of each other."""
    groups: list[list[tuple[float, int]]] = []
    for v, owner in sorted(coords):
        if groups and v - groups[-1][-1][0] <= tol:
            groups[-1].append((v, owner))
        else:
            groups.append([(v, owner)])
    return [(g[0][0], g) for g in groups]


def _item_rect(item: tuple) -> pymupdf.Rect | None:
    """Bounding rect of one get_drawings() path item ("l", "c", "re" or "qu")."""
    op = item[0]
    if op == "re":
        return pymupdf.Rect(item[1])
    if op == "qu":
        return pymupdf.Quad(item[1]).rect
    if op in ("l", "c"):
        pts = [pymupdf.Point(p) for p in item[1:]]
        return pymupdf.Rect(
            min(p.x for p in pts),
            min(p.y for p in pts),
            max(p.x for p in pts),
            max(p.y for p in pts),
        )
    return None


def _is_frame_item(item: tuple, page_rect: pymupdf.Rect, tol: float = _FRAME_TOL) -> bool:
    """
    True for a path item that is part of a page border: a rectangle hugging every
    page edge, or a straight line running along one page edge.
    """
    r = _item_rect(item)
    if r is None:
        return False
    if item[0] in ("re", "qu"):
        return _is_page_frame(r, page_rect, tol)
    if item[0] != "l":
        return False
    mx, my = tol * page_rect.width, tol * page_rect.height
    if r.height <= _CLUSTER_TOL and r.width >= (1 - 2 * tol) * page_rect.width:
        return r.y1 <= my or r.y0 >= page_rect.height - my
    if r.width <= _CLUSTER_TOL and r.height >= (1 - 2 * tol) * page_rect.height:
        return r.x1 <= mx or r.x0 >= page_rect.width - mx
    return False


def _strip_frame(d: dict, page_rect: pymupdf.Rect) -> dict | None:
    """
    Remove page-border items from a drawing whose bounds hug every page edge.

    A border can share one path with real content (a full-bleed diagram drawn
    with its frame). Only the border items are removed; the rest of the drawing
    is kept with its rect recomputed. Returns None when nothing else remains.
    """
    items = d.get("items", [])
    kept = [it for it in items if not _is_frame_item(it, page_rect)]
    rects = [r for r in (_item_rect(it) for it in kept) if r is not None]
    if not rects:
        return None
    bounds = pymupdf.Rect(rects[0])
    for r in rects[1:]:
        bounds |= r
    if _is_page_frame(bounds, page_rect):
        # What remains still fills the page edge to edge (a background fill):
        # treat it as decoration, as before.
        return None
    return {**d, "items": kept, "rect": bounds}


def content_drawings(page: pymupdf.Page, drawings: list[dict] | None = None) -> list[dict]:
    """
    Page drawings minus invisible paths (white-only fills, zero opacity), page
    borders and full-page background fills. These are benign or invisible:
    dropped so they cannot merge with inner content and masquerade as heavy
    vector graphics. A drawing that hugs the page edges keeps whatever content
    it carries besides its border.
    """
    if drawings is None:
        drawings = page.get_drawings()
    out: list[dict] = []
    for d in drawings:
        if not _is_visible_drawing(d):
            continue
        if d.get("rect") and _is_page_frame(pymupdf.Rect(d["rect"]), page.rect):
            stripped = _strip_frame(d, page.rect)
            if stripped is not None:
                out.append(stripped)
            continue
        out.append(d)
    return out


def cluster_vector_regions(page: pymupdf.Page, drawings: list[dict]) -> list[pymupdf.Rect]:
    """
    Rects wrapping groups of neighbouring drawings (one per chart, diagram or
    table), from page.cluster_drawings() with its default tolerances. Pages with
    pathologically many drawings skip clustering: the whole page is one region.
    """
    usable = [d for d in drawings if d.get("rect") is not None]
    if not usable:
        return []
    if len(usable) > MAX_DRAWINGS_FOR_CLUSTERING:
        return [pymupdf.Rect(page.rect)]
    return [pymupdf.Rect(r) for r in page.cluster_drawings(drawings=usable)]


def _is_box_like(item: tuple) -> bool:
    """True for axis-aligned rectangles and horizontal/vertical straight rules."""
    op = item[0]
    if op == "re":
        return True
    if op == "qu":
        return pymupdf.Quad(item[1]).is_rectangular
    if op == "l":
        p1, p2 = pymupdf.Point(item[1]), pymupdf.Point(item[2])
        return abs(p1.x - p2.x) <= _CLUSTER_TOL / 2 or abs(p1.y - p2.y) <= _CLUSTER_TOL / 2
    return False


def _box_only(drawings: list[dict]) -> bool:
    """True when every path item of these drawings is a box or straight rule."""
    return all(_is_box_like(it) for d in drawings for it in d.get("items", []))


def _graphic_regions(
    regions: list[pymupdf.Rect],
    drawings: list[dict],
    text_lines: list[pymupdf.Rect],
) -> list[pymupdf.Rect]:
    """
    Vector regions that carry chart or diagram content.

    A region drawn only with boxes and straight rules and mostly covered by text
    is decoration around that text (a highlighted paragraph, shaded or framed
    callout, zebra-striped rows): digital extraction already captures it, so it
    must not trigger VLM or figure processing. Regions with curves or diagonal
    strokes, or with little text (bar charts, axes), always count.
    """
    out: list[pymupdf.Rect] = []
    for region in regions:
        area = region.get_area()
        if area <= 0:
            continue
        if _box_only(_members(region, drawings)):
            text_area = sum((line & region).get_area() for line in text_lines)
            if text_area / area >= _DECORATION_TEXT_FRACTION:
                continue
        out.append(region)
    return out


# A vector cluster at least this much inside a detected table is that table.
_TABLE_OVERLAP = 0.5
# Non-box figure drawings (curves, diagonals) covering at least this total share
# of the page trigger vector-graphic even when fragmented across text labels.
_MIN_DRAWN_FIGURE_FRACTION = 0.03
# Dense table thresholds: large/wide financial statements route to LlamaParse,
# while compact tables stay on PyMuPDF.
_DENSE_TABLE_MIN_ROWS = 15
_DENSE_TABLE_MIN_COLS = 8
_DENSE_TABLE_AREA_RATIO = 0.30
_DENSE_TABLE_AREA_MIN_ROWS = 10
_DENSE_TABLE_AREA_MIN_COLS = 6


def _members(region: pymupdf.Rect, drawings: list[dict]) -> list[dict]:
    """
    Drawings that belong to a cluster region. Rects are padded by 1pt first:
    a straight rule has a zero-height (or zero-width) rect, which never
    "intersects" anything.
    """
    probe = region + (-1, -1, 1, 1)
    return [
        d
        for d in drawings
        if d.get("rect") is not None and probe.intersects(pymupdf.Rect(d["rect"]) + (-1, -1, 1, 1))
    ]


def _is_grid(drawings: list[dict]) -> bool:
    """True when these drawings hold >= 3 distinct horizontal AND vertical rules."""
    h_ys, v_xs = _collect_rule_positions(drawings)
    return (
        len(_cluster_positions(h_ys)) >= _MIN_GRID_LINES
        and len(_cluster_positions(v_xs)) >= _MIN_GRID_LINES
    )


def _table_dimensions(t: object) -> tuple[int, int]:
    rows = getattr(t, "row_count", None)
    if rows is None:
        rows = len(getattr(t, "rows", None) or [])
    cols = getattr(t, "col_count", None)
    if cols is None:
        row0 = (getattr(t, "rows", None) or [None])[0]
        cols = len(getattr(row0, "cells", None) or []) if row0 is not None else 0
    return int(rows or 0), int(cols or 0)


def _is_dense_dims(rows: int, cols: int, area_ratio: float) -> bool:
    return (
        rows >= _DENSE_TABLE_MIN_ROWS
        or cols >= _DENSE_TABLE_MIN_COLS
        or (
            area_ratio >= _DENSE_TABLE_AREA_RATIO
            and (rows >= _DENSE_TABLE_AREA_MIN_ROWS or cols >= _DENSE_TABLE_AREA_MIN_COLS)
        )
    )


def _find_tables(page: pymupdf.Page) -> list[tuple[pymupdf.Rect, int, int]]:
    """Detected find_tables() hits as (bbox, rows, cols) with at least 2 rows and 2 cols."""
    try:
        tabs = page.find_tables()
    except Exception:
        return []
    out: list[tuple[pymupdf.Rect, int, int]] = []
    for t in tabs.tables:
        rows, cols = _table_dimensions(t)
        if rows >= 2 and cols >= 2:
            out.append((pymupdf.Rect(t.bbox), rows, cols))
    return out


def _in_table(region: pymupdf.Rect, tables: list[pymupdf.Rect]) -> bool:
    area = region.get_area()
    return area > 0 and any((region & t).get_area() >= _TABLE_OVERLAP * area for t in tables)


def _analyze_tables(
    page: pymupdf.Page,
    drawings: list[dict],
    regions: list[pymupdf.Rect],
    page_area: float,
) -> tuple[list[pymupdf.Rect], bool]:
    """
    Detect tables and classify whether any table on the page is dense.

    Runs the fast per-cluster grid check first; skips find_tables() when every
    cluster is already a pure grid. Falls back to find_tables() when unexplained
    clusters remain OR when drawings exist without forming clusters (e.g.
    horizontal-rule tables).
    """
    if not drawings:
        return [], False

    grids: list[pymupdf.Rect] = []
    dense = False
    for r in regions:
        m = _members(r, drawings)
        if m and _box_only(m) and _is_grid(m):
            grids.append(r)
            h_ys, v_xs = _collect_rule_positions(m)
            rows = max(1, len(_cluster_positions(h_ys)) - 1)
            cols = max(1, len(_cluster_positions(v_xs)) - 1)
            if _is_dense_dims(rows, cols, r.get_area() / page_area if page_area > 0 else 0.0):
                dense = True

    if regions and len(grids) == len(regions):
        return grids, dense

    found = _find_tables(page)
    for rect, rows, cols in found:
        if _is_dense_dims(rows, cols, rect.get_area() / page_area if page_area > 0 else 0.0):
            dense = True
    return grids + [rect for rect, _, _ in found], dense


def figure_regions(
    drawings: list[dict],
    regions: list[pymupdf.Rect],
    tables: list[pymupdf.Rect],
    text_lines: list[pymupdf.Rect],
) -> list[pymupdf.Rect]:
    """
    Vector clusters that are charts or diagrams: not part of a ruled table and
    not decoration around text. A page can hold both a table and figures.
    """
    # Curves and diagonal strokes never make up a table: such a cluster stays a
    # figure even where find_tables() reports a table over it.
    outside = [
        r for r in regions if not _in_table(r, tables) or not _box_only(_members(r, drawings))
    ]
    return _graphic_regions(outside, drawings, text_lines)


def analyze_page_complexity(page: pymupdf.Page, page_number: int = 0) -> PageComplexity:
    """
    Multi-signal complexity analysis per PDF page.
    Determines if a page is clean digital text or complex (scanned, garbled, vector grid tables).
    """
    page_area = page.rect.get_area()
    if page_area == 0:
        return PageComplexity(
            page_number=page_number,
            needs_ocr=False,
            reasons=[],
            is_garbled=False,
            full_page_image=False,
            text_coverage=0.0,
            image_coverage=0.0,
            raster_coverage=0.0,
            vg_coverage=0.0,
            text_length=0,
        )

    reasons = []

    # --- 1. Text signals ---
    raw_text = page.get_text()
    usable_text = raw_text.strip()
    text_length = len(usable_text)

    # Text coverage: area of all text bboxes / page area
    blocks = page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT).get("blocks", [])
    text_area = sum(pymupdf.Rect(b["bbox"]).get_area() for b in blocks if b.get("type") == 0)
    text_coverage = min(text_area / page_area, 1.0)
    text_lines = [
        pymupdf.Rect(line["bbox"])
        for b in blocks
        if b.get("type") == 0
        for line in b.get("lines", [])
    ]

    is_garbled = _garble_ratio(usable_text) > 0.15 if usable_text else False
    if is_garbled:
        reasons.append("garbled")

    # --- 2. Raster image signals ---
    images = page.get_images(full=True)
    raster_coverage = 0.0
    full_page_image = False
    largest_coverage = 0.0

    for img in images:
        try:
            rects = page.get_image_rects(img[0])
        except Exception:
            continue
        for rect in rects:
            cov = rect.get_area() / page_area
            raster_coverage = min(raster_coverage + cov, 1.0)
            if cov > largest_coverage:
                largest_coverage = cov

    if largest_coverage >= 0.90:
        full_page_image = True

    # --- 3. Vector Drawing signals (gridline tables, CAD, flowcharts) ---
    page_drawings = content_drawings(page)
    vg_regions = cluster_vector_regions(page, page_drawings)
    vg_area = sum(r.get_area() for r in vg_regions)
    vg_coverage = min(vg_area / page_area, 1.0)
    # Ruled tables and charts/diagrams are found separately: a page can hold
    # both, and a table must not hide the figures next to it.
    if full_page_image:
        tables, has_dense_table = [], False
    else:
        tables, has_dense_table = _analyze_tables(page, page_drawings, vg_regions, page_area)
    has_vector_table = bool(tables)
    figures = figure_regions(page_drawings, vg_regions, tables, text_lines)
    graphic_coverage = min(sum(r.get_area() for r in figures) / page_area, 1.0)
    # Drawn figures (curves or diagonal strokes, not boxes) summed across the page:
    # catches fragmented multi-part diagrams (e.g. reaction schemes) even when
    # individual clusters stay small.
    drawn_figure_coverage = min(
        sum(r.get_area() for r in figures if not _box_only(_members(r, page_drawings))) / page_area,
        1.0,
    )

    # Total non-text coverage (raster + vector); raster is tracked separately so a
    # single underline or border rule cannot masquerade as an image.
    image_coverage = min(raster_coverage + vg_coverage, 1.0)

    has_visual_content = raster_coverage > 0 or vg_coverage > 0

    # --- 4. Classify reasons ---
    is_empty = text_length == 0 and image_coverage == 0.0 and vg_coverage == 0.0

    if is_empty:
        reasons.append("empty")
        needs_ocr = False
    else:
        if full_page_image and text_coverage < 0.05:
            reasons.append("scanned")
        elif text_length < 20 and not full_page_image:
            # Pages with (near-)no text: tiled scan images, vector-drawn text.
            # Only meaningful when the page actually carries visual content.
            if has_visual_content or text_length == 0:
                reasons.append("no-text")
        elif text_coverage < 0.05 and image_coverage > 0.30:
            reasons.append("sparse-vector" if vg_coverage > raster_coverage else "sparse-raster")

        if has_dense_table:
            reasons.append("dense-vector-table")
        elif has_vector_table:
            reasons.append("vector-table")
        if (
            graphic_coverage > 0.10 or drawn_figure_coverage >= _MIN_DRAWN_FIGURE_FRACTION
        ) and not full_page_image:
            # Substantial vector content that is NOT a table grid: charts,
            # diagrams, flowcharts. Digital text extraction drops these, so
            # they must reach LlamaParse. Text decoration does not count.
            reasons.append("vector-graphic")

        if raster_coverage > 0.15 and not full_page_image:
            reasons.append("embedded-images")

        needs_ocr = bool(reasons) or is_garbled

    return PageComplexity(
        page_number=page_number,
        needs_ocr=needs_ocr,
        reasons=reasons,
        is_garbled=is_garbled,
        full_page_image=full_page_image,
        is_empty=is_empty,
        text_coverage=round(text_coverage, 4),
        image_coverage=round(image_coverage, 4),
        raster_coverage=round(raster_coverage, 4),
        vg_coverage=round(vg_coverage, 4),
        text_length=text_length,
    )
