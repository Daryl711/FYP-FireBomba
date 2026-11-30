# Raspberry Pi Setup Manual

This guide sets up a FireBomba Raspberry Pi from a blank SD card. When you finish, the Pi runs the whole fog layer:

| Component | What it does | How it runs |
|---|---|---|
| Mosquitto (local broker, port `1883`) | Receives ESP32 sensor, flame, pump and alarm messages | `mosquitto` systemd service |
| MariaDB (local MySQL) | Buffers `SensorReadings` and `SensorAggregates` while offline | `mariadb` systemd service |
| MQTT bridge (`python -m mqtt.mqtt`) | Stores readings, runs anomaly detection and the risk engine, sends alarm commands, talks to AWS IoT Core | `firebomba-bridge` service |
| Camera service (`python -m yolo_detection.camera_service`) | Reads the Tapo RTSP stream and runs YOLO + MobileNet | `firebomba-camera` service |
| Sync worker (`python -m sync.sync`) | Sends buffered readings to the EC2 backend over HTTPS | `firebomba-sync` service |
| Cleanup (`python -m database.cleanup`) | Deletes old readings that have already synced | daily cron job |

The backend runs on AWS EC2 and the app runs on a phone. **Nothing in `raspberry/` runs on the laptop.** Run every command in this guide on the Pi (directly or over SSH) unless the step says otherwise.

> Throughout this guide, replace `firebomba` with your Pi username and `192.168.1.50` with your Pi's IP address.

---

## 0. What you need

**Hardware**

- Raspberry Pi 4 or 5 with **4 GB RAM or more**. YOLO and MobileNet run on the CPU.
- microSD card, 32 GB or larger (A1/A2 class recommended)
- Official power supply (5 V 3 A USB-C for a Pi 4, 5 V 5 A for a Pi 5)
- A heatsink or fan. Inference runs every 5 s and the Pi throttles when it gets hot.
- Ethernet or Wi-Fi on the **same LAN** as the ESP32-S3 and the Tapo camera
- Tapo camera with RTSP support (for example a C200 or C210)

**Accounts and files to have ready**

- Access to the AWS account that has the FireBomba **AWS IoT Core** endpoint
- SSH access to the **EC2 backend** so you can register the Pi's sync key
- The two ONNX model files plus `best_model.json`. They are **not in git**, because `raspberry/.gitignore` ignores `yolo_detection/onnx`. Get them from a teammate or from a machine that already has them:
  - `yolo_detection/onnx/yolo_detector.onnx`
  - `yolo_detection/onnx/best_model.onnx`
  - `yolo_detection/onnx/best_model.json`

---

## 1. Flash the operating system

1. On your laptop, install **Raspberry Pi Imager** from <https://www.raspberrypi.com/software/>.
2. Choose the device, then **Raspberry Pi OS Lite (64-bit)**, based on Bookworm or newer.
   - It **must be 64-bit**. `onnxruntime` has no 32-bit ARM wheels.
   - Lite has no desktop. The Pi runs headless, so this is enough.
3. Choose the SD card, then click **Next → Edit settings**:
   - **General:** hostname `firebomba-pi`, a username and a strong password, your Wi-Fi SSID and password (skip if you use Ethernet), and locale/time zone `Asia/Kuching`.
   - **Services:** enable SSH, preferably with public-key authentication.
4. Write the card, put it in the Pi and power on. The first boot takes 1–2 minutes.

## 2. First login and system update

From the laptop:

```bash
ssh firebomba@firebomba-pi.local     # or ssh firebomba@<ip-from-your-router>
```

Then, on the Pi:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y git python3-venv python3-dev build-essential \
    mosquitto mosquitto-clients mariadb-server \
    libgl1 libglib2.0-0 ffmpeg
