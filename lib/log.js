// LOG
// Every event:        console (PM2 keeps it)  +  logs/service-YYYY-MM-DD.log
// Every saved email:  one JSON line in          logs/enquiries-YYYY-MM-DD.jsonl
//                     (what was extracted, what was saved, which enquiry it became)
// Every hour:        one JSON line in          logs/usage-YYYY-MM-DD.jsonl (CPU, RAM, time, tokens)
// Files older than LOG_KEEP_DAYS (default 30) are deleted once a day.

const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "logs");
const KEEP_DAYS = Number(process.env.LOG_KEEP_DAYS || 30);
fs.mkdirSync(DIR, { recursive: true });

// Server local time: "2026-12-09 14:03:22"
function now() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const today = () => now().slice(0, 10);

function write(level, message) {
  const line = `${now()} ${level.padEnd(5)} ${message}`;
  (level === "ERROR" ? console.error : console.log)(line);
  fs.appendFileSync(path.join(DIR, `service-${today()}.log`), line + "\n");
}

function enquiry(record) {
  fs.appendFileSync(path.join(DIR, `enquiries-${today()}.jsonl`), JSON.stringify({ time: now(), ...record }) + "\n");
}

function usage(record) {
  fs.appendFileSync(path.join(DIR, `usage-${today()}.jsonl`), JSON.stringify({ time: now(), ...record }) + "\n");
}

function deleteOldLogs() {
  const limit = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
  for (const file of fs.readdirSync(DIR)) {
    const full = path.join(DIR, file);
    if (fs.statSync(full).mtimeMs < limit) fs.unlinkSync(full);
  }
}

module.exports = {
  info: (msg) => write("INFO", msg),
  warn: (msg) => write("WARN", msg),
  error: (msg, err) => write("ERROR", err ? `${msg}: ${err.message || err}` : msg),
  enquiry,
  usage,
  deleteOldLogs,
};
