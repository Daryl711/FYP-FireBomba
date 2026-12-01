import * as SecureStore from "expo-secure-store";
import EventSource from "react-native-sse";
import { subscribeToNetwork } from "./network";

const RAW_API_URL = (process.env.EXPO_PUBLIC_API_URL || "").trim();
const API_BASE = RAW_API_URL.replace(/\/+$/, "");
const API_ROOT = API_BASE.endsWith("/api") ? API_BASE : `${API_BASE}/api`;

const ACCESS_TOKEN_KEY = "access_token";
const REFRESH_TOKEN_KEY = "refresh_token";
const SESSION_EXPIRES_KEY = "session_expires_at";
const REMEMBER_ME_KEY = "remember_me";
const SESSION_USER_KEY = "session_user";
// Deliberately NOT cleared on logout - it's a device preference, not session
// state, so turning biometrics off survives signing out and back in.
const BIOMETRIC_ENABLED_KEY = "biometric_enabled";
// Same idea: the app language stays on this phone across logouts.
const LANGUAGE_KEY = "app_language";
const SUPPORTED_LANGUAGES = ["en", "ms"];

// ─── Token storage helpers ────────────────────────────────────────────────────

// SecureStore.setItemAsync throws on a null/undefined value, so anything
// missing is removed instead of written.
const writeItem = async (key, value) => {
  if (value === null || value === undefined) {
    await SecureStore.deleteItemAsync(key);
    return;
  }
  await SecureStore.setItemAsync(key, String(value));
};

export const saveTokens = async (accessToken, refreshToken) => {
  if (typeof accessToken !== "string" || typeof refreshToken !== "string") {
    throw new Error(
      "saveTokens called without both tokens - if the server replied with " +
        "otpRequired, send the user to the OTP screen instead of logging in.",
    );
  }

  await writeItem(ACCESS_TOKEN_KEY, accessToken);
  await writeItem(REFRESH_TOKEN_KEY, refreshToken);
};

export const getAccessToken = async () => {
  return await SecureStore.getItemAsync(ACCESS_TOKEN_KEY);
};

export const getRefreshToken = async () => {
  return await SecureStore.getItemAsync(REFRESH_TOKEN_KEY);
};

export const clearTokens = async () => {
  await SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY);
  await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY);
  await SecureStore.deleteItemAsync(SESSION_EXPIRES_KEY);
  await SecureStore.deleteItemAsync(REMEMBER_ME_KEY);
  await SecureStore.deleteItemAsync(SESSION_USER_KEY);
};

// ─── Session helpers (biometric login) ───────────────────────────────────────

// Persists everything needed to decide, on the next cold start, whether to
// show the biometric unlock screen or send the user back to the password form.
export const saveSession = async ({
  accessToken,
  refreshToken,
  sessionExpiresAt,
  rememberMe,
  user,
}) => {
  await saveTokens(accessToken, refreshToken);
  await writeItem(SESSION_EXPIRES_KEY, sessionExpiresAt);
  await writeItem(REMEMBER_ME_KEY, rememberMe ? "true" : "false");
  await writeItem(SESSION_USER_KEY, user ? JSON.stringify(user) : null);
};

export const getStoredSession = async () => {
  try {
    const [refreshToken, accessToken, sessionExpiresAt, rememberMe, rawUser] =
      await Promise.all([
        SecureStore.getItemAsync(REFRESH_TOKEN_KEY),
        SecureStore.getItemAsync(ACCESS_TOKEN_KEY),
        SecureStore.getItemAsync(SESSION_EXPIRES_KEY),
        SecureStore.getItemAsync(REMEMBER_ME_KEY),
        SecureStore.getItemAsync(SESSION_USER_KEY),
      ]);

    let user = null;
    if (rawUser) {
      try {
        user = JSON.parse(rawUser);
      } catch {
        user = null;
      }
    }

    return {
      accessToken,
      refreshToken,
      sessionExpiresAt,
      rememberMe: rememberMe === "true",
      user,
    };
  } catch {
    // SecureStore unavailable — behave as if nothing was stored.
    return {
      accessToken: null,
      refreshToken: null,
      sessionExpiresAt: null,
      rememberMe: false,
      user: null,
    };
  }
};

