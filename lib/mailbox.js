// MAILBOX
// Reads NEW emails:
//   - reading opens the inbox READ-ONLY; emails are never moved or deleted.
//   - "new" = UID higher than the last one we processed. That number is kept per mailbox
//     in state/mailboxes.json, so the service never depends on the read/unread flag.
//   - markAsRead(): AFTER an email's enquiry is saved, it is marked as read in the mailbox
//     (MARK_AS_READ=0 in .env turns this off). Emails that were skipped or failed stay unread.
//   - First time a mailbox is seen: we only note where the inbox is NOW and start from there
//     (old emails are not turned into enquiries).

const fs = require("fs");
const path = require("path");
const Imap = require("node-imap");

const STATE_FILE = path.join(__dirname, "..", "state", "mailboxes.json");
const TIMEOUT_MS = 2 * 60 * 1000; // one mailbox read must finish within 2 minutes

// ---- remembered position per mailbox: { "<mailbox>": { uidValidity, lastUid } } ----
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state, null, 2));
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE); // write-then-rename: never a half-written file
}

// ---- active mailboxes, from the same table the current service uses ----
async function loadMailboxes(pool) {
  const r = await pool.request().query(`
    SELECT emailUserName, emailPassword, emailHost, emailPort, emailTls,
           clientId, companyId, companyBranchId, readEmailsFrom
    FROM tblEmailReaderConfiguration
    WHERE ISNULL(status, 0) = 1
    ORDER BY id`);
  return r.recordset;
}

// Empty "read emails from" list = everyone allowed (same rule as index.js).
function isAllowedSender(box, parsed) {
  const allowed = String(box.readEmailsFrom || "")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return true;
  return (parsed.from?.value || []).some((a) => allowed.includes(String(a.address).toLowerCase()));
}

// Returns { position, emails: [{ uid, raw }] } - emails oldest first, at most `max`.
// position = { uidValidity, lastUid } to remember when there was nothing to read yet (first run).
function fetchNew(box, saved, max) {
  return new Promise((resolve, reject) => {
    const host = box.emailHost || "imap.gmail.com";
    const imap = new Imap({
      user: box.emailUserName,
      password: box.emailPassword,
      host,
      port: Number(box.emailPort || 993),
      tls: box.emailTls !== false,
      tlsOptions: { servername: host },
      connTimeout: 30000,
      authTimeout: 30000,
    });
    const emails = [];
    let result = null;
    const timer = setTimeout(() => { imap.destroy(); reject(new Error("mailbox timeout")); }, TIMEOUT_MS);
    const fail = (err) => { clearTimeout(timer); imap.destroy(); reject(err); };

    imap.once("ready", () => {
      imap.openBox("INBOX", true /* READ-ONLY */, (err, inbox) => {
        if (err) return fail(err);

        // First run, or the server renumbered the mailbox: start from "now".
        if (!saved || saved.uidValidity !== inbox.uidvalidity) {
          const start = (lastUid) => {
            result = { position: { uidValidity: inbox.uidvalidity, lastUid }, emails, firstRun: true };
            imap.end();
          };
          if (inbox.uidnext > 0) return start(inbox.uidnext - 1);
          // server did not say where the inbox is: take the newest email's UID
          return imap.search(["ALL"], (err, uids) => (err ? fail(err) : start(uids.length ? Math.max(...uids) : 0)));
        }

        imap.search([["UID", `${saved.lastUid + 1}:*`]], (err, uids) => {
          if (err) return fail(err);
          // "N:*" also returns the newest email when nothing is new: keep only UIDs above lastUid
          const todo = uids.filter((u) => u > saved.lastUid).sort((a, b) => a - b).slice(0, max);
          result = { position: saved, emails, firstRun: false };
          if (!todo.length) return imap.end();

          const f = imap.fetch(todo, { bodies: "", markSeen: false }); // never marks as read
          f.on("message", (msg) => {
            const chunks = [];
            let uid = null;
            msg.on("body", (stream) => stream.on("data", (c) => chunks.push(c)));
            msg.once("attributes", (a) => (uid = a.uid));
            msg.once("end", () => emails.push({ uid, raw: Buffer.concat(chunks) }));
          });
          f.once("error", fail);
          f.once("end", () => imap.end());
        });
      });
    });
    imap.once("error", fail);
    imap.once("end", () => {
      clearTimeout(timer);
      emails.sort((a, b) => a.uid - b.uid);
      resolve(result || { position: saved, emails, firstRun: false });
    });
    imap.connect();
  });
}

// Mark emails as read (\Seen). Only the read flag changes; nothing is moved or deleted.
function markAsRead(box, uids) {
  return new Promise((resolve, reject) => {
    if (!uids.length) return resolve();
    const host = box.emailHost || "imap.gmail.com";
    const imap = new Imap({
      user: box.emailUserName,
      password: box.emailPassword,
      host,
      port: Number(box.emailPort || 993),
      tls: box.emailTls !== false,
      tlsOptions: { servername: host },
      connTimeout: 30000,
      authTimeout: 30000,
    });
    const timer = setTimeout(() => { imap.destroy(); reject(new Error("mailbox timeout")); }, TIMEOUT_MS);
    const fail = (err) => { clearTimeout(timer); imap.destroy(); reject(err); };

    imap.once("ready", () => {
      imap.openBox("INBOX", false /* read-write, needed to set the flag */, (err) => {
        if (err) return fail(err);
        imap.addFlags(uids, "\\Seen", (err) => (err ? fail(err) : imap.end()));
      });
    });
    imap.once("error", fail);
    imap.once("end", () => { clearTimeout(timer); resolve(); });
    imap.connect();
  });
}

module.exports = { loadMailboxes, isAllowedSender, fetchNew, markAsRead, loadState, saveState };
