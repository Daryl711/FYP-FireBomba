const supabase = require("../config/supabase");

// Pages through profiles so the database response limit cannot silently
// omit alarm recipients. `filter` narrows the query (e.g. to one bilik).
const pageUserIds = async (filter = (query) => query) => {
  const pageSize = 500;
  const userIds = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await filter(supabase.from("users").select("user_id"))
      .order("user_id")
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    userIds.push(...data.map((user) => user.user_id));
    if (data.length < pageSize) return userIds;
  }
};

// Every account, regardless of household or role.
exports.getAllUserIds = () => pageUserIds();

// The accounts assigned to one bilik (its household).
exports.getUserIdsByBilik = (bilikId) =>
  pageUserIds((query) => query.eq("bilik_id", bilikId));

exports.checkEmail = async (email) => {
  const { data, error } = await supabase
    .from("users")
    .select("user_id")
    .eq("email", email)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data !== null;
};

// Creates the Supabase Auth account and its public.users profile. New
// accounts start with no bilik: an admin assigns one from the dashboard (they
// are emailed on signup), and until then the app shows a waiting screen.
// If the profile insert fails the auth account is removed again, so a
// half-made user cannot sign in to a "User profile not found" error.
exports.addUser = async (fullName, email, password, phone = null, bilikId = null) => {
  const { data, error } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });

  if (error) {
    throw error;
  }

  const userId = data.user.id;

  const { error: profileError } = await supabase.from("users").insert({
    user_id: userId,
    email,
    phone,
    full_name: fullName,
    role: "user",
    bilik_id: bilikId,
  });

  if (profileError) {
    await supabase.auth.admin.deleteUser(userId);
    throw profileError;
  }

  return userId;
};
