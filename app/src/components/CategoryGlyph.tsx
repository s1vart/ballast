import React from 'react';
import {
  ShoppingBasket, Utensils, CarFront, Tag, Popcorn, Repeat2, Plane, HeartPulse,
  Package, House, Zap, Coffee, Gift, PawPrint, GraduationCap, Wrench, ShieldCheck,
  PiggyBank, RockingChair,
} from 'lucide-react-native';
import { colors } from '../theme';

type Icon = typeof Package;

// Category color is retired — a line glyph identifies each envelope/goal instead.
// Matched by NAME so custom envelopes pick up sensible symbols automatically.
const MAP: Array<[RegExp, Icon]> = [
  [/grocer/i, ShoppingBasket],
  [/dining|restaurant|food|drink|eat/i, Utensils],
  [/transport|gas|fuel|car|auto|commute/i, CarFront],
  [/entertain|movie|game/i, Popcorn],
  [/subscri/i, Repeat2],
  [/travel|flight|vacation|trip/i, Plane],
  [/health|medical|fitness|personal/i, HeartPulse],
  [/rent|housing|home(?! fix)/i, House],
  [/utilit|electric|power|internet|phone/i, Zap],
  [/coffee/i, Coffee],
  [/gift/i, Gift],
  [/pet/i, PawPrint],
  [/educat|school|tuition/i, GraduationCap],
  [/fix|repair|maintenance/i, Wrench],
  [/insur|emergency/i, ShieldCheck],
  [/retire|401|pension/i, RockingChair],
  [/roth|ira|invest|saving|fund/i, PiggyBank],
  [/shop/i, Tag],
];

export function glyphFor(name: string): Icon {
  for (const [re, icon] of MAP) if (re.test(name)) return icon;
  return Package; // "Other"
}

export function CategoryGlyph({ name, size = 22, color = colors.ink, strokeWidth = 1.75 }: {
  name: string; size?: number; color?: string; strokeWidth?: number;
}) {
  const Icon = glyphFor(name);
  return <Icon size={size} color={color} strokeWidth={strokeWidth} />;
}
