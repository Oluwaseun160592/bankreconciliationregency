const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { parseInfowareGL, parseGTBankStatement } = require('../server/parsers');
const { reconcile } = require('../server/reconciliationEngine');
const xlsx = require('xlsx');

const app = express();

app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

// Use memoryStorage for Vercel serverless environment (read-only filesystem)
const storage = multer.memoryStorage();
const upload = multer({ storage: storage, limits: { fileSize: 50 * 1024 * 1024 } });

let lastReconciliationResult = null;

// Reconcile API endpoint
app.post('/api/reconcile', upload.fields([{ name: 'glFile', maxCount: 1 }, { name: 'bankFile', maxCount: 1 }]), (req, res) => {
  try {
    let glBuf = null;
    let bankBuf = null;

    if (req.files && req.files.glFile && req.files.glFile[0]) {
      glBuf = req.files.glFile[0].buffer;
    } else if (req.body && req.body.glRaw) {
      glBuf = Buffer.from(req.body.glRaw, 'utf8');
    }

    if (req.files && req.files.bankFile && req.files.bankFile[0]) {
      bankBuf = req.files.bankFile[0].buffer;
    } else if (req.body && req.body.bankRaw) {
      bankBuf = Buffer.from(req.body.bankRaw, 'utf8');
    }

    if (!glBuf || !bankBuf) {
      return res.status(400).json({ error: 'Please upload both GL Statement and Bank Statement files.' });
    }

    const glParsed = parseInfowareGL(glBuf);
    const bankParsed = parseGTBankStatement(bankBuf);

    const toleranceDays = parseInt((req.body && req.body.toleranceDays) || 3, 10);
    const recon = reconcile(glParsed.transactions, bankParsed.transactions, { dateToleranceDays: toleranceDays });

    lastReconciliationResult = {
      reconciledAt: new Date().toISOString(),
      glMeta: glParsed.meta,
      bankMeta: bankParsed.meta,
      ...recon
    };

    res.json(lastReconciliationResult);
  } catch (err) {
    console.error('Reconciliation error:', err);
    res.status(500).json({ error: err.message || 'Failed to reconcile statements.' });
  }
});

