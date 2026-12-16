import { randomUUID } from "node:crypto";
import { isObservationAdmin, verifySameOrigin } from "../lib/observation-auth.mjs";
import { validateEvaluationDetails } from "../lib/observation-evaluation.mjs";
import { resolveArchivedObservation } from "../lib/observation-archive.mjs";
import {middletonComparison,snapshotEvidence} from "../lib/observation-comparison.mjs";
import { observationStore } from "../lib/observation-store.mjs";

import observationTime from '../../observation-time.js';
import { isObservationSlot, readObservationSlot } from '../lib/observation-slots.mjs';

const SCHEMA_VERSION = 3;
const DUPLICATE_WINDOW_MS = 3 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const DAILY_OBSERVATION_LIMIT = 3;
const jsonHeaders = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const send = (status, body, extraHeaders = {}) => new Response(JSON.stringify(body), { status, headers: { ...jsonHeaders, ...extraHeaders } });
const LOCATIONS = { seaford: "Seaford", middleton: "Middleton" };

function locationFromSlug(value) {
  return LOCATIONS[String(value || "seaford").toLowerCase()] || LOCATIONS.seaford;
}

function validatedSnapshotLocation(snapshot) {
  const requested = cleanText(snapshot?.location, 40).toLowerCase();
  const match = Object.values(LOCATIONS).find(location => location.toLowerCase() === requested);
  if (!match) throw new Error("Choose Seaford or Middleton before saving");
  return match;
}

function finiteNumber(value, min, max) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

function cleanText(value, max = 500) {
  return String(value || "").trim().slice(0, max);
}

function validateObservedAt(value, maxAgeMs = null) {
  if(!/Z$|[+-]\d\d:\d\d$/.test(value||""))throw new Error("Observation timestamps must include UTC or an explicit offset");
  const timestamp = new Date(value);
  const time = timestamp.getTime();
  if (!Number.isFinite(time)) throw new Error("Choose a valid observation time");
  const age = Date.now() - time;
  if (age < -MAX_FUTURE_SKEW_MS) throw new Error("The observation time cannot be in the future");
  if (maxAgeMs == null ? !observationTime.withinObservationWindow(time) : age > maxAgeMs) {
    throw new Error("Choose an observation time from today or the previous three Adelaide dates");
  }
  return timestamp.toISOString();
}

function validateSnapshotTime(snapshot, observedAt) {
  const snapshotTime = new Date(snapshot?.observedAt).getTime();
  if (!Number.isFinite(snapshotTime) || Math.abs(snapshotTime - new Date(observedAt).getTime()) > 2 * 60 * 1000) {
    throw new Error("The forecast conditions do not match the chosen observation time. Choose the time again.");
  }
  const distance = Number(snapshot?.forecastDistanceMinutes);
  if (Number.isFinite(distance) && distance > 90) throw new Error("No matching forecast is available for that observation time");
}

function cleanJson(value, depth = 0) {
  if (depth > 8 || value == null) return value == null ? null : undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.slice(0, 2000);
  if (Array.isArray(value)) return value.slice(0, 80).map(item => cleanJson(item, depth + 1)).filter(item => item !== undefined);
  if (typeof value !== "object") return undefined;
  const output = {};
  for (const [rawKey, rawValue] of Object.entries(value).slice(0, 220)) {
    const key = String(rawKey).slice(0, 100);
    if (["__proto__", "prototype", "constructor"].includes(key)) continue;
    const cleaned = cleanJson(rawValue, depth + 1);
    if (cleaned !== undefined) output[key] = cleaned;
  }
  return output;
}

async function listObservations(store, location = null) {
  const listing = await store().list({ prefix: "observations/" });
  const records = await Promise.all((listing.blobs || []).slice(0, 1000).map(entry => store().get(entry.key, { type: "json", consistency: "strong" })));
  return records.filter(record => record && (!location || record.location === location)).sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt)));
}

function milestoneProgress(count) {
  const milestones = [30, 60, 100];
  const reached = milestones.filter(value => count >= value);
  const next = milestones.find(value => count < value) || null;
  return { count, reached, next, remaining: next == null ? 0 : next - count };
}

