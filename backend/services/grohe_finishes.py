"""Article identity and finish labels for the Sanitary Grohe range."""
from __future__ import annotations

import re


GROHE_FINISHES = ("Chrome", "Hard Graphite Glossy", "Hard Graphite Matte", "Rose Gold Matte", "Rose Gold Glossy")
_GLOSSY_FINISHES = ("Hard Graphite Glossy", "Rose Gold Glossy", "Glossy Gold")

# Grohe's eight-digit articles have a five-digit model plus three suffix
# characters. The 24xx black articles of the same models use four suffix
# digits. The newer ten-character articles have a six-digit model.
_ARTICLE = re.compile(r"(\d{5})([A-Z0-9]{3}|24\d{2})|(\d{6})([A-Z0-9]{4})")
_CODE = re.compile(r"(?:CODE\s+)?([A-Z0-9]{2,4})")
# The current price list includes model-number reuse across revisions with
# different head diameters or spout configurations. Keep these exact articles
# independently browsable.
_DISTINCT_MODELS = {
    "27922000", "27922001", "32257001", "32257002", "33770001", "33770002",
}
GROHE_PRICE_LIST = "grohe_mrp_2026_27"
# Exact names for two flush plates from the GROHE SPA Specifiers Catalogue
# 2026, page 75. The price workbook puts all three under broader labels.
_ARENA_AQUA_TILE_FINISHES = {
    "AU00": "Vanilla Noir Caesarstone",
    "MV00": "White Attica Caesarstone",
    "SD00": "Stainless Steel",
}
_CODE_FAMILIES = {
    "A0": "Hard Graphite Glossy",
    "AL": "Hard Graphite Matte",
    "AP": "Granite Black",
    "AT": "Granite Grey",
    "DA": "Rose Gold Glossy",
    "DC": "Matte Super Steel",
    "DE": "Rose Gold Matte",
    "DL": "Rose Gold Matte",
    "GF": "Matte Gold",
    "GL": "Glossy Gold",
    "GN": "Matte Gold",
    "IG": "Chrome / Gold",
    "KF": "Phantom Black",
    "KI": "Chrome / Black",
    "LS": "Glass White",
    "MF": "Mirror Glass",
    "SD": "Stainless Steel",
    "SH": "Alpine White",
}
_FINISH_ALIASES = {
    "glossy hard graphite": "Hard Graphite Glossy",
    "matte hard graphite": "Hard Graphite Matte",
    "matte rose gold": "Rose Gold Matte",
    "glossy rose gold": "Rose Gold Glossy",
    "matt black": "Matte Black",
    "black glass": "Black Glass",
    "mirror glass": "Mirror Glass",
    "stainless steel": "Stainless Steel",
    "vanilla noir caesarstone": "Vanilla Noir Caesarstone",
    "white attica caesarstone": "White Attica Caesarstone",
    **{label.casefold(): label for label in (*GROHE_FINISHES, *_CODE_FAMILIES.values(), "Matte Black", "Matte Black Ceramics")},
}
_FINISH_IN_NAME = re.compile(
    r"\b(?:" + "|".join(sorted(map(re.escape, _FINISH_ALIASES), key=len, reverse=True)) + r")\b",
    re.IGNORECASE,
)
_SOURCE_SECTIONS = {"accessories", "basins", "flushing system", "kitchen", "sensor faucets", "toilets", "urinals"}


def is_sanitary_grohe(floor_id: str, brand: dict) -> bool:
    return floor_id == "first-floor" and any(
        str(brand.get(key) or "").strip().casefold() == "grohe" for key in ("slug", "name")
    )


def grohe_finish_rank(finish: str | None) -> int:
    if finish in _GLOSSY_FINISHES:
        return _GLOSSY_FINISHES.index(finish)
    if re.search(r"\bglossy\b", finish or "", re.IGNORECASE):
        return len(_GLOSSY_FINISHES)
    rank = GROHE_FINISHES.index(finish) if finish in GROHE_FINISHES else len(GROHE_FINISHES)
    return len(_GLOSSY_FINISHES) + 1 + rank


def order_grohe_family(members: list[tuple[dict, dict]]) -> None:
    """Update one category placement group. Each pair is (placement, article)."""
    first = min(placement["grohe_source_order"] for placement, _ in members)
    has_chrome = any(article.get("finish") == "Chrome"
                     and (article.get("specs") or {}).get("availability") != "Discontinued"
                     for _, article in members)
    for placement, article in members:
        placement.update(grohe_group_order=first, grohe_chrome_group=has_chrome,
                         grohe_finish_order=grohe_finish_rank(article.get("finish")))


def _finish_name(code: str) -> str | None:
    if re.fullmatch(r"00[0-4]|0000", code):
        return "Chrome"
    if re.fullmatch(r"243[0134]", code):
        return "Matte Black"
    if code == "00H":
        return "Alpine White"
    if re.fullmatch(r"[A-Z][A-Z0-9][0-9A-Z]{0,2}", code):
        return _CODE_FAMILIES.get(code[:2])
    return None


def _code_value(value: str, article_code: str) -> str | None:
    match = _CODE.fullmatch(value.upper())
    if match and (value.upper().startswith("CODE ") or match[1] == article_code
                  or match[1] in _CODE_FAMILIES or any(c.isdigit() for c in match[1])):
        return match[1]
    return None


def grohe_variant_fields(sku: str, *, finish: str | None = None, finish_code: str | None = None,
                         name: str | None = None, family_key: str | None = None,
                         family_name: str | None = None, variant_label: str | None = None,
                         reviewed_source: bool = False) -> dict:
    """Respect named source finishes and explicit families, and fill missing metadata."""
    result = {}
    normalized = str(sku or "").strip().upper()
    article = _ARTICLE.fullmatch(normalized)
    article_code = (article[2] or article[4]) if article else ""
    if family_key:
        result["family_key"] = family_key
    elif article:
        model = normalized if normalized in _DISTINCT_MODELS else article[1] or article[3]
        result["family_key"] = f"grohe:sku:{model}"
    if family_name:
        result["family_name"] = family_name

    supplied = " ".join((finish or "").split())
    source_section = supplied.casefold() in _SOURCE_SECTIONS
    supplied_code = _code_value(supplied, article_code) or ""
    label_code = _code_value((variant_label or "").strip(), article_code)
    code = (finish_code or supplied_code or label_code or article_code).strip().upper()
    # Older imports always took four characters, including the last model
    # digit of eight-character articles (e.g. 30274000 became Code 4000).
    if article_code and code == normalized[-4:] and code != article_code:
        code = article_code
    if code:
        result["finish_code"] = code

    exact = _ARENA_AQUA_TILE_FINISHES.get(article_code) if normalized[:6] in {"104644", "104645"} else None
    label = _FINISH_ALIASES.get(supplied.casefold())
    if exact and (not supplied or supplied_code or source_section
                  or (reviewed_source and label == "Hard Graphite Matte")):
        label = exact
    if not label and supplied and not source_section and not supplied_code:
        label = supplied
    if not label:
        named = _FINISH_IN_NAME.search(name or "")
        label = _FINISH_ALIASES[named[0].casefold()] if named else _finish_name(code)
        if source_section and not named:
            if label == "Chrome" and supplied.casefold() in {"basins", "toilets"}:
                label = None
    if label or supplied:
        result["finish"] = label
    if label_code:
        result["variant_label"] = label
    return result