sudo reboot
```

`libgl1`, `libglib2.0-0` and `ffmpeg` are needed by `opencv-python` to open the RTSP stream. Without `libgl1` on Lite, `import cv2` fails with `libGL.so.1: cannot open shared object file`.

Check the time settings. Database timestamps use the Pi's `NOW()`, and the latency measurements compare the Pi's clock with the phone's:

```bash
timedatectl                              # "System clock synchronized: yes"
sudo timedatectl set-timezone Asia/Kuching   # if it isn't already set
```

## 3. Give the Pi a fixed IP address

The ESP32 sketch connects to a hard-coded broker IP (`mqtt_server`), so the Pi's address must not change.

**Option A (recommended):** add a DHCP reservation for the Pi's MAC address in your router. Find the MAC with `ip link show wlan0` (or `eth0`).

**Option B:** set a static IP on the Pi. Bookworm uses NetworkManager:

```bash
nmcli con show                           # find the connection name, e.g. "preconfigured" or "Wired connection 1"
sudo nmcli con mod "preconfigured" \
    ipv4.method manual \
    ipv4.addresses 192.168.1.50/24 \
    ipv4.gateway 192.168.1.1 \
    ipv4.dns "1.1.1.1 8.8.8.8"
sudo nmcli con up "preconfigured"
```

Confirm with `hostname -I`. You need this IP for the Mosquitto config (step 5) and the ESP32 sketch (step 12).

## 4. Get the code

```bash
cd ~
git clone https://github.com/Daryl711/FYP-FireBomba.git
cd FYP-FireBomba
git checkout main          # or the branch you are deploying
```

The Pi only uses `raspberry/` (plus `arduino_script/` if you flash the boards from the Pi). Every Python command below runs **from `~/FYP-FireBomba/raspberry`**, because the modules are imported as `mqtt.mqtt`, `sync.sync` and so on.

### Copy the ONNX models

From the **laptop** (or whichever machine has them):

```bash
scp yolo_detector.onnx best_model.onnx best_model.json \
    firebomba@192.168.1.50:~/FYP-FireBomba/raspberry/yolo_detection/onnx/
```

Run `mkdir -p ~/FYP-FireBomba/raspberry/yolo_detection/onnx` on the Pi first if the folder doesn't exist. `best_model.json` must sit next to `best_model.onnx`: the classifier reads its class names and normalisation values from it.

The anomaly model `anomaly_detection/firebomba_baseline.pkl` is in git and needs no copying.

## 5. Configure Mosquitto (local broker)

Two kinds of client connect to the broker:

- **The Pi's own Python services** (bridge, camera, simulator) connect to `127.0.0.1` **without a username**. `mqtt/mqtt.py` never sets credentials.
- **The ESP32** connects over the LAN **with a username and password** (`mqtt_user`/`mqtt_pass` in the sketch).

The config below allows anonymous clients on localhost only and requires a password on the LAN.

Create the ESP32's user (it prompts for the password):

```bash
sudo mosquitto_passwd -c /etc/mosquitto/passwd esp32
sudo chown root:mosquitto /etc/mosquitto/passwd
sudo chmod 640 /etc/mosquitto/passwd
```

Create `/etc/mosquitto/conf.d/firebomba.conf`:

```bash
sudo nano /etc/mosquitto/conf.d/firebomba.conf
```

```conf
per_listener_settings true

# Pi services: localhost only, no password
listener 1883 127.0.0.1
allow_anonymous true