// Demo sample reconcile endpoint
app.get('/api/sample-reconcile', (req, res) => {
  try {
    const glPath = path.join(process.cwd(), 'test_data', 'sample_gl.xls');
    const bankPath = path.join(process.cwd(), 'test_data', 'sample_bank.xls');

    if (!fs.existsSync(glPath) || !fs.existsSync(bankPath)) {
      return res.status(404).json({ error: 'Sample files not found on server.' });
    }

    const glBuf = fs.readFileSync(glPath);
    const bankBuf = fs.readFileSync(bankPath);

    const glParsed = parseInfowareGL(glBuf);
    const bankParsed = parseGTBankStatement(bankBuf);

    const recon = reconcile(glParsed.transactions, bankParsed.transactions, { dateToleranceDays: 3 });

    lastReconciliationResult = {
      reconciledAt: new Date().toISOString(),
      glMeta: glParsed.meta,
      bankMeta: bankParsed.meta,
      ...recon
    };

    res.json(lastReconciliationResult);
  } catch (err) {
    console.error('Sample reconcile error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Export Unmatched GL (CSV or Excel)
app.get('/api/export-unmatched-gl', (req, res) => {
  if (!lastReconciliationResult || !lastReconciliationResult.unmatchedGL) {
    return res.status(400).send('No reconciliation data available. Please run reconciliation first.');
  }

  const format = (req.query.format || 'xlsx').toLowerCase();
  const rows = lastReconciliationResult.unmatchedGL.map(g => ({
    'Category': g.category,
    'Branch': g.branch || '',
    'Txn Date': g.txnDate || '',
    'Value Date': g.valueDate || '',
    'Ref No': g.refNo || '',
    'Chq No': g.chqNo || '',
    'Journal Description': g.description || '',
    'Debit (Cash In)': g.debit || 0,
    'Credit (Cash Out)': g.credit || 0,
    'Amount': g.amount || 0
  }));

  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.json_to_sheet(rows);
  xlsx.utils.book_append_sheet(wb, ws, 'Unmatched GL');

  if (format === 'csv') {
    const csv = xlsx.utils.sheet_to_csv(ws);
    res.setHeader('Content-Disposition', 'attachment; filename="Unmatched_GL_Items.csv"');
    res.setHeader('Content-Type', 'text/csv');
    return res.send(csv);
  }

  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="Unmatched_GL_Items.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// Export Unmatched Bank (CSV or Excel)
app.get('/api/export-unmatched-bank', (req, res) => {
  if (!lastReconciliationResult || !lastReconciliationResult.unmatchedBank) {
    return res.status(400).send('No reconciliation data available. Please run reconciliation first.');
  }

  const format = (req.query.format || 'xlsx').toLowerCase();
  const rows = lastReconciliationResult.unmatchedBank.map(b => ({
    'Category': b.category,
    'Trans Date': b.transDate || '',
    'Value Date': b.valueDate || '',
    'Reference': b.reference || '',
    'Debit (Charges & Withdrawals)': b.debit || 0,
    'Credit (Deposits)': b.credit || 0,
    'Amount': b.amount || 0,
    'Bank Remarks': b.remarks || ''
  }));

  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.json_to_sheet(rows);
  xlsx.utils.book_append_sheet(wb, ws, 'Unmatched Bank');

  if (format === 'csv') {
    const csv = xlsx.utils.sheet_to_csv(ws);
    res.setHeader('Content-Disposition', 'attachment; filename="Unmatched_Bank_Items.csv"');
    res.setHeader('Content-Type', 'text/csv');
    return res.send(csv);
  }

  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="Unmatched_Bank_Items.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// Export Full Reconciliation to Excel API
app.get('/api/export-excel', (req, res) => {
  if (!lastReconciliationResult) {
    return res.status(400).send('No reconciliation result available. Run reconciliation first.');
  }

  const wb = xlsx.utils.book_new();

  // Summary Sheet
  const summaryData = [
    ['BANK RECONCILIATION STATEMENT', ''],
    ['Company:', lastReconciliationResult.glMeta.masterDesc || 'Regency Assets Management Limited'],
    ['Bank Account:', `${lastReconciliationResult.bankMeta.accountNo || ''} - ${lastReconciliationResult.bankMeta.accountName || 'GTBank'}`],
    ['Reconciled At:', lastReconciliationResult.reconciledAt],
    ['Period:', lastReconciliationResult.glMeta.period || 'October 2026'],
    ['', ''],
    ['METRICS', 'VALUE'],
    ['Bank Statement Opening Balance', lastReconciliationResult.bankMeta.openingBalance],
    ['Total Matched Transactions', lastReconciliationResult.stats.matchedCount],
    ['Total Matched Amount (NGN)', lastReconciliationResult.stats.totals.matchedAmount],
    ['Uncredited Lodgments in GL (Count)', lastReconciliationResult.unmatchedGL.filter(g => g.debit > 0).length],
    ['Uncredited Lodgments Amount (NGN)', lastReconciliationResult.stats.totals.unmatchedGLDebit],
    ['Unpresented Cheques/Payments in GL (Count)', lastReconciliationResult.unmatchedGL.filter(g => g.credit > 0).length],
    ['Unpresented Cheques Amount (NGN)', lastReconciliationResult.stats.totals.unmatchedGLCredit],
    ['Unrecorded Bank Deposits (Count)', lastReconciliationResult.unmatchedBank.filter(b => b.credit > 0).length],
    ['Unrecorded Bank Deposits Amount (NGN)', lastReconciliationResult.stats.totals.unmatchedBankCredit],
    ['Unrecorded Bank Withdrawals/Charges (Count)', lastReconciliationResult.unmatchedBank.filter(b => b.debit > 0).length],
    ['Unrecorded Bank Withdrawals/Charges Amount (NGN)', lastReconciliationResult.stats.totals.unmatchedBankDebit],
    ['Reconciliation Match Rate', `${lastReconciliationResult.stats.reconciliationRate}%`],
    ['', ''],
    ['Copyright:', 'Regency Assets Management Limited'],
    ['Designed by:', 'Oluwaseun Fatokun, Head, IT']
  ];
  const wsSummary = xlsx.utils.aoa_to_sheet(summaryData);
  xlsx.utils.book_append_sheet(wb, wsSummary, 'Summary');

  // Matched Sheet
  const matchedRows = lastReconciliationResult.matched.map(m => ({
    'Match Status': m.status,
    'Confidence': `${m.confidence}%`,
    'Date Diff (Days)': m.dateDiff,
    'Amount (NGN)': m.amount,
    'GL Txn Date': m.gl.txnDate,
    'GL Value Date': m.gl.valueDate,
    'GL Ref': m.gl.refNo,
    'GL Description': m.gl.description,
    'Bank Date': m.bank.valueDate || m.bank.transDate,
    'Bank Reference': m.bank.reference,
    'Bank Remarks': m.bank.remarks
  }));
  const wsMatched = xlsx.utils.json_to_sheet(matchedRows);
  xlsx.utils.book_append_sheet(wb, wsMatched, 'Matched Items');

  // Unmatched GL
  const unmatchedGLRows = lastReconciliationResult.unmatchedGL.map(g => ({
    'Category': g.category,
    'Txn Date': g.txnDate,
    'Value Date': g.valueDate,
    'Ref No': g.refNo,
    'Chq No': g.chqNo,
    'Description': g.description,
    'Debit (Cash In)': g.debit,
    'Credit (Cash Out)': g.credit
  }));
  const wsGL = xlsx.utils.json_to_sheet(unmatchedGLRows);
  xlsx.utils.book_append_sheet(wb, wsGL, 'GL Unmatched');

  // Unmatched Bank
  const unmatchedBankRows = lastReconciliationResult.unmatchedBank.map(b => ({
    'Category': b.category,
    'Trans Date': b.transDate,
    'Value Date': b.valueDate,
    'Reference': b.reference,
    'Debit (Charges/Withdrawals)': b.debit,
    'Credit (Deposits)': b.credit,
    'Remarks': b.remarks
  }));
  const wsBank = xlsx.utils.json_to_sheet(unmatchedBankRows);
  xlsx.utils.book_append_sheet(wb, wsBank, 'Bank Unmatched');

  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="Bank_Reconciliation_Statement.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// Export Express app directly for Vercel Serverless Function
module.exports = app;
