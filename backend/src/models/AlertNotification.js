const supabase = require("../config/supabase");
const User = require("./User");
const {
  createUserNotifications,
  markRead: markUserNotificationRead,
  markAllRead: markUserNotificationAllRead,
  hideNotification: hideUserNotification,
  hideAllNotifications: hideAllUserNotifications,
} = require("./UserNotification");
const { sendFireAlarm } = require("../services/pushService");

// The app only keeps alerts this recent; anything older is never sent.
const ALERT_WINDOW_DAYS = 7;
exports.ALERT_WINDOW_DAYS = ALERT_WINDOW_DAYS;

// afterSeq: only rows newer than this user_notification_id, so the app's
// 10-second poll downloads just the new alerts instead of the whole list.
// It is the user's own row id (not alert_id) because two rooms alerting at
// once can create this user's rows out of alert_id order.
exports.getAlertsByUser = async (userId, { afterSeq = null } = {}) => {
  const cutoff = new Date(
    Date.now() - ALERT_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  let query = supabase
    .from("user_notifications")
    .select(
      "user_notification_id, is_read, is_hidden, alert:alert_id!inner (alert_id, room_id, timestamp, warning_title, room:room_id (name))",
    )
    .eq("user_id", userId)
    .eq("is_hidden", false)
    // !inner above makes this drop the user_notifications row too.
    .gte("alert.timestamp", cutoff);

  if (afterSeq !== null) {
    query = query.gt("user_notification_id", afterSeq);
  }

  const { data, error } = await query;

  if (error) {
    throw error;
  }

  // Flattened to the shape the MySQL join used to return. PostgREST cannot
  // order parent rows by an embedded column, so the newest-first sort is here.
  return data
    .map(({ user_notification_id, is_read, is_hidden, alert }) => ({
      seq: user_notification_id,
      alert_id: alert.alert_id,
      room_id: alert.room_id,
      timestamp: alert.timestamp,
      warning_title: alert.warning_title,
      room_name: alert.room?.name ?? null,
      is_read,
      is_hidden,
    }))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
};

exports.createAlert = async (data) => {
  const { roomId = null, warningTitles = null } = data || {};

  const titles = Array.isArray(warningTitles)
    ? warningTitles
    : warningTitles !== null
      ? [warningTitles]
      : [];

  if (titles.length === 0) return [];

  // Fire alerts are shared with every user, including other households and
  // shared-space alerts. Keep each user's read/hidden state in the same pipeline.
  const { data: room, error: roomError } = await supabase
    .from("rooms")
    .select("name")
    .eq("room_id", roomId)
    .maybeSingle();

  if (roomError) {
    throw roomError;
  }

  const userIds = await User.getAllUserIds();
  const roomLabel = room?.name ? `${room.name} (Room ${roomId})` : `Room ${roomId}`;

  const insertIds = [];
  for (const title of titles) {
    const { data: alert, error } = await supabase
      .from("alert_notifications")
      .insert({ room_id: roomId, warning_title: title })
      .select("alert_id")
      .single();

    if (error) {
      throw error;
    }
    insertIds.push(alert.alert_id);

    await createUserNotifications(userIds, alert.alert_id);
  }

  // Rings phones where the app is backgrounded or closed; open apps also
  // pick the alert up through polling and loop the in-app alarm.
  await sendFireAlarm(userIds, {
    title: `🔥 ${titles[0]}`,
    body: `${roomLabel}: ${titles.join(", ")}. Open FireBomba now.`,
    data: { type: "fire", roomId, roomName: room?.name ?? null, alertIds: insertIds },
  });

  return insertIds;
};

exports.markRead = async (id, userId) => {
  return markUserNotificationRead(userId, id);
};

exports.markAllRead = async (userId) => {
  return markUserNotificationAllRead(userId);
};

exports.deleteAlert = async (id, userId) => {
  return hideUserNotification(userId, id);
};

exports.hideAllAlerts = async (userId) => {
  return hideAllUserNotifications(userId);
};

// Alerts raised in these rooms since a date - the "Fire Events" stat.
exports.countSince = async (roomIds, since) => {
  if (roomIds.length === 0) return 0;

  const { count, error } = await supabase
    .from("alert_notifications")
    .select("alert_id", { count: "exact", head: true })
    .in("room_id", roomIds)
    .gte("timestamp", since.toISOString());

  if (error) {
    throw error;
  }

  return count ?? 0;
};
