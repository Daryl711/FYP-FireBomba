import TutorialTarget, {
  TutorialScrollView,
} from "../components/TutorialTarget";
import React, { useState, useEffect, useRef, useCallback } from "react";
import { useFocusEffect } from "@react-navigation/native";
import { Video } from "expo-av";
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Animated,
  Alert,
  RefreshControl,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS, SPACING, SHADOW } from "../../constants/theme";
import SensorReadingsChart from "../components/SensorReadingsChart";
import { useApp } from "../context/AppContext";
import usePullToRefresh from "../hooks/usePullToRefresh";
import {
  subscribeToSensorReadings,
  getPumpStatus,
  controlWaterPumpStatus,
  getCameraStatus,
} from "../services/api";

const THRESHOLDS = {
  temperature: 60,
  smoke: 1000,
  co: 50,
  humidity: 100,
};

const PUBLIC_API_URL = process.env.EXPO_PUBLIC_API_URL;

function SensorCard({ icon, label, value, unit, fillPct, fillColor }) {
  return (
    <View style={sStyles.card}>
      <View style={sStyles.iconWrap}>
        <Ionicons name={icon} size={20} color={COLORS.green} />
      </View>
      <Text style={sStyles.label}>{label}</Text>
      <Text style={sStyles.value}>
        {value}
        {unit ? <Text style={sStyles.unit}> {unit}</Text> : null}
      </Text>
      {fillPct !== undefined && (
        <View style={sStyles.bar}>
          <View
            style={[
              sStyles.fill,
              {
                width: `${fillPct}%`,
                backgroundColor: fillColor || COLORS.green,
              },
            ]}
          />
        </View>
      )}
    </View>
  );
}

