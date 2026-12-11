// SAVE
// Extracted values -> one new row in tblEnquiry of the database in .env (DB_NAME).
//
//   1. toColumns()      text -> master-data IDs (trade terms, ports, units, FCL/LCL, segment)
//   2. insert           spInsertEnquiry, same call as the current service (it creates the enquiry number)
//   3. update           fill the extracted columns on that new row
//
// All IDs are looked up in the connected database: nothing is hard-coded per database,
// so switching DB_NAME from sysconTE to Syscon needs no code change.

const { mssql } = require("./db");

const DEFAULT_USER_ID = Number(process.env.DEFAULT_USER_ID || 61); // createdBy when the sender is not a user

// ---- master data ----------------------------------------------------------------
const TRADE_TERM_CODE = { CFR: "CF" }; // CFR is stored as "CF"; others use the same code
const WEIGHT_UNIT_CODE = { KG: "KGS", TON: "MTS", LBS: "LBS" };
const LOAD_TYPE_NAME = { FCL: "FCL/FCL", LCL: "LCL/LCL" };
const PORT_TYPE = { Sea: 2383, Air: 2399 }; // SEA PORT, AIRPORT
// Spellings seen in emails that differ from tblPort names
const PORT_ALIAS = { GENOA: "GENOVA", "LA SPEZIE": "LA SPEZIA", NHAVASHEVA: "NHAVA SHEVA", JNPT: "NHAVA SHEVA", BOMBAY: "MUMBAI" };

async function masterId(pool, list, column, value) {
  if (!value) return null;
  const r = await pool.request()
    .input("list", mssql.NVarChar, list)
    .input("v", mssql.NVarChar, value)
    .query(`SELECT TOP 2 id FROM tblMasterData
            WHERE masterListName = @list AND clientId = 1 AND status = 1 AND ${column} = @v`);
  return r.recordset.length === 1 ? r.recordset[0].id : null; // none or ambiguous -> null
}

