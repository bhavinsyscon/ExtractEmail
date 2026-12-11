// USAGE - how much time, CPU and memory the email extraction uses.
// Written to the logs so decisions (bigger server? other model? more mailboxes?) can use real numbers.
//
//   per email  -> "usage" block in logs/enquiries-*.jsonl
//   every hour -> one summary line in logs/service-*.log  +  one JSON line in logs/usage-*.jsonl
//
// AI cores = CPU time used by the Ollama processes / time passed. E.g. 60 CPU-seconds in 10 s = 6 cores.
//   Read from /proc on Linux, from Get-Process on Windows. null when Ollama runs in another
//   container (Docker): then serverCores (whole server) is the figure to use, the model is most of it.
// CPU % and free RAM are for the WHOLE server (they include the Ollama model, which runs in
// its own process). Service RAM is this Node process only. Model RAM comes from Ollama itself.

const os = require("os");
const fs = require("fs");
const { execFile } = require("child_process");

const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const mb = (bytes) => Math.round(bytes / 1024 / 1024);

// ---- measurements -----------------------------------------------------------

// CPU counters of the whole machine; compare two snapshots to get "busy %" in between
function cpuSnapshot() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += Object.values(c.times).reduce((a, b) => a + b, 0);
  }
  return { idle, total };
}
function cpuPercent(from, to) {
  const total = to.total - from.total;
  return total > 0 ? Math.round(100 * (1 - (to.idle - from.idle) / total)) : null;
}

function memory() {
  return {
    serviceRamMb: mb(process.memoryUsage().rss), // this Node process
    freeRamMb: mb(os.freemem()), // whole server
    totalRamMb: mb(os.totalmem()),
  };
}

// RAM the loaded model takes inside Ollama (null if Ollama does not answer within 3 s)
async function modelRamMb() {
  try {
    const res = await fetch(`${OLLAMA_URL}/api/ps`, { signal: AbortSignal.timeout(3000) });
    const models = (await res.json()).models || [];
    return models.length ? mb(models.reduce((a, m) => a + (m.size || 0), 0)) : 0;
  } catch {
    return null;
  }
}

// Process names of Ollama: the server, and the runner that does the model work
// ("llama-server" in new versions, "ollama_llama_server" in older ones; Linux cuts names at 15 chars).
const OLLAMA_NAMES = ["ollama", "llama-server", "ollama_llama_server", "ollama_llama_se"];

// CPU-seconds used so far per Ollama process: { pid: seconds }. null if not visible.
// Per process, because Ollama restarts its runner when the model (re)loads.
function ollamaCpuSeconds() {
  if (process.platform === "linux") {
    const byPid = {};
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if (!OLLAMA_NAMES.includes(fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim())) continue;
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        byPid[pid] = (Number(f[11]) + Number(f[12])) / 100; // utime + stime, in 1/100 s
      } catch {} // process ended meanwhile
    }
    return Promise.resolve(Object.keys(byPid).length ? byPid : null);
  }
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("powershell", ["-NoProfile", "-Command",
        `Get-Process -Name ${OLLAMA_NAMES.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.CPU)" }`],
        { timeout: 5000, windowsHide: true },
        (err, out) => {
          const byPid = {};
          for (const line of String(out || "").trim().split(/\r?\n/)) {
            const [pid, sec] = line.trim().split(/\s+/);
            if (pid && sec) byPid[pid] = Number(sec);
          }
          // (PowerShell reports an error when one of the names does not exist: use the output anyway)
          resolve(Object.keys(byPid).length ? byPid : null);
        });
    });
  }
  return Promise.resolve(null);
}

// CPU-seconds used between two readings. A process that started in between counts in full.
function cpuUsedBetween(before, after) {
  if (!before || !after) return null;
  let sum = 0;
  for (const [pid, sec] of Object.entries(after)) sum += Math.max(0, sec - (before[pid] || 0));
  return sum;
}

// cores in use = CPU-seconds / seconds passed (1 decimal)
const cores = (cpuSec, ms) => (cpuSec == null || ms <= 0 ? null : Math.max(0, Math.round((10 * cpuSec) / (ms / 1000)) / 10));
const serverCores = (percent) => (percent == null ? null : Math.round((percent * os.cpus().length) / 10) / 10);

// Fixed facts about the machine, logged once at start
function machine() {
  const cpus = os.cpus();
  return `${cpus.length} CPU (${(cpus[0]?.model || "?").trim()}), RAM ${(os.totalmem() / 1024 ** 3).toFixed(1)} GB, ` +
         `Node ${process.version}, ${os.platform()}, AI threads ${process.env.OLLAMA_NUM_THREAD || "not limited (Ollama decides)"}`;
}

