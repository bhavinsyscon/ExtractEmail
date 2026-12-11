// ACCURACY TEST - run after any change to extract.js or fields.json.
// Reads the labelled test emails (test-set.json) from the database (SELECT only, nothing written),
// extracts them and compares with the expected values.
//
// The test emails are old enquiries in the production DB, so this reads TEST_DB (default Syscon).
// Usage:  npm test        Output: score per email + total, test/results/test-<time>.json

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const fs = require("fs");
const path = require("path");
const { connect } = require("../lib/db");
const { extractEnquiry, MODEL, keys } = require("../lib/extract");
const testSet = require("./test-set.json");

// Text: pass if the value contains the expected word. Others: exact. null: must be null.
function score(expected, got) {
  const s = { correct: 0, total: 0, wrong: [] };
  for (const k of keys) {
    if (!(k in expected)) continue;
    const exp = expected[k];
    const val = got[k] ?? null;
    const ok = exp === null ? val === null
      : val !== null && (typeof exp === "string" && !["mode", "tradeTerms", "weightUnit", "loadType"].includes(k)
        ? String(val).toLowerCase().includes(exp.toLowerCase())
        : String(val).toUpperCase() === String(exp).toUpperCase());
    s.total++;
    if (ok) s.correct++;
    else s.wrong.push(`${k}: expected ${JSON.stringify(exp)} got ${JSON.stringify(val)}`);
  }
  return s;
}

async function main() {
  const pool = await connect(process.env.TEST_DB || "Syscon");
  const ids = testSet.cases.map((c) => Number(c.enquiryId)).join(",");
  const rows = (await pool.request().query(
    `SELECT id, emailSubject, emailFrom, remarks FROM tblEnquiry WHERE id IN (${ids})`)).recordset;
  await pool.close();
  const byId = new Map(rows.map((r) => [r.id, r]));

  console.log(`Model ${MODEL}, ${testSet.cases.length} test emails\n`);
  let correct = 0, total = 0;
  const out = [];
  for (const tc of testSet.cases) {
    const row = byId.get(Number(tc.enquiryId));
    if (!row) { console.log(`${tc.enquiryId}: not found, skipped`); continue; }
    const x = await extractEnquiry(row.emailSubject || "", row.remarks || "", row.emailFrom || "");
    const s = score(tc.expected, x.values);
    correct += s.correct; total += s.total;
    console.log(`${tc.enquiryId}  ${s.correct}/${s.total}  ${x.ms} ms  ${x.readMode}`);
    for (const w of s.wrong) console.log(`      ${w}`);
    out.push({ enquiryId: tc.enquiryId, score: `${s.correct}/${s.total}`, ...x });
  }
  console.log(`\nTOTAL ${correct}/${total} = ${total ? Math.round((100 * correct) / total) : 0}%`);

  const dir = path.join(__dirname, "results");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `test-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`Details: ${file}`);
}

main().catch((err) => { console.error("Test failed:", err.message); process.exit(1); });
