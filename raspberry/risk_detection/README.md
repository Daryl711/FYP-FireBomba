# Risk detection engine

Risk detection runs inside the existing Raspberry Pi MQTT bridge (`mqtt/mqtt.py`),
alongside the separate camera service. It reuses the bridge's local MQTT client
for inputs and alarms, and its AWS IoT client for risk output over TLS.
All input publishers must use the same local broker and room ID. `+` is a subscription wildcard; publishers use
an actual room ID such as `1`.

| Pipeline | Topic | Required JSON field |
| --- | --- | --- |
| Camera (YOLO + MobileNet) | `firebomba/room/1/yolo` | `{"status": "connected", "yolo_confidence": 0.8}` |
| ESP32 flame sensor | `firebomba/room/1/flame` | `{"flame_detected": 1}` |
| Anomaly detector in MQTT bridge | `firebomba/room/1/anomaly` | `{"anomaly_score": 0.6}` |

Camera confidence is the highest YOLO detector confidence among crops confirmed
as fire or smoke by MobileNet at its existing 0.60 threshold. It is zero when
there are no confirmed detections. The classifier confidence remains in each
detection's `confidence` field; detector confidence is `yolo_confidence`.

Each normal camera prediction includes `status: "connected"`. When opening the
camera fails or frame reading fails, it publishes `status: "disconnected"` on the
same `/yolo` topic, with device ID, source and a fresh UTC timestamp. Disconnected
messages have no predictions or confidence. Failed opens are retried after five
seconds and publish another disconnected update on each failed attempt; camera
open/read timeouts can add to that interval.

Per room, **five consecutive disconnected messages** switch the engine to
`sensor_only` mode:

```text
risk_score = 0.6 * flame_detected + 0.4 * anomaly_score
```

YOLO has zero weight in this mode. **Five consecutive connected prediction
messages** restore the normal weights (YOLO 0.43, flame 0.37, anomaly 0.2).
An opposite status resets the streak. Evaluating the cache repeatedly does not
count as additional frames. Duplicate or older camera timestamps are ignored.
A gap longer than `RISK_MAX_INPUT_AGE_SECONDS` starts a new streak. Legacy
predictions without a status remain accepted but interrupt the streak and cannot
restore normal mode. The cloud risk payload includes `mode`, `weights` and
`camera_status` for inspection.

The risk engine subscribes to `firebomba/room/+/yolo`,
`firebomba/room/+/flame`, and `firebomba/room/+/anomaly`.
MQTT delivers messages continuously into a per-room cache. When a `flame`
message changes a room's flame value, that room is evaluated straight away and
its alarm command and risk result are published at once
(`handle_message` → `publish_room_now`). Every **5 seconds** (the heartbeat),
the engine reads the latest values and publishes one result per ready room to
`firebomba/room/<room_id>/risk` on AWS IoT Core with QoS 1 and no retention.
The backend subscribes to this cloud topic and sends `risk-status` events through
the existing authenticated `/api/room-detail/sensor-readings/stream?roomId=1`
SSE endpoint after checking room access. The latest fresh result is replayed on
connection. SSE includes `score` scaled to 0–100 (one decimal place), `severity`,
the original `risk_score`, `room_id`, and `timestamp`.

The room details screen keeps a coloured score square visible directly below
the video feed, within the scrolling content: green for Normal, orange for Warning,
and red for Critical. It uses
the engine's severity, including the flame override. Missing, disconnected SSE or
30-second-old results appear grey with an unavailable/waiting state.

```text
risk_score = 0.43 * yolo_confidence + 0.37 * flame_detected + 0.2 * anomaly_score
```

- `< 0.45`: `Normal`
- `0.45 <= score <= 0.75`: `Warning`
- `> 0.75`: `Critical`
- `flame_detected == 1` enforces at least `Warning`, preserving the weighted score.

**Flame alone never reaches `Critical`, on purpose.** The IR flame sensor also
reacts to ordinary light, so a second source must agree before the alarm sounds.
With `flame_detected == 1`, Critical needs YOLO above about 0.88 in normal mode
(less if the anomaly score is raised), or an anomaly score above 0.375 in
sensor-only mode. Holding a lighter at the flame sensor therefore gives
`Warning` and leaves the alarm off.

