const fs = require('fs');
const transcriptPath = 'C:\\Users\\IBUOWO KAYODE\\.gemini\\antigravity\\brain\\08932a9d-5f85-4fd9-9d3b-e17edd3948e5\\.system_generated\\logs\\transcript_full.jsonl';
const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  if (line.includes('infoware erp and gtbank')) {
    console.log('User message line:', i);
    const obj = JSON.parse(line);
    // Find string containing 'REGENCY ASSETS MANAGEMENT LIMITED'
    function search(o) {
      if (typeof o === 'string' && o.includes('REGENCY ASSETS MANAGEMENT LIMITED') && o.includes('GUARANTY TRUST BANK LIMITED')) {
        return o;
      }
      if (typeof o === 'object' && o !== null) {
        for (const k of Object.keys(o)) {
          const r = search(o[k]);
          if (r) return r;
        }
      }
      return null;
    }
    const res = search(obj);
    if (res) {
      const idxGL = res.indexOf('REGENCY ASSETS MANAGEMENT LIMITED');
      const idxBank = res.indexOf('<!DOCTYPE html PUBLIC');
      const gl = res.substring(idxGL, idxBank).trim();
      const bank = res.substring(idxBank).trim();
      fs.writeFileSync('./test_data/sample_gl.csv', gl, 'utf8');
      fs.writeFileSync('./test_data/sample_bank.html', bank, 'utf8');
      console.log('Extracted accurately! GL len:', gl.length, 'Bank len:', bank.length);
      break;
    }
  }
}
