export type AppMode =
  | 'idle'
  | 'adsb'
  | 'ais'
  | 'radio'
  | 'gps'
  | 'chat'
  | 'satellite'
  | 'scanner'
  | 'spaceweather';

export type ViewMode =
  | 'adsb'
  | 'ais'
  | 'radio'
  | 'satellite'
  | 'scanner'
  | 'gps'
  | 'chat'
  | 'spaceweather';

export interface AntennaCoachProfile {
  id: 'adsb' | 'marine' | 'airband' | 'fm' | 'hf' | 'gps' | 'subghz' | 'satellite';
  label: string;
  freq_range_mhz: string;
  leg_cm_min: number;
  leg_cm_max: number;
  leg_cm_target: number;
  leg_in: string;
  orientation: string;
  gain_min_db: number;
  gain_max_db: number;
  gain_default_db: number;
  leg_ratio: number;
  note: string;
  active_mode?: AppMode;
  tuned_freq_hz?: number | null;
  upconverter_active?: boolean;
  direct_sampling: boolean;
}

export interface HardwareStatus {
  mode: AppMode;
  gain_db: number;
  sample_rate_hz: number;
  bias_t: boolean;
  direct_sampling: boolean;
  eco_mode: boolean;
  active_freq_hz: number | null;
  radio_mode: string;
  bandwidth_hz: number;
  squelch_db: number;
  active_preset_id: string | null;
  active_preset_name: string | null;
  chat_freq_hz?: number;
  satellite_freq_hz?: number;
  user_lat: number;
  user_lon: number;
  location_source: string;
  dongle_connected: boolean;
  dongle_name: string;
  sdrpp_running: boolean;
  usb_holder: string | null;
  usb_conflict: 'sdrpp_busy' | 'usb_busy' | 'device_missing' | 'host_offline' | 'decoder_error' | null;
  last_error: string | null;
  released_for_sdrpp: boolean;
  driver_v4l_verified: boolean;
  platform?: string;
  relay_mode?: boolean;
  host_online?: boolean;
  host_name?: string | null;
  connected_clients?: number;
  antenna_coach: AntennaCoachProfile;
}

export interface PresetChannel {
  id: string;
  name: string;
  frequency_hz: number;
  frequency_mhz: number;
  mode: string;
  bandwidth_hz: number;
  deemphasis_us: number;
  category: string;
  sdrpp_list: string;
  antenna_band: string;
  direct_sampling: boolean;
  web_action?: 'adsb' | 'ais' | null;
  notes: string;
}

export interface FmTransmitter {
  id: string;
  site: string;
  area: string;
  frequency_hz: number;
  frequency_mhz: number;
  lat: number;
  lon: number;
  erp_kw: number;
  distance_km: number;
  est_strength_pct: number;
  measured_dbfs: number | null;
  measured_pct: number | null;
  signal_bars: number;
}

export interface FmNetwork {
  id: string;
  name: string;
  region: string;
  language: string;
  category: string;
  best_tx: FmTransmitter | null;
  transmitters: FmTransmitter[];
}

export interface PresetsPayload {
  version: string;
  region: string;
  locations: {
    hk_center: { name: string; lat: number; lon: number };
    vhhh: { name: string; lat: number; lon: number };
    victoria_harbour: { name: string; lat: number; lon: number };
  };
  antenna_profiles: Record<string, AntennaCoachProfile>;
  channels: PresetChannel[];
  fm_networks: FmNetwork[];
}

export interface AircraftRecord {
  hex: string;
  callsign: string | null;
  lat: number | null;
  lon: number | null;
  alt_ft: number | null;
  alt_label: string | null;
  gs_kt: number | null;
  track_deg: number | null;
  vrate_fpm: number | null;
  squawk: string | null;
  rssi_dbfs: number | null;
  dist_nm: number | null;
  bearing_deg: number | null;
  seen_s: number;
  messages: number;
  category: string | null;
  trail: [number, number][];
}

export interface AdsbSnapshot {
  running: boolean;
  now: number;
  messages: number;
  msg_rate: number;
  aircraft_count: number;
  with_pos_count: number;
  aircraft: AircraftRecord[];
}

export interface VesselRecord {
  mmsi: string;
  imo?: number | null;
  shipname: string | null;
  callsign: string | null;
  shiptype: number | null;
  shiptype_text: string | null;
  vessel_class: 'passenger' | 'cargo' | 'tanker' | 'tug_pilot' | 'hsc' | 'fishing' | 'pleasure' | 'other';
  destination: string | null;
  status_text: string | null;
  eta?: string | null;
  draught_m?: number | null;
  length_m?: number | null;
  beam_m?: number | null;
  lat: number | null;
  lon: number | null;
  sog_kt: number | null;
  cog_deg: number | null;
  heading_deg: number | null;
  channel: string | null;
  signal_db: number | null;
  dist_nm: number | null;
  msg_count: number;
  age_s: number;
  trail: [number, number][];
}