# ESP32 and other LAN devices: password required
listener 1883 192.168.1.50
allow_anonymous false
password_file /etc/mosquitto/passwd
```

Replace `192.168.1.50` with the Pi's fixed IP from step 3. Then:

```bash
sudo systemctl enable --now mosquitto
sudo systemctl restart mosquitto
sudo systemctl status mosquitto          # should be "active (running)"
```

> **Simpler alternative (less secure):** a single `listener 1883` with `allow_anonymous true` and no `password_file`. The ESP32's credentials are then ignored. Use this only on a trusted, isolated network.

> The old README mentions two brokers (`local-broker.conf` on 1883 and `cloud-broker.conf` on 1884). The current bridge connects straight to AWS IoT Core over TLS, so the 1884 "cloud" broker is **not needed**. Only the packaged `mosquitto` service above is used.

**Test it** in two SSH windows:

```bash
# Window 1
mosquitto_sub -h 127.0.0.1 -t 'firebomba/#' -v
# Window 2: localhost, anonymous
mosquitto_pub -h 127.0.0.1 -t firebomba/test -m hello
# Window 2: LAN listener, password required
mosquitto_pub -h 192.168.1.50 -u esp32 -P '<password>' -t firebomba/test -m lan-hello
```

Both messages should appear in window 1. The LAN publish without `-u`/`-P` should be refused.

## 6. Set up MariaDB (local MySQL)

Secure the installation (set a root password, remove anonymous users and the test database):

```bash
sudo mysql_secure_installation
```

Create the database and an application user:

```bash
sudo mariadb
```

```sql
CREATE DATABASE firebomba CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'firebomba'@'localhost' IDENTIFIED BY 'choose-a-strong-password';
GRANT ALL PRIVILEGES ON firebomba.* TO 'firebomba'@'localhost';
FLUSH PRIVILEGES;
EXIT;
```

Load the schema. It creates `Rooms`, `SensorReadings` and `SensorAggregates`, and inserts the rooms `ESP32_ROOM_01..03`:

```bash
cd ~/FYP-FireBomba/raspberry
mariadb -u firebomba -p firebomba < database/schema.sql
```

Check the device-to-room mapping:

```bash
mariadb -u firebomba -p firebomba -e "SELECT * FROM Rooms;"
```

`ESP32_ROOM_01` must be `room_id = 1`. The ESP32 sends `"deviceId":"ESP32_ROOM_01"` and publishes on `firebomba/room/1/...`, and the camera uses `ROOM_ID=1`. All three must agree. The bridge ignores readings from a `deviceId` that is not in `Rooms`.

> Load `schema.sql` **once only**. Running it again inserts duplicate room rows, and the `UNIQUE` `device_id` makes that fail. The bridge adds any missing sync columns to `SensorAggregates` on startup.

## 7. Python environment

Raspberry Pi OS blocks system-wide `pip install` (PEP 668), so use a virtual environment inside `raspberry/`:

```bash
cd ~/FYP-FireBomba/raspberry
python3 -m venv .venv
source .venv/bin/activate
python --version          # 3.11 or newer is required (pandas 3 / numpy 2.4)
pip install --upgrade pip wheel
```

Install the dependencies. `raspberry/requirements.txt` pulls in the three component requirement files and adds `mysql-connector-python` and `requests`:

```bash
pip install -r requirements.txt
```

This can take 10–20 minutes on a Pi 4. `numpy`, `pandas`, `onnxruntime` and `opencv-python` all have 64-bit ARM wheels, so nothing should compile from source. If it starts compiling, you are on a 32-bit OS.

> `anomaly_detection/requirements.txt` is saved as UTF-16. Recent versions of pip read it fine. If pip reports garbled package names, convert it with `iconv -f UTF-16 -t UTF-8 anomaly_detection/requirements.txt -o /tmp/anom.txt` and install from `/tmp/anom.txt`.

Quick import check:

```bash
python -c "import cv2, onnxruntime, numpy, pandas, joblib, paho.mqtt, mysql.connector, requests, dotenv; print('ok')"
```

## 8. AWS IoT Core certificates

The bridge publishes risk results to `firebomba/room/<id>/risk`, forwards pump status and live sensor data, and receives pump commands from AWS IoT Core. It uses mutual TLS.

If the project already has a Thing and certificate for the Pi, copy the three files into `raspberry/certs/` and skip to the end of this step. Otherwise, do the following in the **AWS console → IoT Core** (same region as the backend):

1. **Manage → Things → Create thing**, for example `firebomba-pi`. Choose **Auto-generate a new certificate**.
2. Attach a policy, or create one, that allows the bridge's client ID to connect and use the FireBomba topics. Example (replace region and account ID):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": "iot:Connect",
         "Resource": "arn:aws:iot:REGION:ACCOUNT:client/firebomba-pump-bridge" },
       { "Effect": "Allow", "Action": "iot:Publish",
         "Resource": [
           "arn:aws:iot:REGION:ACCOUNT:topic/firebomba/room/*/risk",
           "arn:aws:iot:REGION:ACCOUNT:topic/firebomba/room/*/pump/status",
           "arn:aws:iot:REGION:ACCOUNT:topic/firebomba/room/*/sensor-data"
         ] },
       { "Effect": "Allow", "Action": "iot:Subscribe",
         "Resource": "arn:aws:iot:REGION:ACCOUNT:topicfilter/firebomba/room/+/pump/command" },
       { "Effect": "Allow", "Action": "iot:Receive",
         "Resource": "arn:aws:iot:REGION:ACCOUNT:topic/firebomba/room/*/pump/command" }
     ]
   }
   ```

