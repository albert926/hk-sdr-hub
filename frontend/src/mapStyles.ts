export type MapStyleId =
  | 'ofm_dark'
  | 'ofm_liberty'
  | 'osm_standard'
  | 'osm_dark'
  | 'topo'
  | 'satellite';

export interface MapStyleSpec {
  id: MapStyleId;
  kind: 'vector' | 'raster';
  label: string;
  subtitle: string;
  styleUrl?: string;
  url?: string;
  attribution: string;
  subdomains?: string;
  maxZoom: number;
  darkCssFilter?: boolean;
  swatchBg: string;
  swatchAccent: string;
}

export const OSM_STANDARD_SPEC: MapStyleSpec = {
  id: 'osm_standard',
  kind: 'raster',
  label: 'OSM Standard',
  subtitle: 'OpenStreetMap raster',
  url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution: '&copy; OpenStreetMap contributors',
  maxZoom: 18,
  swatchBg: '#e8e5dc',
  swatchAccent: '#1f7a8c',
};

export const MAP_STYLES: MapStyleSpec[] = [
  {
    id: 'ofm_dark',
    kind: 'vector',
    label: 'OpenFreeMap Dark',
    subtitle: 'Vector dark mode',
    styleUrl: 'https://tiles.openfreemap.org/styles/dark',
    attribution: '&copy; OpenFreeMap &copy; OpenMapTiles &copy; OpenStreetMap',
    maxZoom: 19,
    swatchBg: '#12151a',
    swatchAccent: '#38a3b8',
  },
  {
    id: 'ofm_liberty',
    kind: 'vector',
    label: 'OpenFreeMap Liberty',
    subtitle: 'Vector light mode',
    styleUrl: 'https://tiles.openfreemap.org/styles/liberty',
    attribution: '&copy; OpenFreeMap &copy; OpenMapTiles &copy; OpenStreetMap',
    maxZoom: 19,
    swatchBg: '#ece7dc',
    swatchAccent: '#2563eb',
  },
  OSM_STANDARD_SPEC,
  {
    id: 'osm_dark',
    kind: 'raster',
    label: 'OSM Dark',
    subtitle: 'OSM raster inverted',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 18,
    darkCssFilter: true,
    swatchBg: '#191d22',
    swatchAccent: '#7cc4d3',
  },
  {
    id: 'topo',
    kind: 'raster',
    label: 'Terrain Topo',
    subtitle: 'OpenTopoMap contours',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap &copy; OpenTopoMap',
    subdomains: 'abc',
    maxZoom: 17,
    swatchBg: '#3c493f',
    swatchAccent: '#d99b26',
  },
  {
    id: 'satellite',
    kind: 'raster',
    label: 'Satellite',
    subtitle: 'Esri World Imagery',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{x}/{y}',
    attribution: '&copy; Esri World Imagery',
    maxZoom: 18,
    swatchBg: '#1d2d3a',
    swatchAccent: '#ededed',
  },
];

export const SEAMARK_TILE_URL = 'https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png';

export function getMapStyle(id: string | null | undefined): MapStyleSpec {
  return MAP_STYLES.find((s) => s.id === id) || MAP_STYLES[0];
}
