const { test } = require("node:test");
const assert = require("node:assert/strict");
const { create, act } = require("react-test-renderer");
const { React, loadScreen, button, hasText, press } = require("./helpers/render.cjs");

// The real pull-to-refresh hook, so "Check again" runs the actual check.
const usePullToRefresh = loadScreen("src/hooks/usePullToRefresh.js", {
  "react-native": { Alert: { alert() {} } },
});

function render({ isOnline = true, refresh = async () => ({ ok: true }) } = {}) {
  const intervals = [];
  const navigated = [];
  const calls = { refresh: 0 };
  const Screen = loadScreen("src/screens/PendingAssignmentScreen.js", {
    "../context/AppContext": {
      useApp: () => ({
        t: (key) => key,
        user: { name: "Aina" },
        isOnline,
        refreshRoomData: async () => { calls.refresh += 1; return refresh(); },
        logout: async () => {},
      }),
    },
    "../config/supabase": { __esModule: true, default: { auth: { signOut: async () => ({}) } } },
    "../components/EmergencyCallButton": { __esModule: true, default: () => null },
    "../hooks/usePullToRefresh": { __esModule: true, default: usePullToRefresh },
  }, {
    setInterval: (callback, ms) => { intervals.push({ callback, ms }); return intervals.length; },
    clearInterval() {},
  });
  let renderer;
  act(() => {
    renderer = create(React.createElement(Screen, {
      navigation: { navigate: (name) => navigated.push(name) },
    }));
  });
  return { root: renderer.root, renderer, intervals, navigated, calls };
}

test("explains the account is waiting for an admin", () => {
  const screen = render();
  assert.ok(hasText(screen.root, "pendingAssignment.title"));
  assert.ok(hasText(screen.root, "pendingAssignment.body"));
  assert.ok(hasText(screen.root, "Aina"));
  act(() => screen.renderer.unmount());
});

test("check again re-runs the room check and says when still unassigned", async () => {
  const screen = render();
  assert.ok(!hasText(screen.root, "pendingAssignment.stillWaiting"));
  await press(button(screen.root, "pendingAssignment.checkAgain"));
  assert.equal(screen.calls.refresh, 1);
  assert.ok(hasText(screen.root, "pendingAssignment.stillWaiting"));
  act(() => screen.renderer.unmount());
});

test("fire safety modules stay reachable", async () => {
  const screen = render();
  await press(button(screen.root, "pendingAssignment.fireSafety"));
  assert.deepEqual(screen.navigated, ["FireSafetyModules"]);
  act(() => screen.renderer.unmount());
});

test("re-checks in the background only while online", () => {
  const online = render();
  assert.equal(online.intervals.length, 1);
  assert.equal(online.intervals[0].ms, 30000);
  online.intervals[0].callback();
  assert.equal(online.calls.refresh, 1);
  act(() => online.renderer.unmount());

  const offline = render({ isOnline: false });
  assert.equal(offline.intervals.length, 0);
  act(() => offline.renderer.unmount());
});
