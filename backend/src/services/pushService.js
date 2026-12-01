const PushToken = require("../models/PushToken");

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
// Must match ALARM_SOUNDS in frontend/src/services/alarmSounds.js. On Android
// the channel carries the sound, max importance and DND bypass, and a
// channel's sound can never change - so every tone has its own channel.
const ALARM_SOUNDS = {
  classic: { sound: "fire_alarm.wav", channelId: "fire-alarm-v1" },
  siren: { sound: "fire_alarm_siren.wav", channelId: "fire-alarm-siren-v1" },
  beep: { sound: "fire_alarm_beep.wav", channelId: "fire-alarm-beep-v1" },
  bell: { sound: "fire_alarm_bell.wav", channelId: "fire-alarm-bell-v1" },
};
const DEFAULT_ALARM_SOUND = "classic";

// The one Expo project pushes go to: the APK build (frontend/app.json,
// owner/slug and extra.eas.projectId). Expo rejects a whole request that
// mixes tokens from different projects (PUSH_TOO_MANY_EXPERIENCE_IDS), so a
// single token from an old build or another account's Expo Go would
// otherwise silence every phone.
const APP_PROJECT_ID = process.env.EXPO_PROJECT_ID || "4222c09a-001a-4ecb-8e57-a7ba4eac1f3e";
const APP_EXPERIENCE_ID = process.env.EXPO_EXPERIENCE_ID || "@jonathanyeo0728/FireBomba";
const isAppProject = (id) =>
  typeof id === "string" &&
  [APP_PROJECT_ID, APP_EXPERIENCE_ID].some((own) => own.toLowerCase() === id.toLowerCase());
exports.isAppProject = isAppProject;

const alarmSoundFor = (id) => ALARM_SOUNDS[id] ?? ALARM_SOUNDS[DEFAULT_ALARM_SOUND];
exports.isAlarmSound = (id) => Object.prototype.hasOwnProperty.call(ALARM_SOUNDS, id);
const BATCH_SIZE = 100; // Expo's per-request limit

// From a PUSH_TOO_MANY_EXPERIENCE_IDS rejection ({ details: { <project>:
// [tokens] } }), the tokens that belong to other projects. Null when the
// rejection is something else, or when none of its projects is ours - then
// the configured project is probably wrong and no token is thrown away.
const foreignTokens = (result) => {
  const error = result?.errors?.find((e) => e?.code === "PUSH_TOO_MANY_EXPERIENCE_IDS");
  const details = error?.details;
  if (!details || typeof details !== "object") return null;
  const projects = Object.keys(details);
  if (!projects.some(isAppProject)) {
    console.error("Expo push: no token is for this app's project", APP_EXPERIENCE_ID, "- got", projects);
    return null;
  }
  return new Set(
    projects
      .filter((project) => !isAppProject(project))
      .flatMap((project) => (Array.isArray(details[project]) ? details[project] : [])),
  );
};

const chunk = (items, size) => {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

// Sends the alarm-style push to the given devices ([{ token, alarmSound }]),
// each with the tone it picked. Returns how many Expo accepted; tokens Expo
// says are uninstalled are removed along the way.
const sendAlarmToTokens = async (devices, { title, body, data = {} }) => {
  let accepted = 0;
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (process.env.EXPO_ACCESS_TOKEN) {
    headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
  }

  const deadTokens = [];
  const sentAt = Date.now();

  const send = async (batch) => {
    const messages = batch.map(({ token, alarmSound }) => ({
      to: token,
      title,
      body,
      // sentAt (backend clock, ms) lets the app log how long delivery took.
      data: { ...data, sentAt },
      sound: alarmSoundFor(alarmSound).sound,
      channelId: alarmSoundFor(alarmSound).channelId,
      priority: "high",
      // iOS: break through Focus modes like an alarm would.
      interruptionLevel: "time-sensitive",
      ttl: 60 * 10,
    }));
    const response = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(messages),
    });
    return { response, result: await response.json().catch(() => null) };
  };

  for (let batch of chunk(devices, BATCH_SIZE)) {
    let { response, result } = await send(batch);

    // Tokens from another Expo project block the whole batch: drop them
    // (deleted below, so later alarms go out first time) and resend the rest.
    const foreign = foreignTokens(result);
    if (foreign) {
      console.warn(`Expo push: removing ${foreign.size} token(s) from other Expo projects`);
      deadTokens.push(...foreign);
      batch = batch.filter(({ token }) => !foreign.has(token));
      if (batch.length === 0) continue;
      ({ response, result } = await send(batch));
    }

    if (!response.ok || !Array.isArray(result?.data)) {
      console.error("Expo push failed:", response.status, result);
      continue;
    }

    // Tickets come back in the same order as the messages.
    result.data.forEach((ticket, i) => {
      if (ticket.status !== "error") {
        accepted += 1;
        return;
      }
      if (ticket.details?.error === "DeviceNotRegistered") {
        deadTokens.push(batch[i].token);
      } else {
        console.error("Expo push ticket error:", ticket.message);
      }
    });
  }

  await PushToken.deleteTokens(deadTokens);
  return accepted;
};

// Sends a fire alarm to every registered device of the given users. Never
// throws: a push failure must not stop the alert from being stored.
exports.sendFireAlarm = async (userIds, message) => {
  try {
    const devices = await PushToken.getTokensForUsers(userIds);
    if (devices.length === 0) return;
    await sendAlarmToTokens(devices, message);
  } catch (error) {
    console.error("Fire alarm push failed:", error);
  }
};

// Rings one device ({ token, alarmSound }) with its chosen alarm so the user
// can check it works. Resolves to true when Expo accepted the push.
exports.sendTestAlarm = async (device) => {
  const accepted = await sendAlarmToTokens([device], {
    title: "🔔 FireBomba test alarm",
    body: "This is only a test. Your phone will ring like this if a fire is detected.",
    data: { type: "test" },
  });
  return accepted > 0;
};
