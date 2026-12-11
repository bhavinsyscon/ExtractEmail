// ENQUIRY EMAIL SERVICE
// Runs all the time. Every POLL_SECONDS:
//   for each active mailbox (tblEmailReaderConfiguration in DB_NAME)
//     read new emails (read-only)  ->  extract values (local model)  ->  create enquiry in DB_NAME
//
// Every email (also replies and forwards) becomes its own enquiry.
// If extraction fails the enquiry is still created with the email text, like the current service.
//
// Start:  node service.js          (or: pm2 start ecosystem.config.js)
// Test:   node service.js --once   (one round, then exit)

require("dotenv").config({ path: require("path").join(__dirname, ".env") });
const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const { simpleParser } = require("mailparser");
const log = require("./lib/log");
const { connect, mssql } = require("./lib/db");
const { loadMailboxes, isAllowedSender, fetchNew, markAsRead, loadState, saveState } = require("./lib/mailbox");
const { extractEnquiry, MODEL, keys } = require("./lib/extract");
const { saveEnquiry } = require("./lib/save");
const usage = require("./lib/usage");

const POLL_SECONDS = Number(process.env.POLL_SECONDS || 60);
const MAX_PER_ROUND = Number(process.env.MAX_EMAILS_PER_ROUND || 20); // per mailbox
const MAX_TRIES = 3; // a DB error on one email is retried this many rounds, then skipped
const MARK_AS_READ = process.env.MARK_AS_READ !== "0"; // mark an email as read once its enquiry is saved
const ONCE = process.argv.includes("--once");

let pool = null;
let stopping = false;
let wake = () => {}; // ends the wait between rounds early (on stop)
const failures = {}; // "<mailbox>:<uid>" -> failed attempts
const readFailures = {}; // "<mailbox>" -> mailbox reads failed in a row
const READ_FAILS_ALERT = 5; // log an ERROR when a mailbox fails this many rounds in a row

// Same body text the current service stores
function bodyText(parsed) {
  const text = parsed.text || (parsed.html ? cheerio.load(parsed.html).text() : "");
  return text.replace(/\n\s*\n/g, "\n").trim();
}

// Branch country decides import / export
async function branchOf(box) {
  const r = await pool.request().input("b", mssql.Int, box.companyBranchId).query(`
    SELECT b.countryId, c.name AS countryName, c.code AS countryCode
    FROM tblCompanyBranch b LEFT JOIN tblCountry c ON c.id = b.countryId WHERE b.id = @b`);
  return r.recordset[0] || null;
}

// One email -> one enquiry
async function processEmail(box, branch, uid, raw) {
  const u = await usage.startEmail();
  const parsed = await simpleParser(raw);
  const subject = parsed.subject || "";
  if (!isAllowedSender(box, parsed)) {
    log.info(`  uid ${uid} skipped, sender not in the allowed list: ${subject.slice(0, 80)}`);
    return null; // stays unread
  }
  const from = parsed.from?.text || "";
  const to = [].concat(parsed.to || []).map((a) => a.text).join(", ");
  const body = bodyText(parsed);
  const mail = {
    remarks: `Subject: ${subject}, Body: ${body}, From: ${from}, To: ${to}`, // same format as the current service
    from, subject, body,
    senderEmail: parsed.from?.value?.[0]?.address || "",
  };
  u.mark("parse");

  let x = null;
  try {
    x = await extractEnquiry(subject, body, from);
  } catch (err) {
    log.warn(`  uid ${uid} extraction failed (${err.message}), saving the enquiry without extracted values`);
  }
  u.mark("extract");

  const { id, enquiryNo, cols, updateError } = await saveEnquiry(pool, { box, branch, mail, values: x?.values ?? null });
  // From here the enquiry EXISTS: nothing below may throw, or the email would be retried and saved twice.
  try {
    if (updateError) log.error(`  uid ${uid} enquiry #${id} created, but the extracted values were NOT saved - fill them by hand`, updateError);
    await logSaved({ box, uid, parsed, subject, from, x, id, enquiryNo, cols, u });
  } catch (err) {
    log.error(`  uid ${uid} enquiry #${id} saved, but writing its log failed`, err);
  }
  return id; // saved
}

// Log lines for one saved email
async function logSaved({ box, uid, parsed, subject, from, x, id, enquiryNo, cols, u }) {
  const { _route, ...saved } = cols;
  u.mark("save");
  const used = await u.finish(x?.usage);
  usage.addEmail(used, !x);

  const found = x ? keys.filter((k) => x.values[k] != null).length : 0;
  log.info(`  uid ${uid} -> enquiry #${id} ${enquiryNo || ""} | ${found}/${keys.length} fields` +
           (x ? ` | ${x.ms} ms ${x.readMode} | ${_route}` : "") + ` | ${subject.slice(0, 70)}`);
  log.info(`    usage: total ${used.totalMs} ms (extract ${used.extractMs}, save ${used.saveMs})` +
           (x ? ` | tokens in/out ${x.usage.inTokens}/${x.usage.outTokens}, ${x.usage.calls} model call(s)` +
                (x.usage.loadMs > 1000 ? `, model load ${x.usage.loadMs} ms` : "") : "") +
           ` | AI cores ${used.aiCores ?? "-"} of ${used.cpuCount} | server CPU ${used.cpuPercent ?? "-"}% | RAM model ${used.modelRamMb ?? "-"} MB, free ${used.freeRamMb} MB`);
  log.enquiry({
    db: pool.config.database, mailbox: box.emailUserName, uid, messageId: parsed.messageId || null,
    date: parsed.date, from, subject, enquiryId: id, enquiryNo,
    extracted: x?.values ?? null,
    meta: x ? { model: MODEL, ms: x.ms, messages: x.messages, readMode: x.readMode, fromEarlier: x.fromEarlier, dropped: x.dropped } : { error: "extraction failed" },
    saved,
    usage: used,
  });
}

