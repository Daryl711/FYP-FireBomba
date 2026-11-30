import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  RefreshControl,
  Alert,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS, SPACING, SHADOW } from "../../constants/theme";
import { useApp } from "../context/AppContext";
import supabase from "../config/supabase";
import EmergencyCallButton from "../components/EmergencyCallButton";
import usePullToRefresh from "../hooks/usePullToRefresh";

// While an admin is assigned this screen is replaced by the main app on its
// own, so it re-checks in the background as well as on demand.
const AUTO_CHECK_MS = 30000;

// Shown in place of the main tabs to a signed-in, non-admin user whose
// account has no bilik with rooms yet. Only shown after a successful check
// said so: if the check fails (offline), the normal app is shown instead.
export default function PendingAssignmentScreen({ navigation }) {
  const { t, user, isOnline, refreshRoomData, logout } = useApp();
  const [stillWaiting, setStillWaiting] = useState(false);

  // A successful check that leaves this screen mounted means still unassigned.
  const check = useCallback(async () => {
    const result = await refreshRoomData();
    if (result?.ok) setStillWaiting(true);
    return result;
  }, [refreshRoomData]);

  const { refreshing, onRefresh } = usePullToRefresh(check, t);

  // refreshRoomData is recreated on every context render; reading it through
  // a ref keeps the interval from restarting each time.
  const refreshRef = useRef(refreshRoomData);
  refreshRef.current = refreshRoomData;

  useEffect(() => {
    if (!isOnline) return undefined;
    const id = setInterval(() => refreshRef.current(), AUTO_CHECK_MS);
    return () => clearInterval(id);
  }, [isOnline]);

  const handleLogout = () => {
    Alert.alert(t("profile.signOutTitle"), t("profile.signOutConfirm"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("profile.signOut"),
        style: "destructive",
        onPress: async () => {
          const { error } = await supabase.auth.signOut();
          if (error) {
            Alert.alert("Logout Failed", error.message);
            return;
          }
          await logout();
        },
      },
    ]);
  };

  return (
    <SafeAreaView style={styles.container} edges={["top", "bottom"]}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            colors={[COLORS.primary]}
            tintColor={COLORS.primary}
          />
        }
      >
        <View style={styles.card}>
          <View style={styles.iconWrap}>
            <Ionicons name="hourglass-outline" size={36} color={COLORS.amber} />
          </View>
          <Text style={styles.title}>{t("pendingAssignment.title")}</Text>
          {user?.name ? <Text style={styles.name}>{user.name}</Text> : null}
          <Text style={styles.body}>{t("pendingAssignment.body")}</Text>
          <Text style={styles.hint}>{t("pendingAssignment.hint")}</Text>

          <TouchableOpacity
            style={[styles.primaryBtn, refreshing && styles.btnDisabled]}
            onPress={onRefresh}
            disabled={refreshing}
            accessibilityRole="button"
          >
            <Ionicons name="refresh" size={18} color={COLORS.white} />
            <Text style={styles.primaryText}>
              {refreshing
                ? t("pendingAssignment.checking")
                : t("pendingAssignment.checkAgain")}
            </Text>
          </TouchableOpacity>
          {stillWaiting && !refreshing ? (
            <Text style={styles.stillWaiting} accessibilityLiveRegion="polite">
              {t("pendingAssignment.stillWaiting")}
            </Text>
          ) : null}
        </View>

        <TouchableOpacity
          style={styles.linkCard}
          onPress={() => navigation.navigate("FireSafetyModules")}
          activeOpacity={0.75}
          accessibilityRole="button"
        >
          <View style={styles.linkIcon}>
            <Ionicons name="school-outline" size={22} color={COLORS.primary} />
          </View>
          <View style={styles.linkCopy}>
            <Text style={styles.linkTitle}>{t("pendingAssignment.fireSafety")}</Text>
            <Text style={styles.linkDesc}>{t("pendingAssignment.fireSafetyDesc")}</Text>
          </View>
          <Ionicons name="chevron-forward" size={20} color={COLORS.text3} />
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.logoutBtn}
          onPress={handleLogout}
          accessibilityRole="button"
        >
          <Ionicons name="log-out-outline" size={18} color={COLORS.primary} />
          <Text style={styles.logoutText}>{t("profile.signOut")}</Text>
        </TouchableOpacity>
      </ScrollView>
      <View style={styles.emergency}>
        <EmergencyCallButton t={t} />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  content: {
    flexGrow: 1,
    justifyContent: "center",
    padding: SPACING.xl,
    paddingTop: SPACING.xxxl + SPACING.xl,
    gap: SPACING.lg,
  },
  card: {
    backgroundColor: COLORS.card,
    borderRadius: RADIUS.xl,
    padding: SPACING.xxl,
    alignItems: "center",
    ...SHADOW.small,
  },
  iconWrap: {
    width: 72,
    height: 72,
    borderRadius: RADIUS.full,
    backgroundColor: COLORS.amberLight,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: SPACING.lg,
  },
  title: {
    fontSize: 20,
    fontWeight: "700",
    color: COLORS.text,
    textAlign: "center",
  },
  name: {
    fontSize: 14,
    color: COLORS.text2,
    marginTop: SPACING.xs,
  },
  body: {
    fontSize: 15,
    color: COLORS.text,
    textAlign: "center",
    lineHeight: 22,
    marginTop: SPACING.md,
  },
  hint: {
    fontSize: 13,
    color: COLORS.text2,
    textAlign: "center",
    lineHeight: 19,
    marginTop: SPACING.sm,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: SPACING.sm,
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.md,
    paddingVertical: SPACING.md,
    paddingHorizontal: SPACING.xl,
    marginTop: SPACING.xl,
    alignSelf: "stretch",
  },
  btnDisabled: { opacity: 0.6 },
  primaryText: { color: COLORS.white, fontSize: 15, fontWeight: "600" },
  stillWaiting: {
    fontSize: 13,
    color: COLORS.text2,
    textAlign: "center",
    marginTop: SPACING.md,
  },
  linkCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: COLORS.card,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    gap: SPACING.md,
    ...SHADOW.small,
  },
  linkIcon: {
    width: 40,
    height: 40,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.primaryLight,
    alignItems: "center",
    justifyContent: "center",
  },
  linkCopy: { flex: 1 },
  linkTitle: { fontSize: 15, fontWeight: "600", color: COLORS.text },
  linkDesc: { fontSize: 13, color: COLORS.text2, marginTop: 2 },
  logoutBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: SPACING.sm,
    paddingVertical: SPACING.md,
  },
  logoutText: { color: COLORS.primary, fontSize: 15, fontWeight: "600" },
  emergency: {
    position: "absolute",
    right: SPACING.lg,
    bottom: SPACING.xl,
  },
});
