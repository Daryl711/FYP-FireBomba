const supabase = require("../config/supabase");

// Every update returns the changed rows so callers can tell "not found" (0)
// apart from success, like MySQL's affectedRows did.
const updateCount = async (query) => {
  const { data, error } = await query.select("user_notification_id");
  if (error) {
    throw error;
  }
  return data.length;
};

// Rows per insert request. One request covers a whole longhouse; the cap
// only keeps a very large user list from making one oversized body.
const INSERT_CHUNK_SIZE = 500;

// Gives every user in userIds their own copy of the alert, in one insert
// per INSERT_CHUNK_SIZE users instead of one round trip per user.
// Returns the new user_notification_ids.
exports.createUserNotifications = async (userIds, alertId) => {
  const ids = [];
  for (let i = 0; i < userIds.length; i += INSERT_CHUNK_SIZE) {
    const rows = userIds
      .slice(i, i + INSERT_CHUNK_SIZE)
      .map((userId) => ({ user_id: userId, alert_id: alertId }));
    const { data, error } = await supabase
      .from("user_notifications")
      .insert(rows)
      .select("user_notification_id");

    if (error) {
      throw error;
    }
    ids.push(...data.map((row) => row.user_notification_id));
  }
  return ids;
};

exports.markRead = (userId, alertId) =>
  updateCount(
    supabase
      .from("user_notifications")
      .update({ is_read: true, last_updated: new Date().toISOString() })
      .eq("user_id", userId)
      .eq("alert_id", alertId),
  );

exports.markAllRead = (userId) =>
  updateCount(
    supabase
      .from("user_notifications")
      .update({ is_read: true, last_updated: new Date().toISOString() })
      .eq("user_id", userId),
  );

exports.hideNotification = (userId, alertId) =>
  updateCount(
    supabase
      .from("user_notifications")
      .update({ is_hidden: true, last_updated: new Date().toISOString() })
      .eq("user_id", userId)
      .eq("alert_id", alertId),
  );

exports.hideAllNotifications = (userId) =>
  updateCount(
    supabase
      .from("user_notifications")
      .update({ is_hidden: true, last_updated: new Date().toISOString() })
      .eq("user_id", userId),
  );