// ---- per email ----------------------------------------------------------------
// const u = await startEmail(); ... u.mark("extract"); ... u.mark("save"); const usage = await u.finish(modelUsage)
async function startEmail() {
  const ai0 = await ollamaCpuSeconds();
  const t0 = Date.now();
  const cpu0 = cpuSnapshot();
  let last = t0;
  const steps = {};
  return {
    mark(step) { const now = Date.now(); steps[`${step}Ms`] = now - last; last = now; },
    async finish(model) {
      const totalMs = Date.now() - t0;
      const percent = cpuPercent(cpu0, cpuSnapshot());
      const ai1 = await ollamaCpuSeconds();
      const aiCpuSec = cpuUsedBetween(ai0, ai1);
      return {
        totalMs, // whole email: parse + extract + save
        ...steps, // parseMs, extractMs, saveMs
        aiCores: cores(aiCpuSec, steps.extractMs || totalMs), // cores the model used while extracting
        aiCpuSec: aiCpuSec == null ? null : Math.round(aiCpuSec * 10) / 10,
        cpuPercent: percent, // server CPU busy while this email was handled
        serverCores: serverCores(percent), // the same, as cores (out of cpuCount)
        cpuCount: os.cpus().length,
        ...memory(),
        modelRamMb: await modelRamMb(),
        model: model || null, // calls, chars, inTokens, outTokens, loadMs, readMs, writeMs
      };
    },
  };
}

// ---- hourly summary -------------------------------------------------------------
let hour = { started: Date.now(), cpu: cpuSnapshot(), ai: null, emails: [], failedExtractions: 0, errors: 0, mailboxReads: [] };
ollamaCpuSeconds().then((s) => (hour.ai = s));

function addEmail(usage, extractionFailed) {
  hour.emails.push(usage);
  if (extractionFailed) hour.failedExtractions++;
}
const addError = () => hour.errors++;
const addMailboxRead = (ms) => hour.mailboxReads.push(ms);

const avg = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null);
const avgDecimal = (list) => (list.length ? Math.round((10 * list.reduce((a, b) => a + b, 0)) / list.length) / 10 : null);
const max = (list) => (list.length ? Math.max(...list) : null);

// Returns { line, record } and starts a new hour
async function hourlySummary() {
  const e = hour.emails;
  const aiNow = await ollamaCpuSeconds();
  const extract = e.map((u) => u.extractMs).filter((v) => v != null);
  const inTok = e.map((u) => u.model?.inTokens).filter((v) => v != null);
  const outTok = e.map((u) => u.model?.outTokens).filter((v) => v != null);
  const record = {
    type: "hourly",
    minutes: Math.round((Date.now() - hour.started) / 60000),
    emails: e.length,
    failedExtractions: hour.failedExtractions,
    errors: hour.errors,
    extractMsAvg: avg(extract),
    extractMsMax: max(extract),
    totalMsAvg: avg(e.map((u) => u.totalMs)),
    modelCalls: e.reduce((a, u) => a + (u.model?.calls || 0), 0),
    modelLoads: e.filter((u) => u.model?.loadMs > 1000).length, // model had to be loaded again (was unloaded)
    inTokensAvg: avg(inTok),
    outTokensAvg: avg(outTok),
    aiCoresAvgWhileExtracting: avgDecimal(e.map((u) => u.aiCores).filter((v) => v != null)),
    aiCoresMax: max(e.map((u) => u.aiCores).filter((v) => v != null)),
    aiCoresHour: cores(cpuUsedBetween(hour.ai, aiNow), Date.now() - hour.started), // average over the hour
    cpuCount: os.cpus().length,
    cpuPercentHour: cpuPercent(hour.cpu, cpuSnapshot()), // server CPU busy over the whole hour
    cpuPercentWhileExtracting: avg(e.map((u) => u.cpuPercent).filter((v) => v != null)),
    mailboxReadMsAvg: avg(hour.mailboxReads),
    ...memory(),
    modelRamMb: await modelRamMb(),
  };
  const s = (v, unit = "") => (v == null ? "-" : `${v}${unit}`);
  const line =
    `Hourly usage: ${record.emails} email(s), ${record.failedExtractions} extraction failure(s), ${record.errors} error(s) | ` +
    `extract avg ${s(record.extractMsAvg, " ms")} max ${s(record.extractMsMax, " ms")} | ` +
    `tokens in/out avg ${s(record.inTokensAvg)}/${s(record.outTokensAvg)} | ` +
    `AI cores avg ${s(record.aiCoresAvgWhileExtracting)} max ${s(record.aiCoresMax)} of ${record.cpuCount} (hour avg ${s(record.aiCoresHour)}) | ` +
    `server CPU hour ${s(record.cpuPercentHour, "%")}, while extracting ${s(record.cpuPercentWhileExtracting, "%")} | ` +
    `RAM service ${record.serviceRamMb} MB, model ${s(record.modelRamMb, " MB")}, free ${record.freeRamMb}/${record.totalRamMb} MB`;
  hour = { started: Date.now(), cpu: cpuSnapshot(), ai: aiNow, emails: [], failedExtractions: 0, errors: 0, mailboxReads: [] };
  return { line, record };
}

module.exports = { machine, startEmail, addEmail, addError, addMailboxRead, hourlySummary };
