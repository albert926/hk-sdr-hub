export type ThemeId = 'glass' | 'avionics' | 'daylight';

export interface ThemeMeta {
  id: ThemeId;
  label: string;
  description: string;
  defaultMapStyle: 'ofm_dark' | 'ofm_liberty';
}

export const THEMES: ThemeMeta[] = [
  {
    id: 'glass',
    label: 'Flighty Glass',
    description: 'Frosted obsidian glass over full-bleed dark radar',
    defaultMapStyle: 'ofm_dark',
  },
  {
    id: 'avionics',
    label: 'Avionics',
    description: 'Tactical matte cockpit instruments with amber accent',
    defaultMapStyle: 'ofm_dark',
  },
  {
    id: 'daylight',
    label: 'Daylight',
    description: 'High-contrast paper-white UI for outdoor plane spotting',
    defaultMapStyle: 'ofm_liberty',
  },
];

const THEME_STORAGE_KEY = 'hk_sdr_theme';

export function getSavedTheme(): ThemeId {
  if (typeof window === 'undefined') return 'glass';
  const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (raw === 'glass' || raw === 'avionics' || raw === 'daylight') {
    return raw;
  }
  return 'glass';
}

export function applyTheme(theme: ThemeId): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore storage errors
  }

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute(
      'content',
      theme === 'daylight' ? '#f4f6f9' : theme === 'avionics' ? '#0b0c0e' : '#0a0b0d'
    );
  }

  window.dispatchEvent(new CustomEvent<ThemeId>('hk-theme-change', { detail: theme }));
}