// "Mumbai Airport, India" -> { city: "MUMBAI", country: "India" }
function splitPlace(place) {
  const [first, ...rest] = String(place).split(",");
  let city = first
    .replace(/\(.*?\)/g, " ")
    .replace(/\b(air ?port|apt|sea ?port|port)\b/gi, " ")
    .split(/\s-\s|\//)[0] // "Nhava Sheva/Mundra" -> first one
    .replace(/\s+/g, " ").trim().toUpperCase();
  city = PORT_ALIAS[city] || city;
  return { city, country: rest.join(",").trim() || null };
}

// One port by name (+ country if written). Ambiguous or not found -> null (kept as address text).
async function findPort(pool, place, mode) {
  if (!place || !PORT_TYPE[mode]) return null;
  const { city, country } = splitPlace(place);
  if (city.length < 3) return null;
  const query = (name, startsWith) => pool.request()
    .input("n", mssql.NVarChar, name)
    .input("t", mssql.Int, PORT_TYPE[mode])
    .input("c", mssql.NVarChar, country)
    .query(`SELECT TOP 5 p.id, p.name, p.code, p.countryId
            FROM tblPort p LEFT JOIN tblCountry c ON c.id = p.countryId
            WHERE p.clientId = 1 AND p.portTypeId = @t
              AND ${startsWith ? "p.name LIKE @n + '%'" : "(p.name = @n OR p.name LIKE @n + ' %' OR p.name LIKE @n + ',%')"}
              AND (@c IS NULL OR c.name LIKE @c + '%' OR c.code = @c)
            ORDER BY CASE WHEN p.name = @n THEN 0 ELSE 1 END, LEN(p.name)`);

  for (const name of [...new Set([city, city.split(" ")[0]])]) {
    const rows = (await query(name, false)).recordset;
    const exact = rows.filter((p) => p.name.toUpperCase() === name);
    if (exact.length === 1) return exact[0];
    if (exact.length === 0 && rows.length === 1) return rows[0];
    if (rows.length) return null; // several candidates: leave it for a person
  }
  // Cut-off names ("Felix" -> FELIXSTOWE): accept only one clear match, 5+ letters typed
  if (city.length >= 5) {
    const rows = (await query(city, true)).recordset;
    if (rows.length === 1) return rows[0];
  }
  return null;
}

// Seen from the branch: cargo leaves the branch country = export, arrives = import,
// both ports known and neither in the branch country = cross trade.
// A place without a port match counts only when the other side is a port abroad
// (e.g. Shanghai -> "Manchester, UK" for the UK branch = import).
function direction(e, pol, pod, branch) {
  if (!branch?.countryId) return null;
  if (pol?.countryId === branch.countryId) return "export";
  if (pod?.countryId === branch.countryId) return "import";
  const names = [branch.countryName, branch.countryCode === "GB" ? "UK|U\\.K\\.|England|Great Britain" : null].filter(Boolean);
  const inBranchCountry = (place) => place && new RegExp(`\\b(${names.join("|")})\\b`, "i").test(place);
  if (pol && !pod && inBranchCountry(e.destination)) return "import";
  if (pod && !pol && inBranchCountry(e.origin)) return "export";
  if (pol && pod) return "cross";
  return null;
}

// Business segment (tblBusinessSegment): mode + direction.
// Direction unknown -> the plain default the current service uses (1 sea, 2 air, 21 LCL).
function segmentId(mode, loadType, dir, body) {
  if (!mode) {
    // model gave no mode: simple keywords, like the current service
    if (/\blcl\b/i.test(body)) return 21;
    if (/\bair\b/i.test(body)) return 2;
    if (/\b(sea|ocean)\b/i.test(body)) return 1;
    return null;
  }
  if (mode === "Road") return 7;
  if (mode === "Air") return { export: 2, import: 4, cross: 6 }[dir] ?? 2;
  if (loadType === "LCL") return { export: 21, import: 22, cross: 5 }[dir] ?? 21;
  return { export: 1, import: 3, cross: 5 }[dir] ?? 1;
}

// ---- 1. text -> column values -----------------------------------------------------
// e = extracted values (or null if extraction failed), branch = { countryId, countryName, countryCode }
async function toColumns(pool, e, branch, body) {
  if (!e) return { businessSegmentId: segmentId(null, null, null, body) };
  const pol = await findPort(pool, e.origin, e.mode);
  const pod = await findPort(pool, e.destination, e.mode);
  const dir = direction(e, pol, pod, branch);
  return {
    businessSegmentId: segmentId(e.mode, e.loadType, dir, body),
    tradeTermsId: await masterId(pool, "tblTradeTerms", "code", TRADE_TERM_CODE[e.tradeTerms] || e.tradeTerms),
    polId: pol?.id ?? null,
    podId: pod?.id ?? null,
    pickupAddress: e.origin && !pol ? String(e.origin).slice(0, 500) : null, // no port match: keep the text
    deliveryAddress: e.destination && !pod ? String(e.destination).slice(0, 500) : null,
    cargoWt: e.grossWeight,
    wtUnitId: await masterId(pool, "tblUnit", "code", WEIGHT_UNIT_CODE[e.weightUnit]),
    noOfPackages: e.packages,
    commodity: e.commodity ? String(e.commodity).slice(0, 100) : null,
    containerStatusId: await masterId(pool, "tblContainerStatus", "name", LOAD_TYPE_NAME[e.loadType]),
    volume: e.volumeCbm,
    volumeUnitId: e.volumeCbm != null ? await masterId(pool, "tblUnit", "code", "CBM") : null,
    // for the log only
    _route: `${pol ? `${pol.name} (${pol.code})` : e.origin || "-"} -> ${pod ? `${pod.name} (${pod.code})` : e.destination || "-"} [${dir || "direction unknown"}]`,
  };
}

// ---- 2. insert (spInsertEnquiry, as the current service does) ----------------------
let spParams = null; // parameters the connected DB's spInsertEnquiry accepts (Syscon has 2 more than sysconTE)

async function insertEnquiry(pool, { box, remarks, from, subject, senderEmail, businessSegmentId }) {
  if (!spParams) {
    const r = await pool.request().query(
      "SELECT name FROM sys.parameters WHERE object_id = OBJECT_ID('dbo.spInsertEnquiry')");
    spParams = new Set(r.recordset.map((p) => p.name.toLowerCase()));
  }
  const user = await pool.request()
    .input("e", mssql.NVarChar(320), senderEmail || "")
    .query("SELECT TOP (1) id FROM tblUser WHERE LOWER(LTRIM(RTRIM(emailId))) = LOWER(@e)");
  const now = new Date();
  const emailFrom = String(from || "").slice(0, 500);
  const emailSubject = String(subject || "").slice(0, 500);
  // highest id before the insert: the new row is searched only above it (fast, primary key)
  const before = (await pool.request().query("SELECT ISNULL(MAX(id), 0) AS id FROM tblEnquiry")).recordset[0].id;

  const req = pool.request()
    .input("remarks", mssql.NVarChar, remarks)
    .input("companyId", mssql.Int, box.companyId)
    .input("companyBranchId", mssql.Int, box.companyBranchId)
    .input("clientId", mssql.Int, Number(box.clientId))
    .input("businessSegmentId", mssql.Int, businessSegmentId)
    .input("enquiryDate", mssql.DateTime, now)
    .input("createdBy", mssql.Int, user.recordset[0]?.id ?? DEFAULT_USER_ID)
    .input("createdDate", mssql.DateTime, now);
  if (spParams.has("@emailfrom")) req.input("emailFrom", mssql.NVarChar(500), emailFrom);
  if (spParams.has("@emailsubject")) req.input("emailSubject", mssql.NVarChar(500), emailSubject);
  await req.execute("spInsertEnquiry");

  // The SP does not return the new id: find the row we just inserted.
  const r = await pool.request()
    .input("before", mssql.Int, before)
    .input("r", mssql.NVarChar, remarks)
    .input("b", mssql.Int, box.companyBranchId)
    .input("c", mssql.Int, Number(box.clientId))
    .query(`SELECT TOP 1 id FROM tblEnquiry
            WHERE id > @before AND companyBranchId = @b AND clientId = @c AND remarks = @r
            ORDER BY id DESC`);
  const id = r.recordset[0]?.id;
  if (!id) throw new Error("enquiry inserted but its row was not found");
  return { id, emailFrom, emailSubject };
}

// ---- 3. fill the extracted columns ----------------------------------------------------
// COALESCE: an empty value never overwrites what the row already has.
async function updateEnquiry(pool, id, c, emailFrom, emailSubject) {
  const r = await pool.request()
    .input("id", mssql.Int, id)
    .input("emailFrom", mssql.NVarChar(500), emailFrom)
    .input("emailSubject", mssql.NVarChar(500), emailSubject)
    .input("businessSegmentId", mssql.Int, c.businessSegmentId)
    .input("tradeTermsId", mssql.Int, c.tradeTermsId ?? null)
    .input("polId", mssql.Int, c.polId ?? null)
    .input("podId", mssql.Int, c.podId ?? null)
    .input("pickupAddress", mssql.NVarChar(500), c.pickupAddress ?? null)
    .input("deliveryAddress", mssql.NVarChar(500), c.deliveryAddress ?? null)
    .input("cargoWt", mssql.Decimal(18, 3), c.cargoWt ?? null)
    .input("wtUnitId", mssql.Int, c.wtUnitId ?? null)
    .input("noOfPackages", mssql.Int, c.noOfPackages ?? null)
    .input("commodity", mssql.NVarChar(100), c.commodity ?? null)
    .input("containerStatusId", mssql.Int, c.containerStatusId ?? null)
    .input("volume", mssql.Decimal(18, 3), c.volume ?? null)
    .input("volumeUnitId", mssql.Int, c.volumeUnitId ?? null)
    .query(`
      UPDATE tblEnquiry SET
        emailFrom         = COALESCE(emailFrom, @emailFrom),
        emailSubject      = COALESCE(emailSubject, @emailSubject),
        businessSegmentId = COALESCE(@businessSegmentId, businessSegmentId),
        tradeTermsId      = COALESCE(@tradeTermsId, tradeTermsId),
        polId             = COALESCE(@polId, polId),
        podId             = COALESCE(@podId, podId),
        pickupAddress     = COALESCE(@pickupAddress, pickupAddress),
        deliveryAddress   = COALESCE(@deliveryAddress, deliveryAddress),
        cargoWt           = COALESCE(@cargoWt, cargoWt),
        wtUnitId          = COALESCE(@wtUnitId, wtUnitId),
        noOfPackages      = COALESCE(@noOfPackages, noOfPackages),
        commodity         = COALESCE(@commodity, commodity),
        containerStatusId = COALESCE(@containerStatusId, containerStatusId),
        volume            = COALESCE(@volume, volume),
        volumeUnitId      = COALESCE(@volumeUnitId, volumeUnitId)
      WHERE id = @id;
      SELECT enquiryNo FROM tblEnquiry WHERE id = @id;`);
  return r.recordset[0]?.enquiryNo ?? null;
}

// One call for the service: values (may be null) -> new enquiry. Returns { id, enquiryNo, cols, updateError }.
// An error BEFORE the insert is thrown (the service retries the email).
// An error AFTER the insert is returned, not thrown: the enquiry exists, a retry would create it twice.
async function saveEnquiry(pool, { box, branch, mail, values }) {
  const cols = await toColumns(pool, values, branch, mail.body);
  const { id, emailFrom, emailSubject } = await insertEnquiry(pool, { box, ...mail, businessSegmentId: cols.businessSegmentId });
  try {
    const enquiryNo = await updateEnquiry(pool, id, cols, emailFrom, emailSubject);
    return { id, enquiryNo, cols, updateError: null };
  } catch (err) {
    return { id, enquiryNo: null, cols, updateError: err };
  }
}

module.exports = { saveEnquiry, toColumns, findPort, direction, segmentId };