export interface AircraftEnrichment {
  hex: string;
  country: string;
  registration: string | null;
  manufacturer: string | null;
  aircraft_type: string | null;
  icao_type: string | null;
  operator: string | null;
  route: {
    origin_iata: string | null;
    origin_name: string | null;
    origin_city: string | null;
    dest_iata: string | null;
    dest_name: string | null;
    dest_city: string | null;
  } | null;
  photo_url: string | null;
  photo_credit: string | null;
  photo_link: string | null;
  source: string;
}

export interface VesselEnrichment {
  mmsi: string;
  imo: number | null;
  flag_country: string;
  station_type: string;
  photo_url: string | null;
  photo_credit: string | null;
  photo_link: string | null;
  source: string;
}

export interface AisSnapshot {
  running: boolean;
  now: number;
  messages: number;
  vessel_count: number;
  with_pos_count: number;
  channels: string[];
  vessels: VesselRecord[];
}

export interface AudioMeta {
  type: 'audio_meta';
  rms_db: number;
  spectrum: number[];
  sample_rate: number;
}

export interface WaterfallFrame {
  type: 'waterfall';
  center_hz: number;
  span_hz: number;
  bandwidth_hz: number;
  min_db: number;
  max_db: number;
  bins: number[];
}

export interface GpsSatellite {
  prn: number;
  snr_ratio: number;
  doppler_hz: number;
  code_phase: number;
  detected: boolean;
}

export interface GpsSnapshot {
  running: boolean;
  scanning: boolean;
  timestamp: number;
  center_hz: number;
  detected_count: number;
  noise_floor_std?: number;
  bias_t_enabled: boolean;
  fix_status: string;
  note: string;
  l1_spectrum: number[];
  satellites: GpsSatellite[];
}

export type TrackKind = 'adsb' | 'ais';

export interface WatchRule {
  id: string;
  kind: TrackKind;
  target_id: string;
  label: string;
  enabled: boolean;
  alert_on_move: boolean;
  alert_on_stop: boolean;
  alert_on_appear: boolean;
  move_speed_kt: number;
  min_alt_ft: number | null;
  max_alt_ft: number | null;
  min_speed_kt: number | null;
  max_speed_kt: number | null;
  max_dist_nm: number | null;
  webhook_url: string;
  created_at: number;
}

export interface AlertEvent {
  id: number;
  rule_id: string;
  kind: TrackKind;
  target_id: string;
  target_name: string;
  event_type: string;
  message: string;
  ts: number;
  lat: number | null;
  lon: number | null;
  acknowledged: boolean;
}

export interface RecordedTrackSummary {
  kind: TrackKind;
  target_id: string;
  name: string;
  sublabel: string;
  first_seen: number;
  last_seen: number;
  point_count: number;
  last_lat: number | null;
  last_lon: number | null;
  last_speed_kt: number | null;
  last_alt_ft: number | null;
  last_heading: number | null;
  last_status: string | null;
  watched: boolean;
}

export interface TrackPoint {
  ts: number;
  lat: number;
  lon: number;
  alt_ft: number | null;
  speed_kt: number | null;
  heading_deg: number | null;
  vrate_fpm: number | null;
  status_text: string | null;
  squawk: string | null;
}

export interface RecordedTrackDetail {
  kind: TrackKind;
  target_id: string;
  name: string;
  sublabel: string;
  total_points: number;
  points: TrackPoint[];
}

export interface TimelineTarget {
  target_id: string;
  name: string;
  sublabel: string;
  watched: boolean;
  last_seen: number;
  points: TrackPoint[];
}

export interface MapTimelineDetail {
  kind: TrackKind;
  start_ts: number;
  end_ts: number;
  target_count: number;
  total_points: number;
  targets: TimelineTarget[];
}

export type FlipperEncryptionMode = 'none' | 'password' | 'hex';

export interface FlipperChatMessage {
  id: number;
  ts: number;
  sender: string;
  text: string;
  status: 'plaintext' | 'decrypted' | 'locked';
  frequency_hz: number;
  rssi_db: number;
  snr_db: number;
  cfo_hz: number;
  packet_count: number;
  fec_recovered: boolean;
  replay_warning: boolean;
  run_id: string | null;
  counter: number | null;
  raw_hex: string;
  byte_len: number;
}

