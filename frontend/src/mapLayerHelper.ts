import L from 'leaflet';
import { maplibreGL } from '@maplibre/maplibre-gl-leaflet';
import { setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { MapStyleSpec, OSM_STANDARD_SPEC } from './mapStyles';

let workerConfigured = false;
function ensureMapLibreWorker(): void {
  if (!workerConfigured) {
    setWorkerUrl(workerUrl);
    workerConfigured = true;
  }
}

function hasWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(
      window.WebGLRenderingContext &&
        (canvas.getContext('webgl2') ||
          canvas.getContext('webgl') ||
          canvas.getContext('experimental-webgl'))
    );
  } catch {
    return false;
  }
}

function addOsmRasterFallback(map: L.Map, extraAttribution?: string): L.TileLayer {
  const attr = extraAttribution
    ? `${OSM_STANDARD_SPEC.attribution} · ${extraAttribution}`
    : OSM_STANDARD_SPEC.attribution;
  const layer = L.tileLayer(OSM_STANDARD_SPEC.url!, {
    attribution: attr,
    maxZoom: OSM_STANDARD_SPEC.maxZoom,
  }).addTo(map);
  layer.bringToBack();
  return layer;
}

/**
 * Mounts either an OpenFreeMap vector style (via MapLibre GL Leaflet) or a raster tile layer.
 * If OpenFreeMap style loading or WebGL fails, automatically falls back to OpenStreetMap
 * standard raster tiles so the map is never blank.
 */
export function mountBaseMapLayer(
  map: L.Map,
  spec: MapStyleSpec,
  onFallback?: (reason: string) => void
): () => void {
  let activeLayer: L.Layer | null = null;
  let disposed = false;
  let fallbackTriggered = false;
  let styleTimeout: number | null = null;

  const triggerFallback = (reason: string) => {
    if (disposed || fallbackTriggered) return;
    fallbackTriggered = true;
    if (styleTimeout !== null) {
      window.clearTimeout(styleTimeout);
      styleTimeout = null;
    }
    if (activeLayer && map.hasLayer(activeLayer)) {
      map.removeLayer(activeLayer);
    }
    activeLayer = addOsmRasterFallback(map);
    onFallback?.(reason);
  };

  if (spec.kind === 'vector' && spec.styleUrl) {
    if (!hasWebGL()) {
      activeLayer = addOsmRasterFallback(map);
      onFallback?.('WebGL unavailable — switched to OpenStreetMap raster fallback');
    } else {
      try {
        ensureMapLibreWorker();
        const glLayer = maplibreGL({
          style: spec.styleUrl,
          attributionControl: false,
        }).addTo(map);
        activeLayer = glLayer;

        // Add attribution manually via Leaflet attribution control
        map.attributionControl?.addAttribution(spec.attribution);

        const glMap = glLayer.getMaplibreMap();
        let styleLoaded = false;

        glMap.once('styledata', () => {
          styleLoaded = true;
          if (styleTimeout !== null) {
            window.clearTimeout(styleTimeout);
            styleTimeout = null;
          }
        });

        glMap.on('error', () => {
          if (!styleLoaded) {
            triggerFallback(`${spec.label} unavailable — using OpenStreetMap raster fallback`);
          }
        });

        styleTimeout = window.setTimeout(() => {
          if (!styleLoaded) {
            triggerFallback(`${spec.label} timed out — using OpenStreetMap raster fallback`);
          }
        }, 7000);
      } catch {
        triggerFallback(`${spec.label} failed to initialize — using OpenStreetMap raster fallback`);
      }
    }
  } else if (spec.url) {
    const raster = L.tileLayer(spec.url, {
      attribution: spec.attribution,
      subdomains: spec.subdomains || 'abc',
      maxZoom: spec.maxZoom,
    }).addTo(map);
    raster.bringToBack();
    activeLayer = raster;
  }

  return () => {
    disposed = true;
    if (styleTimeout !== null) {
      window.clearTimeout(styleTimeout);
      styleTimeout = null;
    }
    if (spec.kind === 'vector') {
      map.attributionControl?.removeAttribution(spec.attribution);
    }
    if (activeLayer && map.hasLayer(activeLayer)) {
      map.removeLayer(activeLayer);
    }
    activeLayer = null;
  };
}
