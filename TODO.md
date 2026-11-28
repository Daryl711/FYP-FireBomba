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
