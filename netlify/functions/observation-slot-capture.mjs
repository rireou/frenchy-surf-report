import { observationStore, observationStoreName } from '../lib/observation-store.mjs';
import { captureObservationSlots, observationLocations } from '../lib/observation-slots.mjs';
import { getSurfReport } from '../lib/report-source.mjs';

export default async function capture(_request, context) {
  if (observationStoreName(context) !== 'frenchy-surf-observations') {
    return new Response('Observation captures run on the published deploy.');
  }
  const database = observationStore(context);
  const results = await Promise.allSettled(observationLocations.map(location =>
    captureObservationSlots({ database, location, loadReport: getSurfReport })
  ));
  const failures = results.filter(result => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Observation forecast capture failed');
  return Response.json(results.map((result, index) => ({
    location: observationLocations[index], captured: result.value
  })));
}

export const config = { schedule: '15 * * * *' };
