import test from 'node:test';
import assert from 'node:assert/strict';
import observationTime from '../observation-time.js';
import { captureObservationSlots, readObservationSlot } from '../netlify/lib/observation-slots.mjs';
import { createObservationHandler } from '../netlify/functions/surf-observations.mjs';

class Store {
  data = new Map();
  async get(key) { return structuredClone(this.data.get(key) ?? null); }
  async set(key, value, options) {
    if (options?.onlyIfNew && this.data.has(key)) return { modified: false };
    this.data.set(key, options?.onlyIfNew ? JSON.parse(value) : structuredClone(value));
    return { modified: true };
  }
  async setJSON(key, value) { return this.set(key, value); }
  async list({ prefix }) {
    return { blobs: [...this.data.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) };
  }
}

const { adelaideDay, adelaideInstant, withinObservationWindow } = observationTime;
const buildSnapshot = (slug, report, observedAt) => ({
  location: slug === 'seaford' ? 'Seaford' : 'Middleton', observedAt,
  calculationVersion: 'fixture', predictedFt: report.predictedFt,
  forecastDistanceMinutes: 30
});

test('the four-date observation window follows Adelaide across the spring clock change', () => {
  const now = new Date('2026-10-06T08:00:00Z');
  assert.equal(adelaideDay(now, -3), '2026-10-03');
  assert.equal(adelaideInstant('2026-10-03T09:00'), '2026-10-02T23:30:00.000Z');
  assert.equal(adelaideInstant('2026-10-04T09:00'), '2026-10-03T22:30:00.000Z');
  assert.equal(withinObservationWindow(adelaideInstant('2026-10-03T00:00'), now), true);
  assert.equal(withinObservationWindow(adelaideInstant('2026-10-02T23:59'), now), false);
  assert.equal(withinObservationWindow(+now + 1000, now), false);
});

test('capture freezes each break independently and skips a forecast returned after its slot', async () => {
  const database = new Store();
  const slot = adelaideInstant('2026-07-14T12:30');
  const start = Date.parse(slot) - 3600000;
  const run = (location, predictedFt, finishedAt = start) => {
    const times = [start, finishedAt];
    return captureObservationSlots({
      database, location, loadReport: async () => ({ predictedFt }),
      now: () => times.shift(), buildSnapshot
    });
  };

  assert.equal(await run('middleton', 4, Date.parse(slot)), 0);
  assert.equal(await readObservationSlot(database, 'Middleton', slot), null);
  assert.equal(await run('middleton', 2.5), 1);
  assert.equal(await run('middleton', 4), 0);
  assert.equal(await run('seaford', 0), 1);
  assert.equal((await readObservationSlot(database, 'Middleton', slot)).predictedFt, 2.5);
  assert.equal((await readObservationSlot(database, 'Seaford', slot)).predictedFt, 0);
});

test('Middleton saves and reloads a three-day-old check against the saved forecast or as actual-only', async () => {
  const database = new Store();
  const day = adelaideDay(Date.now(), -3);
  const at = adelaideInstant(day + 'T09:00');
  const missingAt = adelaideInstant(day + 'T12:30');
  await captureObservationSlots({
    database, location: 'middleton', loadReport: async () => ({ predictedFt: 2.5 }),
    now: () => Date.parse(at) - 3600000, buildSnapshot
  });
  const handler = createObservationHandler({
    openStore: () => database, authorize: () => true,
    resolveComparison: () => assert.fail('A fixed slot must use a saved forecast')
  });
  const url = 'https://fixture.test/api/observations?spot=middleton';
  const lookup = observedAt => handler(new Request(url + '&action=snapshot&at=' + observedAt), {});
  const save = (observedAt, snapshot, clientToken) => handler(new Request(url, {
    method: 'POST', headers: { origin: 'https://fixture.test', 'content-type': 'application/json' },
    body: JSON.stringify({ observedAt, snapshot, clientToken, actualFt: 2 })
  }), {});

  assert.equal((await (await lookup(at)).json()).observation.predictedFt, 2.5);
  assert.equal((await lookup(missingAt)).status, 404);
  const saved = await save(at, { schemaVersion: 5, predictedFt: 8 }, 'slot-test-captured');
  assert.equal(saved.status, 201);
  assert.equal((await saved.json()).observation.errorFt, -0.5);
  const manual = await save(missingAt, { observationOnly: true }, 'slot-test-no-forecast');
  assert.equal(manual.status, 201);

  const { observations } = await (await handler(new Request(url), {})).json();
  assert.equal(observations.length, 2);
  assert.equal(observations[0].observedAt, missingAt);
  assert.equal(observations[0].predictedFt, null);
  assert.equal(observations[0].errorFt, null);
  assert.equal(observations[1].forecastEvidence.status, 'saved-forecast');
});
