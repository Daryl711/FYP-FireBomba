"""Turn a Pi MQTT log into flame -> LED response times.

Record on the Pi while you run trials (Ctrl+C when done):

    mosquitto_sub -h 127.0.0.1 -u <user> -P <pass> -F '%U %t %p' \
      -t 'firebomba/room/+/flame' -t 'firebomba/room/+/alarm/command' \
      -t 'firebomba/room/+/alarm/status' | tee alarm_run.log

Then, from the ``raspberry`` directory:

    python -m risk_detection.alarm_latency_report alarm_run.log

Every timestamp is the Pi's arrival time, so one clock covers the whole trial.
A trial starts at the first ``flame_detected: 1`` while the LED is off and ends
when the Uno reports the LED on (``alarm/status`` ON). Per trial it prints:

- engine: flame reading arrives -> ``alarm/command`` ON (Pi processing)
- device: ``alarm/command`` ON -> LED on, as reported back by the Uno. This
  includes the report's own trip back to the Pi (ESP32 -> Pi, a few ms).
- total: flame reading arrives -> LED on

The physical flame -> first MQTT message (one Uno loop and a serial line,
about 100-200 ms) is not in the log.
"""

import argparse
import json
import re
import statistics
import sys

LINE = re.compile(r"^(\d+(?:\.\d+)?) firebomba/room/([^/]+)/(flame|alarm/command|alarm/status) (.*)$")


def parse(lines):
    """Yields (seconds, room, kind, payload dict) for each recognised line."""
    for line in lines:
        match = LINE.match(line.strip())
        if not match:
            continue
        try:
            payload = json.loads(match.group(4))
        except ValueError:
            continue
        if isinstance(payload, dict):
            yield float(match.group(1)), match.group(2), match.group(3), payload


def trials(events):
    """Pairs each flame trigger with the LED turning on. Returns a list of
    dicts (room, flame, command, led, source), one per completed trial."""
    done, open_trials, led_on = [], {}, {}
    for at, room, kind, payload in events:
        trial = open_trials.get(room)
        if kind == "flame":
            flame = payload.get("flame_detected")
            if flame == 1 and trial is None and not led_on.get(room):
                open_trials[room] = {"room": room, "flame": at, "command": None}
            elif flame == 0 and trial is not None:
                del open_trials[room]  # flame removed before the LED came on
        elif kind == "alarm/command":
            if trial is not None and trial["command"] is None and payload.get("command") == "ON":
                trial["command"] = at
        elif kind == "alarm/status":
            on = payload.get("state") == "ON"
            led_on[room] = on
            if on and trial is not None:
                trial.update(led=at, source=payload.get("source", "?"))
                done.append(open_trials.pop(room))
    return done


def ms(start, end):
    return None if start is None or end is None else (end - start) * 1000


def summary(values):
    values = sorted(v for v in values if v is not None)
    if not values:
        return "n/a"
    p95 = values[min(len(values) - 1, round(0.95 * (len(values) - 1)))]
    return (f"n={len(values)}  median={statistics.median(values):.0f}  "
            f"p95={p95:.0f}  max={values[-1]:.0f}  min={values[0]:.0f} ms")


def report(results, out=sys.stdout):
    if not results:
        print("No completed trials found (flame 1 followed by alarm/status ON).", file=out)
        return
    print(f"{'#':>3}  {'room':>4}  {'source':>6}  {'engine':>8}  {'device':>8}  {'total':>8}", file=out)
    rows = []
    for i, t in enumerate(results, 1):
        row = (ms(t["flame"], t["command"]), ms(t["command"], t["led"]), ms(t["flame"], t["led"]))
        rows.append(row)
        cells = "  ".join(f"{v:8.0f}" if v is not None else f"{'-':>8}" for v in row)
        print(f"{i:>3}  {t['room']:>4}  {t['source']:>6}  {cells}", file=out)
    print(file=out)
    for name, column in zip(("engine", "device", "total"), zip(*rows)):
        print(f"{name:>6}: {summary(column)}", file=out)
    if any(t["source"] == "sensor" for t in results):
        print("\nNote: 'sensor' trials were set off by the Uno's own thresholds, not the "
              "risk engine; leave them out when timing the Pi path.", file=out)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Flame -> LED response times from a Pi MQTT log.")
    parser.add_argument("log", help="file written by mosquitto_sub -F '%%U %%t %%p'")
    args = parser.parse_args(argv)
    with open(args.log, encoding="utf-8", errors="replace") as handle:
        report(trials(parse(handle)))


if __name__ == "__main__":
    main()
