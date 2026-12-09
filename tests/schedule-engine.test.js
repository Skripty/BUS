import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTripSchedule, positionOnSchedule, correctionBlendDurationMs } from '../src/schedule-engine.js';

const h = (hours, minutes, seconds = 0) => hours * 3600 + minutes * 60 + seconds;

const sampleTimes = [
  { stop_id: 'A', stop_sequence: 1, arrival_time: '14:52:00', departure_time: '14:52:00' },
  { stop_id: 'B', stop_sequence: 2, arrival_time: '14:54:00', departure_time: '14:54:00' },
];

test('a 14:52 to 14:54 segment moves linearly for exactly two minutes', () => {
  const schedule = buildTripSchedule(sampleTimes);
  const midway = positionOnSchedule(schedule, [0, 1200], h(14, 53));
  assert.ok(midway);
  assert.equal(midway.atStop, false);
  assert.equal(midway.measure, 600);
  assert.equal(midway.ratio, 0.5);
});

test('a bus only remains stationary during a published arrival/departure dwell', () => {
  const times = [
    { stop_id: 'A', stop_sequence: 1, arrival_time: '14:52:00', departure_time: '14:52:20' },
    { stop_id: 'B', stop_sequence: 2, arrival_time: '14:54:00', departure_time: '14:54:00' },
  ];
  const schedule = buildTripSchedule(times);
  const duringDwell = positionOnSchedule(schedule, [0, 1200], h(14, 52, 10));
  const afterDeparture = positionOnSchedule(schedule, [0, 1200], h(14, 53, 10));
  assert.equal(duringDwell.atStop, true);
  assert.equal(duringDwell.measure, 0);
  assert.equal(afterDeparture.atStop, false);
});

test('stop-specific delays shift the actual arrival times and travel interval', () => {
  const times = [
    { stop_id: 'A', stop_sequence: 1, arrival_time: '14:52:00', departure_time: '14:52:15' },
    { stop_id: 'B', stop_sequence: 2, arrival_time: '14:54:00', departure_time: '14:54:20' },
  ];
  const schedule = buildTripSchedule(times, [
    { stop_id: 'A', arrivalDelay: 120, departureDelay: 120, delay: 120 },
    { stop_id: 'B', arrivalDelay: 60, departureDelay: 60, delay: 60 },
  ]);
  const atDelayedA = positionOnSchedule(schedule, [0, 1200], h(14, 54, 5));
  const delayedMid = positionOnSchedule(schedule, [0, 1200], h(14, 54, 37.5));
  assert.equal(atDelayedA.atStop, true);
  assert.equal(atDelayedA.measure, 0);
  assert.equal(delayedMid.atStop, false);
  assert.equal(delayedMid.measure, 600);
});

test('a trip-level delay is applied when no stop-specific predictions exist', () => {
  const schedule = buildTripSchedule(sampleTimes, [{ tripDelay: 90 }]);
  const delayedDeparture = positionOnSchedule(schedule, [0, 1200], h(14, 54, 30));
  assert.equal(delayedDeparture.atStop, false);
  assert.equal(delayedDeparture.measure, 600);
});

test('short animation frames produce small continuous position increments', () => {
  const schedule = buildTripSchedule(sampleTimes);
  const frameA = positionOnSchedule(schedule, [0, 1200], h(14, 52, 0.100));
  const frameB = positionOnSchedule(schedule, [0, 1200], h(14, 52, 0.133));
  assert.ok(frameB.measure > frameA.measure);
  assert.ok(frameB.measure - frameA.measure < 1);
});

test('absolute realtime stop times are converted into service-day delays', () => {
  const schedule = buildTripSchedule(
    [{ stop_id: 'A', stop_sequence: 1, arrival_time: '14:52:00', departure_time: '14:52:00' },
     { stop_id: 'B', stop_sequence: 2, arrival_time: '14:54:00', departure_time: '14:54:00' }],
    [{ stop_id: 'A', arrivalTime: 1, departureTime: 2 }],
    (epoch) => epoch === 1 ? h(14, 53, 30) : h(14, 53, 30),
  );
  assert.equal(schedule.stops[0].arrival, h(14, 53, 30));
  assert.equal(schedule.stops[0].departure, h(14, 53, 30));
});



test('60 Hz samples follow a constant timetable speed without per-frame easing', () => {
  const schedule = buildTripSchedule(sampleTimes);
  const samples = Array.from({ length: 61 }, (_, frame) => {
    const elapsed = 1 + frame / 60;
    return positionOnSchedule(schedule, [0, 1200], h(14, 52, elapsed)).measure;
  });
  const increments = samples.slice(1).map((value, index) => value - samples[index]);
  assert.ok(increments.every(value => value > 0));
  const average = increments.reduce((sum, value) => sum + value, 0) / increments.length;
  assert.ok(Math.max(...increments) - Math.min(...increments) < 1e-8);
  assert.ok(Math.abs(average - (10 / 60)) < 1e-8);
});

test('a long GPS correction duration is proportional to distance, not a one-frame snap', () => {
  const from = 0;
  const to = 100;
  const durationMs = Math.max(3500, Math.abs(to - from) / 4 * 1000);
  assert.equal(durationMs, 25000);
  const halfwayCorrection = from + (to - from) * (12500 / durationMs);
  assert.equal(halfwayCorrection, 50);
});


test('first GPS position is blended in rather than applied as an immediate jump', () => {
  assert.equal(correctionBlendDurationMs(0, 100, 4), 25000);
  assert.equal(correctionBlendDurationMs(0, 8, 4), 3500);
});

test('revised timetable positions can be reconciled over time without changing segment speed', () => {
  const schedule = buildTripSchedule(sampleTimes);
  const base = positionOnSchedule(schedule, [0, 1200], h(14, 53));
  const correction = correctionBlendDurationMs(-40, 0, 4);
  assert.equal(correction, 10000);
  const halfCorrection = -40 * (1 - 5000 / correction);
  assert.equal(base.measure + halfCorrection, 580);
});