3. Download the **device certificate**, the **private key** and **Amazon Root CA 1**. The private key can only be downloaded once.
4. Find the endpoint under **Settings → Device data endpoint**. It looks like `xxxxxxxx-ats.iot.<region>.amazonaws.com`.

Copy the files to the Pi from the laptop:

```bash
ssh firebomba@192.168.1.50 "mkdir -p ~/FYP-FireBomba/raspberry/certs"
scp AmazonRootCA1.pem *-certificate.pem.crt *-private.pem.key \
    firebomba@192.168.1.50:~/FYP-FireBomba/raspberry/certs/
```

On the Pi, rename them to match `.env` and lock down the key:

```bash
cd ~/FYP-FireBomba/raspberry/certs
mv *-certificate.pem.crt device-certificate.pem.crt
mv *-private.pem.key device-private.pem.key
chmod 600 device-private.pem.key
```

> Never commit `certs/` or `.env`. `.env` is already in `raspberry/.gitignore`. Add `certs/` too if you keep the certificates inside the repository folder.

The certificate paths in `.env` are **relative to `raspberry/`**, which is the working directory of every service below.

## 9. Register the Pi's sync key (on the EC2 backend)

The sync worker authenticates every request with a per-device key. **On the EC2 backend server** (not on the Pi):

```bash
cd backend
npm run sync-device -- PI001 1-4      # device ID, then the rooms this Pi may sync (range or list, e.g. 1,2,5)
```

It prints the key **once**. Copy it into `.env` in the next step. The Supabase migrations `002_sensor_readings_pi_reading_id.sql` and `004_sync_devices.sql` must already be applied, or every sync request fails (see the main `README.md`).

## 10. Create `raspberry/.env`

Start from the template, which lists every variable the code reads:

```bash
cd ~/FYP-FireBomba/raspberry
cp .env.example .env
chmod 600 .env
nano .env
```

Filled in, it looks like this:

```dotenv
# --- Local MariaDB (step 6) ---
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=firebomba
DB_USER=firebomba
DB_PASSWORD=choose-a-strong-password

# --- Local Mosquitto (step 5). The code reads LOCAL_MQTT_*, not LOCAL_BROKER/LOCAL_PORT ---
LOCAL_MQTT_BROKER=127.0.0.1
LOCAL_MQTT_PORT=1883

# --- AWS IoT Core (step 8) ---
AWS_IOT_ENDPOINT=xxxxxxxx-ats.iot.<region>.amazonaws.com
AWS_IOT_PORT=8883
AWS_IOT_CLIENT_ID=firebomba-pump-bridge
AWS_IOT_ROOT_CA_PATH=certs/AmazonRootCA1.pem
AWS_IOT_CERTIFICATE_PATH=certs/device-certificate.pem.crt
AWS_IOT_PRIVATE_KEY_PATH=certs/device-private.pem.key

# --- Risk engine ---
RISK_MAX_INPUT_AGE_SECONDS=30

# --- Camera (step 11). ROOM_ID is required; the camera service exits without it ---
TAPO_RTSP_URL=rtsp://<camera-user>:<camera-pass>@<camera-ip>:554/stream1
ROOM_ID=1

# --- Sync to the EC2 backend (step 9) ---
SYNC_URL=https://<ec2-backend-host>/api/sync
SYNC_DEVICE_ID=PI001
SYNC_DEVICE_KEY=<key printed by npm run sync-device>
```