// The 30/7-day rule is enforced server-side on every refresh; this is the
// local fast path so an expired session skips the biometric prompt entirely
// even when the phone is offline.
export const isSessionExpired = (sessionExpiresAt) => {
  if (!sessionExpiresAt) return false;
  const deadline = new Date(sessionExpiresAt).getTime();
  if (Number.isNaN(deadline)) return false;
  return Date.now() > deadline;
};

export const getBiometricPreference = async () => {
  try {
    // Defaults to on: after a password login the app should ask for biometrics
    // next time unless the user has explicitly turned it off.
    return (await SecureStore.getItemAsync(BIOMETRIC_ENABLED_KEY)) !== "false";
  } catch {
    return true;
  }
};

export const setBiometricPreference = async (enabled) => {
  try {
    await SecureStore.setItemAsync(
      BIOMETRIC_ENABLED_KEY,
      enabled ? "true" : "false",
    );
  } catch {
    // Preference is best-effort; a write failure just means the default stands.
  }
};

export const getLanguagePreference = async () => {
  try {
    const stored = await SecureStore.getItemAsync(LANGUAGE_KEY);
    return SUPPORTED_LANGUAGES.includes(stored) ? stored : "en";
  } catch {
    return "en";
  }
};

export const setLanguagePreference = async (language) => {
  try {
    await SecureStore.setItemAsync(LANGUAGE_KEY, language);
  } catch {
    // Best-effort; a failed write just means English comes back next launch.
  }
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

// React Native's fetch has no timeout of its own: on a weak or captive
// connection a request can hang indefinitely, freezing spinners and buttons.
// Abort after REQUEST_TIMEOUT_MS so callers fall through to their error path.
const REQUEST_TIMEOUT_MS = 10000;
const UPLOAD_TIMEOUT_MS = 30000;

export async function fetchWithTimeout(
  url,
  options = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Request timed out. Check your internet connection.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function safeParseResponse(response) {
  const contentType = response.headers.get("content-type") || "";
  const bodyText = await response.text();

  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(bodyText);
    } catch (_error) {
      return { error: "Invalid JSON response from server." };
    }
  }

  return {
    error: `Expected JSON but got ${contentType || "unknown content type"}.`,
    raw: bodyText.slice(0, 200),
  };
}

// AppContext registers a callback here so an expired session drops the user
// back to the login screen even while the app is already open.
let sessionExpiredHandler = null;

export const setOnSessionExpired = (handler) => {
  sessionExpiredHandler = handler;
};

