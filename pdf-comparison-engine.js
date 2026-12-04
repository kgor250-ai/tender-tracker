/**
 * Real PDF Tender Comparison Engine
 * Performs layout-aware PDF extraction (PDF.js), automatic OCR fallback (Tesseract.js),
 * clause/table/paragraph segmentation, duplicate & reordered clause alignment,
 * and formatting-tolerant semantic comparison.
 */

(function (global) {
  'use strict';

  const CLAUSE_PREFIX_RE = /^(?:clause\s+\d+(?:\.\d+)*|\d+(?:\.\d+){0,3}[.)]|[ivxlcdm]+\.|[a-z]\)|\(\d+\)|\(\s*[ivx]+\s*\))\s+/i;
  const PAGE_COUNTER_RE = /^\d+\s*\/\s*\d+$|^page\s+\d+(?:\s+of\s+\d+)?$/i;

  function normalizeForCompare(text) {
    if (!text) return '';
    return String(text)
      .normalize('NFKC')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/-\s*\n\s*/g, '')
      .replace(/\s*\|\s*/g, ' | ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Reconstruct visual lines & table rows from PDF.js TextContent items
   * using (x, y) coordinates so tables and columns preserve their structure.
   */
  function reconstructLinesFromPdfItems(items) {
    if (!Array.isArray(items) || items.length === 0) return [];

    const tokens = [];
    for (const item of items) {
      const str = (item.str || '').replace(/\u00A0/g, ' ');
      if (!str.trim()) continue;
      const tr = item.transform || [1, 0, 0, 1, 0, 0];
      const x = tr[4] || 0;
      const y = tr[5] || 0;
      const height = Math.abs(item.height || tr[3] || 10);
      const width = Math.abs(item.width || str.length * (height * 0.45));
      tokens.push({ str, x, y, width, height });
    }

    if (tokens.length === 0) return [];

    // Sort top-to-bottom (descending PDF Y), then left-to-right (ascending X)
    tokens.sort((a, b) => {
      if (Math.abs(a.y - b.y) > 4.0) return b.y - a.y;
      return a.x - b.x;
    });

    // Cluster into horizontal rows
    const rows = [];
    for (const tok of tokens) {
      const lastRow = rows[rows.length - 1];
      const tol = Math.max(4.0, tok.height * 0.45);
      if (lastRow && Math.abs(lastRow.y - tok.y) <= tol) {
        lastRow.tokens.push(tok);
      } else {
        rows.push({ y: tok.y, tokens: [tok] });
      }
    }

    // Reconstruct each row into text, preserving column gaps with " | "
    const lines = [];
    for (const row of rows) {
      row.tokens.sort((a, b) => a.x - b.x);
      let lineStr = '';
      let prevEndX = null;
      let columnCount = 0;

      for (const tok of row.tokens) {
        const cleanTok = tok.str.trim();
        if (!cleanTok) continue;
        if (prevEndX !== null) {
          const gap = tok.x - prevEndX;
          if (gap > Math.max(24, tok.height * 2.2) && columnCount < 5) {
            lineStr += ' | ';
            columnCount++;
          } else if (gap > 1.5) {
            lineStr += ' ';
          }
        }
        lineStr += cleanTok;
        prevEndX = tok.x + tok.width;
      }

      const trimmed = lineStr.replace(/\s+/g, ' ').trim();
      if (trimmed) lines.push(trimmed);
    }

    return lines;
  }

  /**
   * Segment multi-page extracted lines into logical clauses, table rows, headings, and paragraphs.
   */
  function segmentPagesIntoClauses(pages) {
    const allClauses = [];

    for (const page of pages) {
      const pageNum = page.pageNumber;
      const lines = Array.isArray(page.lines) && page.lines.length > 0
        ? page.lines
        : String(page.text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);

      let buf = [];
      let activeClauseNum = '';
      let activeType = 'paragraph';
      let seq = 0;

      const flush = () => {
        if (buf.length === 0) return;
        const text = buf.join(' ').replace(/\s+/g, ' ').trim();
        if (text && !PAGE_COUNTER_RE.test(text)) {
          seq++;
          allClauses.push({
            id: `c-p${pageNum}-${seq}`,
            clauseNumber: activeClauseNum || `P${pageNum}.${seq}`,
            text,
            normText: normalizeForCompare(text),
            pageNumber: pageNum,
            blockType: activeType,
            tableKey: activeType === 'table_row' ? text.split('|')[0].trim().toLowerCase() : '',
            isExplicitClause: Boolean(activeClauseNum && !activeClauseNum.startsWith('P') && !activeClauseNum.startsWith('Row') && !activeClauseNum.startsWith('Sec'))
          });
        }
        buf = [];
        activeClauseNum = '';
        activeType = 'paragraph';
      };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || PAGE_COUNTER_RE.test(line)) continue;

        const clauseMatch = line.match(CLAUSE_PREFIX_RE);
        const isTableRow = line.includes(' | ');
        const looksLikeHeading = !isTableRow && !clauseMatch && line.length <= 75 && (
          line === line.toUpperCase() ||
          /^[A-Z0-9\u0900-\u097F\s/&()-]+$/.test(line) && line.includes('/')
        );

        if (isTableRow) {
          flush();
          seq++;
          const keyPart = line.split('|')[0].trim();
          allClauses.push({
            id: `c-p${pageNum}-${seq}`,
            clauseNumber: keyPart.length <= 65 ? keyPart : `Row P${pageNum}.${seq}`,
            text: line,
            normText: normalizeForCompare(line),
            pageNumber: pageNum,
            blockType: 'table_row',
            tableKey: keyPart.toLowerCase(),
            isExplicitClause: false
          });
        } else if (clauseMatch) {
          flush();
          activeClauseNum = clauseMatch[0].trim().replace(/[.:]+$/, '');
          activeType = 'clause';
          buf.push(line);
        } else if (looksLikeHeading) {
          flush();
          seq++;
          allClauses.push({
            id: `c-p${pageNum}-${seq}`,
            clauseNumber: `Sec P${pageNum}.${seq}`,
            text: line,
            normText: normalizeForCompare(line),
            pageNumber: pageNum,
            blockType: 'heading',
            tableKey: '',
            isExplicitClause: false
          });
        } else {
          buf.push(line);
          const joinedLen = buf.join(' ').length;
          if ((line.endsWith('.') || line.endsWith('।')) && joinedLen >= 180) {
            flush();
          }
        }
      }
      flush();
    }

    return allClauses;
  }

  /**
   * Compute combined word-token + character-bigram similarity (0..1)
   */
  function computeSimilarity(strA, strB) {
    const a = normalizeForCompare(strA).toLowerCase();
    const b = normalizeForCompare(strB).toLowerCase();
    if (!a || !b) return 0;
    if (a === b) return 1;

    // Word token overlap (Jaccard + Dice)
    const wordsA = a.split(/\s+/).filter(Boolean);
    const wordsB = b.split(/\s+/).filter(Boolean);
    const setA = new Set(wordsA);
    const setB = new Set(wordsB);
    let intersection = 0;
    setA.forEach(w => { if (setB.has(w)) intersection++; });
    const wordDice = (2 * intersection) / (setA.size + setB.size || 1);

    // Character bigram Dice for short values / Hindi / numbers
    const bigrams = (s) => {
      const m = new Map();
      for (let i = 0; i < s.length - 1; i++) {
        const bg = s.slice(i, i + 2);
        m.set(bg, (m.get(bg) || 0) + 1);
      }
      return m;
    };
    const bgA = bigrams(a);
    const bgB = bigrams(b);
    let bgInter = 0;
    bgA.forEach((cnt, k) => {
      if (bgB.has(k)) bgInter += Math.min(cnt, bgB.get(k));
    });
    const totalBg = Math.max(1, (a.length - 1) + (b.length - 1));
    const charDice = (2 * bgInter) / totalBg;

    return 0.55 * wordDice + 0.45 * charDice;
  }

  /**
   * Sentence & token-level LCS diff HTML highlighter for MODIFIED clauses
   */
  function buildInlineDiffHtml(origText, amendText) {
    const tokensA = normalizeForCompare(origText).split(/(\s+)/);
    const tokensB = normalizeForCompare(amendText).split(/(\s+)/);

    // Guard very long blocks by sentence-level split first
    if (tokensA.length > 260 || tokensB.length > 260) {
      const sentsA = normalizeForCompare(origText).split(/(?<=[.!?।])\s+/);
      const sentsB = normalizeForCompare(amendText).split(/(?<=[.!?।])\s+/);
      const setA = new Set(sentsA);
      const setB = new Set(sentsB);
      const origHtml = sentsA.map(s => setB.has(s) ? escapeHtml(s) : `<del class="bg-rose-200/80 text-rose-950 px-1 rounded line-through">${escapeHtml(s)}</del>`).join(' ');
      const amendHtml = sentsB.map(s => setA.has(s) ? escapeHtml(s) : `<ins class="bg-emerald-200/80 text-emerald-950 px-1 rounded font-semibold no-underline">${escapeHtml(s)}</ins>`).join(' ');
      return { origHtml, amendHtml };
    }

    const n = tokensA.length;
    const m = tokensB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));

    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (tokensA[i] === tokensB[j]) {
          dp[i][j] = 1 + dp[i + 1][j + 1];
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0, j = 0;
    const origOut = [];
    const amendOut = [];

    while (i < n && j < m) {
      if (tokensA[i] === tokensB[j]) {
        const safe = escapeHtml(tokensA[i]);
        origOut.push(safe);
        amendOut.push(safe);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        const tok = tokensA[i++];
        if (tok.trim()) {
          origOut.push(`<del class="bg-rose-200 text-rose-950 px-0.5 rounded line-through">${escapeHtml(tok)}</del>`);
        } else {
          origOut.push(tok);
        }
      } else {
        const tok = tokensB[j++];
        if (tok.trim()) {
          amendOut.push(`<ins class="bg-emerald-200 text-emerald-950 px-0.5 rounded font-bold no-underline">${escapeHtml(tok)}</ins>`);
        } else {
          amendOut.push(tok);
        }
      }
    }
    while (i < n) {
      const tok = tokensA[i++];
      origOut.push(tok.trim() ? `<del class="bg-rose-200 text-rose-950 px-0.5 rounded line-through">${escapeHtml(tok)}</del>` : tok);
    }
    while (j < m) {
      const tok = tokensB[j++];
      amendOut.push(tok.trim() ? `<ins class="bg-emerald-200 text-emerald-950 px-0.5 rounded font-bold no-underline">${escapeHtml(tok)}</ins>` : tok);
    }

    return {
      origHtml: origOut.join(''),
      amendHtml: amendOut.join('')
    };
  }

  /**
   * Compare two extracted PDF documents ({ pageCount, pages, clauses })
   */
  function compareDocuments(origDoc, amendDoc) {
    const origClauses = origDoc.clauses || segmentPagesIntoClauses(origDoc.pages || []);
    const amendClauses = amendDoc.clauses || segmentPagesIntoClauses(amendDoc.pages || []);

    const matchedOrig = new Set();
    const matchedAmend = new Set();
    const items = [];

    // Pass 1: Exact normalized match (handles duplicate clauses 1-to-1 and reordered clauses)
    const amendByNorm = new Map();
    amendClauses.forEach((c, idx) => {
      if (!amendByNorm.has(c.normText)) amendByNorm.set(c.normText, []);
      amendByNorm.get(c.normText).push(idx);
    });

    origClauses.forEach((cOrig, i) => {
      const candidates = amendByNorm.get(cOrig.normText);
      if (!candidates || candidates.length === 0) return;
      while (candidates.length > 0) {
        const j = candidates.shift();
        if (!matchedAmend.has(j)) {
          matchedOrig.add(i);
          matchedAmend.add(j);
          const cAmend = amendClauses[j];
          const reordered = cOrig.pageNumber !== cAmend.pageNumber;
          items.push({
            id: `cmp-${items.length + 1}`,
            origIdx: i,
            amendIdx: j,
            clauseNumber: cAmend.clauseNumber || cOrig.clauseNumber,
            changeType: 'UNCHANGED',
            reordered,
            originalText: cOrig.text,
            amendedText: cAmend.text,
            originalHtml: escapeHtml(cOrig.text),
            amendedHtml: escapeHtml(cAmend.text),
            originalPage: cOrig.pageNumber,
            amendedPage: cAmend.pageNumber,
            similarity: 1.0
          });
          break;
        }
      }
    });

    // Pass 2: Pair modified clauses (table key match, clause number match, or semantic similarity)
    const unmatchedOrig = [];
    const unmatchedAmend = [];
    for (let i = 0; i < origClauses.length; i++) if (!matchedOrig.has(i)) unmatchedOrig.push(i);
    for (let j = 0; j < amendClauses.length; j++) if (!matchedAmend.has(j)) unmatchedAmend.push(j);

    const candidatePairs = [];
    for (const i of unmatchedOrig) {
      const cO = origClauses[i];
      for (const j of unmatchedAmend) {
        const cA = amendClauses[j];
        const sim = computeSimilarity(cO.text, cA.text);
        const sameTableKey = Boolean(cO.tableKey && cO.tableKey === cA.tableKey && cO.tableKey.length >= 3);
        const sameClauseNo = Boolean(cO.isExplicitClause && cA.isExplicitClause && cO.clauseNumber.toLowerCase() === cA.clauseNumber.toLowerCase());
        const pageProximityBonus = cO.pageNumber === cA.pageNumber ? 0.05 : 0;

        if (sim >= 0.45 || (sameTableKey && sim >= 0.20) || (sameClauseNo && sim >= 0.25)) {
          const score = sim + (sameTableKey ? 0.35 : 0) + (sameClauseNo ? 0.2 : 0) + pageProximityBonus;
          candidatePairs.push({ score, sim, i, j });
        }
      }
    }

    candidatePairs.sort((a, b) => b.score - a.score);
    for (const pair of candidatePairs) {
      if (matchedOrig.has(pair.i) || matchedAmend.has(pair.j)) continue;
      matchedOrig.add(pair.i);
      matchedAmend.add(pair.j);
      const cO = origClauses[pair.i];
      const cA = amendClauses[pair.j];
      const diffHtml = buildInlineDiffHtml(cO.text, cA.text);
      items.push({
        id: `cmp-${items.length + 1}`,
        origIdx: pair.i,
        amendIdx: pair.j,
        clauseNumber: cA.clauseNumber || cO.clauseNumber,
        changeType: 'MODIFIED',
        reordered: false,
        originalText: cO.text,
        amendedText: cA.text,
        originalHtml: diffHtml.origHtml,
        amendedHtml: diffHtml.amendHtml,
        originalPage: cO.pageNumber,
        amendedPage: cA.pageNumber,
        similarity: Number(pair.sim.toFixed(3))
      });
    }

    // Pass 3: Remaining unmatched -> REMOVED (Original) and ADDED (Amended)
    for (let i = 0; i < origClauses.length; i++) {
      if (matchedOrig.has(i)) continue;
      const cO = origClauses[i];
      items.push({
        id: `cmp-${items.length + 1}`,
        origIdx: i,
        amendIdx: null,
        clauseNumber: cO.clauseNumber,
        changeType: 'REMOVED',
        reordered: false,
        originalText: cO.text,
        amendedText: '',
        originalHtml: `<span class="bg-rose-100 text-rose-950 px-1 rounded">${escapeHtml(cO.text)}</span>`,
        amendedHtml: '',
        originalPage: cO.pageNumber,
        amendedPage: null,
        similarity: 0
      });
    }

    for (let j = 0; j < amendClauses.length; j++) {
      if (matchedAmend.has(j)) continue;
      const cA = amendClauses[j];
      items.push({
        id: `cmp-${items.length + 1}`,
        origIdx: null,
        amendIdx: j,
        clauseNumber: cA.clauseNumber,
        changeType: 'ADDED',
        reordered: false,
        originalText: '',
        amendedText: cA.text,
        originalHtml: '',
        amendedHtml: `<span class="bg-emerald-100 text-emerald-950 px-1 rounded">${escapeHtml(cA.text)}</span>`,
        originalPage: null,
        amendedPage: cA.pageNumber,
        similarity: 0
      });
    }

    // Preserve natural aligned reading order
    items.sort((a, b) => {
      const posA = a.amendIdx !== null ? a.amendIdx : (a.origIdx + 0.5);
      const posB = b.amendIdx !== null ? b.amendIdx : (b.origIdx + 0.5);
      return posA - posB;
    });

    // Re-number sequential IDs
    items.forEach((it, idx) => { it.seqIndex = idx + 1; });

    const addedCount = items.filter(x => x.changeType === 'ADDED').length;
    const removedCount = items.filter(x => x.changeType === 'REMOVED').length;
    const modifiedCount = items.filter(x => x.changeType === 'MODIFIED').length;
    const unchangedCount = items.filter(x => x.changeType === 'UNCHANGED').length;

    return {
      summary: {
        originalPages: origDoc.pageCount || (origDoc.pages ? origDoc.pages.length : 0),
        amendedPages: amendDoc.pageCount || (amendDoc.pages ? amendDoc.pages.length : 0),
        totalClausesCompared: items.length,
        addedCount,
        removedCount,
        modifiedCount,
        unchangedCount,
        changesCount: addedCount + removedCount + modifiedCount,
        hasDifferences: (addedCount + removedCount + modifiedCount) > 0
      },
      items
    };
  }

  /**
   * Extract full multi-page text & clauses from a browser File or ArrayBuffer using PDF.js,
   * automatically falling back to Tesseract.js OCR on scanned/image-based pages.
   */
  async function extractPdfDocumentInBrowser(arrayBuffer, options = {}) {
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const forceOcr = Boolean(options.forceOcr);
    const ocrMinChars = options.ocrMinChars || 35;

    if (!global.pdfjsLib) {
      throw new Error('PDF.js library failed to load. Please check your internet connection and refresh.');
    }

    let pdfDoc;
    try {
      const loadingTask = global.pdfjsLib.getDocument({ data: arrayBuffer });
      pdfDoc = await loadingTask.promise;
    } catch (err) {
      if (err && (err.name === 'PasswordException' || String(err.message).toLowerCase().includes('password'))) {
        throw new Error('This PDF is password-protected/encrypted and cannot be extracted.');
      }
      throw new Error('Unable to parse PDF file. It may be corrupted or an invalid PDF format.');
    }

    const totalPages = pdfDoc.numPages;
    if (!totalPages || totalPages < 1) {
      throw new Error('The uploaded PDF contains 0 pages.');
    }

    const pages = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      onProgress({
        stage: 'extracting',
        pageNum,
        totalPages,
        percent: Math.round(((pageNum - 1) / totalPages) * 100),
        message: `Extracting text from page ${pageNum} of ${totalPages}...`
      });

      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();
      let lines = reconstructLinesFromPdfItems(textContent.items || []);
      let pageText = lines.join('\n').trim();
      let isOcr = false;

      // Check if page is image-based / scanned (sparse selectable text) or Force OCR enabled
      if ((forceOcr || pageText.length < ocrMinChars) && typeof global.Tesseract !== 'undefined') {
        onProgress({
          stage: 'ocr',
          pageNum,
          totalPages,
          percent: Math.round(((pageNum - 0.5) / totalPages) * 100),
          message: `Running OCR on scanned page ${pageNum} of ${totalPages}...`
        });

        try {
          const viewport = page.getViewport({ scale: 2.0 });
          const canvas = global.document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          const ctx = canvas.getContext('2d');
          await page.render({ canvasContext: ctx, viewport }).promise;

          const ocrResult = await global.Tesseract.recognize(canvas, 'eng', {
            logger: (m) => {
              if (m && m.status === 'recognizing text' && typeof m.progress === 'number') {
                onProgress({
                  stage: 'ocr',
                  pageNum,
                  totalPages,
                  percent: Math.min(99, Math.round(((pageNum - 1 + m.progress) / totalPages) * 100)),
                  message: `OCR scanning page ${pageNum}/${totalPages} (${Math.round(m.progress * 100)}%)...`
                });
              }
            }
          });

          const ocrText = (ocrResult && ocrResult.data && ocrResult.data.text ? ocrResult.data.text : '').trim();
          if (ocrText.length > pageText.length || forceOcr) {
            pageText = ocrText;
            lines = ocrText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            isOcr = true;
          }
        } catch (ocrErr) {
          console.warn(`OCR fallback warning on page ${pageNum}:`, ocrErr);
        }
      }

      pages.push({
        pageNumber: pageNum,
        text: pageText,
        lines,
        isOcr,
        charCount: pageText.length
      });
    }

    const totalChars = pages.reduce((acc, p) => acc + p.charCount, 0);
    if (totalChars === 0) {
      throw new Error('No readable text could be extracted from this PDF (even after OCR check). Please ensure the document is clear and legible.');
    }

    const clauses = segmentPagesIntoClauses(pages);

    onProgress({
      stage: 'done',
      pageNum: totalPages,
      totalPages,
      percent: 100,
      message: `Extraction complete (${totalPages} pages, ${clauses.length} structured blocks).`
    });

    return {
      pageCount: totalPages,
      pages,
      clauses,
      ocrPages: pages.filter(p => p.isOcr).map(p => p.pageNumber),
      fullText: pages.map(p => p.text).join('\n\n'),
      pdfDoc
    };
  }

  const exported = {
    escapeHtml,
    normalizeForCompare,
    reconstructLinesFromPdfItems,
    segmentPagesIntoClauses,
    computeSimilarity,
    buildInlineDiffHtml,
    compareDocuments,
    extractPdfDocumentInBrowser
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    global.PdfComparisonEngine = exported;
  }
})(typeof window !== 'undefined' ? window : globalThis);