Notes:

- `AWS_IOT_ENDPOINT`, `AWS_IOT_ROOT_CA_PATH`, `AWS_IOT_CERTIFICATE_PATH` and `AWS_IOT_PRIVATE_KEY_PATH` are **required**. The bridge stops with a `KeyError` if any is missing.
- Only one process may use `AWS_IOT_CLIENT_ID`. Two bridges with the same client ID keep disconnecting each other.
- If you set a password on the localhost listener, add `MQTT_USERNAME`/`MQTT_PASSWORD` (camera) and `LOCAL_MQTT_USERNAME`/`LOCAL_MQTT_PASSWORD` (simulator). The bridge itself **cannot** send credentials, so keep localhost anonymous.

## 11. Configure the Tapo camera (RTSP)

1. In the **Tapo app**, open the camera → **Settings → Advanced Settings → Camera Account**. Create a username and password. This is separate from your TP-Link login.
2. Give the camera a DHCP reservation in the router so its IP doesn't change.
3. Build the URL: `rtsp://<user>:<pass>@<camera-ip>:554/stream1`. `stream1` is the main (HD) stream. `stream2` is lower resolution and is lighter on the Pi's CPU and network; the models resize frames to 640 px anyway.
4. Test it from the Pi:

   ```bash
   ffprobe -v error -rtsp_transport tcp "rtsp://<user>:<pass>@<camera-ip>:554/stream1"
   ```

   No output and no error means the stream opened. If the password contains `@`, `:` or `/`, URL-encode it (for example `@` becomes `%40`).

## 12. Point the ESP32 at the Pi

Edit `arduino_script/mosquitto_mqtt_communication/mosquitto_mqtt_communication.ino` on the laptop and set:

```cpp
const char* ssid        = "<your Wi-Fi>";
const char* password    = "<your Wi-Fi password>";
const char* mqtt_server = "192.168.1.50";   // the Pi's fixed IP from step 3
const char* mqtt_user   = "esp32";          // the user created in step 5
const char* mqtt_pass   = "<that password>";
```

The sketch connects on port `1883` (`client.setServer(mqtt_server, 1883)`). Flash **both** sketches, as described in `raspberry/risk_detection/README.md`:

- `arduino_script/mosquitto_mqtt_communication/mosquitto_mqtt_communication.ino` → ESP32-S3
- `arduino_script/fire_detection_and_early_warning/fire_detection_and_early_warning.ino` → Arduino Uno

The ESP32 only handles room `1` (`firebomba/room/1/...`, `deviceId` `ESP32_ROOM_01`). To use another room, change the sketch topics, the `Rooms` row and `ROOM_ID` together.

Check that the ESP32's messages reach the Pi:

```bash
mosquitto_sub -h 127.0.0.1 -t 'firebomba/room/+/#' -v
```

A `firebomba/room/1/sensor-data` message should arrive about every 5 s.

## 13. Run each service by hand first

Use a separate SSH window for each, with the venv active, from `~/FYP-FireBomba/raspberry`:

```bash
cd ~/FYP-FireBomba/raspberry && source .venv/bin/activate
```

**Bridge** (sensor storage, anomaly detection, risk engine, alarm, AWS IoT):

```bash
python -m mqtt.mqtt
```

Look for `Connected to local MQTT broker at 127.0.0.1:1883`, `Connected to AWS IoT Core at ...`, then `Sensor reading stored for room 1` and `Fire anomaly detection for room 1: {...}` once the ESP32 publishes. If AWS IoT can't be reached, the bridge says so and keeps running locally. That is by design.

**Camera service:**

```bash
python -m yolo_detection.camera_service
```

Look for `ONNX detector loaded`, `Tapo camera connected`, then one JSON line every 5 s with `"status": "connected"`.

**Sync worker:**

```bash
python -m sync.sync
```

Look for `Sync service started as device PI001.`, then `Synced N reading(s)` or `No readings to sync.`

> **Do not** start `python -m risk_detection.service`. Risk detection now runs inside the bridge. The old entry point only prints migration instructions and exits.

