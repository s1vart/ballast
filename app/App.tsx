import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, Pressable, StyleSheet, ActivityIndicator,
  ScrollView, useWindowDimensions, NativeSyntheticEvent, NativeScrollEvent, LayoutChangeEvent,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Updates from 'expo-updates';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFonts, SourceSerif4_400Regular, SourceSerif4_600SemiBold } from '@expo-google-fonts/source-serif-4';
import { Screen } from './src/components/Screen';
import { FeedbackProvider } from './src/components/Feedback';
import { DataProvider, useData } from './src/data/DataContext';
import { colors, fonts } from './src/theme';
import { Onboarding } from './src/screens/Onboarding';
import { BudgetsScreen } from './src/screens/BudgetsScreen';
import { GoalsScreen } from './src/screens/GoalsScreen';
import { AccountsScreen } from './src/screens/AccountsScreen';
import { PaycheckScreen } from './src/screens/PaycheckScreen';

const TABS: Array<{ key: string; label: string; Screen: React.ComponentType }> = [
  { key: 'budgets', label: 'Budgets', Screen: BudgetsScreen },
  { key: 'goals', label: 'Goals', Screen: GoalsScreen },
  { key: 'accounts', label: 'Accounts', Screen: AccountsScreen },
  { key: 'paycheck', label: 'Paycheck', Screen: PaycheckScreen },
];

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <FeedbackProvider>
          <DataProvider>
            <Root />
          </DataProvider>
        </FeedbackProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

/** Apply pending OTA updates on THIS launch (check → fetch → reload) so a new
 *  update lands on a single reopen, not the second one. Fire-and-forget; never
 *  blocks render, no-op in dev / when nothing new. */
function useEagerUpdates() {
  useEffect(() => {
    if (__DEV__) return;
    (async () => {
      try {
        const u = await Updates.checkForUpdateAsync();
        if (u.isAvailable) {
          const fetched = await Updates.fetchUpdateAsync();
          if (fetched.isNew) await Updates.reloadAsync();
        }
      } catch { /* offline / Tailscale off — try again next launch */ }
    })();
  }, []);
}

/** Gate first run on onboarding + the serif face; otherwise the main tab shell. */
function Root() {
  useEagerUpdates();
  const { loading, onboarded } = useData();
  const [fontsLoaded] = useFonts({ SourceSerif4_400Regular, SourceSerif4_600SemiBold });
  if (loading || !fontsLoaded) {
    return (
      <Screen>
        <View style={styles.loading}>
          <ActivityIndicator color={colors.ink} size="large" />
        </View>
      </Screen>
    );
  }
  return onboarded ? <Shell /> : <Onboarding />;
}

function Shell() {
  const { width } = useWindowDimensions();
  const [index, setIndex] = useState(0);
  const [pagerH, setPagerH] = useState(0);
  const pager = useRef<ScrollView>(null);

  // Native animated scroll — no JS-per-frame bridge lag. setIndex first so the
  // tab highlight flips instantly (no wait for the scroll to settle).
  const goTo = useCallback((i: number) => {
    setIndex(i);
    pager.current?.scrollTo({ x: i * width, animated: true });
  }, [width]);

  const onScrollEnd = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const i = Math.round(e.nativeEvent.contentOffset.x / width);
    if (i !== index) setIndex(i);
  }, [width, index]);

  const onLayout = useCallback((e: LayoutChangeEvent) => setPagerH(e.nativeEvent.layout.height), []);

  return (
    <Screen edges={['top']}>
      <StatusBar style="dark" />
      <View style={{ flex: 1 }} onLayout={onLayout}>
        <ScrollView
          ref={pager}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          onMomentumScrollEnd={onScrollEnd}
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
        >
          {TABS.map(({ key, Screen: S }) => (
            <View key={key} style={{ width, height: pagerH }}>
              <S />
            </View>
          ))}
        </ScrollView>
      </View>
      <TabBar index={index} onChange={goTo} />
    </Screen>
  );
}

/** Folio tab bar: full-height gapless touch zones (safe-area lives INSIDE each
 *  button, so there's no dead strip below), mono labels, active tick. */
function TabBar({ index, onChange }: { index: number; onChange: (i: number) => void }) {
  const insets = useSafeAreaInsets();
  const pad = Math.max(insets.bottom, 12);
  return (
    <View style={styles.tabbar}>
      {TABS.map((it, i) => {
        const active = i === index;
        return (
          <Pressable key={it.key} style={[styles.tab, { paddingBottom: pad + 20 }]} onPress={() => onChange(i)}>
            <View style={[styles.tick, active && styles.tickOn]} />
            <Text style={[styles.tabLabel, active && styles.tabLabelOn]}>{it.label.toUpperCase()}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  tabbar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: colors.line,
    backgroundColor: 'rgba(255,255,255,0.97)',
  },
  // each tab fills full width slice AND full height (incl. safe area) → gapless, no dead zone
  // touch zone unchanged; label just rides higher (less top pad, more bottom pad)
  tab: { flex: 1, alignItems: 'center', justifyContent: 'flex-start', gap: 11, paddingTop: 3 },
  tick: { width: 26, height: 2, backgroundColor: 'transparent' },
  tickOn: { backgroundColor: colors.ink },
  tabLabel: { fontSize: 10, fontFamily: fonts.mono, color: colors.faint, letterSpacing: 1.6 },
  tabLabelOn: { color: colors.ink, fontWeight: '700' },
});
