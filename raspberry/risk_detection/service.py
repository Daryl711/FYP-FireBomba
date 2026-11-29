"""Risk MQTT handlers run by the existing Raspberry Pi bridge in mqtt.mqtt."""

import json
import logging
import re
from datetime import datetime, timezone

import paho.mqtt.client as mqtt

from risk_detection.engine import INPUT_FIELDS


# Heartbeat: every room is re-evaluated this often. A change in a room's flame
# value is evaluated straight away instead (see handle_message), so a fire
# does not wait for the next tick.
INTERVAL_SECONDS = 5.0
FLAME_TOPIC = re.compile(r"^firebomba/room/([^/]+)/flame$")
logger = logging.getLogger(__name__)


def subscribe_inputs(client):
    client.subscribe([(f"firebomba/room/+/{source}", 1) for source in INPUT_FIELDS])
    logger.info("Subscribed to YOLO, flame and anomaly topics")


def handle_message(engine, message):
    """Cache one risk input. Returns the room id when the message changed that
    room's flame value (so it should be evaluated now), otherwise None."""
    try:
        # Retained readings have an unknown age and may predate a restart.
        if message.retain:
            return None
        flame = FLAME_TOPIC.fullmatch(message.topic)
        before = engine.latest(flame.group(1), "flame") if flame else None
        engine.update(message.topic, json.loads(message.payload.decode("utf-8")))
    except (ValueError, UnicodeError) as error:
        logger.warning("Ignoring invalid input on %s: %s", message.topic, error)
        return None
    if not flame:
        return None
    after = engine.latest(flame.group(1), "flame")
    # A first reading of "no flame" is not news; any other change is.
    if after != before and (before is not None or after == 1):
        return flame.group(1)
    return None


def publish_room_now(local_client, cloud_client, engine, room_id):
    """Evaluate one room immediately, outside the heartbeat."""
    if local_client.is_connected():
        publish_risks(
            cloud_client if cloud_client.is_connected() else None,
            engine,
            alarm_client=local_client,
            rooms={room_id},
        )


def publish_risks(client, engine, alarm_client=None, rooms=None):
    for room_id, result in engine.evaluate().items():
        if rooms is not None and room_id not in rooms:
            continue
        result.update(room_id=room_id, timestamp=datetime.now(timezone.utc).isoformat())
        # Local alarms must keep working while AWS IoT is unreachable. Refresh
        # the state each cycle so an ESP32 reconnect receives the current state.
        if alarm_client is not None:
            alarm_topic = f"firebomba/room/{room_id}/alarm/command"
            command = {
                "room_id": room_id,
                "command": "ON" if result["risk_level"] == "Critical" else "OFF",
            # "command": "ON" if result["risk_level"] == "Critical" or result.get("flame_detected") == 1 else "OFF",  # TEMP: latency test                
                "risk_level": result["risk_level"],
                "timestamp": result["timestamp"],
            }
            info = alarm_client.publish(alarm_topic, json.dumps(command), qos=1, retain=False)
            if info.rc != mqtt.MQTT_ERR_SUCCESS:
                logger.error("Alarm publish failed on %s: %s", alarm_topic, info.rc)
        if client is None:
            continue
        topic = f"firebomba/room/{room_id}/risk"
        info = client.publish(topic, json.dumps(result), qos=1, retain=False)
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            logger.error("Risk publish failed on %s: %s", topic, info.rc)
        else:
            logger.info("%s: %s", topic, result)


def run_risk_detection(local_client, cloud_client, engine, stop):
    """Use the bridge's connected clients; the bridge owns their lifecycle."""
    while not stop.wait(INTERVAL_SECONDS):
        if local_client.is_connected():
            publish_risks(
                cloud_client if cloud_client.is_connected() else None,
                engine,
                alarm_client=local_client,
            )