Stop each one with `Ctrl+C` before you continue.

## 14. Run everything as systemd services

This makes every service start on boot and restart if it crashes. Each unit below uses the venv's Python and runs from `raspberry/`, so the relative certificate paths and module imports resolve.

Create `/etc/systemd/system/firebomba-bridge.service`:

```ini
[Unit]
Description=FireBomba MQTT bridge (storage, anomaly, risk engine, AWS IoT)
After=network-online.target mosquitto.service mariadb.service
Wants=network-online.target
Requires=mosquitto.service mariadb.service

[Service]
User=firebomba
WorkingDirectory=/home/firebomba/FYP-FireBomba/raspberry
ExecStart=/home/firebomba/FYP-FireBomba/raspberry/.venv/bin/python -m mqtt.mqtt
Environment=PYTHONUNBUFFERED=1
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Create `/etc/systemd/system/firebomba-camera.service`:

```ini
[Unit]
Description=FireBomba camera service (YOLO + MobileNet)
After=network-online.target mosquitto.service
Wants=network-online.target
Requires=mosquitto.service

[Service]
User=firebomba
WorkingDirectory=/home/firebomba/FYP-FireBomba/raspberry
ExecStart=/home/firebomba/FYP-FireBomba/raspberry/.venv/bin/python -m yolo_detection.camera_service
Environment=PYTHONUNBUFFERED=1
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Create `/etc/systemd/system/firebomba-sync.service`:

```ini
[Unit]
Description=FireBomba sync worker (Pi -> EC2 backend)
After=network-online.target mariadb.service
Wants=network-online.target
Requires=mariadb.service

[Service]
User=firebomba
WorkingDirectory=/home/firebomba/FYP-FireBomba/raspberry
ExecStart=/home/firebomba/FYP-FireBomba/raspberry/.venv/bin/python -m sync.sync
Environment=PYTHONUNBUFFERED=1
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Enable and start them:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now firebomba-bridge firebomba-camera firebomba-sync
systemctl status firebomba-bridge firebomba-camera firebomba-sync --no-pager
```

Follow the logs:

```bash
journalctl -u firebomba-bridge -f
journalctl -u firebomba-camera -f
journalctl -u firebomba-sync -f
```

## 15. Schedule the database cleanup

The cleanup deletes only rows that are already `SYNCED`: readings after 7 days and aggregates after 30 days. Pending data is never deleted.

```bash
crontab -e
```

Add this line (it runs every day at 03:15):

```cron
15 3 * * * cd /home/firebomba/FYP-FireBomba/raspberry && .venv/bin/python -m database.cleanup >> /home/firebomba/cleanup.log 2>&1
```

Test it once without deleting anything:

```bash
cd ~/FYP-FireBomba/raspberry && .venv/bin/python -m database.cleanup --dry-run
```

> The example in `database/cleanup.py` uses `/usr/bin/python3`. That Python doesn't have the venv's packages, so use `.venv/bin/python` as shown above.

## 16. End-to-end verification

Work through these in order. Each depends on the one before it.

1. **ESP32 → broker:** `mosquitto_sub -h 127.0.0.1 -t 'firebomba/room/1/#' -v` shows `sensor-data`, and `flame` whenever the flame state changes.
2. **Broker → MariaDB:**

   ```bash
   mariadb -u firebomba -p firebomba -e \
     "SELECT reading_id, reading_timestamp, temperature, smoke, cloud_sync_status FROM SensorReadings ORDER BY reading_id DESC LIMIT 5;"
   ```

   New rows should appear every 5 s and change from `PENDING` to `SYNCED`.
3. **Inputs to the risk engine:** the `sub` window shows `/yolo` (camera), `/anomaly` (bridge) and `/flame` (ESP32) for room 1.
4. **Alarm path:** with the services running, run:

   ```bash
   cd ~/FYP-FireBomba/raspberry && source .venv/bin/activate
   python -m risk_detection.simulate_critical_fire          # 20 s of simulated Critical, then OFF
   ```

   The Uno's LED (pin 13) and buzzer (pin 12) turn on, `alarm/status` reports `ON`, and the backend creates a **Critical Fire Risk** alert that reaches the app. Use `--alarm-only` to test only the buzzer and LED, or `--clear` to force the alarm off.
