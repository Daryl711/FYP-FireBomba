# FireBomba Architecture Flow

This document describes the implemented data path from fire sensing through the Raspberry Pi risk engine, cloud services, Supabase, and the mobile application.

## Where each part runs

| Layer | Component | Host |
|---|---|---|
| Edge | Arduino Uno, ESP32-S3 (`arduino_script/`) | Microcontrollers in the room |
| Fog | Everything in `raspberry/`: local Mosquitto broker, MQTT bridge, anomaly detector, risk engine, camera service, local MySQL, sync worker | **Raspberry Pi** |
| Cloud | Node.js backend (`backend/`) | **AWS EC2 server** |
| Cloud | MQTT between the Pi and the backend | AWS IoT Core |
| Cloud | Database and auth | Supabase |
| Application | Mobile app (`frontend/`) | Expo on a developer laptop for now. It will be built as an Android APK |

No backend or Pi service runs on the developer laptop. The Pi reaches the EC2 backend over HTTPS for sync and through AWS IoT Core for risk results. The app talks only to the EC2 backend.

## At a glance

```mermaid
flowchart TD
  subgraph EDGE[Edge layer — sensing and actuation]
    S[Flame, temperature, humidity, smoke and CO sensors]
    UNO[Arduino Uno reads sensors and emits serial readings]
    ESP[ESP32-S3 bridges serial and Wi-Fi MQTT]
    CAM[Camera service: YOLO + MobileNet fire/smoke inference]
    S --> UNO --> ESP
  end

  subgraph FOG[Fog layer — Raspberry Pi]
    LOCAL[Local Mosquitto MQTT broker]
    BRIDGE[Pi MQTT bridge]
    DET[Anomaly detector]
    ENGINE[Per-room risk engine]
    MYSQL[(Local MySQL: readings and aggregates)]
    ESP -->|sensor-data and flame| LOCAL
    CAM -->|yolo| LOCAL
    LOCAL --> BRIDGE
    BRIDGE -->|raw sensor values| MYSQL
    BRIDGE --> DET -->|anomaly score| LOCAL
    LOCAL -->|yolo, flame, anomaly| ENGINE
    ENGINE -->|risk alarm ON/OFF| LOCAL --> ESP
  end

  subgraph CLOUD[Cloud layer — AWS IoT, backend and Supabase]
    AWS[AWS IoT Core MQTT]
    API[Node.js backend API and MQTT subscriber]
    SB[(Supabase Postgres and Auth)]
    ESP -->|pump command/status path via Pi| LOCAL
    BRIDGE -->|sensor-data best-effort relay and risk result| AWS
    AWS -->|risk topic| API
    BRIDGE -->|HTTPS sync: readings and aggregates| API
    API -->|insert/upsert and queries| SB
  end

  subgraph APP[Application]
    MOBILE[FireBomba mobile app]
    MOBILE -->|authenticated REST requests| API
    API -->|room data, history, alerts| MOBILE
    API -->|SSE: sensor-reading and risk-status| MOBILE
    SB -->|queried records| API
  end
```

## 1. Edge layer: detect and publish

1. The Arduino Uno samples the flame, DHT, smoke and CO sensors, applies its local thresholds, and sends readings and alert labels over the serial connection to the ESP32-S3.
2. The ESP32-S3 packages readings as JSON with `deviceId`, `roomId`, `flame_detected`, `temperature`, `humidity`, `smoke` and `co`. Every five seconds it publishes to the local MQTT broker on `firebomba/room/<room_id>/sensor-data`; it separately publishes a binary flame value on `firebomba/room/<room_id>/flame`. When the flame value changes (0 → 1 or 1 → 0) it publishes both straight away instead of waiting for the next five-second slot, at most once every 250 ms so a flickering sensor can't flood the broker.
3. The camera service runs YOLO detection followed by MobileNet classification. It publishes connection state and confirmed detection confidence on `firebomba/room/<room_id>/yolo`. Camera frames and images are not sent to Supabase through this pipeline.
4. The ESP32 listens for local pump and risk alarm commands. Risk alarm commands are passed to the Uno over serial to operate its LED and buzzer. Pump control remains a separate command path.

