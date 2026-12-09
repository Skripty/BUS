/** Pure GTFS schedule helpers shared by the live map and the Node test suite. */
export function parseGtfsTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const parts = String(value).split(':').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return null;
  if (parts[0] < 0 || parts[1] < 0 || parts[1] > 59 || parts[2] < 0 || parts[2] > 59) return null;
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function alignToServiceDay(seconds, reference) {
  let value = seconds;
  while (value - reference > 12 * 3600) value -= 86400;
  while (reference - value > 12 * 3600) value += 86400;
  return value;
}

/**
 * Build the actual passage clock for every stop. Stop-level GTFS-RT delays are
 * retained where available; missing stops are interpolated between known
 * delay observations, avoiding a whole-trip delay jump at every refresh.
 */
export function buildTripSchedule(times, realtimeRows = [], eventTimeToServiceSeconds = () => null) {
  const base = times.map((stop) => {
    const arrival = parseGtfsTime(stop.arrival_time) ?? parseGtfsTime(stop.departure_time);
    const departure = parseGtfsTime(stop.departure_time) ?? parseGtfsTime(stop.arrival_time);
    return { arrival, departure };
  });
  const firstTime = base.find((stop) => stop.departure !== null || stop.arrival !== null)?.departure
    ?? base.find((stop) => stop.arrival !== null)?.arrival ?? 0;

  const arrivalOffsets = new Array(times.length).fill(null);
  const departureOffsets = new Array(times.length).fill(null);
  let tripDelay = null;
  const stopIndexById = new Map(times.map((stop, index) => [stop.stop_id, index]));

  for (const row of realtimeRows) {
    const tripLevelDelay = finiteNumber(row.tripDelay ?? row.delay);
    if (tripLevelDelay !== null) tripDelay = tripLevelDelay;

    let index = row.stop_id ? stopIndexById.get(row.stop_id) : undefined;
    if (index === undefined && row.stopSequence !== null && row.stopSequence !== undefined) {
      index = times.findIndex((stop) => Number(stop.stop_sequence) === Number(row.stopSequence));
    }
    if (index === undefined || index < 0) continue;

    const baseStop = base[index];
    const genericDelay = finiteNumber(row.delay);
    const arrivalDelay = finiteNumber(row.arrivalDelay)
      ?? (row.arrivalTime && baseStop.arrival !== null && Number.isFinite(eventTimeToServiceSeconds(Number(row.arrivalTime), firstTime))
        ? alignToServiceDay(eventTimeToServiceSeconds(Number(row.arrivalTime), firstTime), baseStop.arrival) - baseStop.arrival
        : null)
      ?? genericDelay;
    const departureDelay = finiteNumber(row.departureDelay)
      ?? (row.departureTime && baseStop.departure !== null && Number.isFinite(eventTimeToServiceSeconds(Number(row.departureTime), firstTime))
        ? alignToServiceDay(eventTimeToServiceSeconds(Number(row.departureTime), firstTime), baseStop.departure) - baseStop.departure
        : null)
      ?? genericDelay;

    if (arrivalDelay !== null) arrivalOffsets[index] = arrivalDelay;
    if (departureDelay !== null) departureOffsets[index] = departureDelay;
  }

  const knownStops = [];
  for (let index = 0; index < times.length; index += 1) {
    const values = [arrivalOffsets[index], departureOffsets[index]].filter((value) => value !== null);
    if (values.length) knownStops.push({ index, delay: values.reduce((sum, value) => sum + value, 0) / values.length });
  }

  const interpolatedOffsets = new Array(times.length).fill(tripDelay ?? 0);
  if (knownStops.length) {
    for (let index = 0; index < times.length; index += 1) {
      const before = [...knownStops].reverse().find((item) => item.index <= index);
      const after = knownStops.find((item) => item.index >= index);
      if (before && after && before.index !== after.index) {
        const ratio = (index - before.index) / (after.index - before.index);
        interpolatedOffsets[index] = before.delay + (after.delay - before.delay) * ratio;
      } else if (before) interpolatedOffsets[index] = before.delay;
      else if (after) interpolatedOffsets[index] = after.delay;
    }
  }

  const stops = base.map((stop, index) => {
    const arrivalDelay = arrivalOffsets[index] ?? interpolatedOffsets[index];
    const departureDelay = departureOffsets[index] ?? interpolatedOffsets[index];
    return {
      arrival: stop.arrival === null ? null : stop.arrival + arrivalDelay,
      departure: stop.departure === null ? null : stop.departure + departureDelay,
      scheduledArrival: stop.arrival,
      scheduledDeparture: stop.departure,
      arrivalDelay,
      departureDelay,
    };
  });

  return {
    stops,
    hasRealtime: knownStops.length > 0 || tripDelay !== null,
    tripDelay,
    firstTime,
  };
}

/** Locate a vehicle along the measured route using its real passage times. */
export function positionOnSchedule(schedule, stopMeasures, nowSeconds) {
  const stops = schedule?.stops || [];
  if (stops.length < 2 || stopMeasures.length !== stops.length) return null;
  const firstArrival = stops[0].arrival ?? stops[0].departure;
  const lastDeparture = stops.at(-1).departure ?? stops.at(-1).arrival;
  if (firstArrival === null || lastDeparture === null || nowSeconds < firstArrival || nowSeconds > lastDeparture) return null;

  for (let index = 0; index < stops.length; index += 1) {
    const stop = stops[index];
    const arrival = stop.arrival ?? stop.departure;
    const departure = stop.departure ?? stop.arrival;
    if (arrival === null || departure === null) continue;

    // The vehicle remains stationary only during the stop's published dwell.
    if (departure > arrival && nowSeconds >= arrival && nowSeconds < departure) {
      return {
        measure: stopMeasures[index], atStop: true, stopIndex: index,
        fromIndex: index, toIndex: index, ratio: 0, phase: 'stop',
        delaySeconds: stop.arrivalDelay,
      };
    }
    // A zero-dwell stop is still represented at its exact scheduled instant.
    if (departure === arrival && Math.abs(nowSeconds - arrival) < 0.025) {
      return {
        measure: stopMeasures[index], atStop: true, stopIndex: index,
        fromIndex: index, toIndex: index, ratio: 0, phase: 'stop',
        delaySeconds: stop.arrivalDelay,
      };
    }

    if (index < stops.length - 1) {
      const nextArrival = stops[index + 1].arrival ?? stops[index + 1].departure;
      if (nextArrival === null || departure === null || nextArrival <= departure) continue;
      if (nowSeconds >= departure && nowSeconds < nextArrival) {
        const ratio = Math.max(0, Math.min(1, (nowSeconds - departure) / (nextArrival - departure)));
        const startMeasure = stopMeasures[index];
        const endMeasure = stopMeasures[index + 1];
        if (!Number.isFinite(startMeasure) || !Number.isFinite(endMeasure) || endMeasure < startMeasure) return null;
        return {
          measure: startMeasure + (endMeasure - startMeasure) * ratio,
          atStop: false, stopIndex: null, fromIndex: index, toIndex: index + 1,
          ratio, phase: 'moving',
          delaySeconds: stop.departureDelay + (stops[index + 1].arrivalDelay - stop.departureDelay) * ratio,
        };
      }
    }
  }
  return null;
}



/** Duration for blending an externally corrected position without a snap. */
export function correctionBlendDurationMs(from, to, maxCorrectionMps = 4, minimumMs = 3500) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return minimumMs;
  const safeSpeed = Math.max(0.1, Number(maxCorrectionMps) || 4);
  return Math.max(minimumMs, Math.abs(to - from) / safeSpeed * 1000);
}
