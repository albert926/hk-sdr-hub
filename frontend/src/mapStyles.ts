export type MapStyleId =
  | 'dark_lowkey'
  | 'dark_stealth'
  | 'osm_dark'
  | 'osm_light'
  | 'topo'
  | 'satellite';

export interface MapStyleSpec {
  id: MapStyleId;
  label: string;
  subtitle: string;
  url: string;
  attribution: string;
  subdomains?: string;
  maxZoom: number;
  darkCssFilter?: boolean;
  swatchBg: string;
  swatchAccent: string;
}

export const MAP_STYLES: MapStyleSpec[] = [
  {
    id: 'dark_lowkey',
    label: 'Dark Low-Key',
    subtitle: 'CARTO Dark Matter',
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    subdomains: 'abcd',
    maxZoom: 19,
    swatchBg: '#121417',
    swatchAccent: '#38a3b8',
  },
  {
    id: 'dark_stealth',
    label: 'Dark Stealth',
    subtitle: 'CARTO No-Label',
    url: 'https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    subdomains: 'abcd',
    maxZoom: 19,
    swatchBg: '#0b0c0e',
    swatchAccent: '#4cc38a',
  },
  {
    id: 'osm_dark',
    label: 'OSM Dark',
    subtitle: 'OpenStreetMap inverted',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 18,
    darkCssFilter: true,
    swatchBg: '#191d22',
    swatchAccent: '#7cc4d3',
  },
  {
    id: 'osm_light',
    label: 'OSM Standard',
    subtitle: 'OpenStreetMap daylight',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 18,
    swatchBg: '#e8e5dc',
    swatchAccent: '#1f7a8c',
  },
  {
    id: 'topo',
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

export function getMapStyle(id: MapStyleId): MapStyleSpec {
  return MAP_STYLES.find((s) => s.id === id) || MAP_STYLES[0];
}