## 2. Fog layer: Raspberry Pi processing

The Pi runs the local MQTT broker and the Python MQTT bridge (`raspberry/mqtt/mqtt.py`). It consumes the ESP32 sensor topic and the camera, flame and anomaly topics.

### Raw sensor persistence and anomaly calculation

- The bridge resolves `deviceId` to a room using the Pi's local MySQL `Rooms` mapping, then inserts each valid `sensor-data` message into local `SensorReadings`.
- The per-room anomaly detector calculates an anomaly score from the incoming temperature, humidity, smoke and CO values. The bridge publishes that score on `firebomba/room/<room_id>/anomaly` for the risk engine and appends diagnostic model output to a local CSV file.
- Every five minutes, the bridge builds windowed averages in local MySQL `SensorAggregates`. Readings and aggregates are therefore buffered at the Pi if its internet connection is unavailable.

### Risk calculation and alarm

The risk engine keeps a latest-value cache per room and evaluates ready rooms every five seconds (the heartbeat). When a `flame` message changes a room's flame value, that room is also evaluated straight away, and its alarm command and risk result are published without waiting for the heartbeat. In normal camera mode it calculates:

```text
risk_score = 0.43 × yolo_confidence + 0.37 × flame_detected + 0.2 × anomaly_score
```

If five consecutive camera messages report a disconnected camera, the engine switches to sensor-only mode:

```text
risk_score = 0.6 × flame_detected + 0.4 × anomaly_score
```

Five consecutive connected camera predictions restore normal mode. Input values must be fresh (at most 30 seconds old by default); the engine skips a room if required values are missing or stale. If the camera is sending data but the flame and anomaly inputs are missing, the engine uses camera-only mode (`risk_score = yolo_confidence`). Scores below `0.45` are Normal, scores from `0.45` through `0.75` are Warning, and scores above `0.75` are Critical. A detected flame enforces at least Warning.

**A flame reading alone is deliberately only a Warning.** The IR flame sensor also reacts to ordinary light (sunlight, bulbs), so it can't be trusted by itself to sound the alarm. Reaching Critical needs a second source to agree:

| Mode | Score with `flame_detected = 1` | Needed for Critical (> 0.75) |
|---|---|---|
| Normal (camera running) | `0.37 + 0.43 × yolo + 0.2 × anomaly` | The camera must also see fire: YOLO above about 0.88 with no anomaly, less if the anomaly score is raised |
| Sensor-only (camera disconnected) | `0.6 + 0.4 × anomaly` | Anomaly score above 0.375: the temperature, smoke or CO readings must look abnormal |

This is intended behaviour, not a bug. Don't make flame alone Critical without a sensor that ignores visible light.

Each ready result is published with its room, timestamp, component inputs and severity to AWS IoT Core at `firebomba/room/<room_id>/risk` (QoS 1, non-retained). Independently of cloud connectivity, the Pi sends repeated `ON`/`OFF` alarm commands over the local broker; Critical means ON, while fresh Warning or Normal means OFF. The ESP32 forwards the risk alarm state to the Uno.

The Uno also has its own alarm that doesn't depend on the Pi: it sounds the LED and buzzer when `(flame OR smoke ≥ 1000 ppm) AND temperature ≥ 55 °C`, or when `CO > 50 ppm`. The same IR concern applies, so flame alone doesn't trigger it either. The LED and buzzer are on whenever either alarm is active.

#### Alarm latency

The risk-engine alarm path is:

```text
Flame/smoke sensors → Uno → (serial) → ESP32 → (Wi-Fi, local MQTT) → Pi risk engine
  → alarm/command → ESP32 → (serial) → Uno → LED/buzzer
```

A flame change skips both 5-second timers: the ESP32 publishes it straight away and the engine evaluates that room as soon as it arrives. When the flame reading is what makes the room Critical (the camera or anomaly score already agrees), the expected latency is about 0.2–0.5 s. When the corroborating input arrives after the flame (for example, the camera confirms the fire a few seconds later), the room still turns Critical on the next heartbeat, within 5 s of that input. Before this change, the two 5-second timers made it about 0.3 s at best, about 5 s on average and about 10.5 s at worst. The serial, Wi-Fi and processing hops add only tens of milliseconds, and the score calculation itself takes under 1 ms. The Uno's own alarm reacts within one Uno loop (about 100 ms). See [raspberry/risk_detection/README.md](raspberry/risk_detection/README.md#measuring-alarm-latency) for how to measure it.

