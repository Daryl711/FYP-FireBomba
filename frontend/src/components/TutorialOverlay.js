import React, { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  BackHandler,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
} from "react-native";
import Svg, { Path } from "react-native-svg";
import { COLORS, RADIUS, SHADOW } from "../../constants/theme";
import { useApp } from "../context/AppContext";
import { getRoomsByBilik } from "../services/api";
import { navigateInMain, currentRouteName } from "../navigation/navigationRef";
import { useTutorialTargets } from "./TutorialTarget";
import { getTutorialLayout } from "./tutorialLayout";

// Each target builds NEW params objects on every call. React Navigation
// remembers nested params it has already applied (by object identity) and
// ignores them if passed again, so reusing one shared object made a replayed
// tour unable to return to Home. `pop: true` goes back to a screen already in
// the stack instead of pushing a duplicate on every tour.
const tabScreen = (tab, screen, params) => () => ({
  screen: tab,
  params: { screen, params, pop: true },
});
const HOME = tabScreen("Home", "HomeMain");
const ROOMS = tabScreen("Rooms", "RoomsList");
const roomDetail = (room) => tabScreen("Rooms", "ListRoomDetail", { room })();
// `route` is the screen each step must end up on; the overlay keeps
// navigating until the app is really there (see the navigation effect).
const STEPS = [
  { key: "welcome", anchor: "tab-Home", target: HOME, route: "HomeMain" },
  { key: "home", anchor: "home", target: HOME, route: "HomeMain" },
  {
    key: "systemStatus",
    anchor: "systemStatus",
    target: HOME,
    route: "HomeMain",
  },
  {
    key: "recentAlerts",
    anchor: "recentAlerts",
    target: HOME,
    route: "HomeMain",
  },
  {
    key: "callBomba",
    anchor: "callBomba",
    target: HOME,
    route: "HomeMain",
  },
  {
    key: "rooms",
    anchor: "tab-Rooms",
    target: ROOMS,
    route: "RoomsList",
  },
  {
    key: "roomDetail",
    anchor: "roomDetail",
    target: roomDetail,
    route: "ListRoomDetail",
    needsRoom: true,
  },
  {
    key: "waterPump",
    anchor: "waterPump",
    target: roomDetail,
    route: "ListRoomDetail",
    needsRoom: true,
  },
  {
    key: "alerts",
    anchor: "tab-Notifications",
    target: () => ({ screen: "Notifications" }),
    route: "Notifications",
  },
  {
    key: "profile",
    anchor: "tab-Profile",
    target: tabScreen("Profile", "ProfileMain"),
    route: "ProfileMain",
  },
  {
    key: "security",
    anchor: "security",
    target: tabScreen("Profile", "Security"),
    route: "Security",
  },
];
// ~1s at one measurement every 180ms.
const MAX_WAIT_TICKS = 6;
const sameFrame = (a, b) =>
  Object.keys(b).every((key) => Math.abs(b[key] - a[key]) < 1);
const LANGUAGES = [
  { code: "en", label: "EN", nameKey: "profile.english" },
  { code: "ms", label: "BM", nameKey: "profile.bahasaMalaysia" },
];