export interface FlipperRawPacket {
  id: number;
  ts: number;
  frequency_hz: number;
  length: number;
  crc_ok: boolean;
  fec_recovered: boolean;
  rssi_db: number;
  snr_db: number;
  cfo_hz: number;
  hex: string;
  ascii: string;
}

export interface FlipperChatStats {
  packets_rx: number;
  crc_ok: number;
  fec_recovered: number;
  decrypted_count: number;
  locked_count: number;
  plaintext_count: number;
  replay_count: number;
  last_rssi_db: number | null;
  last_snr_db: number | null;
  last_cfo_hz: number | null;
  noise_floor_db: number;
  peak_db: number;
}

export interface FlipperChatSnapshot {
  running: boolean;
  receive_only: boolean;
  frequency_hz: number;
  long_range: boolean;
  encryption_mode: FlipperEncryptionMode;
  key_configured: boolean;
  key_fingerprint: string | null;
  stats: FlipperChatStats;
  messages: FlipperChatMessage[];
  packets: FlipperRawPacket[];
}

export type SatelliteProtocol = 'apt' | 'sstv' | 'lrpt' | 'hrpt' | 'voice' | 'telemetry';
export type SatelliteCategory = 'weather' | 'stations' | 'amateur' | 'science';
export type AptEnhancement = 'msa' | 'thermal' | 'raw' | 'visible';

export interface SatellitePhotoMeta {
  id: string;
  satellite: string;
  protocol: SatelliteProtocol;
  frequency_hz: number;
  enhancement: string;
  width: number;
  height: number;
  lines: number;
  sync_score: number;
  timestamp: number;
  source: string;
  size_bytes: number;
  image_url: string;
}

export interface SatelliteSnapshot {
  running: boolean;
  satellite_id: string;
  satellite_name: string;
  protocol: SatelliteProtocol;
  frequency_hz: number;
  bandwidth_hz: number;
  enhancement: AptEnhancement;
  auto_doppler: boolean;
  doppler_hz: number;
  signal_db: number;
  snr_db: number;
  sync_score: number;
  sync_locked: boolean;
  lines_decoded: number;
  status_note: string;
  satdump_available: boolean;
  started_at: number;
  live_preview_b64: string | null;
  live_preview_w: number;
  live_preview_h: number;
  photos: SatellitePhotoMeta[];
}

export interface SatellitePassWindow {
  aos_ts: number;
  tca_ts: number;
  los_ts: number;
  duration_s: number;
  max_el_deg: number;
  aos_az_deg: number;
  max_el_az_deg: number;
  los_az_deg: number;
  in_progress: boolean;
}

export interface SatellitePassItem {
  id: string;
  name: string;
  norad_id: number;
  frequency_hz: number;
  protocol: SatelliteProtocol;
  category: SatelliteCategory;
  bandwidth_hz: number;
  active_status: 'active' | 'event' | 'legacy';
  description: string;
  antenna_note: string;
  above_horizon: boolean;
  look: {
    az_deg: number;
    el_deg: number;
    range_km: number;
    range_rate_kms: number;
    doppler_hz: number;
    sat_lat: number;
    sat_lon: number;
    sat_alt_km: number;
  };
  next_passes: SatellitePassWindow[];
}

export interface SatellitePassesPayload {
  timestamp: number;
  obs_lat: number;
  obs_lon: number;
  tle_source: string;
  tle_fetched_at: number;
  satellites: SatellitePassItem[];
}

export interface ScannerBandPreset {
  id: string;
  name: string;
  start_hz: number;
  end_hz: number;
  demod_mode: string;
  bandwidth_hz: number;
  description: string;
}

export interface ScannerHit {
  frequency_hz: number;
  peak_db: number;
  snr_db: number;
  hits: number;
  last_seen: number;
  demod_mode: string;
  bandwidth_hz: number;
}

export interface ScannerSnapshot {
  running: boolean;
  band_id: string;
  band_name: string;
  start_hz: number;
  end_hz: number;
  demod_mode: string;
  bandwidth_hz: number;
  threshold_db: number;
  sweep_count: number;
  progress: number;
  noise_floor_db: number;
  spectrum: number[];
  hits: ScannerHit[];
  bands: ScannerBandPreset[];
}

export interface SpaceWeatherBand {
  band: string;
  rating: 'Good' | 'Fair' | 'Poor';
  score: number;
  note: string;
}

export interface SpaceWeatherSnapshot {
  timestamp: number;
  source: string;
  kp_index: number;
  kp_time: string;
  geomag_label: string;
  solar_flux_sfi: number;
  solar_wind_kms: number | null;
  noaa_scales: { R: number; S: number; G: number };
  bands: SpaceWeatherBand[];
}