function adelaideDateKey(value) {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Adelaide", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(value));
  const part = type => parts.find(item => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function collectionProgress(records) {
  const todayKey = adelaideDateKey(new Date());
  const todayCount = records.filter(record => adelaideDateKey(record.observedAt) === todayKey).length;
  const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);
  const last30DaysCount = records.filter(record => new Date(record.observedAt).getTime() >= thirtyDaysAgo).length;
  return {
    dailyLimit: DAILY_OBSERVATION_LIMIT,
    todayCount,
    todayRemaining: Math.max(0, DAILY_OBSERVATION_LIMIT - todayCount),
    last30DaysCount,
    thirtyDayCapacity: DAILY_OBSERVATION_LIMIT * 30
  };
}

function csvCell(value) {
  let text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function csvExport(records) {
  const columns = [
    ["id", record => record.id], ["observed_at_utc", record => record.observedAt], ["created_at_utc", record => record.createdAt], ["timezone", record => record.timezone],
    ["location", record => record.location], ["actual_ft", record => record.actualFt], ["predicted_ft", record => record.predictedFt],
    ["error_ft_actual_minus_predicted", record => record.errorFt], ["condition", record => record.condition], ["note", record => record.note],
    ["calculation_version", record => record.calculationVersion], ["forecast_time", record => record.snapshot?.forecastTime],
    ["swell_height_m", record => record.snapshot?.activeDriver?.heightM], ["swell_direction_deg", record => record.snapshot?.activeDriver?.directionDeg],
    ["swell_period_s", record => record.snapshot?.activeDriver?.periodS], ["wind_speed_kmh", record => record.snapshot?.windContext?.speedKmh ?? record.snapshot?.wind?.wind_speed_10m],
    ["wind_direction_deg", record => record.snapshot?.windContext?.directionDeg ?? record.snapshot?.wind?.wind_direction_10m], ["wind_direction_compass", record => record.snapshot?.windContext?.directionCompass],
    ["wind_direction_name", record => record.snapshot?.windContext?.directionName], ["wind_strength", record => record.snapshot?.windContext?.strength],
    ["tide_height_m", record => record.snapshot?.tide?.heightM], ["tide_stage", record => record.snapshot?.tide?.stage],
    ["tide_movement", record => record.snapshot?.tide?.movement], ["tide_position", record => record.snapshot?.tide?.positionLabel],
    ["tide_minutes_to_next", record => record.snapshot?.tide?.minutesToNext], ["tide_minutes_since_previous", record => record.snapshot?.tide?.minutesSincePrevious],
    ["tide_cycle_progress_pct", record => record.snapshot?.tide?.cycleProgressPct], ["next_tide_type", record => record.snapshot?.tide?.after?.type],
    ["next_tide_time", record => record.snapshot?.tide?.after?.time], ["tide_range_m", record => record.snapshot?.tide?.rangeM],
    ["tide_range_class", record => record.snapshot?.tide?.rangeClass], ["tide_range_label", record => record.snapshot?.tide?.rangeLabel],
    ["weather_code", record => record.snapshot?.weather?.weatherCode],
    ["temperature_c", record => record.snapshot?.weather?.temperatureC], ["calculation_snapshot_json", record => record.snapshot],
    ["evaluation_details_json", record => record.evaluationDetails], ["evaluation_provenance_json", record => record.snapshot?.evaluationProvenance], ["validation_status", record => record.validationStatus], ["forecast_evidence_status", record => record.forecastEvidence?.status || "not-verified-legacy"], ["forecast_evidence_json", record => record.forecastEvidence]
  ];
  return [columns.map(([name]) => csvCell(name)).join(","), ...records.map(record => columns.map(([, getter]) => csvCell(getter(record))).join(","))].join("\r\n");
}

function validateCreate(input) {
  const actualFt = finiteNumber(input.actualFt, 0, 8);
  const predictedFt = finiteNumber(input.snapshot?.predictedFt, 0, 8);
  if (actualFt == null) throw new Error("Choose the actual wave size");
  if (predictedFt == null && !input.snapshot?.observationOnly) throw new Error("The current prediction is unavailable. Refresh and try again.");
  const condition = ["clean", "average", "messy", ""].includes(input.condition) ? input.condition : "";
  const clientToken = cleanText(input.clientToken, 100).replace(/[^a-zA-Z0-9_-]/g, "");
  if (clientToken.length < 8) throw new Error("Invalid save token. Refresh and try again.");
  const snapshot = cleanJson(input.snapshot);
  const location = validatedSnapshotLocation(snapshot);
  const observedAt = validateObservedAt(input.observedAt);
  validateSnapshotTime(snapshot, observedAt);
  const calculationVersion = cleanText(snapshot?.calculationVersion || "unknown", 100);
  const evaluationDetails=validateEvaluationDetails(input.evaluationDetails,actualFt);
  if(input.validationStatus === "confirmed" && (predictedFt == null || Math.abs(actualFt-predictedFt) > 0.000001)) throw new Error("A confirmed check must preserve the model value. Choose a correction for a different actual size.");
  return { actualFt, predictedFt, condition, note: cleanText(input.note, 300), clientToken, snapshot, calculationVersion, observedAt, location, evaluationDetails };
}

function validateUpdate(input, current) {
  const actualFt = finiteNumber(input.actualFt, 0, 8);
  if (actualFt == null) throw new Error("Choose the actual wave size");
  const condition = ["clean", "average", "messy", ""].includes(input.condition) ? input.condition : "";
  const result = { actualFt, condition, note: cleanText(input.note ?? current.note, 300) };
  if (input.observedAt != null || input.snapshot != null) {
    const observedAt = validateObservedAt(input.observedAt, 400 * 24 * 60 * 60 * 1000);
    const snapshot = cleanJson(input.snapshot);
    const location = validatedSnapshotLocation(snapshot);
    if (location !== current.location) throw new Error("An observation cannot be moved to another location");
    const predictedFt = finiteNumber(snapshot?.predictedFt, 0, 8);
    if (predictedFt == null && !snapshot?.observationOnly) throw new Error("The prediction for that time is unavailable");
    validateSnapshotTime(snapshot, observedAt);
    Object.assign(result, { observedAt, snapshot, predictedFt, calculationVersion: cleanText(snapshot?.calculationVersion || current.calculationVersion || "unknown", 100), schemaVersion: SCHEMA_VERSION, location });
  }
  if(input.evaluationDetails!==undefined)result.evaluationDetails=validateEvaluationDetails(input.evaluationDetails,actualFt);
  if(input.validationStatus!==undefined) {
    if(!['confirmed','corrected','unspecified'].includes(input.validationStatus))throw Error('Invalid validation status');
    const prediction = 'predictedFt' in result ? result.predictedFt : current.predictedFt;
    if(input.validationStatus==='confirmed' && (prediction == null || Math.abs(actualFt-prediction)>0.000001))throw Error('A confirmed check must preserve the model value');
    result.validationStatus=input.validationStatus;
  }
  return result;
}

export function createObservationHandler({openStore=observationStore,authorize=isObservationAdmin,resolveArchive=resolveArchivedObservation,resolveComparison=middletonComparison}={}) {
async function resolveSnapshot(database, context, location, requestedAt) {
  let observedAt;
  try { observedAt = validateObservedAt(requestedAt); }
  catch (error) { throw Object.assign(error, { status: 400 }); }
  const query = { context, location, observedAt };
  const slot = isObservationSlot(observedAt);
  if (slot) {
    const stored = await readObservationSlot(database, location, observedAt);
    if (stored) return stored;
  }
  if (location === 'Seaford') return snapshotEvidence(await resolveArchive(query), true);
  if (slot) throw Object.assign(Error('No forecast was saved before this observation slot.'), { status: 404 });
  return resolveComparison(query);
}

return async (request, context) => {
  if (!authorize(request)) return send(401, { error: "Please log in to the observation page." });
  const database=openStore(context),store=()=>database;
  const url = new URL(request.url);
  const requestedLocation = locationFromSlug(url.searchParams.get("spot"));
  const requestedSlug = requestedLocation.toLowerCase();

  if (request.method === "GET") {
    if(url.searchParams.get('action')==='snapshot') {
      try{
        const snapshot = await resolveSnapshot(database, context, requestedLocation, url.searchParams.get('at'));
        return send(200,{observation:snapshot});
      }
      catch(error){return send(error.status||503,{error:error.status?error.message:(requestedLocation==='Middleton'?'Current report comparison is temporarily unavailable':'Historical archive is temporarily unavailable'),code:error.code||(requestedLocation==='Middleton'?'COMPARISON_UNAVAILABLE':'ARCHIVE_UNAVAILABLE')});}
    }
    const records = await listObservations(store, requestedLocation);
    const format = url.searchParams.get("format");
    if (format === "csv") {
      return new Response(csvExport(records), { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${requestedSlug}-surf-observations-${new Date().toISOString().slice(0, 10)}.csv"`, "Cache-Control": "no-store" } });
    }
    if (format === "json") {
      return new Response(JSON.stringify({ exportedAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION, location: requestedLocation, forecastEvidencePolicy: "Missing forecastEvidence means advance availability is not verified; historical records have not been backfilled.", observations: records }, null, 2), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="${requestedSlug}-surf-observations-${new Date().toISOString().slice(0, 10)}.json"`, "Cache-Control": "no-store" } });
    }
    return send(200, { observations: records, progress: milestoneProgress(records.length), collection: collectionProgress(records) });
  }

  try { verifySameOrigin(request); } catch { return send(403, { error: "Forbidden" }); }
  const raw = await request.text();
  if (raw.length > 100000) return send(413, { error: "Observation is too large" });
  let input;
  try { input = JSON.parse(raw || "{}"); } catch { return send(400, { error: "Invalid request" }); }

  if ((request.method === 'POST' || request.method === 'PUT') && input.snapshot?.observationOnly === true) {
    let observedAt;
    try { observedAt = validateObservedAt(input.observedAt); }
    catch (error) { return send(400, { error: error.message }); }
    input.snapshot = { schemaVersion: 3, location: requestedLocation, observedAt, predictedFt: null,
      calculationVersion: 'forecast-unavailable', observationOnly: true,
      forecastEvidence: { status: 'missing-forecast' } };
    input.validationStatus = 'unspecified';
  } else if ((request.method === 'POST' || request.method === 'PUT') && input.snapshot?.schemaVersion === 5) {
    try {
      const snapshot = await resolveSnapshot(database, context, requestedLocation, input.observedAt);
      if (snapshot.schemaVersion !== 5) return send(409, { error: 'The saved forecast is unavailable. Select the time again.' });
      input.snapshot = snapshot;
    } catch (error) { return send(error.status || 503, { error: error.status ? error.message : 'The saved forecast is temporarily unavailable.' }); }
  } else if ((request.method==='POST'||request.method==='PUT') && input.snapshot?.schemaVersion===4) {
    try {
      // Resolve authoritative stored bytes again; never trust client-edited predictions or provenance.
      const snapshot=await resolveArchive({context,location:requestedLocation,observedAt:input.observedAt});
      input.snapshot=snapshotEvidence(snapshot,true);
    } catch(error) {return send(error.status||503,{error:error.status?error.message:'Historical archive is temporarily unavailable',code:error.code||'ARCHIVE_UNAVAILABLE'});}
  }
  if ((request.method==='POST'||request.method==='PUT') && input.snapshot && ![4,5].includes(input.snapshot.schemaVersion) && !input.snapshot.observationOnly) {
    // Legacy/current-report comparisons cannot self-assert verified archive status.
    input.snapshot=snapshotEvidence(input.snapshot,false);
  }
  if (request.method === "POST") {
    let validated;
    try { validated = validateCreate(input); } catch (error) { return send(400, { error: error.message }); }
    if (validated.location !== requestedLocation) return send(400, { error: "The selected observation location does not match the forecast snapshot." });

    const priorId = await store().get(`idempotency/${requestedSlug}/${validated.clientToken}`, { type: "text", consistency: "strong" });
    if (priorId) {
      const prior = await store().get(`observations/${priorId}`, { type: "json", consistency: "strong" });
      if (prior) return send(200, { observation: prior, deduplicated: true });
    }

    const existing = await listObservations(store, requestedLocation);
    const duplicate = existing.find(record =>
      Math.abs(new Date(record.observedAt).getTime() - new Date(validated.observedAt).getTime()) < DUPLICATE_WINDOW_MS &&
      Number(record.actualFt) === validated.actualFt && finiteNumber(record.predictedFt, 0, 8) === validated.predictedFt
    );
    if (duplicate) return send(409, { error: "That observation was already saved a moment ago.", duplicate: true, observation: duplicate });
    const observedDate = adelaideDateKey(validated.observedAt);
    const dayCount = existing.filter(record => adelaideDateKey(record.observedAt) === observedDate).length;
    if (dayCount >= DAILY_OBSERVATION_LIMIT) {
      return send(409, { error: `Three ${requestedLocation} observations are already saved for that day. Edit one if a correction is needed.`, dailyLimit: true });
    }

    const now = new Date().toISOString();
    const id = randomUUID();
    const record = {
      id, schemaVersion: SCHEMA_VERSION, revision: 1, observedAt: validated.observedAt, createdAt: now, updatedAt: now,
      timezone: "Australia/Adelaide", location: validated.location, actualFt: validated.actualFt,
      predictedFt: validated.predictedFt, errorFt: validated.predictedFt == null ? null : Number((validated.actualFt - validated.predictedFt).toFixed(2)),
      condition: validated.condition, note: validated.note, calculationVersion: validated.calculationVersion,
      snapshot: validated.snapshot, forecastEvidence: validated.snapshot.forecastEvidence,
      ...(validated.evaluationDetails ? {evaluationDetails:validated.evaluationDetails} : {}),
      validationStatus: input.validationStatus === "confirmed" ? "confirmed" : input.validationStatus === "corrected" ? "corrected" : "unspecified",
      originalForecast: { predictedFt: validated.predictedFt, calculationVersion: validated.calculationVersion, snapshot: validated.snapshot }
    };
    await store().setJSON(`observations/${id}`, record);
    await store().set(`idempotency/${requestedSlug}/${validated.clientToken}`, id);
    return send(201, { observation: record });
  }

  const id = cleanText(url.searchParams.get("id"), 80).replace(/[^a-zA-Z0-9-]/g, "");
  if (!id) return send(400, { error: "Observation ID is required" });
  const current = await store().get(`observations/${id}`, { type: "json", consistency: "strong" });
  if (!current) return send(404, { error: "Observation not found" });
  if (current.location !== requestedLocation) return send(404, { error: "Observation not found for this location" });

  if (request.method === "PUT") {
    let validated;
    try { validated = validateUpdate(input, current); } catch (error) { return send(400, { error: error.message }); }
    if (validated.observedAt && adelaideDateKey(validated.observedAt) !== adelaideDateKey(current.observedAt)) {
      const existing = await listObservations(store, requestedLocation);
      const targetDayCount = existing.filter(record => record.id !== id && adelaideDateKey(record.observedAt) === adelaideDateKey(validated.observedAt)).length;
      if (targetDayCount >= DAILY_OBSERVATION_LIMIT) return send(409, { error: `Three ${requestedLocation} observations are already saved for that day.`, dailyLimit: true });
    }
    const prediction = validated.snapshot ? validated.predictedFt : current.predictedFt;
    const updated = {
      ...current, ...validated, updatedAt: new Date().toISOString(), revision: Number(current.revision || 1) + 1,
      ...(validated.snapshot?{forecastEvidence:validated.snapshot.forecastEvidence}:{}),
      originalForecast: current.originalForecast || { predictedFt: current.predictedFt, calculationVersion: current.calculationVersion, snapshot: current.snapshot },
      forecastHistory: validated.snapshot ? [...(current.forecastHistory || []), { revision: current.revision, observedAt: current.observedAt, predictedFt: current.predictedFt, calculationVersion: current.calculationVersion, snapshot: current.snapshot }] : (current.forecastHistory || []),
      errorFt: prediction == null ? null : Number((validated.actualFt - Number(prediction)).toFixed(2))
    };
    // An edit is not another explicit Looks right/Correct it validation. Preserve
    // the original research target/status before clearing now-ambiguous details.
    const researchChanged=updated.actualFt!==current.actualFt||updated.predictedFt!==current.predictedFt||updated.observedAt!==current.observedAt;
    if((researchChanged||JSON.stringify(updated.evaluationDetails)!==JSON.stringify(current.evaluationDetails)||updated.validationStatus!==current.validationStatus)&&(current.evaluationDetails||current.validationStatus)) {
      updated.evaluationHistory=[...(current.evaluationHistory||[]),{revision:current.revision,observedAt:current.observedAt,actualFt:current.actualFt,predictedFt:current.predictedFt,validationStatus:current.validationStatus||'unspecified',evaluationDetails:current.evaluationDetails||null}];
      if(researchChanged && input.evaluationDetails===undefined && current.evaluationDetails)updated.evaluationDetails=validateEvaluationDetails({measurementDefinition:current.evaluationDetails.measurementDefinition,observerLabel:current.evaluationDetails.observerLabel});
      if(researchChanged && input.validationStatus===undefined)updated.validationStatus='unspecified';
    }
    await store().setJSON(`observations/${id}`, updated);
    return send(200, { observation: updated });
  }

  if (request.method === "DELETE") {
    await store().delete(`observations/${id}`);
    return send(200, { deleted: true, id });
  }

  return send(405, { error: "Method not allowed" });
};
}
export default createObservationHandler();

export const config = { path: "/api/observations" };