YOLO and anomaly inputs must be finite numbers in `[0, 1]`; flame must be `0`
or `1`. Invalid messages are logged and ignored. Rooms are evaluated independently.
In normal mode, the engine waits for all three inputs and skips rooms if any
prediction/sensor input is older than 30 seconds (measured from receipt).
Before the fifth disconnected status, the last fresh YOLO prediction remains in
use; disconnected messages do not overwrite it with zero. In sensor-only mode,
only fresh flame and anomaly readings are required. This mode remains active
until the fifth connected prediction, even if camera updates stop. It does not
substitute zero for missing flame/anomaly readings. Retained input messages are
ignored because their age is unknown.
Consumers should use the output timestamp to identify an interrupted output stream.

## Simulating a critical fire

To test the alarm chain without a real fire, run this **on the Raspberry Pi**, for
example over SSH. Run it from the `raspberry` directory, because the local broker
the ESP32 uses is on the Pi. The backend that creates the alert is on EC2 and
receives the result through AWS IoT. You do not need to run anything on your laptop.

```powershell
python -m risk_detection.simulate_critical_fire              # 20 s fire, then OFF
python -m risk_detection.simulate_critical_fire --duration 0 # until Ctrl+C
python -m risk_detection.simulate_critical_fire --alarm-only # buzzer/LED only
python -m risk_detection.simulate_critical_fire --no-alarm   # inputs only; bridge drives alarm
python -m risk_detection.simulate_critical_fire --clear      # force alarm OFF
python -m risk_detection.simulate_critical_fire --dry-run    # print messages only
```

Every second it publishes Critical inputs (`yolo_confidence` 0.95, `flame_detected` 1,
`anomaly_score` 0.95) on `/yolo`, `/flame` and `/anomaly`. It also publishes
`{"command": "ON"}` on `firebomba/room/<id>/alarm/command`, which makes the ESP32
send `Risk:CRITICAL` to the Uno so the LED and buzzer sound. If the bridge is
running, it also scores the inputs as Critical and publishes `/risk` to AWS IoT,
which creates the backend `Critical Fire Risk` alert. On exit, the script sends
`OFF` unless you pass `--keep-on`. The script reads its broker settings from
`raspberry/.env`, and `--broker`, `--port`, `--room`, `--username` and `--password`
override them. The ESP32 only listens on room `1`.

**Running it with the bridge.** Every simulated input carries `"simulated": true`.
When one arrives, the risk engine drops that room's real inputs and ignores new ones
for 5 seconds (`SIMULATION_HOLD_SECONDS` in `engine.py`). Each simulated input
renews that window. Without this, the ESP32's real `flame_detected: 0` and the
real camera and anomaly scores would keep pulling the room below Critical. The
engine would then toggle the alarm ON and OFF, and the backend would create a new
Critical alert on every recovery. With it, one run gives a steady buzzer and one
alert. `--interval` must stay below 5 seconds so the window doesn't lapse between
publishes. On exit, the script sends `{"flame_detected": 0, "simulated": true,
"simulation_end": true}` to end the simulation at once, then the alarm `OFF`. The
room then sends no alarm commands until fresh real inputs arrive. With `--keep-on`,
the window lapses after 5 seconds, and with the bridge running the real inputs
decide the alarm again. Other rooms are not affected. Results published during a
simulation carry `"simulated": true`.

## Standalone latency measurement

For local experiments, run the independent timing engine and service from the
`raspberry` directory:

```powershell
python -m risk_detection.latency_test_service
```

It reads `LOCAL_MQTT_BROKER`, `LOCAL_MQTT_PORT`, and
`RISK_MAX_INPUT_AGE_SECONDS` from `raspberry/.env` (with local defaults),
subscribes to the normal YOLO, flame, and anomaly inputs, and publishes only to
`firebomba/room/<room_id>/risk/latency-test` on the local broker. Subscribe to
`firebomba/room/+/risk/latency-test` to inspect its JSON messages. A result is
published after each required input source has supplied a fresh reading since
the previous result. The three core durations are measured as `after - before`:
input collection, score calculation, and risk classification. The payload also
contains processing and end-to-end average/minimum/maximum summaries per room.
The test service does not publish to AWS IoT or the production `/risk` topic.
It uses its own fixed weights (YOLO 0.3, flame 0.4, anomaly 0.3), not the
production ones, so use it for timing only, not for checking risk levels.

## Measuring alarm latency

