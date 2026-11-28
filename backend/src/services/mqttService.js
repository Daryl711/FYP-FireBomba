const mqtt = require("mqtt");
const mqttConfig = require("../config/mqtt");
const EventEmitter = require("events");
const riskStatusStream = require("./riskStatusStream");
const criticalRiskAlerts = require("./criticalRiskAlerts");

const brokerUrl = `${mqttConfig.protocol}://${mqttConfig.host}:${mqttConfig.port}`;

const mqttEvents = new EventEmitter();
const client = mqtt.connect(brokerUrl, mqttConfig);

client.on("connect", () => {
  console.info("Connected to AWS IoT Core MQTT broker");

  client.subscribe(
    ["firebomba/room/+/pump/status", "firebomba/room/+/risk"],
    { qos: 1 },
    (err) => {
      if (err) {
        console.error("MQTT subscription error:", err);
      }
    },
  );
});

client.on("error", (err) => {
  console.error("MQTT error:", err);
});

client.on("disconnect", (packet) => {
  console.warn("MQTT broker disconnected the client:", packet?.reasonCode);
});

client.on("offline", () => {
  console.warn("MQTT offline, reconnecting");
});

client.on("message", (topic, message, packet = {}) => {
  const riskMatch = /^firebomba\/room\/(\d+)\/risk$/.exec(topic);
  const isSensorData = /^firebomba\/room\/\d+\/sensor-data$/.test(topic);
  if (
    !riskMatch &&
    !isSensorData &&
    !/^firebomba\/room\/\d+\/pump\/status$/.test(topic)
  ) {
    return;
  }

  try {
    const data = JSON.parse(message.toString());

    if (riskMatch) {
      // Ignore retained alarms and validate freshness/ordering before notifying.
      if (packet.retain) return;
      if (riskStatusStream.publishRiskStatus(riskMatch[1], data)) {
        void criticalRiskAlerts.handleRiskStatus(riskMatch[1], data);
      }
    } else if (isSensorData) {
      mqttEvents.emit("sensor-data", { topic, data });
    } else {
      mqttEvents.emit("pump-status", { topic, data });
    }
  } catch (err) {
    console.error("Invalid JSON:", err.message);
  }
});

const publishMessage = (topic, message) => {
  const payload = JSON.stringify(message);

  client.publish(topic, payload, { qos: 1 }, (err) => {
    if (err) {
      console.error("Publish error:", err);
    }
  });
};

module.exports = { client, mqttEvents, publishMessage };