5. **Cloud:** in the AWS IoT console **MQTT test client**, subscribe to `firebomba/room/+/risk`. A result should arrive every 5 s.
6. **Offline test:** unplug the Pi's internet. The bridge logs `AWS IoT Core unreachable; local detection and alarms keep running`, the simulator still sounds the alarm, and readings stay `PENDING`. When you reconnect, they sync, newest first.

Remember: **flame alone never reaches Critical.** A lighter at the flame sensor gives only `Warning` and the alarm stays off. The camera or the anomaly score must agree. See `raspberry/risk_detection/README.md`.

Optional unit tests, from `raspberry/`:

```bash
python -B -m unittest risk_detection.test_engine risk_detection.test_service yolo_detection.test_mqtt_output -v
```

## 17. Updating the Pi later

```bash
cd ~/FYP-FireBomba
git pull
cd raspberry && source .venv/bin/activate
pip install -r requirements.txt
sudo systemctl restart firebomba-bridge firebomba-camera firebomba-sync
```

When a change touches sync, update in this order: Supabase migration → EC2 backend → Pi. The Pi must never call an endpoint the backend doesn't have yet.

## 18. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `KeyError: 'AWS_IOT_ENDPOINT'` (or another `AWS_IOT_*` name) | Missing from `raspberry/.env`, or the service isn't running from `raspberry/`. Check `WorkingDirectory`. |
| `AWS IoT Core connection failed` / repeated TLS errors | Wrong endpoint or region, certificate not **Active**, policy not attached, wrong certificate paths, or the client ID isn't allowed by the policy. Check the clock with `timedatectl`, because TLS fails when the time is wrong. |
| Bridge and another process keep disconnecting | Two processes use the same MQTT client ID. Run only one bridge, and stop any old `risk_detection.service`. |
| `Ignoring sensor reading from unknown device: ...` | The ESP32's `deviceId` is not in the `Rooms` table. Insert it, or fix the sketch. |
| ESP32 can't connect to the broker | Wrong `mqtt_server` IP or credentials, or the Pi's IP changed. Check `sudo journalctl -u mosquitto` and `sudo tail /var/log/mosquitto/mosquitto.log`. |
| Mosquitto won't start after the config change | Usually a wrong IP in `listener 1883 <ip>` (the address isn't on this Pi) or permissions on the `passwd` file. Run `sudo mosquitto -c /etc/mosquitto/mosquitto.conf -v` to see the error. |
| `Camera unavailable; retrying in 5 seconds` | Wrong RTSP URL or camera account, camera offline, or a special character in the password that isn't URL-encoded. Test with `ffprobe` (step 11). |
| `ImportError: libGL.so.1` | Run `sudo apt install libgl1 libglib2.0-0`, or replace `opencv-python` with `opencv-python-headless` in the venv. |
| `FileNotFoundError ... onnx` | The ONNX models or `best_model.json` weren't copied (step 4). |
| `SYNC AUTH ERROR` | Wrong `SYNC_DEVICE_ID`/`SYNC_DEVICE_KEY`, or the key was regenerated. Run `npm run sync-device` on EC2 again and update `.env`. No data is lost: readings stay pending. |
| Sync aggregates get 403 | The room isn't registered to this device. Register it again with the right room list. |
| Pi slow, or frames lag | Thermal throttling. Check `vcgencmd measure_temp` and `vcgencmd get_throttled`, add cooling, or switch to `stream2`. |
| `Access denied for user` (MariaDB) | Wrong `DB_*` values, or the user was created for a host other than `localhost`. |

Useful commands:

```bash
systemctl list-units 'firebomba-*'                # status of all FireBomba services
sudo systemctl restart firebomba-bridge           # restart one service
journalctl -u firebomba-bridge --since "10 min ago"
mosquitto_sub -h 127.0.0.1 -t 'firebomba/#' -v    # watch all local traffic
```
