import re
from collections import defaultdict
from typing import Any

import pymupdf


def _link_target(link: dict[str, Any]) -> str | None:
    kind = link.get("kind")
    if kind == pymupdf.LINK_URI:
        return link.get("uri")
    if kind == pymupdf.LINK_GOTO:
        dest_page = link.get("page", -1)
        return f"#page-{dest_page + 1}" if dest_page >= 0 else None
    if kind == pymupdf.LINK_GOTOR:
        return link.get("file") or link.get("uri")
    return None


def _extract_page_links(page: pymupdf.Page) -> list[dict[str, Any]]:
    """
    Extracts {text, uri, rect} for actionable links on the page.

    PDF producers often split one hyperlink into several annotations (one per
    word, per inter-word space, or per wrapped line). Fragments with the same
    target whose words are adjacent in reading order are merged back into a
    single link, so "PostgreSQL documentation" stays one anchor.
    """
    # Words in reading order: (x0, y0, x1, y1, text, block, line, word).
    words = sorted(page.get_text("words"), key=lambda w: (w[5], w[6], w[7]))

    fragments = []
    for link in page.get_links():
        target = _link_target(link)
        if not target:
            continue

        rect = pymupdf.Rect(link["from"])
        hit_indices = []
        for idx, w in enumerate(words):
            wrect = pymupdf.Rect(w[:4])
            inter = wrect & rect
            if wrect.get_area() > 0 and inter.get_area() > 0.2 * wrect.get_area():
                hit_indices.append(idx)

        if hit_indices:
            fragments.append({"uri": target, "rect": rect, "indices": hit_indices})

    fragments.sort(key=lambda f: f["indices"][0])

    merged: list[dict[str, Any]] = []
    for frag in fragments:
        prev = merged[-1] if merged else None
        # Adjacent (or overlapping) words with the same target belong to one link.
        if prev and prev["uri"] == frag["uri"] and frag["indices"][0] <= prev["indices"][-1] + 1:
            prev["indices"] = sorted(set(prev["indices"]) | set(frag["indices"]))
            prev["rect"] = prev["rect"] | frag["rect"]
        else:
            merged.append({**frag, "indices": list(frag["indices"])})

    links = []
    for item in merged:
        text = re.sub(r"\s+", " ", " ".join(words[i][4] for i in item["indices"])).strip()
        if text:
            links.append({"text": text, "uri": item["uri"], "rect": item["rect"]})

    links.sort(key=lambda item: (round(item["rect"].y0, 1), item["rect"].x0))
    return links


_CONTEXT_WORDS = 6
_TOKEN_RE = re.compile(r"\w+")


def _anchor_regex(text: str) -> re.Pattern[str] | None:
    """Matches the anchor words, tolerating whitespace and inline emphasis between them."""
    words = [re.escape(w) for w in text.split(" ") if w]
    if not words:
        return None
    try:
        return re.compile(r"[\s*_`]+".join(words))
    except re.error:
        return None


def _context(text: str, start: int, end: int) -> tuple[list[str], list[str]]:
    """Lowercased word tokens just before (nearest first) and just after a span."""
    before = [t.lower() for t in _TOKEN_RE.findall(text[max(0, start - 200) : start])]
    after = [t.lower() for t in _TOKEN_RE.findall(text[end : end + 200])]
    return before[::-1][:_CONTEXT_WORDS], after[:_CONTEXT_WORDS]


def _shared_prefix(a: list[str], b: list[str]) -> int:
    n = 0
    for x, y in zip(a, b):
        if x != y:
            break
        n += 1
    return n


def _page_occurrences(page: pymupdf.Page, regex: re.Pattern[str]) -> list[dict[str, Any]]:
    """
    Every occurrence of the anchor in the page text (reading order), with the
    rect of the words it spans and the words surrounding it.
    """
    words = sorted(page.get_text("words"), key=lambda w: (w[5], w[6], w[7]))
    parts, spans, offset = [], [], 0
    for w in words:
        parts.append(w[4])
        spans.append((offset, offset + len(w[4]), pymupdf.Rect(w[:4])))
        offset += len(w[4]) + 1
    page_text = " ".join(parts)

    occurrences = []
    for m in regex.finditer(page_text):
        start, end = m.span()
        rect = pymupdf.Rect()
        for w_start, w_end, w_rect in spans:
            if w_start < end and w_end > start:
                rect |= w_rect
        before, after = _context(page_text, start, end)
        occurrences.append({"rect": rect, "before": before, "after": after})
    return occurrences


