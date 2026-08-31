// Dashboard design tokens — "Folio" editorial monochrome.
// Ivory ground, ink everything, hairline borders, serif numerals, mono labels.
// COLOR MEANS MONEY ONLY: green = money in, red = money out. Every legacy
// accent token (teal, indigo, blue…) is deliberately remapped onto ink/neutrals
// so older components fall in line without individual edits.

import { Platform } from 'react-native';

export const colors = {
  ground: '#F7F5F0',
  card: '#FFFFFF',
  ink: '#17140D',
  inkMid: '#4A463B',
  inkSoft: '#6E6A60',
  greige: '#6E6A60',
  faint: '#ABA699',
  line: '#E7E3D9',
  lineSoft: '#F0EDE5',
  track: '#EBE8DF',
  // money — the only real color in the app
  good: '#177245',
  bad: '#B3261E',
  badBg: '#F3E4E2',
  warn: '#8F6A24',
  // legacy accents, all folded into the monochrome scheme
  teal: '#17140D',
  tealBright: '#17140D',
  mintBg: '#F0EDE5',
  indigo: '#17140D',
  blue: '#17140D',
  blueBg: '#F0EDE5',
  green: '#177245',
  greenBg: '#F0EDE5',
  scrim: 'rgba(23,20,13,0.45)',
} as const;

// Typography: serif carries numerals + titles, mono carries micro-labels.
// (Custom Android fonts ignore fontWeight — always pair fontFamily serif
// styles WITHOUT a fontWeight so the real face renders.)
export const fonts = {
  serif: 'SourceSerif4_600SemiBold',
  serifReg: 'SourceSerif4_400Regular',
  mono: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
} as const;

// Category "palette" — monochrome now; glyphs differentiate categories instead
// of color (see components/CategoryGlyph). Kept for API compatibility.
const MONO = { c: colors.ink, track: colors.track, tx: colors.ink };
export const categoryPalette: Record<string, { c: string; track: string; tx: string }> = {
  groceries: MONO, dining: MONO, transport: MONO, shopping: MONO, entertainment: MONO, health: MONO,
};

export function paletteFor(_id: string): { c: string; track: string; tx: string } {
  return MONO;
}

/** User-picked accent colors are retired visually — everything reads ink. */
export function ringPalette(_hex: string): { c: string; track: string; tx: string } {
  return MONO;
}

// Editor swatches (kept so existing pickers still render; values persist in the
// DB but no longer drive the UI).
export const CARD_COLORS = [
  '#17140D', '#4A463B', '#6E6A60', '#ABA699',
] as const;

export const ACCENT_COLORS = [
  '#17140D', '#4A463B', '#6E6A60', '#ABA699', '#177245', '#B3261E',
] as const;

export function guessCardColor(_text: string): string {
  return '#17140D';
}

export const radius = { card: 18, hero: 18, pill: 999, sheet: 22 } as const;

export const shadow = {
  card: {
    shadowColor: '#17140D',
    shadowOpacity: 0.05,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
} as const;

export const money = (n: number | null | undefined, opts?: { sign?: boolean }): string => {
  if (n == null) return '—';
  const sign = opts?.sign && n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

/** Serialize a Date to yyyy-mm-dd using LOCAL components (NOT toISOString, which is UTC
 *  and can shift the day/month/year across timezone boundaries). */
export const ymd = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
