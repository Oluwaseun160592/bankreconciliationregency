const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const xlsx = require('xlsx');

// Excel date serial number to YYYY-MM-DD
function excelSerialToDate(serial) {
  if (!serial) return null;
  const num = parseFloat(serial);
  if (isNaN(num)) {
    const d = new Date(serial);
    return isNaN(d.getTime()) ? String(serial).split(' ')[0] : d.toISOString().split('T')[0];
  }
  // Excel epoch begins Dec 30, 1899
  const utcDays = Math.floor(num - 25569);
  const utcValue = utcDays * 86400;
  const dateInfo = new Date(utcValue * 1000);
  return dateInfo.toISOString().split('T')[0];
}

function parseAmount(val) {
  if (val === null || val === undefined) return 0;
  let str = String(val).trim().replace(/,/g, '').replace(/"/g, '').replace(/&#39;/g, '');
  if (!str || str === '-' || str === '&nbsp;') return 0;
  const num = parseFloat(str);
  return isNaN(num) ? 0 : Math.round(num * 100) / 100;
}

function parseDateStr(str) {
  if (!str) return null;
  const num = parseFloat(str);
  if (!isNaN(num) && num > 30000 && num < 60000) {
    return excelSerialToDate(num);
  }
  const clean = String(str).trim().split(' ')[0].replace(/\//g, '-');
  const months = { jan:'01', feb:'02', mar:'03', apr:'04', may:'05', jun:'06', jul:'07', aug:'08', sep:'09', oct:'10', nov:'11', dec:'12' };
  const parts = clean.split('-');
  if (parts.length === 3) {
    if (parts[1].length === 3) {
      const m = months[parts[1].toLowerCase()];
      if (m) {
        const day = parts[0].padStart(2, '0');
        const year = parts[2].length === 2 ? '20' + parts[2] : parts[2];
        return `${year}-${m}-${day}`;
      }
    } else if (parts[0].length === 4) {
      return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
    } else if (parts[2].length === 4) {
      return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    }
  }
  return clean;
}

// Universal GL Parser: handles CSV string, buffer, or xls/xlsx file
function parseInfowareGL(input) {
  let rows = [];
  const meta = { masterAcct: '5000', masterDesc: 'BANK BALANCES', subAcct: '5001', subDesc: 'GTB- Current account', period: '' };

  if (typeof input === 'string' && (input.includes('General Ledger Transactions') || input.includes('Branch Name'))) {
    // Check if it can be parsed as workbook or csv
    try {
      const wb = xlsx.read(input, { type: 'string' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      rows = xlsx.utils.sheet_to_json(sheet, { header: 1 });
    } catch (e) {
      // Split lines manually as fallback
      rows = input.split(/\r?\n/).map(l => l.split(','));
    }
  } else if (Buffer.isBuffer(input)) {
    const wb = xlsx.read(input, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    rows = xlsx.utils.sheet_to_json(sheet, { header: 1 });
  }

  const transactions = [];
  let headerIndex = -1;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || [];
    const lineStr = r.join(' ');
    if (lineStr.includes('From') && lineStr.includes('Through')) {
      meta.period = lineStr.trim();
    }
    if (lineStr.includes('Master A/C #')) {
      meta.masterAcct = r.find(c => c && String(c).trim() && !String(c).includes('Master A/C')) || '5000';
    }
    if (lineStr.toLowerCase().includes('branch name') && lineStr.toLowerCase().includes('description')) {
      headerIndex = i;
      break;
    }
  }

  if (headerIndex === -1) headerIndex = 0;

  for (let i = headerIndex + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (!r.length) continue;
    const lineStr = r.join(' ');
    if (lineStr.includes('Totals')) break;

    const branch = r[0] ? String(r[0]).trim() : '';
    const rawTxnDate = r[1];
    const rawValDate = r[4];
    const desc = r[5] ? String(r[5]).trim() : '';
    const chq = r[8] ? String(r[8]).trim() : '';
    const ref = r[9] ? String(r[9]).trim() : '';
    const debit = parseAmount(r[10]);
    const credit = parseAmount(r[11]);
    const balance = parseAmount(r[13] || r[12]);

    if (!desc && debit === 0 && credit === 0) continue;

    const isOpening = desc.toLowerCase().includes('opening balance');

    transactions.push({
      id: `gl_${i}`,
      branch,
      txnDate: excelSerialToDate(rawTxnDate),
      valueDate: excelSerialToDate(rawValDate),
      description: desc,
      chqNo: chq,
      refNo: ref,
      debit,   // Deposit in Bank GL (Cash In)
      credit,  // Payment/Withdrawal in Bank GL (Cash Out)
      amount: debit > 0 ? debit : credit,
      type: debit > 0 ? 'DEBIT' : 'CREDIT',
      balance,
      isOpening
    });
  }

  return { meta, transactions };
}

// Universal Bank Parser: handles GTBank HTML string, Excel buffer, or multi-sheet xls
function parseGTBankStatement(input) {
  const transactions = [];
  const meta = { accountName: 'RAML/CLIENT ACCOUNT', accountNo: '0003274043', period: '01/Oct/2026 To 31/Oct/2026', openingBalance: 373226854.17 };

  // 1. Try parsing with SheetJS (XLS / XLSX / Multi-sheet)
  try {
    let wb = null;
    if (Buffer.isBuffer(input)) {
      wb = xlsx.read(input, { type: 'buffer' });
    } else if (typeof input === 'string') {
      wb = xlsx.read(input, { type: 'string' });
    }

    if (wb && wb.SheetNames && wb.SheetNames.length > 0) {
      // Find the sheet that has the transactions table
      let targetSheet = null;
      for (const name of wb.SheetNames) {
        const s = wb.Sheets[name];
        const r = xlsx.utils.sheet_to_json(s, { header: 1 });
        const hasHeader = r.some(row => (row || []).some(cell => String(cell).toLowerCase().includes('trans date')));
        if (hasHeader) {
          targetSheet = s;
          break;
        }
      }

      if (targetSheet) {
        const rows = xlsx.utils.sheet_to_json(targetSheet, { header: 1 });
        let headerIdx = -1;
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i] || [];
          if (r.some(cell => String(cell).toLowerCase().includes('trans date'))) {
            headerIdx = i;
            break;
          }
        }

        if (headerIdx !== -1) {
          for (let i = headerIdx + 1; i < rows.length; i++) {
            const r = rows[i] || [];
            if (r.length < 5) continue;

            const transDate = parseDateStr(r[0]);
            let ref = r[1] ? String(r[1]).trim().replace(/^'/, '').replace(/&#39;/g, '') : '';
            const valueDate = parseDateStr(r[2]);
            const debit = parseAmount(r[3]);
            const credit = parseAmount(r[4]);
            const balance = parseAmount(r[5]);
            const remarks = r[6] ? String(r[6]).trim() : '';

            if (!transDate && debit === 0 && credit === 0) continue;

            transactions.push({
              id: `bank_${i}`,
              transDate,
              valueDate,
              reference: ref,
              debit,   // Bank withdrawal / charges (Cash Out)
              credit,  // Bank deposit / lodgment (Cash In)
              amount: credit > 0 ? credit : debit,
              type: credit > 0 ? 'CREDIT' : 'DEBIT',
              balance,
              remarks
            });
          }
        }
      }
    }
  } catch (err) {
    // fallback to cheerio HTML parser
  }

  // 2. If transactions empty and input is HTML text, parse HTML table
  if (transactions.length === 0 && typeof input === 'string') {
    const $ = cheerio.load(input);

    const openBalText = $('#lblOpenBal').text() || $('#ctl00_ContentPlaceHolder2_lblBal').text();
    if (openBalText) {
      meta.openingBalance = parseAmount(openBalText.replace(/[^0-9.,]/g, ''));
    }

    let table = $('table#dgtrans');
    if (!table.length) table = $('table#ctl00_ContentPlaceHolder2_dgStmt');

    table.find('tr').each((idx, row) => {
      const tds = $(row).find('td');
      if (tds.length >= 7) {
        const transDateRaw = $(tds[0]).text().trim();
        const refRaw = $(tds[1]).text().trim().replace(/^'/, '').replace(/&#39;/g, '');
        const valueDateRaw = $(tds[2]).text().trim();
        const debit = parseAmount($(tds[3]).text());
        const credit = parseAmount($(tds[4]).text());
        const balance = parseAmount($(tds[5]).text());
        const remarks = $(tds[6]).text().trim();

        if (transDateRaw.toLowerCase().includes('trans date')) return;

        transactions.push({
          id: `bank_${idx}`,
          transDate: parseDateStr(transDateRaw),
          valueDate: parseDateStr(valueDateRaw),
          reference: refRaw,
          debit,
          credit,
          amount: credit > 0 ? credit : debit,
          type: credit > 0 ? 'CREDIT' : 'DEBIT',
          balance,
          remarks
        });
      }
    });
  }

  return { meta, transactions };
}

module.exports = {
  parseInfowareGL,
  parseGTBankStatement,
  excelSerialToDate,
  parseAmount,
  parseDateStr
};