## 3. Cloud layer: AWS IoT, backend and Supabase

AWS IoT Core provides the MQTT link between the Pi and backend. The Pi uses TLS client credentials. The backend MQTT service subscribes to the cloud risk topic and receives live risk results; risk messages are validated for score, severity, timestamp freshness and ordering. Accepted risk messages are kept in the backend's in-memory latest-risk cache and broadcast to connected app clients. **The current risk stream does not insert every risk score into Supabase.**

The Pi also forwards live raw sensor messages to AWS IoT on a best-effort basis for cloud consumers. That forwarding does not block local MySQL storage. The persistent sensor-history synchronization uses a separate HTTPS path:

1. Every 5 s (the same interval as the ESP32's readings), the Pi reads up to 50 unsynced local MySQL sensor readings and posts them in one request to the backend `/api/sync/insert-sensor-readings/bulk` endpoint. It never waits for 50 to collect: whatever is pending is sent. A full batch means a backlog, so the next batch is sent straight away. Readings from the last five minutes are sent first; the backlog then follows oldest first, so after an outage a fire happening now reaches the backend without waiting for the history to drain. Rejected (FAILED) readings go last. While the backend is unreachable or returns 5xx, the Pi backs off exponentially (5, 10, 20, 40, then 60 s at most). Five-minute aggregates are sent to `/api/sync/insert-sensor-aggregates`; failed aggregate sends are retried.
2. Each sync request carries the Pi's device id and key (`X-Device-Id`, `Authorization: Bearer`). The backend checks the key against the hash in `sync_devices` (unknown, disabled or wrong key → 401) and only accepts data for the rooms registered to that device in `sync_device_rooms`. It then validates the payload and calls Supabase through its server-side Supabase client.
3. Raw readings are inserted into `sensor_readings`, skipping any already stored (matched on room, Pi `reading_id` and timestamp) so a retried batch creates no duplicates; the backend replies with which readings were synced or rejected. Invalid readings and readings for unknown rooms are rejected individually, without failing the rest of the batch. Only the newest new reading per room is pushed to the live app and digital-twin streams, and only if it is under five minutes old and newer than the last reading streamed for that room, so backlog history synced after the live readings is stored but never shown as current. Aggregates are upserted into `sensor_aggregates` using the room and window start as the conflict key. The Pi updates its local sync status when the request succeeds or fails, retaining failed rows for a later retry.
4. A recent non-backlogged flame reading can create a `Fire Detected` alert (at most one per room every five minutes). A valid live Critical risk update can create a `Critical Fire Risk` alert, once per Critical episode in the backend process. Alert records, per-user notification rows, and user read/hidden state are stored in Supabase. Push delivery is initiated by the backend alert service. Who receives each kind of alert is described below.

### Who gets an alert

The two alerts reach different people, on purpose:

| Alert | Trigger | Recipients |
|---|---|---|
| `Critical Fire Risk` | The risk engine scores the room Critical, so a second source (camera or anomaly score) agrees with the flame sensor | **Every user** in the longhouse |
| `Fire Detected` | A flame reading on its own, synced from the Pi | **Only the household of the bilik that owns the room** (users whose `bilik_id` matches the room's), or every user when the room has no owner (see below) |

**Why flame-only alerts stay within the household.** The IR flame sensor also reacts to ordinary light (sunlight, bulbs), so a flame reading on its own may be a false alarm. The owner should still know what is happening in their own bilik, so they get the push and can check. The rest of the longhouse is not woken by an alarm that hasn't been confirmed. If it is a real fire, the risk engine will reach Critical once the camera or the other sensors agree, and then everyone is alerted. This matches the local alarm, which also sounds only at Critical.

Edge cases:

- **Shared spaces** (a room with no bilik, such as the ruai) have no single owner, so a `Fire Detected` alert there still reaches every user. A fire in a shared space threatens the whole longhouse.
- **A bilik with no assigned users** (for example, an empty bilik, or new accounts still waiting for an admin): nobody owns the room yet, so the alert reaches every user. Checking on an unowned room is everyone's responsibility.
- Admins are treated like any other user here: they receive a `Fire Detected` alert only for their own bilik, and every `Critical Fire Risk` alert.

The recipient rule lives in `recipientsFor` in `backend/src/models/AlertNotification.js`. `syncController.js` asks for `audience: "bilik"`; everything else uses the default, every user.

Supabase is also the backend's primary cloud data store for rooms, user profiles, sensor history, aggregates, alerts, and notifications. The backend enforces authentication and room access for application routes. The mobile client has a Supabase configuration for authentication, while sensor and room data flows through the backend API and its access checks.

## 4. Application: retrieve, stream and display

- The mobile app calls authenticated backend REST endpoints to retrieve room information, latest readings, sensor history, aggregates, and alerts. The backend queries Supabase and returns the authorized result.
- For room detail, the app opens `/api/room-detail/sensor-readings/stream?roomId=<id>` as an authenticated Server-Sent Events (SSE) connection. The backend checks room access, sends recent readings loaded from Supabase, then forwards new sensor readings as they arrive.
- The same SSE connection carries live `risk-status` events from the backend MQTT subscriber. A newly connected client can receive the latest still-fresh risk result held in backend memory. The app displays the normalized 0–100 score and severity. A missing or stale result is shown as waiting/unavailable.
- The sensor history view obtains persisted aggregate data through backend endpoints/streams; it does not depend on the Pi's in-memory risk cache.
- Alerts are retrieved from the backend using Supabase `alert_notifications` and `user_notifications` records. The backend also sends push notifications for fire alerts.

## Supabase data flow summary

| Data | Insert/update path | Retrieval path | Supabase table(s) |
|---|---|---|---|
| Raw sensor readings | Pi MySQL outbox → HTTPS sync endpoint → backend model | Backend room/history queries and initial SSE history | `sensor_readings` |
| Five-minute sensor aggregates | Pi MySQL aggregate queue → HTTPS sync endpoint → backend upsert | Backend aggregate/history queries and streams | `sensor_aggregates` |
| Fire and critical-risk alerts | Backend alert service after validated fire/risk event | App alert API; backend joins user notifications with alert and room | `alert_notifications`, `user_notifications` |
| Live risk status | AWS IoT MQTT → backend memory → SSE; not persisted as a risk-history row in this flow | App receives `risk-status` SSE event; latest value is replayed while fresh | None for the live score itself |
| Users, rooms, profiles and auth data | Backend and Supabase Auth operations | Backend authenticated API (and Supabase Auth client for sign-in flows) | `users`, `rooms`, related auth tables |

## Main message and API paths

| Path | Purpose |
|---|---|
| `firebomba/room/<room_id>/sensor-data` (local MQTT) | ESP32 sends full sensor reading; Pi stores locally and relays live to AWS IoT |
| `firebomba/room/<room_id>/flame` (local MQTT) | ESP32 sends binary flame input directly to risk engine |
| `firebomba/room/<room_id>/yolo` (local MQTT) | Camera service sends camera state and detection confidence to risk engine |
| `firebomba/room/<room_id>/anomaly` (local MQTT) | Pi anomaly detector sends score to risk engine |
| `firebomba/room/<room_id>/risk` (AWS IoT MQTT) | Pi sends calculated live risk to backend |
| `firebomba/room/<room_id>/alarm/command` (local MQTT) | Pi tells ESP32/Uno to activate or clear the local risk alarm |
| `/api/sync/insert-sensor-readings/bulk` | Pi syncs buffered raw readings (up to 50 per request) to backend and Supabase; device key required, own rooms only |
| `/api/sync/insert-sensor-aggregates` | Pi syncs buffered five-minute aggregates to backend and Supabase; device key required, own rooms only |
| `/api/room-detail/sensor-readings/stream?roomId=<id>` | App receives authorized sensor-reading and risk-status SSE events |

## Design decision: securing the Pi sync endpoints

**Problem.** The `/api/sync` endpoints were open: anyone who knew the URL could write sensor readings for any room. A fake reading with a flame raised a real `Fire Detected` alert and pushed it to every user (today it would reach that room's household), so this was the most serious gap in the backend.

**Decision: a secret key per Pi, limited to that Pi's rooms.**

- Each Pi has its own id and a random 256-bit key. It sends both on every sync request: `X-Device-Id: PI001` and `Authorization: Bearer <key>`.
- The backend middleware (`deviceAuth.js`) looks the device up in `sync_devices` and compares a SHA-256 hash of the key in constant time. An unknown device, wrong key or disabled device all get the same `401`.
- Each device may only write the rooms listed for it in `sync_device_rooms`. Readings for any other room are rejected one by one (never stored or alerted), and aggregates for other rooms get `403`. The current Pi is `PI001`, allowed rooms 1–4.
- Only the key's hash is stored. The key is shown once by `npm run sync-device -- <id> <rooms>` and kept in the Pi's `raspberry/.env`, never in git.
- A refused key never loses data. The Pi keeps its readings pending, logs `SYNC AUTH ERROR` and retries every 5 minutes until the key is fixed. A missing key stops only the sync, never local storage or the alarm.

**Why per-device keys and not one shared key.** A Pi sits physically in a room, so its key can be taken from its SD card. With a shared key, one stolen key could fake readings and fire alarms for every room. With per-device keys, a stolen key only reaches that Pi's rooms, and one Pi can be revoked (`is_active = false`) or given a new key without touching the others.

**Alternatives considered.**

| Option | Why it was not chosen |
|---|---|
| No authentication | Anyone could fake readings and trigger fire alarms for every user. |
| One shared key for all Pis | Simpler, but one leaked key exposes every room and can't be revoked per device. |
| Mutual TLS (client certificates) | Strongest device identity, but needs a certificate authority, a certificate per Pi and the reverse proxy configured to check them. Too heavy for this project's timeline. |
| HMAC-signed requests | Mainly protects against tampering and replay. HTTPS already stops tampering, and replays are harmless because the backend skips readings it already stored (`pi_reading_id`). |
| Supabase user login for the Pi | Built for people, not devices: the token expires hourly and the Pi would need refresh-token handling. |

**Limitations.**

- Security relies on HTTPS. Without it, the key could be read on the network.
- Anyone with physical access to a Pi can read its key, but can only affect that Pi's rooms.
- Changing a key cuts the Pi off until its `.env` is updated. Data is buffered, not lost.
- No rate limit on failed attempts. Guessing a 256-bit key is impossible, so this only matters for log noise.

## Implementation references

- Pi MQTT bridge and local database writes: `raspberry/mqtt/mqtt.py`, `raspberry/mqtt/database.py`
- Pi-to-cloud retry/sync worker: `raspberry/sync/sync.py` (batches of 50, one shared `requests.Session`, exponential backoff up to 60 s)
- Pi MySQL connection pool (2 connections per process): `raspberry/database/conn.py`
- Duplicate-safe raw reading sync (`pi_reading_id` column and unique index): `backend/sql/migrations/002_sensor_readings_pi_reading_id.sql`
- Pi sync authentication (per-device keys and allowed rooms): `backend/src/middleware/deviceAuth.js`, `backend/src/models/SyncDevice.js`, `backend/scripts/createSyncDevice.js`, `backend/sql/migrations/004_sync_devices.sql`
- Risk engine: `raspberry/risk_detection/engine.py`, `raspberry/risk_detection/service.py`
- Device publisher: `arduino_script/mosquitto_mqtt_communication/mosquitto_mqtt_communication.ino`
- Backend sync routes and Supabase writes: `backend/src/controller/syncController.js`, `backend/src/models/SensorReading.js`, `backend/src/models/SensorAggregate.js`
- Cloud MQTT and live risk forwarding: `backend/src/services/mqttService.js`, `backend/src/services/riskStatusStream.js`
- App sensor/risk SSE endpoint: `backend/src/controller/roomDetailController.js`