// Exchanges the stored refresh token for a fresh pair. Used both by the
// biometric unlock screen and by authFetch's silent retry.
export async function refreshSession() {
  let refreshToken;
  try {
    refreshToken = await getRefreshToken();
  } catch {
    return { ok: false, reason: "NO_SESSION" };
  }

  if (!refreshToken) return { ok: false, reason: "NO_SESSION" };

  let response;
  let data;
  try {
    response = await fetchWithTimeout(`${API_ROOT}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    });
    data = await safeParseResponse(response);
  } catch {
    // Offline or server down. The session may still be perfectly valid, so
    // keep it stored and let the caller retry rather than forcing a logout.
    return { ok: false, reason: "NETWORK" };
  }

  if (!response.ok || data.error) {
    // A 403 means the server rejected the token outright - expired session or
    // one that has already been rotated away. Either way it is dead.
    if (response.status === 403) {
      await clearTokens();
      const reason = data.code || "REFRESH_FAILED";
      if (sessionExpiredHandler) sessionExpiredHandler(reason);
      return { ok: false, reason };
    }
    return { ok: false, reason: data.code || "REFRESH_FAILED" };
  }

  const stored = await getStoredSession();

  await saveSession({
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    sessionExpiresAt: data.sessionExpiresAt || stored.sessionExpiresAt,
    rememberMe: stored.rememberMe,
    user: data.user || stored.user,
  });

  return {
    ok: true,
    accessToken: data.accessToken,
    user: data.user || stored.user,
    sessionExpiresAt: data.sessionExpiresAt || stored.sessionExpiresAt,
  };
}

// Attempt to get a new access token using the stored refresh token.
// Returns the new access token string, or null if refresh failed.
async function tryRefreshToken() {
  const result = await refreshSession();
  return result.ok ? result.accessToken : null;
}

// Fetch wrapper that auto-refreshes the access token on 401
async function authFetch(url, { timeoutMs, ...options } = {}) {
  let token = await getAccessToken();

  const makeRequest = (t) =>
    fetchWithTimeout(
      url,
      {
        ...options,
        headers: {
          "Content-Type": "application/json",
          ...(options.headers || {}),
          Authorization: `Bearer ${t}`,
        },
      },
      timeoutMs,
    );

  let response = await makeRequest(token);

  // Token expired — try to refresh silently
  if (response.status === 401) {
    const newToken = await tryRefreshToken();
    if (!newToken) return response; // refresh failed, let caller handle
    response = await makeRequest(newToken);
  }

  return response;
}

// ─── Auth endpoints ───────────────────────────────────────────────────────────

// email is required by the backend; phone is optional and omitted when blank.
export async function registerUser(fullName, email, password, phone) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName, email, password, phone: phone || null }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// identifier may be an email or a phone number; the backend works out which.
// rememberMe picks the session length the server hands back: 30 days when
// ticked, 7 when not.
export async function loginUser(identifier, password, rememberMe = false) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier, password, rememberMe }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    console.error(error);
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function logoutUser(refreshToken) {
  try {
    await fetchWithTimeout(`${API_ROOT}/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    });
    await clearTokens();
  } catch {
    await clearTokens();
  }
}

// ─── Protected endpoints (auto-refresh on 401) ───────────────────────────────

export async function getSensorReading(roomId) {
  try {

    const response = await authFetch(
      `${API_ROOT}/room-detail/get-latest-readings?roomId=${roomId}`,
    );
    return await safeParseResponse(response);
  } catch (error) {
    console.error(error);
    return { error: "Network error. Cannot connect to server." };
  }
}

