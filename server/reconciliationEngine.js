/**
 * Reconciliation Matching Engine
 * 
 * Rules:
 * - GL Debit (Cash In) matches Bank Credit (Deposit)
 * - GL Credit (Cash Out) matches Bank Debit (Withdrawal)
 * - Pre-processing: Aggregates GTBank Commission (₦50.00 or ₦25.00) + VAT (₦3.75 or ₦1.88)
 *   into combined charges (₦53.75 or ₦26.88), matching how Infoware GL records them!
 * - Stage 1: Exact Match (Amount + Date within tolerance + Ref/Narration match)
 * - Stage 2: Exact Amount + Date within tolerance (±3 days default)
 * - Stage 3: Exact Amount match (different date)
 * - Stage 4: Fuzzy Match (Amount + Name tokens in narration)
 * - Detection of Bank Charges, VAT, and Unrecorded entries
 */

function cleanText(txt) {
  if (!txt) return '';
  return String(txt)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTokens(txt) {
  const stopWords = new Set(['transfer', 'between', 'customers', 'via', 'from', 'to', 'for', 'shares', 'deposit', 'payment', 'and', 'the', 'nip', 'gtb', 'gtbank', 'account', 'plc', 'ltd', 'limited', 'inward', 'outward', 'charge', 'charges', 'commission', 'vat', 'trf', 'fbn', 'uba', 'zbn', 'access']);
  return cleanText(txt)
    .split(' ')
    .filter(t => t.length > 2 && !stopWords.has(t));
}

function textSimilarityScore(t1, t2) {
  const tokens1 = getTokens(t1);
  const tokens2 = getTokens(t2);
  if (!tokens1.length || !tokens2.length) return 0;

  const set2 = new Set(tokens2);
  let matches = 0;
  for (const tok of tokens1) {
    if (set2.has(tok)) matches++;
  }
  return matches / Math.max(tokens1.length, tokens2.length);
}

function dateDiffInDays(d1, d2) {
  if (!d1 || !d2) return 999;
  const time1 = new Date(d1).getTime();
  const time2 = new Date(d2).getTime();
  if (isNaN(time1) || isNaN(time2)) return 999;
  return Math.abs((time1 - time2) / (1000 * 60 * 60 * 24));
}

/**
 * Pre-processes bank transactions:
 * Groups contiguous or same-date Bank Charges:
 * Commission (₦50.00 / ₦25.00) + VAT (₦3.75 / ₦1.88)
 * are summed up into combined bank charges (₦53.75 / ₦26.88).
 */
function aggregateBankCharges(bankTransactions) {
  const processed = [];
  const n = bankTransactions.length;
  const skipIndices = new Set();

  for (let i = 0; i < n; i++) {
    if (skipIndices.has(i)) continue;

    const current = bankTransactions[i];
    const isComm = (Math.abs(current.amount - 50.00) < 0.01 || Math.abs(current.amount - 25.00) < 0.01) &&
                   (current.remarks || '').toUpperCase().includes('COMMISSION') && current.debit > 0;

    if (isComm) {
      // Look ahead for corresponding VAT (3.75 for 50, or 1.88 for 25)
      const expectedVat = Math.abs(current.amount - 50.00) < 0.01 ? 3.75 : 1.88;
      let matchedVatIdx = -1;

      for (let j = i + 1; j < Math.min(i + 5, n); j++) {
        if (skipIndices.has(j)) continue;
        const candidate = bankTransactions[j];
        if (Math.abs(candidate.amount - expectedVat) < 0.01 &&
            (candidate.remarks || '').toUpperCase().includes('VAT') &&
            candidate.debit > 0 &&
            candidate.transDate === current.transDate) {
          matchedVatIdx = j;
          break;
        }
      }

      if (matchedVatIdx !== -1) {
        skipIndices.add(matchedVatIdx);
        const combinedAmount = Math.round((current.amount + expectedVat) * 100) / 100;
        processed.push({
          ...current,
          id: `${current.id}_summed`,
          debit: combinedAmount,
          credit: 0,
          amount: combinedAmount,
          remarks: `COMBINED CHARGE & VAT (₦${current.amount.toFixed(2)} + ₦${expectedVat.toFixed(2)}): ${current.remarks}`,
          isAggregatedCharge: true,
          originalItems: [current, bankTransactions[matchedVatIdx]]
        });
        continue;
      }
    }

    processed.push(current);
  }

  return processed;
}

function reconcile(glTransactions, rawBankTransactions, options = {}) {
  const dateToleranceDays = options.dateToleranceDays !== undefined ? options.dateToleranceDays : 3;

  // Filter out GL opening balance rows
  const activeGL = glTransactions.filter(g => !g.isOpening);
  
  // Aggregate bank charges (sum ₦50 + ₦3.75 = ₦53.75, ₦25 + ₦1.88 = ₦26.88)
  const activeBank = aggregateBankCharges(rawBankTransactions);

  const matched = [];
  const unmatchedGL = [];
  const unmatchedBank = [];

  const matchedGLIds = new Set();
  const matchedBankIds = new Set();

  function isSameDirection(gl, bank) {
    if (gl.debit > 0 && bank.credit > 0) return true;
    if (gl.credit > 0 && bank.debit > 0) return true;
    return false;
  }

  // --- PASS 1: Exact Amount + Exact Date + Reference/Description Match ---
  for (const g of activeGL) {
    if (matchedGLIds.has(g.id)) continue;

    for (const b of activeBank) {
      if (matchedBankIds.has(b.id)) continue;
      if (!isSameDirection(g, b)) continue;

      if (Math.abs(g.amount - b.amount) < 0.01) {
        const dDiff = dateDiffInDays(g.valueDate || g.txnDate, b.valueDate || b.transDate);
        const refMatch = (g.refNo && b.reference && (b.reference.includes(g.refNo) || g.refNo.includes(b.reference))) ||
                         (g.chqNo && b.reference && b.reference.includes(g.chqNo));
        const textScore = textSimilarityScore(g.description, b.remarks);

        if (dDiff === 0 && (refMatch || textScore > 0.35)) {
          matchedGLIds.add(g.id);
          matchedBankIds.add(b.id);
          matched.push({
            id: `match_${matched.length + 1}`,
            status: 'EXACT_MATCH',
            matchQuality: 'High (Exact Date & Ref/Text)',
            confidence: 100,
            gl: g,
            bank: b,
            amount: g.amount,
            variance: 0,
            dateDiff: dDiff
          });
          break;
        }
      }
    }
  }

  // --- PASS 2: Exact Amount + Date within Tolerance Window ---
  for (const g of activeGL) {
    if (matchedGLIds.has(g.id)) continue;

    let bestBank = null;
    let bestScore = -1;
    let bestDiff = 999;

    for (const b of activeBank) {
      if (matchedBankIds.has(b.id)) continue;
      if (!isSameDirection(g, b)) continue;

      if (Math.abs(g.amount - b.amount) < 0.01) {
        const dDiff = dateDiffInDays(g.valueDate || g.txnDate, b.valueDate || b.transDate);
        if (dDiff <= dateToleranceDays) {
          const textScore = textSimilarityScore(g.description, b.remarks);
          if (textScore > bestScore || (textScore === bestScore && dDiff < bestDiff)) {
            bestScore = textScore;
            bestDiff = dDiff;
            bestBank = b;
          }
        }
      }
    }

    if (bestBank) {
      matchedGLIds.add(g.id);
      matchedBankIds.add(bestBank.id);
      matched.push({
        id: `match_${matched.length + 1}`,
        status: bestScore > 0.3 ? 'STRONG_MATCH' : 'DATE_WINDOW_MATCH',
        matchQuality: `Tolerance Match (±${bestDiff}d, similarity: ${Math.round(bestScore * 100)}%)`,
        confidence: bestScore > 0.3 ? 90 : 80,
        gl: g,
        bank: bestBank,
        amount: g.amount,
        variance: 0,
        dateDiff: bestDiff
      });
    }
  }

  // --- PASS 3: Exact Amount Match (Any Date in Month) ---
  for (const g of activeGL) {
    if (matchedGLIds.has(g.id)) continue;

    for (const b of activeBank) {
      if (matchedBankIds.has(b.id)) continue;
      if (!isSameDirection(g, b)) continue;

      if (Math.abs(g.amount - b.amount) < 0.01) {
        const dDiff = dateDiffInDays(g.valueDate || g.txnDate, b.valueDate || b.transDate);
        const textScore = textSimilarityScore(g.description, b.remarks);

        matchedGLIds.add(g.id);
        matchedBankIds.add(b.id);
        matched.push({
          id: `match_${matched.length + 1}`,
          status: 'AMOUNT_ONLY_MATCH',
          matchQuality: `Amount Match (Diff ${dDiff}d, text: ${Math.round(textScore * 100)}%)`,
          confidence: textScore > 0.2 ? 75 : 65,
          gl: g,
          bank: b,
          amount: g.amount,
          variance: 0,
          dateDiff: dDiff
        });
        break;
      }
    }
  }

  // Identify remaining unmatched GL items
  for (const g of activeGL) {
    if (!matchedGLIds.has(g.id)) {
      unmatchedGL.push({
        ...g,
        category: g.debit > 0 ? 'UNCREDITED_LODGMENT' : 'UNPRESENTED_CHEQUE'
      });
    }
  }

  // Identify remaining unmatched Bank items & Categorize Bank Charges
  for (const b of activeBank) {
    if (!matchedBankIds.has(b.id)) {
      const remarksUpper = (b.remarks || '').toUpperCase();
      let category = 'DIRECT_BANK_ENTRY';
      if (b.isAggregatedCharge || remarksUpper.includes('COMMISSION') || remarksUpper.includes('CHARGE') || remarksUpper.includes('FEE')) {
        category = 'BANK_CHARGE';
      } else if (remarksUpper.includes('VAT')) {
        category = 'VAT_CHARGE';
      } else if (remarksUpper.includes('INTEREST') || remarksUpper.includes('DIV')) {
        category = 'INTEREST_OR_DIVIDEND';
      } else if (b.credit > 0) {
        category = 'UNRECORDED_DEPOSIT';
      } else {
        category = 'UNRECORDED_WITHDRAWAL';
      }

      unmatchedBank.push({
        ...b,
        category
      });
    }
  }

  // Calculate summary metrics
  const totalGLDebit = activeGL.reduce((sum, g) => sum + g.debit, 0);
  const totalGLCredit = activeGL.reduce((sum, g) => sum + g.credit, 0);
  const totalBankDebit = activeBank.reduce((sum, b) => sum + b.debit, 0);
  const totalBankCredit = activeBank.reduce((sum, b) => sum + b.credit, 0);

  const matchedAmount = matched.reduce((sum, m) => sum + m.amount, 0);
  const unmatchedGLDebit = unmatchedGL.reduce((sum, g) => sum + g.debit, 0);
  const unmatchedGLCredit = unmatchedGL.reduce((sum, g) => sum + g.credit, 0);
  const unmatchedBankDebit = unmatchedBank.reduce((sum, b) => sum + b.debit, 0);
  const unmatchedBankCredit = unmatchedBank.reduce((sum, b) => sum + b.credit, 0);

  return {
    matched,
    unmatchedGL,
    unmatchedBank,
    stats: {
      totalGLCount: activeGL.length,
      totalBankCount: activeBank.length,
      matchedCount: matched.length,
      unmatchedGLCount: unmatchedGL.length,
      unmatchedBankCount: unmatchedBank.length,
      reconciliationRate: activeBank.length > 0 ? Math.round((matched.length / Math.max(activeGL.length, activeBank.length)) * 1000) / 10 : 0,
      totals: {
        totalGLDebit,
        totalGLCredit,
        totalBankDebit,
        totalBankCredit,
        matchedAmount,
        unmatchedGLDebit,
        unmatchedGLCredit,
        unmatchedBankDebit,
        unmatchedBankCredit
      }
    }
  };
}

module.exports = {
  reconcile,
  aggregateBankCharges,
  textSimilarityScore,
  dateDiffInDays
};
