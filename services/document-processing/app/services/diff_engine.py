"""
Document Diff & Clause-Level Comparison Engine
Compares extracted tender clauses/paragraphs between Original and Amended PDFs,
handling formatting normalization, duplicate clauses, reordered clauses,
and semantic paragraph/sentence modifications with page references.
"""

import difflib
import re
from typing import List, Dict, Any, Optional


def _normalize_text(text: str) -> str:
    """Normalize whitespace and formatting differences so spacing-only edits are ignored."""
    if not text:
        return ""
    text = text.replace("\u00a0", " ").replace("\u200b", "")
    # Join hyphenated line-wraps and collapse whitespace
    text = re.sub(r"-\s*\n\s*", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _token_similarity(a: str, b: str) -> float:
    na = _normalize_text(a).lower()
    nb = _normalize_text(b).lower()
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    return difflib.SequenceMatcher(None, na, nb).ratio()


class DiffEngine:
    def __init__(self):
        self.date_patterns = [
            re.compile(r'(?:deadline|last date|submission date|bid end date|due date)[^\n\.\:]*[:\s]+(\d{1,2}[-\/\.]\d{1,2}[-\/\.]\d{2,4}(?:\s+\d{1,2}:\d{2}(?:\s*(?:am|pm|hrs|ist))?)?)', re.IGNORECASE),
            re.compile(r'(?:extended (?:up )?to)[^\n\.\:]*[:\s]+(\d{1,2}[-\/\.]\d{1,2}[-\/\.]\d{2,4}(?:\s+\d{1,2}:\d{2}(?:\s*(?:am|pm|hrs|ist))?)?)', re.IGNORECASE),
        ]
        self.value_patterns = [
            re.compile(r'(?:estimated (?:cost|value|bid value)|tender value)[^\n\.\:]*[:\s]+(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d{2})?)', re.IGNORECASE),
            re.compile(r'(?:emd|earnest money)[^\n\.\:]*[:\s]+(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d{2})?)', re.IGNORECASE),
        ]

    def compare_clauses(
        self,
        orig_clauses: List[Dict[str, Any]],
        amend_clauses: List[Dict[str, Any]],
        orig_pages: int = 1,
        amend_pages: int = 1,
    ) -> Dict[str, Any]:
        """Compare structured clause lists handling duplicates, reorderings, and modifications."""
        orig_norm = [_normalize_text(c.get("text", "")) for c in orig_clauses]
        amend_norm = [_normalize_text(c.get("text", "")) for c in amend_clauses]

        matched_orig = set()
        matched_amend = set()
        items: List[Dict[str, Any]] = []

        # Pass 1: Match exact normalized content (handles duplicates 1-to-1 and reordered clauses)
        amend_by_norm: Dict[str, List[int]] = {}
        for j, norm in enumerate(amend_norm):
            amend_by_norm.setdefault(norm, []).append(j)

        for i, norm in enumerate(orig_norm):
            candidates = amend_by_norm.get(norm, [])
            while candidates:
                j = candidates.pop(0)
                if j not in matched_amend:
                    matched_orig.add(i)
                    matched_amend.add(j)
                    items.append({
                        "origIdx": i,
                        "amendIdx": j,
                        "clauseNumber": amend_clauses[j].get("clauseNumber") or orig_clauses[i].get("clauseNumber"),
                        "changeType": "UNCHANGED",
                        "originalText": orig_clauses[i].get("text", ""),
                        "amendedText": amend_clauses[j].get("text", ""),
                        "originalPage": orig_clauses[i].get("pageNumber", 1),
                        "amendedPage": amend_clauses[j].get("pageNumber", 1),
                        "similarity": 1.0,
                    })
                    break

        # Pass 2: Pair remaining unmatched clauses with high similarity or matching clauseNumber/label
        unmatched_orig = [i for i in range(len(orig_clauses)) if i not in matched_orig]
        unmatched_amend = [j for j in range(len(amend_clauses)) if j not in matched_amend]

        pairs = []
        for i in unmatched_orig:
            c_orig = orig_clauses[i]
            key_orig = c_orig.get("text", "").split("|")[0].strip().lower() if "|" in c_orig.get("text", "") else ""
            for j in unmatched_amend:
                c_amend = amend_clauses[j]
                sim = _token_similarity(c_orig.get("text", ""), c_amend.get("text", ""))
                key_amend = c_amend.get("text", "").split("|")[0].strip().lower() if "|" in c_amend.get("text", "") else ""
                same_label = bool(key_orig and key_orig == key_amend)
                same_clause_num = (
                    c_orig.get("clauseNumber")
                    and c_orig.get("clauseNumber") == c_amend.get("clauseNumber")
                    and not str(c_orig.get("clauseNumber", "")).startswith(("P", "Row", "Sec"))
                )
                if sim >= 0.45 or (same_label and sim >= 0.25) or (same_clause_num and sim >= 0.3):
                    score = sim + (0.2 if same_label else 0.0) + (0.15 if same_clause_num else 0.0)
                    pairs.append((score, sim, i, j))

        pairs.sort(reverse=True, key=lambda x: x[0])
        for score, sim, i, j in pairs:
            if i in matched_orig or j in matched_amend:
                continue
            matched_orig.add(i)
            matched_amend.add(j)
            items.append({
                "origIdx": i,
                "amendIdx": j,
                "clauseNumber": amend_clauses[j].get("clauseNumber") or orig_clauses[i].get("clauseNumber"),
                "changeType": "MODIFIED",
                "originalText": orig_clauses[i].get("text", ""),
                "amendedText": amend_clauses[j].get("text", ""),
                "originalPage": orig_clauses[i].get("pageNumber", 1),
                "amendedPage": amend_clauses[j].get("pageNumber", 1),
                "similarity": round(sim, 3),
            })

        # Pass 3: Remaining unmatched Original = REMOVED, Remaining unmatched Amended = ADDED
        for i in range(len(orig_clauses)):
            if i not in matched_orig:
                items.append({
                    "origIdx": i,
                    "amendIdx": None,
                    "clauseNumber": orig_clauses[i].get("clauseNumber"),
                    "changeType": "REMOVED",
                    "originalText": orig_clauses[i].get("text", ""),
                    "amendedText": "",
                    "originalPage": orig_clauses[i].get("pageNumber", 1),
                    "amendedPage": None,
                    "similarity": 0.0,
                })

        for j in range(len(amend_clauses)):
            if j not in matched_amend:
                items.append({
                    "origIdx": None,
                    "amendIdx": j,
                    "clauseNumber": amend_clauses[j].get("clauseNumber"),
                    "changeType": "ADDED",
                    "originalText": "",
                    "amendedText": amend_clauses[j].get("text", ""),
                    "originalPage": None,
                    "amendedPage": amend_clauses[j].get("pageNumber", 1),
                    "similarity": 0.0,
                })

        # Sort cleanly in reading order
        items.sort(key=lambda x: (
            x["amendIdx"] if x["amendIdx"] is not None else (x["origIdx"] + 0.5)
        ))

        added_count = sum(1 for x in items if x["changeType"] == "ADDED")
        removed_count = sum(1 for x in items if x["changeType"] == "REMOVED")
        modified_count = sum(1 for x in items if x["changeType"] == "MODIFIED")
        unchanged_count = sum(1 for x in items if x["changeType"] == "UNCHANGED")

        return {
            "summary": {
                "originalPages": orig_pages,
                "amendedPages": amend_pages,
                "totalClausesCompared": len(items),
                "addedCount": added_count,
                "removedCount": removed_count,
                "modifiedCount": modified_count,
                "unchangedCount": unchanged_count,
                "hasDifferences": (added_count + removed_count + modified_count) > 0,
            },
            "items": items,
        }

    def compute_diff(self, base_text: str, revised_text: str) -> Dict[str, Any]:
        """Legacy compatibility helper calculating line-level and semantic deltas."""
        base_lines = [{"clauseNumber": f"L{idx+1}", "text": l.strip(), "pageNumber": 1}
                      for idx, l in enumerate(base_text.splitlines()) if l.strip()]
        rev_lines = [{"clauseNumber": f"L{idx+1}", "text": l.strip(), "pageNumber": 1}
                     for idx, l in enumerate(revised_text.splitlines()) if l.strip()]
        comp = self.compare_clauses(base_lines, rev_lines, 1, 1)
        return {
            "totalAdditions": comp["summary"]["addedCount"],
            "totalDeletions": comp["summary"]["removedCount"],
            "totalModifications": comp["summary"]["modifiedCount"],
            "summary": comp["summary"],
            "items": comp["items"],
            "rawDiffSummary": f"+{comp['summary']['addedCount']} added, -{comp['summary']['removedCount']} removed, ~{comp['summary']['modifiedCount']} modified",
        }
