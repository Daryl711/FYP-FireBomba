const Bilik = require("../models/Bilik");
const SensorReading = require("../models/SensorReading");
const UserProfile = require("../models/UserProfile");
const riskStatusStream = require("../services/riskStatusStream");

exports.getBilikData = async (req, res) => {
  try {
    const [bilik, isAdmin] = await Promise.all([
      Bilik.getBilikData(req.user.bilikId),
      UserProfile.isAdmin(req.user.userId),
    ]);
    // bilikId null means no admin has assigned this account yet; the app
    // then shows its waiting screen unless isAdmin is true.
    return res.status(200).json({ ...(bilik ?? { bilikId: null }), isAdmin });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Server error" });
  }
};

exports.getRoomsByBilik = async (req, res) => {
  try {
    const bilikId = Number(req.params.bilikId);
    if (!Number.isSafeInteger(bilikId) || bilikId <= 0) {
      return res.status(400).json({ error: "Invalid Bilik id." });
    }
    if (req.user.bilikId == null || bilikId !== Number(req.user.bilikId)) {
      return res.status(403).json({ error: "Access denied to this Bilik." });
    }
    const rooms = await Bilik.getRoomsByBilik(bilikId);
    // riskLevel is the live severity from the Pi, null when none is fresh.
    return res.status(200).json(
      rooms.map((room) => ({
        ...Bilik.formatRoom(room),
        riskLevel: riskStatusStream.getLatestSeverity(room.room_id),
      })),
    );
  } catch (error) {
    console.error(error);
    return res
      .status(error.status || 500)
      .json({ error: error.message || "Server error" });
  }
};

exports.getRoomTemperature = async (req, res) => {
  try {
    const roomId = req.user.roomId;

    const temperature = await SensorReading.getRoomTemperature(roomId);

    return res.status(200).json({ roomId, temperature });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Server error" });
  }
};
