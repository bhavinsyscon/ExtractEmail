// EXTRACT
// Email (subject + body) -> 10 text/number values, using a small local model (Ollama, CPU only).
//
//   1. clean      strip headers, signatures, disclaimers, HTML leftovers; keep the last 3000 chars
//   2. thread     latest reply first; earlier messages only fill what the latest reply left empty
//   3. model      Ollama returns JSON that must match fields.json (no extra keys, enums enforced)
//   4. check      code removes values that are not really in the email or are clearly wrong
//
// Settings (.env): OLLAMA_URL, OLLAMA_MODEL, OLLAMA_KEEP_ALIVE, OWN_ADDRESS_WORDS

const fields = require("./fields.json");

const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const MODEL = process.env.OLLAMA_MODEL || "qwen3:1.7b";
// "-1" (always) must be sent as a number; "30m" as text
const KEEP_ALIVE = /^-?\d+$/.test(process.env.OLLAMA_KEEP_ALIVE || "") ? Number(process.env.OLLAMA_KEEP_ALIVE) : process.env.OLLAMA_KEEP_ALIVE || "30m";
const MAX_CHARS = 3000; // ~1000 tokens: fast on CPU, fits num_ctx 4096

// =============================== 1. CLEAN ===============================

// Lines that never hold enquiry data: reply headers, sign-offs, contact lines, legal footers.
const NOISE_LINES = [
  /^(from|to|cc|bcc)\s*:.*@/i, // "From: Name <a@b.com>" (keeps "To: Chennai")
  /^(sent|date)\s*:/i,
  /disclaimer|confidential|intended recipient|virus|unsubscribe|consider the environment/i,
  /^(thanks|thank you|regards|best regards|warm regards|kind regards|thanks & regards)[\s,.!]*$/i,
  /^(tel|phone|ph|mob|mobile|fax|web|website|e-?mail)\b\s*[:.]/i,
  /^(mob|mobile|tel)\s*no\b/i,
  /thank you for using|attention of the addressee|unauthori[sz]ed recipients|disclosed to third parties|standard trading conditions|exclude our liability|whatsoever nature|copy is available on request/i,
  /^(mtd|mto|gst|cin|udyam|pan)\s*no\b/i, // registration numbers
];

// Our own office addresses (from signatures) must never become origin/destination.
const OWN_ADDRESS = new RegExp(
  (process.env.OWN_ADDRESS_WORDS || "Ribblebank,Potters Lane,CBD Belapur")
    .split(",").map((w) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean).join("|") || "(?!)",
  "i"
);

function decodeEntities(text) {
  const named = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

function cleanEmail(subject, body) {
  const lines = decodeEntities(body || "")
    .replace(/<\/?[a-z][^>@]*>/gi, " ") // leftover HTML tags (not <a@b.com>)
    .replace(/\[cid:[^\]]*\]/gi, " ") // inline images
    .replace(/<mailto:[^>]*>/gi, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l && !NOISE_LINES.some((re) => re.test(l)));

  // Forwards repeat long lines (disclaimers, paragraphs): keep them once.
  // Short lines are kept: table cells like "3" or "2.0 tons" repeat legitimately.
  const seen = new Set();
  let text = lines.filter((l) => l.length < 40 || (!seen.has(l) && seen.add(l))).join("\n");

  if (text.length > MAX_CHARS) text = text.slice(-MAX_CHARS); // forwards: request is at the END
  return subject ? `Subject: ${subject}\n\n${text}` : text;
}

// Split a reply/forward chain into messages, NEWEST FIRST. A new (older) message starts at
// "From:" + "Sent:/Date:" within 3 lines, "-----Original/Forwarded message", or "On ... wrote:".
function splitThread(body) {
  const lines = String(body || "").split(/\r?\n/);
  const starts = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    const next3 = lines.slice(i + 1, i + 4).join(" ");
    if (
      (/^from:\s/i.test(line) && /(^|\s)(sent|date):\s/i.test(next3)) ||
      /^-{2,}\s*(original message|forwarded message)/i.test(line) ||
      (/^on\s/i.test(line) && /wrote:/i.test(line + " " + next3))
    ) starts.push(i);
  }
  const parts = [];
  let from = 0;
  for (const s of [...starts, lines.length]) {
    const part = lines.slice(from, s).join("\n").trim();
    if (part) parts.push(part);
    from = s;
  }
  return parts;
}

// ============================== 3. MODEL ===============================

function schema() {
  const properties = {};
  for (const f of fields) {
    const t = f.type === "enum" ? { type: "string", enum: f.values } : { type: f.type };
    properties[f.key] = { anyOf: [t, { type: "null" }] }; // null = not in the email
  }
  return { type: "object", properties, required: fields.map((f) => f.key) };
}