// One mailbox: read new emails, save each, remember progress after every email
async function processMailbox(box, state) {
  const name = box.emailUserName;
  const readStart = Date.now();
  const { position, emails, firstRun } = await fetchNew(box, state[name], MAX_PER_ROUND);
  const readMs = Date.now() - readStart;
  usage.addMailboxRead(readMs);
  if (firstRun) {
    state[name] = position;
    saveState(state);
    log.info(`${name}: first run, starting from now (UID ${position.lastUid}); older emails are ignored`);
    return;
  }
  if (!emails.length) return;

  log.info(`${name}: ${emails.length} new email(s) (mailbox read ${readMs} ms)`);
  const branch = await branchOf(box);
  for (const { uid, raw } of emails) {
    if (stopping) return;
    const key = `${name}:${uid}`;
    let enquiryId = null;
    try {
      enquiryId = await processEmail(box, branch, uid, raw); // null = skipped (sender not allowed)
    } catch (err) {
      failures[key] = (failures[key] || 0) + 1;
      usage.addError();
      if (failures[key] < MAX_TRIES) {
        log.error(`  uid ${uid} not saved (try ${failures[key]}/${MAX_TRIES}), retrying next round`, err);
        return; // stop here: this and later emails are tried again next round, in order
      }
      log.error(`  uid ${uid} SKIPPED after ${MAX_TRIES} failed tries - check this email by hand`, err);
    }
    delete failures[key];
    state[name] = { ...state[name], lastUid: uid };
    saveState(state);

    // Saved -> mark the email as read in the mailbox. If that fails the enquiry is still fine
    // (the email is not processed again); it only stays unread.
    if (enquiryId && MARK_AS_READ) {
      try {
        await markAsRead(box, [uid]);
        log.info(`    uid ${uid} marked as read`);
      } catch (err) {
        log.warn(`  uid ${uid} enquiry #${enquiryId} saved, but marking the email as read failed: ${err.message}`);
      }
    }
  }
}

async function round() {
  if (!pool?.connected) {
    pool = await connect();
    const db = (await pool.request().query("SELECT DB_NAME() AS name")).recordset[0].name;
    log.info(`Connected to database ${db} (${process.env.DB_HOST})`);
  }
  const state = loadState();
  const boxes = await loadMailboxes(pool);
  for (const box of boxes) {
    if (stopping) return;
    const name = box.emailUserName;
    try {
      await processMailbox(box, state);
      if (readFailures[name] >= READ_FAILS_ALERT) log.info(`${name}: mailbox reachable again`);
      readFailures[name] = 0;
    } catch (err) {
      // Gmail drops a connection now and then (ECONNRESET, login timeout). Nothing is lost: the next
      // round reads from the last saved email. Only many failures in a row are a real problem.
      readFailures[name] = (readFailures[name] || 0) + 1;
      usage.addError();
      if (readFailures[name] === READ_FAILS_ALERT) log.error(`${name}: mailbox read failed ${READ_FAILS_ALERT} times in a row - check the mailbox / password`, err);
      else log.warn(`${name}: mailbox read failed (${readFailures[name]} in a row, retrying next round): ${err.message}`);
    }
  }
}

// Only ONE copy may run: two copies would read the same email and create it twice.
const LOCK_FILE = path.join(__dirname, "state", "service.lock");
function takeLock() {
  try {
    const pid = Number(fs.readFileSync(LOCK_FILE, "utf8"));
    if (pid && pid !== process.pid) {
      process.kill(pid, 0); // throws if that process is gone
      return pid; // still running -> refuse
    }
  } catch {} // no lock file, or the old process is gone
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  process.on("exit", () => { try { if (fs.readFileSync(LOCK_FILE, "utf8") === String(process.pid)) fs.unlinkSync(LOCK_FILE); } catch {} });
  return null;
}

async function main() {
  const other = takeLock();
  if (other) {
    log.error(`Another copy is already running (process ${other}). Stop it first; not starting a second one.`);
    process.exit(1);
  }
  log.info(`Service started: DB ${process.env.DB_NAME}, model ${MODEL}, every ${POLL_SECONDS}s${ONCE ? " (one round)" : ""}`);
  log.info(`Machine: ${usage.machine()}`);
  let lastCleanup = 0;
  let lastHeartbeat = Date.now();
  while (!stopping) {
    const started = Date.now();
    try {
      await round();
    } catch (err) {
      log.error("Round failed (will retry)", err);
      usage.addError();
      try { await pool?.close(); } catch {}
      pool = null;
    }
    if (Date.now() - lastCleanup > 24 * 3600 * 1000) { log.deleteOldLogs(); lastCleanup = Date.now(); }
    // Every hour (and at the end of a --once run): usage summary
    if (ONCE || Date.now() - lastHeartbeat > 3600 * 1000) {
      const { line, record } = await usage.hourlySummary();
      log.info(line);
      log.usage(record);
      lastHeartbeat = Date.now();
    }
    if (ONCE) break;
    const wait = Math.max(5000, POLL_SECONDS * 1000 - (Date.now() - started));
    await new Promise((r) => { wake = r; setTimeout(r, wait); });
  }
  try { await pool?.close(); } catch {}
  log.info("Service stopped");
  process.exit(0);
}

// PM2 restart/stop: finish the current email, then exit cleanly
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) process.exit(1);
    log.info(`${sig} received, stopping after the current email`);
    stopping = true;
    wake();
  });
}
process.on("unhandledRejection", (err) => log.error("Unhandled error", err));

main();