export default function TutorialOverlay({ visible, onClose }) {
  const { t, bilik, language, setLanguage } = useApp();
  const targets = useTutorialTargets();
  const window = useWindowDimensions();
  const root = useRef(null);
  const [stepKey, setStepKey] = useState("welcome");
  const [sampleRoom, setSampleRoom] = useState(null);
  const [frame, setFrame] = useState(null);
  const [ready, setReady] = useState(false);
  const [bubbleHeight, setBubbleHeight] = useState(190);
  const [viewport, setViewport] = useState({
    width: window.width,
    height: window.height,
  });
  const steps = STEPS.filter((item) => !item.needsRoom || sampleRoom);
  const step = Math.max(
    0,
    steps.findIndex((item) => item.key === stepKey),
  );
  const current = steps[step];
  const isLast = step === steps.length - 1;

  useEffect(() => {
    if (!visible) {
      setStepKey("welcome");
      return;
    }
    setSampleRoom(null);
    if (!bilik?.bilikId) return;
    let mounted = true;
    getRoomsByBilik(bilik.bilikId)
      .then((rooms) => {
        if (mounted && Array.isArray(rooms)) setSampleRoom(rooms[0] || null);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [visible, bilik?.bilikId]);

  // Safety net: check where the app actually is and navigate again until the
  // step's screen is showing, in case a navigate is dropped.
  useEffect(() => {
    if (!visible) return;
    // Fresh params every attempt, or a retry is ignored as already applied.
    const go = () => navigateInMain(current.target(sampleRoom));
    let cancel = go();
    const timer = setInterval(() => {
      const name = currentRouteName();
      if (name === null || name === current.route) return;
      cancel();
      cancel = go();
    }, 400);
    return () => {
      clearInterval(timer);
      cancel();
    };
  }, [visible, current.key, sampleRoom]);

  // Measure after navigation and continue during transitions, async content,
  // rotation, and language changes. Coordinates are relative to the overlay root.
  // A position is only drawn once two readings in a row agree, so the box never
  // lands on a screen that is still sliding in, scrolling, or filling with data.
  useEffect(() => {
    setFrame(null);
    setReady(false);
    if (!visible) return;
    let active = true;
    let previous = null;
    let ticks = 0;
    const measure = () => {
      // Feature not on screen (e.g. still loading): after ~1s show the bubble
      // centred rather than leaving the user with nothing.
      if (++ticks >= MAX_WAIT_TICKS) setReady(true);
      const entry = targets?.get(current.anchor);
      if (!entry?.ref.current || !root.current) return;
      root.current.measureInWindow((rootX, rootY) => {
        entry.ref.current?.measureInWindow((x, y, width, height) => {
          if (!active || !width || !height) return;
          const commit = () => {
            if (!active) return;
            const next = { x: x - rootX, y: y - rootY, width, height };
            const settled = previous && sameFrame(previous, next);
            previous = next;
            if (!settled) return;
            setFrame((prev) => (prev && sameFrame(prev, next) ? prev : next));
            setReady(true);
          };
          if (entry.scroll?.ref.current) {
            entry.scroll.ref.current.measureInWindow((sx, sy, sw, sh) => {
              if (!active) return;
              // Reveal the entire feature when possible, with room for its bubble.
              if (y < sy + 8 || y + height > sy + sh - 8) {
                const delta =
                  y < sy + 8 ? y - sy - 12 : y + height - sy - sh + 12;
                entry.scroll.ref.current?.scrollTo({
                  y: Math.max(0, entry.scroll.offset + delta),
                  animated: false,
                });
                // This reading is from before the scroll; measure again next tick.
                previous = null;
                return;
              }
              commit();
            });
          } else commit();
        });
      });
    };
    const timer = setInterval(measure, 180);
    measure();
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [
    visible,
    current.key,
    targets,
    viewport.width,
    viewport.height,
    language,
  ]);

  const close = () => {
    setStepKey("welcome");
    navigateInMain(HOME());
    onClose();
  };
  // Android back button skips the tour (the Modal used to do this).
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!visible) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeRef.current();
      return true;
    });
    return () => sub.remove();
  }, [visible]);

  // Drawn inside the app's own window, not a Modal: a Modal is a separate
  // Android window whose origin can differ from the app's when the system
  // navigation/status bars show or hide (immersive mode), which shifted the
  // highlight away from the feature. One window means one coordinate space.
  if (!visible) return null;
  const layout = getTutorialLayout(viewport, frame, bubbleHeight);
  const { highlight: h, bubble: b, below, arrowX } = layout;
  const hole = h
    ? `M${h.x},${h.y} h${h.width} v${h.height} h-${h.width} Z`
    : "";

  return (
    <View
      ref={root}
      collapsable={false}
      style={styles.overlay}
      accessibilityViewIsModal
      onLayout={({ nativeEvent: { layout } }) =>
        setViewport({ width: layout.width, height: layout.height })
      }
    >
      <Svg
        width={viewport.width}
        height={viewport.height}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      >
        <Path
          d={`M0,0 H${viewport.width} V${viewport.height} H0 Z ${hole}`}
          fill="rgba(0,0,0,0.28)"
          fillRule="evenodd"
        />
      </Svg>
      {h && ready && (
        <View
          pointerEvents="none"
          style={[
            styles.highlight,
            { left: h.x, top: h.y, width: h.width, height: h.height },
          ]}
        />
      )}
      <View
        style={[
          styles.bubble,
          {
            left: b.x,
            top: b.y,
            width: b.width,
            maxHeight: b.maxHeight,
            opacity: ready ? 1 : 0,
          },
        ]}
        pointerEvents={ready ? "auto" : "none"}
        onLayout={({ nativeEvent: { layout } }) =>
          setBubbleHeight(layout.height)
        }
        accessibilityViewIsModal
      >
        {h && (
          <View
            pointerEvents="none"
            style={[
              styles.arrow,
              { left: arrowX, [below ? "top" : "bottom"]: -6 },
            ]}
          />
        )}
        <ScrollView
          bounces={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.bubbleContent}
        >
          <View style={styles.row}>
            <Text style={styles.counter}>
              {step + 1}/{steps.length}
            </Text>
            <View style={styles.languages}>
              {LANGUAGES.map(({ code, label, nameKey }) => (
                <TouchableOpacity
                  key={code}
                  onPress={() => setLanguage(code)}
                  style={[
                    styles.language,
                    language === code && styles.languageActive,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={t(nameKey)}
                  accessibilityState={{ selected: language === code }}
                >
                  <Text
                    style={[
                      styles.languageText,
                      language === code && styles.languageTextActive,
                    ]}
                  >
                    {label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity
              onPress={close}
              style={styles.skip}
              accessibilityRole="button"
            >
              <Text style={styles.secondaryText}>{t("tutorial.skip")}</Text>
            </TouchableOpacity>
          </View>
          <Text
            style={styles.title}
            accessibilityRole="header"
            accessibilityLiveRegion="polite"
          >
            {t(`tutorial.steps.${current.key}.title`)}
          </Text>
          <Text style={styles.desc}>
            {t(`tutorial.steps.${current.key}.desc`)}
          </Text>
          <View style={styles.controls}>
            {step > 0 && (
              <TouchableOpacity
                onPress={() => setStepKey(steps[step - 1].key)}
                style={styles.back}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryText}>{t("tutorial.back")}</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={() =>
                isLast ? close() : setStepKey(steps[step + 1].key)
              }
              style={styles.next}
              accessibilityRole="button"
            >
              <Text style={styles.nextText}>
                {t(isLast ? "tutorial.done" : "tutorial.next")}
              </Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Above the navigator and the connection banner; elevation sets the drawing
  // order on Android.
  overlay: { ...StyleSheet.absoluteFillObject, zIndex: 1000, elevation: 1000 },
  highlight: {
    position: "absolute",
    borderWidth: 2,
    borderColor: COLORS.primary,
    borderRadius: 10,
  },
  bubble: {
    position: "absolute",
    backgroundColor: COLORS.white,
    borderRadius: RADIUS.lg,
    ...SHADOW.medium,
  },
  bubbleContent: { padding: 14 },
  arrow: {
    position: "absolute",
    width: 12,
    height: 12,
    backgroundColor: COLORS.white,
    transform: [{ rotate: "45deg" }],
  },
  row: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
  counter: { flex: 1, fontSize: 12, color: COLORS.text3 },
  languages: {
    flexDirection: "row",
    borderRadius: RADIUS.full,
    backgroundColor: COLORS.bg,
  },
  language: {
    paddingHorizontal: 9,
    minHeight: 32,
    justifyContent: "center",
    borderRadius: RADIUS.full,
  },
  languageActive: { backgroundColor: COLORS.primary },
  languageText: { fontSize: 11, fontWeight: "700", color: COLORS.text2 },
  languageTextActive: { color: COLORS.white },
  skip: { paddingHorizontal: 4, minHeight: 32, justifyContent: "center" },
  title: {
    fontSize: 16,
    fontWeight: "700",
    color: COLORS.text,
    marginBottom: 5,
  },
  desc: { fontSize: 13, lineHeight: 19, color: COLORS.text2 },
  controls: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 12,
    marginTop: 12,
  },
  back: { minHeight: 40, paddingHorizontal: 12, justifyContent: "center" },
  secondaryText: { fontSize: 12, fontWeight: "600", color: COLORS.text2 },
  next: {
    minHeight: 40,
    paddingHorizontal: 18,
    justifyContent: "center",
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.primary,
  },
  nextText: { fontSize: 13, fontWeight: "700", color: COLORS.white },
});
