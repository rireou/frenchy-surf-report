import observationTime from '../../observation-time.js';
import { buildObservationSnapshot } from './report-runtime.mjs';

export const observationLocations = ['seaford', 'middleton'];
const { adelaideDay, adelaideInput, adelaideInstant, observationSlots } = observationTime;
const captureHorizonMs = 3 * 60 * 60 * 1000;

export function isObservationSlot(instant) {
  return Date.parse(instant) % 60000 === 0 && observationSlots.includes(adelaideInput(instant).slice(11));
}

function keyFor(location, at) {
  return `forecast-slots/${location.toLowerCase()}/${at}`;
}

export async function readObservationSlot(database, location, observedAt) {
  const value = await database.get(keyFor(location, observedAt), { type: 'json', consistency: 'strong' });
  if (value?.schemaVersion === 5 && value.location === location && value.observedAt === observedAt &&
      Date.parse(value.forecastEvidence?.capturedAt) < Date.parse(observedAt) &&
      Number.isFinite(value.predictedFt)) return value;
  return null;
}

export async function captureObservationSlots({
  database, location, loadReport, now = Date.now, buildSnapshot = buildObservationSnapshot
}) {
  const startedAt = now();
  const targets = [adelaideDay(startedAt), adelaideDay(startedAt, 1)].flatMap(day =>
    observationSlots.map(time => adelaideInstant(`${day}T${time}`))
  ).filter(at => Date.parse(at) > startedAt && Date.parse(at) <= startedAt + captureHorizonMs);
  if (!targets.length) return 0;

  const report = await loadReport(location);
  let captured = 0;
  for (const at of targets) {
    const snapshot = buildSnapshot(location, report, at);
    const capturedAt = new Date(now()).toISOString();
    if (!snapshot || !Number.isFinite(snapshot.predictedFt) || snapshot.predictedFt < 0 || snapshot.predictedFt > 8 ||
        snapshot.forecastDistanceMinutes > 30 || snapshot.dataContext?.staleDataUsed ||
        capturedAt >= at) continue;
    const result = await database.set(keyFor(location, at), JSON.stringify({
      ...snapshot,
      schemaVersion: 5,
      forecastEvidence: { status: 'saved-forecast', capturedAt }
    }), { onlyIfNew: true });
    if (result?.modified) captured++;
  }
  return captured;
}

