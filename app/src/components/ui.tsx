import React from 'react';
import { View, Text, StyleSheet, ViewStyle, TextStyle, Pressable } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { LinearGradient } from 'expo-linear-gradient';
import { colors, fonts, radius, shadow } from '../theme';

/** White rounded card with a hairline border + whisper of shadow. */
export function Card({ children, style }: { children: React.ReactNode; style?: ViewStyle | ViewStyle[] }) {
  return <View style={[styles.card, style]}>{children}</View>;
}

/** Money text with tabular (aligned) digits. */
export function Money({ children, style }: { children: React.ReactNode; style?: TextStyle | TextStyle[] }) {
  return <Text style={[{ fontVariant: ['tabular-nums'] }, style]}>{children}</Text>;
}

/** "Section title ..... ACTION" row — serif title, mono uppercase action. */
export function SectionHead({ title, action, onAction }: { title: string; action?: string; onAction?: () => void }) {
  return (
    <View style={styles.sechead}>
      <Text style={styles.secheadTitle}>{title}</Text>
      {action ? (
        <Pressable onPress={onAction} hitSlop={8} style={styles.secheadBtn}>
          <Text style={styles.secheadAction}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Folio progress bar: gradient fill (light→ink) that ends in a slightly taller
 *  ink end cap, flush with the fill. Passing color=colors.bad renders the
 *  over-budget variant (solid red fill + red cap). */
export function HBar({ pct, color, track, height = 4 }: { pct: number; color?: string; track?: string; height?: number }) {
  const p = Math.min(Math.max(pct, 0), 100);
  const over = color === colors.bad;
  const capColor = over ? colors.bad : colors.ink;
  const endRadius = p >= 99.5 ? height / 2 : 0;
  return (
    <View style={{ height, borderRadius: height / 2, backgroundColor: track ?? colors.track }}>
      {over ? (
        <View style={{ width: `${p}%`, height: '100%', borderTopLeftRadius: height / 2, borderBottomLeftRadius: height / 2, borderTopRightRadius: endRadius, borderBottomRightRadius: endRadius, backgroundColor: colors.bad }} />
      ) : (
        <LinearGradient
          colors={['#948F83', '#4A463B', colors.ink]}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={{ width: `${p}%`, height: '100%', borderTopLeftRadius: height / 2, borderBottomLeftRadius: height / 2, borderTopRightRadius: endRadius, borderBottomRightRadius: endRadius }}
        />
      )}
      {p > 2 && p < 99.5 ? (
        <View style={{ position: 'absolute', left: `${p}%`, top: height / 2 - 6, marginLeft: -2, width: 2, height: 12, borderRadius: 1, backgroundColor: capColor }} />
      ) : null}
    </View>
  );
}

/** Donut progress ring (legacy — envelope cards now use HBar + a glyph). */
export function ProgressRing({ pct, color, track, textColor, size = 52, over = false }: {
  pct: number; color: string; track: string; textColor: string; size?: number; over?: boolean;
}) {
  const r = 26;
  const C = 2 * Math.PI * r;
  const arc = Math.min(Math.max(pct, 0), 1);
  const label = Math.max(Math.round(pct * 100), 0);
  const ringColor = over ? colors.bad : color;
  const labelColor = over ? colors.bad : textColor;
  return (
    <View style={{ width: size, height: size }}>
      <Svg width={size} height={size} viewBox="0 0 60 60">
        <Circle cx={30} cy={30} r={r} fill="none" stroke={over ? colors.badBg : track} strokeWidth={7} />
        <Circle
          cx={30} cy={30} r={r} fill="none" stroke={ringColor} strokeWidth={7}
          strokeLinecap="round"
          strokeDasharray={`${C}`}
          strokeDashoffset={C * (1 - arc)}
          transform="rotate(-90 30 30)"
        />
      </Svg>
      <View style={StyleSheet.absoluteFill as ViewStyle} pointerEvents="none">
        <View style={styles.ringCenter}>
          <Text style={[styles.ringPct, { color: labelColor }]}>{label}%</Text>
        </View>
      </View>
    </View>
  );
}

/** Small colored square swatch used in ledger-style rows. */
export function Swatch({ color }: { color: string }) {
  return <View style={{ width: 9, height: 9, borderRadius: 3, backgroundColor: color }} />;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.card,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: colors.line,
    ...shadow.card,
  },
  sechead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    marginTop: 20,
    marginBottom: 10,
    marginHorizontal: 2,
  },
  secheadTitle: { fontSize: 18, fontFamily: fonts.serif, color: colors.ink, letterSpacing: -0.2 },
  secheadBtn: { borderBottomWidth: 1, borderBottomColor: colors.line, paddingBottom: 2 },
  secheadAction: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, letterSpacing: 1.2, textTransform: 'uppercase' },
  ringCenter: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  ringPct: { fontSize: 12, fontWeight: '700' },
});