const sStyles = StyleSheet.create({
  card: {
    backgroundColor: COLORS.white,
    borderRadius: RADIUS.lg,
    padding: SPACING.md,
    flex: 1,
    ...SHADOW.small,
  },
  iconWrap: {
    width: 36,
    height: 36,
    backgroundColor: COLORS.greenLight,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 8,
  },
  label: {
    fontSize: 10,
    fontWeight: "700",
    color: COLORS.text2,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  value: {
    fontSize: 22,
    fontWeight: "700",
    color: COLORS.green,
    marginTop: 3,
  },
  unit: {
    fontSize: 13,
    fontWeight: "400",
    color: COLORS.text2,
  },
  bar: {
    height: 4,
    backgroundColor: "#F0F0F0",
    borderRadius: 2,
    marginTop: 8,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 2,
  },
});

export default function RoomDetailScreen({ route, navigation }) {
  const { t, token } = useApp();
  const { room } = route?.params || {};

  const name = room?.name || "Room";

  const [sensorError, setSensorError] = useState(null);
  const [sensorReading, setSensorReading] = useState({});
  const [chartReadings, setChartReadings] = useState([]);
  const [pumpActive, setPumpActive] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(new Date());
  const [camTime, setCamTime] = useState(new Date());
  const [cameraActive, setCameraActive] = useState(false);
  const [risk, setRisk] = useState(null);
  const [riskStreamError, setRiskStreamError] = useState(false);

  const spinAnim = useRef(new Animated.Value(0)).current;
  const pumpPulse = useRef(new Animated.Value(1)).current;

  // Pull down to reload pump and camera status (the live sensor stream
  // reconnects on its own).
  const { refreshing, onRefresh } = usePullToRefresh(
    useCallback(async () => {
      if (!room?.roomId) return { ok: false };
      const [pump, camera] = await Promise.all([
        getPumpStatus(room.roomId),
        getCameraStatus(room.roomId),
      ]);
      if (!pump?.error) setPumpActive(Boolean(pump?.waterPumpStatus));
      if (!camera?.error) setCameraActive(camera?.cameraStatus === true);
      return { ok: !pump?.error && !camera?.error };
    }, [room?.roomId]),
    t,
  );

  useEffect(() => {
    const fetchPumpStatus = async () => {
      try {
        const data = await getPumpStatus(room.roomId);
        setPumpActive(Boolean(data.waterPumpStatus));
      } catch (err) {
        console.error("Failed to fetch pump status:", err);
      }
    };

    if (room?.roomId) fetchPumpStatus();
  }, [room?.roomId]);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      setCameraActive(false);
      if (room?.roomId) {
        getCameraStatus(room.roomId)
          .then((data) => {
            if (active)
              setCameraActive(!data?.error && data?.cameraStatus === true);
          })
          .catch((error) =>
            console.error("Failed to fetch camera status:", error),
          );
      }
      return () => {
        active = false;
        setCameraActive(false);
      };
    }, [room?.roomId]),
  );

  useEffect(() => {
    let mounted = true;
    let closeStream;
    let lastReadingId = 0;
    setRisk(null);
    setRiskStreamError(false);

    const handleReading = (reading) => {
      if (!mounted || String(reading.room_id) !== String(room?.roomId)) return;

      const readingId = Number(reading.reading_id);
      if (Number.isFinite(readingId) && readingId <= lastReadingId) return;
      if (Number.isFinite(readingId)) lastReadingId = readingId;

      const normalizedReading = {
        ...reading,
        flame: reading.flame ?? reading.flame_detected ?? false,
      };
      setSensorReading(normalizedReading);
      setChartReadings((current) => [...current, normalizedReading].slice(-20));
      setSensorError(null);
      setLastUpdated(
        new Date(reading.timestamp || reading.created_at || Date.now()),
      );
    };

    if (room?.roomId) {
      subscribeToSensorReadings(
        room.roomId,
        handleReading,
        (error) => {
          if (mounted) {
            setSensorError(error.message);
            setRiskStreamError(true);
          }
        },
        (update) => {
          if (!mounted || String(update.room_id) !== String(room?.roomId))
            return;
          setRisk(update);
          setRiskStreamError(false);
        },
      )
        .then((close) => {
          if (mounted) {
            closeStream = close;
          } else {
            close();
          }
        })
        .catch((error) => {
          if (mounted) setSensorError(error.message);
        });
    }

    return () => {
      mounted = false;
      closeStream?.();
    };
  }, [room?.roomId]);

  useEffect(() => {
    Animated.loop(
      Animated.timing(spinAnim, {
        toValue: 1,
        duration: 1200,
        useNativeDriver: true,
      }),
    ).start();
  }, [spinAnim]);

  useEffect(() => {
    const timer = setInterval(() => setCamTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (pumpActive) {
      Animated.loop(
        Animated.sequence([
          Animated.timing(pumpPulse, {
            toValue: 1.03,
            duration: 600,
            useNativeDriver: true,
          }),
          Animated.timing(pumpPulse, {
            toValue: 1,
            duration: 600,
            useNativeDriver: true,
          }),
        ]),
      ).start();
    } else {
      pumpPulse.stopAnimation();
      pumpPulse.setValue(1);
    }
  }, [pumpActive, pumpPulse]);

  useEffect(() => {
    if (sensorReading && Object.keys(sensorReading).length > 0) {
      setLastUpdated(new Date());
    }
  }, [sensorReading]);

  const sensors = {
    temperature: 0,
    smoke: 0,
    flame: false,
    co: 0,
    humidity: 0,
    ...sensorReading,
  };

  const spin = spinAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  const formatTime = (d) =>
    d.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

  // Poll the backend until the device reports the outcome of the command,
  // then always tell the user what happened (success, failure or no reply).
  const waitForPumpResult = async (target) => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));

      const data = await getPumpStatus(room.roomId);
      if (data?.error) continue;

      const operationStatus = data?.operationStatus;

      if (operationStatus?.status === "FAILED") {
        setPumpActive(Boolean(data.waterPumpStatus));
        setLastUpdated(new Date());
        Alert.alert(
          t("roomDetail.pumpFailedTitle"),
          t("roomDetail.pumpFailedMessage"),
        );
        return;
      }

      if (operationStatus?.status === "SUCCEEDED") {
        setPumpActive(Boolean(data.waterPumpStatus));
        setLastUpdated(new Date());
        if (data.waterPumpStatus) {
          Alert.alert(
            t("roomDetail.pumpSuccessActivatedTitle"),
            t("roomDetail.pumpSuccessActivatedMessage"),
          );
        } else {
          Alert.alert(
            t("roomDetail.pumpSuccessDeactivatedTitle"),
            t("roomDetail.pumpSuccessDeactivatedMessage"),
          );
        }
        return;
      }
    }

    // No confirmation from the device within 10 seconds.
    const latest = await getPumpStatus(room.roomId);
    setPumpActive(latest?.error ? !target : Boolean(latest.waterPumpStatus));
    setLastUpdated(new Date());
    Alert.alert(
      t("roomDetail.pumpTimeoutTitle"),
      t("roomDetail.pumpTimeoutMessage"),
    );
  };

  const sendPumpCommand = async (target) => {
    const result = await controlWaterPumpStatus(room.roomId, target ? 1 : 0);
    if (result?.error || result?.message === "Invalid water pump operation!") {
      Alert.alert(
        t("roomDetail.pumpFailedTitle"),
        result?.error || result?.message,
      );
      return;
    }
    setPumpActive(target);
    setLastUpdated(new Date());
    await waitForPumpResult(target);
  };

  const handlePumpToggle = () => {
    const target = !pumpActive;
    Alert.alert(
      target ? t("roomDetail.activateTitle") : t("roomDetail.deactivateTitle"),
      target
        ? t("roomDetail.activateConfirm", { room: name })
        : t("roomDetail.deactivateConfirm", { room: name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: target ? t("roomDetail.activate") : t("roomDetail.deactivate"),
          style: "destructive",
          onPress: () => sendPumpCommand(target),
        },
      ],
    );
  };

  const tempPct = Math.min(
    (sensors.temperature / THRESHOLDS.temperature) * 100,
    100,
  );
  const smokePct = Math.min((sensors.smoke / THRESHOLDS.smoke) * 100, 100);
  const coPct = Math.min((sensors.co / THRESHOLDS.co) * 100, 100);
  const humidityPct = Math.min(sensors.humidity ?? 0, 100);
  const riskFresh =
    risk &&
    String(risk.room_id) === String(room?.roomId) &&
    !riskStreamError &&
    camTime.getTime() - Date.parse(risk.timestamp) <= 30000;
  const riskColor = riskFresh
    ? { Critical: COLORS.primary, Warning: "#C2410C", Normal: "#047857" }[
        risk.severity
      ]
    : COLORS.text2;
  const riskLabel = riskFresh
    ? t(`roomDetail.risk${risk.severity}`)
    : t(risk ? "roomDetail.riskUnavailable" : "roomDetail.riskWaiting");

  if (!room) {
    return (
      <SafeAreaView style={styles.container} edges={["top"]}>
        <View style={styles.unavailableWrap}>
          <Text style={styles.unavailableText}>
            {t("roomDetail.unavailable")}
          </Text>
          <TouchableOpacity
            style={styles.unavailableBtn}
            onPress={() => navigation.goBack()}
          >
            <Text style={styles.unavailableBtnText}>
              {t("roomDetail.goBack")}
            </Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={["top"]}>
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.backBtn}
          onPress={() => navigation.goBack()}
        >
          <Ionicons name="arrow-back" size={20} color={COLORS.text} />
        </TouchableOpacity>
        <View>
          <Text style={styles.headerTitle}>{name}</Text>
          <Text style={styles.headerSub}>
            {t("roomDetail.realtimeMonitoring")}
          </Text>
        </View>
        <View
          style={[
            styles.statusDot,
            {
              backgroundColor: riskColor,
            },
          ]}
        />
      </View>

      <TutorialScrollView
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={COLORS.primary}
            colors={[COLORS.primary]}
          />
        }
      >
        {cameraActive && (
          <TutorialTarget id="roomDetail" style={styles.cameraBlock}>
            <Video
              source={{
                uri: `${PUBLIC_API_URL}/live/room1/index.m3u8`,
              }}
              style={styles.rtcView}
              resizeMode="cover"
              shouldPlay
              isLooping={false}
              useNativeControls={false}
              progressUpdateIntervalMillis={500}
              onError={(e) => console.warn("Recording playback failed:", e)}
            />
            <View style={styles.recBadge}>
              <View style={styles.recDot} />
              <Text style={styles.recText}>REC</Text>
            </View>
            <Text style={styles.camTime}>{formatTime(camTime)}</Text>
          </TutorialTarget>
        )}

        <View style={styles.riskCard} accessibilityLiveRegion="polite">
          <View style={[styles.riskSquare, { backgroundColor: riskColor }]}>
            <Ionicons
              name="shield-checkmark-outline"
              size={22}
              color={COLORS.white}
            />
            <Text style={styles.riskScore}>{riskFresh ? risk.score : "—"}</Text>
            <Text style={styles.riskScale}>/ 100</Text>
          </View>
          <View style={styles.riskDetails}>
            <Text style={styles.riskTitle}>{t("roomDetail.fireRisk")}</Text>
            <Text style={[styles.riskSeverity, { color: riskColor }]}>
              {riskLabel}
            </Text>
            <Text style={styles.riskMeta}>
              {riskFresh
                ? `${t("roomDetail.lastUpdate")}: ${formatTime(new Date(risk.timestamp))}`
                : t("roomDetail.riskAwaitingUpdate")}
            </Text>
          </View>
        </View>

        {sensorError !== null && (
          <View
            style={{
              paddingHorizontal: SPACING.lg,
              marginBottom: SPACING.sm,
            }}
          >
            <Text style={{ fontSize: 12, color: COLORS.primary }}>
              {sensorError}
            </Text>
          </View>
        )}

        <View
          style={[
            styles.sensorGrid,
            !cameraActive ? { marginTop: SPACING.lg } : null,
          ]}
        >
          <TutorialTarget
            id={cameraActive ? null : "roomDetail"}
            style={styles.sensorRow}
          >
            <SensorCard
              icon="thermometer-outline"
              label={t("roomDetail.temperature")}
              value={sensors.temperature}
              unit="°C"
              fillPct={tempPct}
              fillColor={
                sensors.temperature > 30 ? COLORS.primary : COLORS.green
              }
            />
            <SensorCard
              icon="cloud-outline"
              label={t("roomDetail.smoke")}
              value={sensors.smoke}
              unit="ppm"
              fillPct={smokePct}
              fillColor={COLORS.blue}
            />
          </TutorialTarget>

          <View style={styles.sensorRow}>
            <SensorCard
              icon="flask-outline"
              label={t("roomDetail.co")}
              value={sensors.co}
              unit="ppm"
              fillPct={coPct}
              fillColor={COLORS.amber}
            />
            <View style={[sStyles.card, { justifyContent: "center" }]}>
              <View style={sStyles.iconWrap}>
                <Ionicons name="flame-outline" size={20} color={COLORS.green} />
              </View>
              <Text style={sStyles.label}>{t("roomDetail.flame")}</Text>
              <Text
                style={[
                  sStyles.value,
                  {
                    color: sensors.flame ? COLORS.primary : COLORS.green,
                    fontSize: 18,
                  },
                ]}
              >
                {sensors.flame
                  ? t("roomDetail.detected")
                  : t("roomDetail.clear")}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: sensors.flame ? COLORS.primary : COLORS.green,
                  marginTop: 8,
                }}
              >
                {sensors.flame
                  ? `WARNING: ${t("roomDetail.flameDetected")}`
                  : t("roomDetail.noFlameDetected")}
              </Text>
            </View>
          </View>

          <View style={{ alignItems: "center" }}>
            <View style={{ width: "47.5%" }}>
              <SensorCard
                icon="water-outline"
                label="Humidity"
                value={sensors.humidity ?? 0}
                unit="%"
                fillPct={humidityPct}
                fillColor={COLORS.blue}
              />
            </View>
          </View>
        </View>

        <View style={styles.historyCard}>
          <Text style={styles.cardTitle}>Latest sensor readings</Text>
          <SensorReadingsChart data={chartReadings} />
          <TouchableOpacity
            style={styles.historyButton}
            onPress={() => navigation.navigate("SensorHistory", { room })}
            activeOpacity={0.8}
          >
            <Ionicons name="time-outline" size={18} color={COLORS.white} />
            <Text style={styles.historyButtonText}>Sensor History</Text>
          </TouchableOpacity>
        </View>

        <Animated.View
          style={[styles.pumpCard, { transform: [{ scale: pumpPulse }] }]}
        >
          <View style={styles.pumpTop}>
            <View>
              <Text style={styles.cardTitle}>
                {t("roomDetail.waterPumpSystem")}
              </Text>
              <Text style={styles.pumpSub}>
                {t("roomDetail.manualSuppression")}
              </Text>
            </View>
            <Ionicons name="water-outline" size={24} color={COLORS.text3} />
          </View>

          <View style={styles.pumpStatusRow}>
            <Text style={styles.pumpStatusLbl}>{t("roomDetail.status")}</Text>
            <View
              style={[
                styles.pumpBadge,
                pumpActive ? styles.badgeActive : styles.badgeStandby,
              ]}
            >
              <Text
                style={[
                  styles.pumpBadgeText,
                  { color: pumpActive ? COLORS.green : COLORS.text2 },
                ]}
              >
                {pumpActive ? t("roomDetail.active") : t("roomDetail.standby")}
              </Text>
            </View>
          </View>

          <TutorialTarget id="waterPump">
            <TouchableOpacity
              style={[styles.pumpBtn, pumpActive && styles.pumpBtnActive]}
              onPress={handlePumpToggle}
              activeOpacity={0.85}
            >
              <Ionicons name="power" size={18} color={COLORS.white} />
              <Text style={styles.pumpBtnText}>
                {pumpActive
                  ? t("roomDetail.deactivatePump")
                  : t("roomDetail.activatePump")}
              </Text>
            </TouchableOpacity>
          </TutorialTarget>

          <View style={styles.pumpMeta}>
            <View>
              <Text style={styles.pumpMetaLbl}>
                {t("roomDetail.lastUpdate")}
              </Text>
              <Text style={styles.pumpMetaVal}>{formatTime(lastUpdated)}</Text>
            </View>
            <View style={{ alignItems: "flex-end" }}>
              <Text style={styles.pumpMetaLbl}>
                {t("roomDetail.connection")}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  marginTop: 2,
                }}
              >
                <View style={styles.onlineDot} />
                <Text style={styles.pumpMetaVal}>{t("roomDetail.online")}</Text>
              </View>
            </View>
          </View>
        </Animated.View>

        <View style={{ height: SPACING.xxl }} />
      </TutorialScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  unavailableWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: SPACING.lg,
    gap: SPACING.md,
  },
  unavailableText: {
    fontSize: 15,
    color: COLORS.text2,
    textAlign: "center",
  },
  unavailableBtn: {
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.md,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.sm,
  },
  unavailableBtnText: {
    color: COLORS.white,
    fontWeight: "700",
  },
  header: {
    backgroundColor: COLORS.white,
    paddingHorizontal: SPACING.xl,
    paddingTop: SPACING.md,
    paddingBottom: SPACING.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: SPACING.md,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  backBtn: {
    width: 34,
    height: 34,
    backgroundColor: COLORS.bg,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: COLORS.text,
  },
  headerSub: {
    fontSize: 12,
    color: COLORS.text2,
    marginTop: 1,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginLeft: "auto",
  },
  riskCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACING.lg,
    margin: SPACING.lg,
    marginBottom: 0,
    padding: SPACING.md,
    backgroundColor: COLORS.white,
    borderRadius: RADIUS.lg,
    ...SHADOW.small,
  },
  riskSquare: {
    width: 112,
    aspectRatio: 1,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
  },
  riskScore: {
    color: COLORS.white,
    fontSize: 32,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  riskScale: { color: COLORS.white, fontSize: 12, fontWeight: "600" },
  riskDetails: { flex: 1 },
  riskTitle: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  riskSeverity: { fontSize: 20, fontWeight: "800", marginTop: 4 },
  riskMeta: { color: COLORS.text2, fontSize: 11, marginTop: 8 },
  cameraBlock: {
    margin: SPACING.lg,
    backgroundColor: "#0D0D0D",
    borderRadius: RADIUS.xl,
    height: 200,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    position: "relative",
  },
  cameraInner: {
    alignItems: "center",
  },
  spinner: {
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 3,
    borderColor: "rgba(255,255,255,0.1)",
    borderTopColor: COLORS.primary,
    marginBottom: 12,
  },
  camLabel: {
    color: COLORS.white,
    fontSize: 14,
    fontWeight: "500",
  },
  camRoom: {
    color: "rgba(255,255,255,0.6)",
    fontSize: 12,
    marginTop: 3,
  },
  recBadge: {
    position: "absolute",
    top: 12,
    left: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  recDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: COLORS.primary,
  },
  recText: {
    color: COLORS.white,
    fontSize: 11,
    fontWeight: "700",
  },
  camTime: {
    position: "absolute",
    bottom: 10,
    right: 12,
    color: "rgba(255,255,255,0.65)",
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  sensorGrid: {
    paddingHorizontal: SPACING.lg,
    gap: SPACING.md,
    marginBottom: SPACING.md,
    marginTop: 0, // default
  },
  sensorRow: {
    flexDirection: "row",
    gap: SPACING.md,
  },

  rtcView: {
    width: "100%",
    height: "100%",
    position: "absolute",
  },
  historyCard: {
    backgroundColor: COLORS.white,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    marginHorizontal: SPACING.lg,
    marginBottom: SPACING.md,
    ...SHADOW.small,
  },
  historyButton: {
    backgroundColor: COLORS.blue,
    borderRadius: RADIUS.md,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: SPACING.sm,
    marginTop: SPACING.md,
  },
  historyButtonText: {
    color: COLORS.white,
    fontSize: 14,
    fontWeight: "700",
  },
  chartEmpty: {
    height: 140,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.bg,
    alignItems: "center",
    justifyContent: "center",
  },
  chartEmptyText: {
    fontSize: 12,
    color: COLORS.text2,
    fontWeight: "500",
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: COLORS.text,
    marginBottom: SPACING.md,
  },
  pumpCard: {
    backgroundColor: COLORS.white,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    marginHorizontal: SPACING.lg,
    ...SHADOW.small,
  },
  pumpTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    marginBottom: SPACING.md,
  },
  pumpSub: {
    fontSize: 12,
    color: COLORS.text2,
    marginTop: 2,
  },
  pumpStatusRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    backgroundColor: COLORS.bg,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
  },
  pumpStatusLbl: {
    fontSize: 13,
    color: COLORS.text2,
  },
  pumpBadge: {
    borderRadius: RADIUS.full,
    paddingHorizontal: SPACING.md,
    paddingVertical: 4,
  },
  badgeStandby: {
    backgroundColor: "#F0F0F0",
  },
  badgeActive: {
    backgroundColor: COLORS.greenLight,
  },
  pumpBadgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  pumpBtn: {
    backgroundColor: COLORS.blue,
    borderRadius: RADIUS.lg,
    paddingVertical: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: SPACING.sm,
    marginBottom: SPACING.md,
  },
  pumpBtnActive: {
    backgroundColor: COLORS.primary,
  },
  pumpBtnText: {
    color: COLORS.white,
    fontSize: 15,
    fontWeight: "700",
  },
  pumpMeta: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: SPACING.md,
  },
  pumpMetaLbl: {
    fontSize: 12,
    color: COLORS.text2,
  },
  pumpMetaVal: {
    fontSize: 13,
    fontWeight: "600",
    color: COLORS.text,
    marginTop: 2,
  },
  onlineDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: COLORS.green,
  },
});