def _occurrence_for_link(link_rect: pymupdf.Rect, occurrences: list[dict[str, Any]]) -> int | None:
    """Index of the page occurrence the link annotation actually covers."""
    best, best_area = None, 0.0
    for idx, occ in enumerate(occurrences):
        area = (occ["rect"] & link_rect).get_area()
        if area > best_area:
            best, best_area = idx, area
    return best


def _min_cost_assignment(cost: list[list[float]]) -> list[int | None]:
    """
    Hungarian algorithm: assigns each row a distinct column minimising the total
    cost. Rows beyond the number of columns are left unassigned (None).
    """
    n_rows = len(cost)
    n_cols = len(cost[0]) if cost else 0
    if not n_rows or not n_cols:
        return [None] * n_rows
    # Pad with dummy columns (cost 0 relative to a large real-column offset) so
    # every row can be matched; a row matched to a dummy column gets nothing.
    big = 1.0 + max(abs(c) for row in cost for c in row) * 2
    n = n_rows
    m = max(n_cols, n_rows)
    a = [[0.0] * (m + 1)]
    for row in cost:
        a.append([0.0] + [c - big for c in row] + [0.0] * (m - n_cols))
    u, v = [0.0] * (n + 1), [0.0] * (m + 1)
    p, way = [0] * (m + 1), [0] * (m + 1)
    for i in range(1, n + 1):
        p[0], j0 = i, 0
        minv, used = [float("inf")] * (m + 1), [False] * (m + 1)
        while True:
            used[j0] = True
            i0, delta, j1 = p[j0], float("inf"), 0
            for j in range(1, m + 1):
                if not used[j]:
                    cur = a[i0][j] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j], way[j] = cur, j0
                    if minv[j] < delta:
                        delta, j1 = minv[j], j
            for j in range(m + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while j0:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
    result: list[int | None] = [None] * n_rows
    for j in range(1, n_cols + 1):
        if p[j]:
            result[p[j] - 1] = j - 1
    return result


def inject_links_inline(page: pymupdf.Page, md_text: str) -> str:
    """
    Injects markdown links [anchor text](uri) into generated Markdown text.

    When the anchor text occurs several times, each link is placed on the
    occurrence its annotation covers on the page: Markdown occurrences are
    matched to it by the words around it, then by its ordinal position among
    the page's occurrences. Never nests within existing markdown links.
    """
    links = _extract_page_links(page)
    if not links or not md_text.strip():
        return md_text

    grouped = defaultdict(list)
    for link in links:
        grouped[link["text"]].append(link)

    candidates = []
    for text, group in grouped.items():
        regex = _anchor_regex(text)
        if regex is None:
            continue

        matches = []
        for m in regex.finditer(md_text):
            start, end = m.span()
            before = md_text[:start]
            # Avoid wrapping if already inside a markdown link [ ... ]
            if before.count("[") > before.count("]"):
                continue
            matches.append((start, end, *_context(md_text, start, end)))
        if not matches:
            continue

        occurrences = _page_occurrences(page, regex)
        scale = len(matches) / len(occurrences) if occurrences else 1.0
        # Score every (link, match) pair and pick the assignment with the best
        # total score, so a link whose own occurrence is missing from the Markdown
        # cannot take the match that belongs to another link. Position breaks ties.
        eps = 1.0 / ((len(matches) + 1) * (len(group) + 1))
        cost = []
        for ordinal, link in enumerate(group):
            occ_idx = _occurrence_for_link(link["rect"], occurrences)
            if occ_idx is None:
                # Not locatable on the page: fall back to the link's rank in its group.
                occ, expected = None, float(ordinal)
            else:
                occ, expected = occurrences[occ_idx], occ_idx * scale

            row = []
            for idx, (_, _, md_before, md_after) in enumerate(matches):
                score = 0
                if occ is not None:
                    score = _shared_prefix(occ["before"], md_before) + _shared_prefix(
                        occ["after"], md_after
                    )
                row.append(-score + eps * abs(idx - expected))
            cost.append(row)

        for ordinal, idx in enumerate(_min_cost_assignment(cost)):
            if idx is not None:
                start, end = matches[idx][:2]
                candidates.append((start, end, group[ordinal]["uri"]))

    candidates.sort(key=lambda c: (c[0], -(c[1] - c[0])))

    selected = []
    last_end = -1
    for start, end, uri in candidates:
        if start >= last_end:
            selected.append((start, end, uri))
            last_end = end

    if not selected:
        return md_text

    out = []
    cursor = 0
    for start, end, uri in selected:
        out.append(md_text[cursor:start])
        out.append(f"[{md_text[start:end]}]({uri})")
        cursor = end
    out.append(md_text[cursor:])

    return "".join(out)
