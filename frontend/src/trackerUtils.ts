import { TimelineTarget } from './types';

export function formatAgeShort(ageSec: number): string {
  const s = Math.max(0, Math.round(ageSec));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function formatLastUpdatedFromEpoch(tsSec: number): string {
  if (!tsSec || tsSec <= 0) return 'Unknown';
  const ageSec = Math.max(0, Date.now() / 1000 - tsSec);
  const clock = new Date(tsSec * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `${formatAgeShort(ageSec)} · ${clock}`;
}

export function formatLastUpdatedFromAge(ageSec: number, snapshotNowSec?: number): string {
  const baseNow = snapshotNowSec && snapshotNowSec > 1_000_000_000 ? snapshotNowSec : Date.now() / 1000;
  const updatedTs = Math.max(0, baseNow - Math.max(0, ageSec));
  const clock = new Date(updatedTs * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `${formatAgeShort(ageSec)} · ${clock}`;
}

export interface InterpolatedTimelineState {
  lat: number;
  lon: number;
  headingDeg: number | null;
  speedKt: number | null;
  altFt: number | null;
  statusText: string | null;
  trailCoords: [number, number][];
  isStale: boolean;
  lastPtTs: number;
}

export function interpolateTimelineTarget(
  target: TimelineTarget,
  currentTs: number,
  activeMaxAgeSec: number,
  staleMaxAgeSec: number
): InterpolatedTimelineState | null {
  const pts = target.points;
  if (!pts.length || currentTs < pts[0].ts) {
    return null;
  }

  // Find last point with ts <= currentTs
  let idx = 0;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].ts <= currentTs) {
      idx = i;
    } else {
      break;
    }
  }

  const p0 = pts[idx];
  const ageSec = currentTs - p0.ts;
  const maxAllowed = target.watched ? Math.max(staleMaxAgeSec, 86400) : staleMaxAgeSec;
  if (ageSec > maxAllowed) {
    return null;
  }

  let lat = p0.lat;
  let lon = p0.lon;
  let headingDeg = p0.heading_deg;
  let speedKt = p0.speed_kt;
  let altFt = p0.alt_ft;

  const p1 = idx + 1 < pts.length ? pts[idx + 1] : null;
  if (p1 && p1.ts > p0.ts && p1.ts - p0.ts <= 600) {
    const frac = Math.max(0, Math.min(1, (currentTs - p0.ts) / (p1.ts - p0.ts)));
    lat = p0.lat + (p1.lat - p0.lat) * frac;
    lon = p0.lon + (p1.lon - p0.lon) * frac;
    if (p0.alt_ft !== null && p1.alt_ft !== null) {
      altFt = p0.alt_ft + (p1.alt_ft - p0.alt_ft) * frac;
    }
    if (p0.speed_kt !== null && p1.speed_kt !== null) {
      speedKt = p0.speed_kt + (p1.speed_kt - p0.speed_kt) * frac;
    }
    if (p0.heading_deg !== null && p1.heading_deg !== null) {
      let diff = ((p1.heading_deg - p0.heading_deg + 540) % 360) - 180;
      headingDeg = (p0.heading_deg + diff * frac + 360) % 360;
    }
  }

  const trailCoords: [number, number][] = pts.slice(0, idx + 1).map((p) => [p.lat, p.lon]);
  if (lat !== p0.lat || lon !== p0.lon) {
    trailCoords.push([lat, lon]);
  }

  return {
    lat,
    lon,
    headingDeg,
    speedKt,
    altFt,
    statusText: p0.status_text,
    trailCoords,
    isStale: ageSec > activeMaxAgeSec,
    lastPtTs: p0.ts,
  };
}
