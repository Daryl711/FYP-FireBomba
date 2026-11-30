/* Copy this file to config.js (same folder) and fill in your addresses.
 * config.js is git-ignored, so the real addresses stay out of the repo.
 * Any value can still be overridden for one session with ?api=, ?broker=,
 * ?user= or ?pass= in the page URL.
 */
var FB = FB || {};

FB.config = {
  // Backend on EC2, used by the "cloud" live source and the floor layout.
  apiUrl: "https://<backend-host>",
  // The Pi's Mosquitto websocket listener, used by the "pi" live source.
  brokerUrl: "ws://<pi-address>:9001",
  // Read-only broker account (may only read firebomba/room/+/sensor-data).
  mqttUser: "firebomba",
  mqttPass: "",
};
