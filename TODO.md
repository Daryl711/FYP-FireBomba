# TODO

## Raspberry Pi `.env` (`raspberry/.env`)

The Pi services now refuse to start without these. Add them before you pull the latest code onto the Pi and restart.

- [ ] **`SYNC_URL`**: the backend's sync endpoint. `python -m sync.sync` exits at startup without it.
  ```
  SYNC_URL=https://firebomba-mobile-backend.duckdns.org/api/sync
  ```
- [ ] **`ROOM_ID`**: the room this Pi's camera watches. It must match the ESP32 topic and the room in the database. `yolo_detection.camera_service` exits at startup without it; it used to fall back to room `1` silently.
  ```
  ROOM_ID=1
  ```

## Backend `.env` on EC2 (`backend/.env`)

- [x] **`OTP_CHALLENGE_SECRET`** set. It signs the login-code and password-reset tokens, and the server refuses to start without it.
- [x] Removed the unused `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_REFRESH_SECRET` and `JWT_REFRESH_EXPIRES_IN`.
- [ ] After deploying the latest backend, check that login and "forgot password" still work.

## Digital twin (each machine that opens it)

- [ ] Copy `digital_twin/js/config.example.js` to `digital_twin/js/config.js` and fill in `apiUrl` (backend), `brokerUrl` (Pi websocket, `ws://<pi-address>:9001`) and `mqttPass`. `config.js` is git-ignored.

## Camera live stream lag

The app plays the camera as HLS (`/live/room1/index.m3u8` in `RoomDetailScreen.js`), which runs about 5–15 s behind real life.

**Step 1: config only (do first, ~2–3 s delay)**

- [ ] On the Pi, in `mediamtx.yml`, switch the `room1` source from `stream1` (HD) to `stream2` (lower resolution) to cut bandwidth and stutter. The models resize frames to 640 px anyway.
- [ ] Turn on low-latency HLS in `mediamtx.yml`, then restart MediaMTX:
  ```yaml
  hlsVariant: lowLatency
  hlsSegmentCount: 7
  hlsSegmentDuration: 1s
  hlsPartDuration: 200ms
  ```
  Segments can't be shorter than the Tapo's keyframe interval, so the camera sets the floor.
- [ ] Have the Tapo serve only one stream: in `raspberry/.env`, point the camera service at MediaMTX, then `sudo systemctl restart firebomba-camera`. A camera IP change then only needs editing in `mediamtx.yml`.
  ```
  TAPO_RTSP_URL=rtsp://127.0.0.1:8554/room1
  ```
- [ ] Check the delay in the app, and whether the stutter is gone.

**Step 2: WebRTC (only if under 1 s is needed)**

- [ ] Play MediaMTX's WebRTC (WHEP, port 8889) in the app with `react-native-webrtc` (already in `package.json`; needs the APK / dev build, not Expo Go).
- [ ] Add the WHEP signalling in the app: one HTTP POST with the SDP offer, answer back.
- [ ] Run a TURN relay (coturn) on EC2 and list it in MediaMTX's `webrtcICEServers2`, so phones on mobile data can reach the Pi behind its router. The `/live` HLS proxy on EC2 can't carry WebRTC.
- [ ] Optional: keep HLS as the fallback when WebRTC can't connect.

## Camera IP

- [ ] Set a DHCP reservation for the Tapo on the router (`raspberry_setup_manual.md` step 11.2), so its IP stops changing.