The full alarm path is sensor → Uno → ESP32 → Pi risk engine →
`alarm/command` → ESP32 → Uno → LED/buzzer. A flame change skips both 5-second
timers: the ESP32 publishes it at once and the engine evaluates that room as soon
as it arrives. If the flame is what makes the room Critical, expect about
0.2–0.5 s. If the camera or anomaly score only agrees after the flame, the room
turns Critical on the next 5-second heartbeat.

Before this change, the ESP32's 5-second publish interval and the engine's
5-second tick gave about 0.3 s at best, about 5 s on average and about 10.5 s at
worst. Keep any results measured then as the "before" set.

The alarm only turns on at `Critical`, so every trial needs a real Critical. A
lighter at the flame sensor alone is not enough (see above). Use either:

- **The simulator, for repeated trials:** `python -m risk_detection.simulate_critical_fire`.
  It publishes Critical inputs directly, so it covers Pi → ESP32 → Uno → LED but
  not the sensors or the ESP32's 5-second publish wait.
- **Real sensors, for a few confirming runs:** flame plus something the camera
  classifies as fire, or flame plus smoke or heat near the MQ2 and DHT11 in
  sensor-only mode. Heating the DHT11 to 55 °C also triggers the Uno's own
  alarm, so keep the heat away from it when you want to time only the risk engine.

**Flame → LED, from the Pi's MQTT log (one clock, no video needed).** The Uno
reports each real LED/buzzer change to the ESP32, which publishes it on
`firebomba/room/<id>/alarm/status` (`{"state":"ON","source":"risk"}` or
`{"state":"OFF"}`; `source` is `risk`, `sensor` for the Uno's own thresholds, or
`both`). Record on the Pi:

```bash
mosquitto_sub -h 127.0.0.1 -u <user> -P <pass> -F '%U %t %p' \
  -t 'firebomba/room/+/flame' -t 'firebomba/room/+/alarm/command' \
  -t 'firebomba/room/+/alarm/status' | tee alarm_run.log
```

Then, from the `raspberry` directory:

```bash
python -m risk_detection.alarm_latency_report alarm_run.log
```

It pairs each `flame_detected: 1` with the next `alarm/status` ON and prints,
per trial and as median / p95 / max:

- **engine:** flame reading arrives → `alarm/command` ON (Pi processing)
- **device:** `alarm/command` ON → LED on, as reported back by the Uno
  (includes that report's few-millisecond trip back to the Pi)
- **total:** flame reading arrives → LED on

Not in the log: the physical flame → first MQTT message (one Uno loop and a
serial line, about 100–200 ms). State it as a fixed estimate in the report.
Trials marked `sensor` were set off by the Uno's own thresholds; leave them out
when timing the risk engine.

**Flame → app (app open only).** Set `EXPO_PUBLIC_LATENCY_LOG=true` in
`frontend/.env` and restart the app. Each new alert added to the app's alert
list logs a line like:

```text
[latency] alert added {"alertId":42,"roomId":1,"title":"Critical Fire Risk","createdAt":"2026-11-28T10:00:02.300Z","addedAt":"2026-11-28T10:00:07.120Z","delayMs":4820}
```

`delayMs` is alert stored in Supabase → shown in the app. The app polls every
10 seconds, so it includes up to one poll interval. Flame → app is `addedAt`
minus the flame line's time in `alarm_run.log`. The Pi and the phone each set
their clock from the network, so expect an error of up to about a second;
check the Pi with `timedatectl`. Alerts already there when you log in are not
logged.

With Expo Go the line appears in the Metro terminal (the one running
`npx expo start`). An EAS-built APK does not get `frontend/.env` (it is
gitignored), so set `EXPO_PUBLIC_LATENCY_LOG` in the build profile's `env` in
`eas.json`, then read it with `adb logcat | Select-String latency`
(PowerShell) or `adb logcat | grep latency`. With the app in the background
or closed it does not poll, so those states are not measured.

**Procedure.**

1. Start `python -m mqtt.mqtt` and the logger, and wait until the LED is off.
2. Trigger the flame and hold it until the LED turns on (and the phone alerts).
3. Remove the flame and wait until the LED is off again.
4. Repeat 30–50 times. For the phone, the backend sends one `Critical Fire Risk`
   alert per critical episode, so let the room drop below Critical between
   trials (step 3) or no new push is sent.
5. Run one set with the Pi's internet unplugged. The LED times should not
   change, because the local alarm doesn't depend on AWS IoT.

## Critical alarms

Every ready room also publishes an alarm command to the **local broker** on
`firebomba/room/<room_id>/alarm/command`, independently of AWS IoT connectivity:

```json
{
  "room_id": "1",
  "command": "ON",
  "risk_level": "Critical",
  "timestamp": "2026-10-27T12:00:00+00:00"
}
```

`Critical` sends `ON`; a fresh `Warning` or `Normal` sends `OFF`. Commands use
QoS 1 without retention and repeat every five seconds so reconnected devices
receive the latest evaluated state. Missing or stale inputs send no command,
so a lost input does not clear a previously active risk alarm.

The ESP32 sketch subscribes to room `1`'s alarm topic and forwards
`Risk:CRITICAL` or `Risk:CLEAR` to the Arduino Uno over Serial2. The Uno drives
its existing LED (pin 13) and buzzer (pin 12) when either its sensor alarm or the
risk alarm is active. Clearing the risk alarm leaves any sensor alarm active.
Risk commands do not control the water pump. For another room, change the
ESP32's room topics and device-to-room configuration together.

Flash **both** updated sketches:

- `arduino_script/mosquitto_mqtt_communication/mosquitto_mqtt_communication.ino`
- `arduino_script/fire_detection_and_early_warning/fire_detection_and_early_warning.ino`

On the backend, valid, fresh, nonretained cloud risk messages at `Critical`
create a `Critical Fire Risk` alert through `AlertNotification.createAlert`.
This alerts every user (unread notifications, push notifications
and the in-app alarm). A flame-only `Fire Detected` alert, by contrast, reaches
only the room's household; see ARCHITECTURE_FLOW.md, "Who gets an alert". Repeated critical updates and QoS duplicates generate
one alert per room per critical episode; a lower-risk result re-arms the next
episode. Creation failures retry on the next critical update. Episode tracking
is in memory and resets when the backend restarts. The existing raw-flame
alerts continue to operate independently.

Restart the Pi MQTT bridge and backend after updating them. No additional AWS
alarm topic permission is required: the alarm command stays on the local broker;
the cloud continues using the existing `/risk` topic.

Example output with the inputs above:

```json
{
  "room_id": "1",
  "timestamp": "2026-10-17T12:00:00+00:00",
  "risk_score": 0.82,
  "risk_level": "Critical",
  "yolo_confidence": 0.8,
  "flame_detected": 1,
  "anomaly_score": 0.6
}
```

From the repository root:

```powershell
cd raspberry
python -m pip install -r risk_detection/requirements.txt
python -m mqtt.mqtt
```

Configuration is loaded from `raspberry/.env`:

```dotenv
LOCAL_MQTT_BROKER=127.0.0.1
LOCAL_MQTT_PORT=1883
RISK_MAX_INPUT_AGE_SECONDS=30
AWS_IOT_CLIENT_ID=firebomba-pump-bridge
AWS_IOT_ENDPOINT=your-iot-endpoint
AWS_IOT_PORT=8883
AWS_IOT_ROOT_CA_PATH=certs/AmazonRootCA1.pem
AWS_IOT_CERTIFICATE_PATH=certs/device-certificate.pem.crt
AWS_IOT_PRIVATE_KEY_PATH=certs/device-private.pem.key
# Camera room; match the ESP32 topic and the database's device-to-room mapping.
# Required: the camera service exits at startup without it.
ROOM_ID=1
```

The bridge needs its existing database, model dependencies and AWS IoT
configuration. Start only `python -m mqtt.mqtt`. Stop and disable any old standalone
`risk_detection.service` process or service: risk detection is already part of the
bridge. The old entry point prints migration instructions and exits without
creating clients. Running two bridges with the same MQTT client IDs causes them
to repeatedly disconnect each other. Flash the updated
ESP32 sketch to enable the separate flame topic. Its configured room `1` must match
the database mapping and camera room.

The risk engine shares the bridge's AWS IoT certificate configuration and client
ID. Configure the device's AWS IoT policy to allow the bridge client
to connect and publish to `firebomba/room/*/risk`; allow the backend client to
subscribe to `firebomba/room/+/risk` and receive `firebomba/room/*/risk`.

Run the calculation/cache tests from `raspberry`:

```powershell
python -B -m unittest risk_detection.test_engine risk_detection.test_service yolo_detection.test_mqtt_output -v
```

Run the backend MQTT/SSE tests from the repository root:

```powershell
node --test backend/test/riskStatusStream.test.js backend/test/criticalRiskAlerts.test.js backend/test/fireAlarmBroadcast.test.js
```
