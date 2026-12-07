export type AppMode = 'idle' | 'adsb' | 'ais' | 'radio';

export interface AntennaCoachProfile {
  id: 'adsb' | 'marine' | 'airband' | 'fm' | 'hf';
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
  active_freq_hz: number | null;
  radio_mode: string;
  bandwidth_hz: number;
  squelch_db: number;
  active_preset_id: string | null;
  active_preset_name: string | null;
  dongle_connected: boolean;
  dongle_name: string;
  sdrpp_running: boolean;
  usb_holder: string | null;
  usb_conflict: 'sdrpp_busy' | 'usb_busy' | 'device_missing' | 'decoder_error' | null;
  last_error: string | null;
  released_for_sdrpp: boolean;
  driver_v4l_verified: boolean;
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
  shipname: string | null;
  callsign: string | null;
  shiptype: number | null;
  shiptype_text: string | null;
  vessel_class: 'passenger' | 'cargo' | 'tanker' | 'tug_pilot' | 'hsc' | 'fishing' | 'pleasure' | 'other';
  destination: string | null;
  status_text: string | null;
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
