import React from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import DraggableFlatList, { ScaleDecorator, RenderItemParams } from 'react-native-draggable-flatlist';
import { GripVertical, Eye, EyeOff } from 'lucide-react-native';
import { colors, fonts } from '../theme';
import { BottomSheet } from './sheets';
import { brandLogoFor } from './brandLogos';
import { useData } from '../data/DataContext';
import { Account, displayName, isLiability, isInvestment } from '../types';

const kindLabel = (a: Account) =>
  isLiability(a) ? 'Card' : isInvestment(a) ? 'Investment' : 'Cash';

/** Long-press an account row (on the Accounts tab) to open this. Long-press +
 *  drag a row here to reorder; the eye hides an account behind "See all".
 *  Order + hidden persist and survive Plaid re-syncs. */
export function ManageAccountsSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { accounts, reorderAccounts, setAccountHidden } = useData();

  const renderItem = ({ item, drag, isActive }: RenderItemParams<Account>) => {
    const logo = brandLogoFor(item.institution);
    const hidden = item.hidden === 1;
    return (
      <ScaleDecorator activeScale={1.03}>
        <View style={[styles.row, isActive && styles.rowActive]}>
          <Pressable onLongPress={drag} delayLongPress={140} disabled={isActive} hitSlop={6} style={styles.grip}>
            <GripVertical size={18} color={colors.faint} />
          </Pressable>
          <View style={[styles.logo, hidden && styles.dim]}>
            {logo ? <SvgXml xml={logo} width="100%" height="100%" /> : <Text style={styles.logoFallback}>{(item.institution ?? item.name).slice(0, 1)}</Text>}
          </View>
          <View style={[styles.mid, hidden && styles.dim]}>
            <Text style={styles.name} numberOfLines={1}>{displayName(item)}{item.mask ? ` ••${item.mask}` : ''}</Text>
            <Text style={styles.sub}>{kindLabel(item).toUpperCase()}{hidden ? ' · HIDDEN' : ''}</Text>
          </View>
          <Pressable hitSlop={8} onPress={() => setAccountHidden(item.id, !hidden)} style={styles.iconBtn}>
            {hidden ? <EyeOff size={18} color={colors.faint} /> : <Eye size={18} color={colors.ink} />}
          </Pressable>
        </View>
      </ScaleDecorator>
    );
  };

  return (
    <BottomSheet visible={visible} onClose={onClose} title="Reorder & hide" scroll={false}>
      <Text style={styles.hint}>Hold a row and drag to reorder. The eye hides an account you don't use — it collapses behind "See all" on the Accounts tab.</Text>
      <GestureHandlerRootView style={styles.listWrap}>
        <DraggableFlatList
          data={accounts}
          keyExtractor={(a) => a.id}
          renderItem={renderItem}
          onDragEnd={({ data }) => reorderAccounts(data.map((a) => a.id))}
          activationDistance={12}
          containerStyle={styles.list}
          showsVerticalScrollIndicator={false}
        />
      </GestureHandlerRootView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  hint: { fontSize: 12.5, color: colors.inkSoft, lineHeight: 18, marginTop: 2, marginBottom: 12 },
  listWrap: { maxHeight: 460 },
  list: { backgroundColor: colors.card, borderRadius: 14, borderWidth: 1, borderColor: colors.line },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 10, borderBottomWidth: 1, borderBottomColor: colors.lineSoft, backgroundColor: colors.card },
  rowActive: { backgroundColor: colors.lineSoft, borderRadius: 12 },
  grip: { padding: 4 },
  dim: { opacity: 0.4 },
  logo: { width: 42, height: 28, borderRadius: 7, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card, alignItems: 'center', justifyContent: 'center', paddingVertical: 4, paddingHorizontal: 6, color: colors.ink },
  logoFallback: { fontFamily: fonts.serif, fontSize: 14, color: colors.ink },
  mid: { flex: 1, minWidth: 0 },
  name: { fontSize: 14, fontWeight: '600', color: colors.ink },
  sub: { fontSize: 9.5, fontFamily: fonts.mono, color: colors.faint, marginTop: 3, letterSpacing: 0.8 },
  iconBtn: { padding: 6 },
});