// Opens an authenticated SSE stream. While the phone is offline the stream is
// closed instead of retrying every few seconds (which only produced a burst
// of errors and re-renders); it reopens with a fresh token once the
// connection is back. Returns an unsubscribe function.
async function openAuthStream(path, listeners, onError, failMessage) {
  const token = await getAccessToken();
  if (!token) {
    throw new Error("Sign in to receive live sensor data.");
  }

  let eventSource = null;
  let closed = false;
  let online = true;

  const disconnect = () => {
    eventSource?.close();
    eventSource = null;
  };

  const connect = (accessToken) => {
    if (closed || !online) return;
    disconnect();

    eventSource = new EventSource(`${API_ROOT}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      pollingInterval: 5000,
    });

    Object.entries(listeners).forEach(([type, handler]) => {
      eventSource.addEventListener(type, (event) => {
        try {
          handler(JSON.parse(event.data));
        } catch (error) {
          onError(error);
        }
      });
    });

    eventSource.addEventListener("error", async (event) => {
      if (closed || !online) return;
      if (event.xhrStatus === 401 || event.xhrStatus === 403) {
        disconnect();
        const refreshedToken = await tryRefreshToken();
        if (refreshedToken && !closed) {
          connect(refreshedToken);
          return;
        }
      }

      onError(new Error(event.message || failMessage));
    });
  };

  const unsubscribeNetwork = subscribeToNetwork(async (isOnline) => {
    online = isOnline;
    if (!isOnline) {
      disconnect();
      onError(new Error("You're offline. Live data will resume when you reconnect."));
      return;
    }
    const latestToken = await getAccessToken();
    if (latestToken) connect(latestToken);
  });

  connect(token);
  return () => {
    closed = true;
    unsubscribeNetwork();
    disconnect();
  };
}

export function subscribeToSensorReadings(roomId, onReading, onError, onRisk) {
  return openAuthStream(
    `/room-detail/sensor-readings/stream?roomId=${encodeURIComponent(roomId)}`,
    {
      "sensor-reading": onReading,
      "risk-status": (data) => onRisk?.(data),
    },
    onError,
    "Sensor stream connection failed.",
  );
}

export function subscribeToSensorAggregates(roomId, onAggregate, onError) {
  return openAuthStream(
    `/room-detail/sensor-aggregates/stream?roomId=${encodeURIComponent(roomId)}`,
    { "sensor-aggregate": onAggregate },
    onError,
    "Sensor aggregate stream failed.",
  );
}

export async function getSensorAggregates(roomId, limit = 10) {
  try {
    const response = await authFetch(
      `${API_ROOT}/room-detail/sensor-aggregates?roomId=${roomId}&limit=${limit}`,
    );
    const data = await safeParseResponse(response);
    return data.data || [];
  } catch (error) {
    console.error(error);
    return { error: "Network error. Cannot connect to server." };
  }
}

// afterSeq: only alerts newer than this (the highest `seq` already held).
// Omit it for the full 7-day list.
export async function getAlerts({ afterSeq } = {}) {
  try {
    const query = Number.isInteger(afterSeq) ? `?afterSeq=${afterSeq}` : "";
    const response = await authFetch(`${API_ROOT}/alerts${query}`);
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function getBilikData() {
  try {
    const response = await authFetch(`${API_ROOT}/home/bilik-data`);
    return await safeParseResponse(response);
  } catch (error) {
    console.error(error);
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function getRoomsByBilik(bilikId) {
  try {
    const response = await authFetch(`${API_ROOT}/home/bilik/${bilikId}/rooms`);
    return await safeParseResponse(response);
  } catch (error) {
    console.error(error);
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function markAlertRead(id) {
  try {
    const response = await authFetch(`${API_ROOT}/alerts/${id}/read`, {
      method: "PATCH",
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function markAllAlertsRead() {
  try {
    const response = await authFetch(`${API_ROOT}/alerts/read-all`, {
      method: "PATCH",
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function deleteAlert(id) {
  try {
    const response = await authFetch(`${API_ROOT}/alerts/${id}`, {
      method: "DELETE",
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function hideAllAlerts() {
  try {
    const response = await authFetch(`${API_ROOT}/alerts/hide-all`, {
      method: "PATCH",
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function getPumpStatus(roomId) {
  try {
    const response = await authFetch(
      `${API_ROOT}/room-detail/get-water-pump-status?roomId=${roomId}`,
    );
    const data = await safeParseResponse(response);
    return data;
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function controlWaterPumpStatus(roomId, waterPumpStatus) {
  try {
    const response = await authFetch(
      `${API_ROOT}/room-detail/control-water-pump`,
      {
        method: "PUT",
        body: JSON.stringify({ roomId, waterPumpStatus }),
      },
    );
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function getAvatar() {
  try {
    const response = await authFetch(`${API_ROOT}/settings/avatar`);
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// ─── Personal information ────────────────────────────────────────────────────

// Resolves to { fullName, email, phone, phoneVerified, createdAt }.
export async function getProfile() {
  try {
    const response = await authFetch(`${API_ROOT}/profile`);
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// fields: { fullName?, phone? }. A blank phone removes it from the account.
export async function updateProfile(fields) {
  try {
    const response = await authFetch(`${API_ROOT}/profile`, {
      method: "PATCH",
      body: JSON.stringify(fields),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function sendPhoneVerificationCode() {
  try {
    const response = await authFetch(`${API_ROOT}/profile/phone/send-code`, {
      method: "POST",
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function verifyPhoneCode(code) {
  try {
    const response = await authFetch(`${API_ROOT}/profile/phone/verify`, {
      method: "POST",
      body: JSON.stringify({ code }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Keeps the cached sign-in user (shown on the biometric unlock screen) in step
// after a profile edit.
export const updateStoredUser = async (changes) => {
  const { user } = await getStoredSession();
  if (!user) return;
  await writeItem(SESSION_USER_KEY, JSON.stringify({ ...user, ...changes }));
};

// imageBase64 is the raw base64 from expo-image-picker (no data: prefix).
export async function uploadAvatar(imageBase64) {
  try {
    const response = await authFetch(`${API_ROOT}/settings/avatar`, {
      method: "PUT",
      body: JSON.stringify({ imageBase64 }),
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function updateCameraStatus(cameraStatus, roomId) {
  try {
    const response = await authFetch(
      `${API_ROOT}/settings/update-camera-status?roomId=${encodeURIComponent(roomId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ cameraStatus }),
      },
    );
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function getCameraStatus(roomId) {
  try {
    const response = await authFetch(`${API_ROOT}/settings/get-camera-status?roomId=${encodeURIComponent(roomId)}`, {
      method: "GET",
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Step 2 of login when the server replies with otpRequired.
export async function verifyLoginOtp(challengeToken, code) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/login/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challengeToken, code }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// channel ("email" | "sms") switches where the new code goes; omit to keep
// the server default (email).
export async function resendLoginOtp(challengeToken, channel) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/login/resend-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challengeToken, channel }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Step 1 of password reset. The server answers the same whether or not the
// account exists; an email gets the code by email, a phone number by SMS.
export async function forgotPassword(identifier) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Step 2: checks the code and, when right, returns a short-lived resetToken.
export async function verifyResetOtp(identifier, code) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/forgot-password/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier, code }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Step 3: the resetToken from step 2 plus the new password.
export async function resetPassword(resetToken, newPassword) {
  try {
    const response = await fetchWithTimeout(`${API_ROOT}/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resetToken, newPassword }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Expo push token for fire alarms while the app is closed.
// alarmSound is the tone this device rings with (an id from alarmSounds.js).
// projectId is the EAS project the token was issued for; the backend refuses
// tokens from any project other than the APK's.
export async function registerPushToken(pushToken, platform, alarmSound, projectId) {
  try {
    const response = await authFetch(`${API_ROOT}/settings/push-token`, {
      method: "PUT",
      body: JSON.stringify({ pushToken, platform, alarmSound, projectId }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Called on logout so a signed-out phone stops ringing for this account.
export async function unregisterPushToken(pushToken) {
  try {
    const response = await authFetch(`${API_ROOT}/settings/push-token`, {
      method: "DELETE",
      body: JSON.stringify({ pushToken }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Rings this device with the fire alarm sound; pushToken must be one this
// account registered.
export async function sendTestAlarm(pushToken) {
  try {
    const response = await authFetch(`${API_ROOT}/settings/test-alarm`, {
      method: "POST",
      body: JSON.stringify({ pushToken }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Read-only health of every room in the user's bilik (System Settings) and
// the summary behind the Home / Profile status tiles.
export async function getSystemHealth() {
  try {
    const response = await authFetch(`${API_ROOT}/settings/system-health`);
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

// Fire Safety quiz achievement is stored against the authenticated account,
// so it follows the user when they sign in on another device.
export async function getFireSafetyProgress() {
  try {
    const response = await authFetch(`${API_ROOT}/profile/fire-safety/progress`);
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}

export async function recordFireSafetyQuizPass(score) {
  try {
    const response = await authFetch(`${API_ROOT}/profile/fire-safety/quiz-pass`, {
      method: "POST",
      body: JSON.stringify({ score }),
    });
    return await safeParseResponse(response);
  } catch (error) {
    return { error: "Network error. Cannot connect to server." };
  }
}