const PROMPT = [
  "You read freight enquiry emails and fill in the fields below.",
  "Use null when the email does not clearly state a value. Never guess.",
  "Copy place names and goods exactly as written in the email.",
  "Fields:",
  ...fields.map((f) => `- ${f.key}: ${f.desc}${f.values ? ` One of: ${f.values.join(", ")}.` : ""}`),
].join("\n");

async function askModel(text) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      think: MODEL.startsWith("qwen3") ? false : undefined, // no "thinking" text: much faster on CPU
      format: schema(),
      keep_alive: KEEP_ALIVE, // keep the model in RAM between emails
      options: {
        temperature: 0, num_ctx: 4096, num_predict: 256,
        // optional cap on CPU cores the model may use (empty = Ollama decides, usually all physical cores)
        ...(process.env.OLLAMA_NUM_THREAD ? { num_thread: Number(process.env.OLLAMA_NUM_THREAD) } : {}),
      },
      messages: [
        { role: "system", content: PROMPT },
        { role: "user", content: text },
      ],
    }),
    signal: AbortSignal.timeout(3 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const ms = (ns) => Math.round((ns || 0) / 1e6); // Ollama reports nanoseconds
  return {
    values: JSON.parse(data.message.content),
    ms: ms(data.total_duration),
    // what this call cost (for the usage logs)
    usage: {
      calls: 1,
      chars: text.length, // text sent to the model
      inTokens: data.prompt_eval_count || 0, // email + prompt read by the model
      outTokens: data.eval_count || 0, // JSON written by the model
      loadMs: ms(data.load_duration), // > 0 only when the model had to be loaded into RAM first
      readMs: ms(data.prompt_eval_duration), // reading the email
      writeMs: ms(data.eval_duration), // writing the answer
    },
  };
}

// Adds the usage of two model calls together
function addUsage(a, b) {
  const sum = {};
  for (const k of Object.keys(a)) sum[k] = a[k] + (b[k] || 0);
  return sum;
}

// ============================== 4. CHECK ===============================

const NOT_A_PLACE = /^(pol|pod|aol|aod|plr|fpd|origin|destination|tba|tbc|na|n\/a|nil|-)$/i;
const NOT_A_COMMODITY = /^(cargo|goods|general cargo|shipment|material|items?|box(es)?|cartons?|ctns?|pallets?|packages?|pkgs?|crates?|cases?|bags?|rolls?|drums?)$/i;
const COMPANY_NAME = /\b(ltd|limited|pvt|llp|llc|inc|gmbh|corporation|corp|enterprises|logistics)\b\.?/i;
const PACK_WORDS = "pkgs?|packages?|pallets?|plts?|cartons?|ctns?|boxes|cases|crates|bags|rolls|drums|pcs|pieces";
const WEIGHT_WORDS = "kgs?|kilos?|tons?|tonnes?|mts?|lbs";
const esc = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Removes wrong values in place. Returns a list like ["volumeCbm=25000"] for the log.
function check(values, text, from) {
  const plain = text.toLowerCase().replace(/,/g, ""); // "29,000" -> "29000"
  const inEmail = (s) => plain.includes(String(s).toLowerCase().replace(/,/g, "").trim());
  const dropped = [];
  const drop = (k) => { dropped.push(`${k}=${values[k]}`); values[k] = null; };
  const has = (re) => re.test(text);

  // Every value must really be in the email (stops made-up values).
  for (const f of fields) {
    const v = values[f.key];
    if (v == null) continue;
    if (f.type === "string") {
      const firstPart = String(v).split(/[,(\-\/]/)[0].trim(); // "Rochester KENT - ME2" -> "Rochester"
      if (NOT_A_PLACE.test(String(v).trim()) || String(v).includes("@")) drop(f.key);
      else if (!inEmail(v) && !(firstPart.length >= 3 && inEmail(firstPart))) drop(f.key);
    } else if ((f.type === "number" || f.key === "tradeTerms") && !inEmail(v)) drop(f.key);
  }

  // Places: never our own office address (comes from signatures).
  for (const k of ["origin", "destination"]) if (values[k] && OWN_ADDRESS.test(values[k])) drop(k);

  // Commodity: what the goods are - not a packing word, number, or company name.
  const c = values.commodity;
  if (c && (NOT_A_COMMODITY.test(c.trim()) || (c.match(/\d/g) || []).length >= c.replace(/\s/g, "").length / 3 ||
            COMPANY_NAME.test(c) || (/\s/.test(c.trim()) && String(from || "").toLowerCase().includes(c.trim().toLowerCase())))) drop("commodity"); // 2+ words found in the sender name = company

  // 0 is never a real weight / count / volume.
  for (const k of ["grossWeight", "packages", "volumeCbm"]) if (values[k] != null && Number(values[k]) <= 0) drop(k);

  // Packages: "1x40HC" is a container count, not packages.
  const p = values.packages;
  if (p != null && has(new RegExp(`\\b${esc(p)}\\s*[x×*]\\s*(20|40|45)`, "i")) &&
      !has(new RegExp(`\\b${esc(p)}\\s*(${PACK_WORDS})\\b|\\b(${PACK_WORDS})\\s*[-:=]?\\s*${esc(p)}\\b`, "i"))) drop("packages");

  // Weight: must not just be the carton count ("CTNS - 18" -> weight 18).
  const w = values.grossWeight;
  if (w != null && w === values.packages && !has(new RegExp(`\\b${esc(w)}\\s*(${WEIGHT_WORDS})\\b`, "i"))) drop("grossWeight");
  if (values.grossWeight == null && values.weightUnit != null) drop("weightUnit"); // unit alone means nothing

  // Volume only when the email talks about volume (otherwise it is usually the weight reused).
  if (values.volumeCbm != null && !has(/(?<![a-z])(cbm|m3|cu\.?\s?m)\b|m³|cubic/i)) drop("volumeCbm"); // also "1.28cbm"

  // FCL/LCL: decided by clear words, not by the model (it was often wrong). Sea only.
  const saysFcl = has(/\bfcl\b|\b\d{1,2}\s*[x×*]\s*(20|40|45)(?!\d)(?!\s*(cm|mm|m)\b)(?!\s*[x×*])|\b(20|40|45)\s*['’]?\s*(ft|hc|hq|gp|dv|ot|fr|rf|std|open top|flat rack|high cube)\b/i);
  const saysLcl = has(/\blcl\b/i);
  const loadType = values.mode !== "Sea" ? null : saysFcl && !saysLcl ? "FCL" : saysLcl && !saysFcl ? "LCL" : null;
  if (values.loadType !== loadType && values.loadType != null) dropped.push(`loadType=${values.loadType}`);
  values.loadType = loadType;

  return dropped;
}

// ============================== 2. THREAD (main) =======================

// Does the latest reply carry its own details, or is it just "FW: kindly quote" + signature?
const QUANTITY = /\b\d[\d.,]*\s*(kgs?|kilos?|tons?|mts?|cbm|m3|pkgs?|packages?|pallets?|plts?|cartons?|ctns?|boxes|crates|drums|rolls)\b|\b\d{1,2}\s*[x×*]\s*(20|40|45)/i;
const SHIPPING_TERMS = /\b(pol|pod|aol|aod|exw|fca|fob|cfr|cif|cpt|cip|dap|dpu|ddp|ddu|fcl|lcl|incoterms?|port of loading|port of discharge|pick ?up|gross weight|dimensions?)\b/gi;
function hasDetails(text) {
  const terms = new Set((text.match(SHIPPING_TERMS) || []).map((t) => t.toLowerCase()));
  return QUANTITY.test(text) || terms.size >= 2;
}

async function readOnce(subject, body, from) {
  const text = cleanEmail(subject, body);
  const { values, ms, usage } = await askModel(text);
  const dropped = check(values, text, from);
  return { values, dropped, ms, usage };
}

// subject, body, from (sender text, used to spot company names) -> result
async function extractEnquiry(subject, body, from) {
  const [latest, ...earlier] = splitThread(body);

  // Single email, or the latest reply is only a forward note: read everything in one go.
  // (old DB rows keep "Subject: ..., Body:" inside the body: ignore that part for this check)
  if (!earlier.length || !hasDetails(cleanEmail("", latest).replace(/^\s*Subject:[\s\S]*?,\s*Body:/i, ""))) {
    const r = await readOnce(subject, body, from);
    return { ...r, messages: 1 + earlier.length, readMode: "whole-thread", fromEarlier: [] };
  }

  // Latest reply has details: its values win; earlier messages only fill empty fields.
  const first = await readOnce(subject, latest, from);
  const values = first.values;
  const missing = fields.map((f) => f.key).filter((k) => values[k] == null);
  const result = { values, dropped: first.dropped, ms: first.ms, usage: first.usage, messages: 1 + earlier.length, readMode: "latest-first", fromEarlier: [] };
  if (!missing.length) return result;

  const second = await readOnce(subject, earlier.join("\n"), from);
  result.ms += second.ms;
  result.usage = addUsage(result.usage, second.usage);
  result.dropped.push(...second.dropped.map((d) => `earlier:${d}`));
  for (const k of missing) {
    if (k === "weightUnit" || second.values[k] == null) continue;
    values[k] = second.values[k];
    result.fromEarlier.push(k);
    if (k === "grossWeight") values.weightUnit = second.values.weightUnit ?? null; // unit from the same message
  }
  if (values.mode !== "Sea") values.loadType = null; // mode may have come from the other message
  return result;
}

module.exports = { extractEnquiry, cleanEmail, splitThread, MODEL, keys: fields.map((f) => f.key) };
