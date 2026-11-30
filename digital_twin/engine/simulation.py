"""Fire spread, detection and suppression simulation.

This is a parameterised zone model, not a CFD solve. It is intended for
comparative work -- system on versus off, one ignition point versus another
-- rather than absolute prediction. Calibrate the rise rates against a real
controlled burn before quoting any figure as measured.
"""

from .fire import (
    AMBIENT_C, IGNITE_C, SMOKE_THRESHOLD, TEMP_THRESHOLD,
    ALERT_LAG_S, PUMP_LAG_S, GAS_LAG_S, BACK_LAG_MIN_S, BACK_LAG_MAX_S,
    HORIZON_S,
    FIRE_GROWTH, FIRE_PEAK_C, FIRE_WATER, NOZZLE_MODES, WIND_LEVELS,
)
from .longhouse import (
    Longhouse, STATE_SAFE, STATE_BURNING, STATE_BURNT, STATE_SUPPRESSED,
)


class Scenario:
    """A reproducible simulation configuration."""

    def __init__(self, ignition="b2-dapur", nozzle="direct", wind=1,
                 system_enabled=True, bilik_count=6, seed=1337,
                 name="unnamed"):
        self.name = name
        self.ignition = ignition
        self.nozzle = nozzle
        self.wind = wind
        self.system_enabled = system_enabled
        self.bilik_count = bilik_count
        self.seed = seed

    @classmethod
    def from_dict(cls, d):
        # older scenario files may still carry "fire_class"; it is ignored
        return cls(
            name=d.get("name", "unnamed"),
            ignition=d.get("ignition", "b2-dapur"),
            nozzle=d.get("nozzle", "direct"),
            wind=d.get("wind", 1),
            system_enabled=d.get("system_enabled", True),
            bilik_count=d.get("bilik_count", 6),
            seed=d.get("seed", 1337),
        )

    def as_dict(self):
        return {
            "name": self.name,
            "ignition": self.ignition,
            "nozzle": self.nozzle,
            "wind": self.wind,
            "system_enabled": self.system_enabled,
            "bilik_count": self.bilik_count,
            "seed": self.seed,
        }


class Simulation:
    def __init__(self, scenario):
        self.scenario = scenario
        self.house = Longhouse(scenario.bilik_count)
        self.nozzle = NOZZLE_MODES[scenario.nozzle]
        self.wind = WIND_LEVELS[scenario.wind]

        self.t = 0.0
        self.detect_t = None
        self.alert_t = None
        self.pump_t = None
        self.pump_on = False
        self.events = []
        # the bilik the fire started in, or None for a ruai ignition
        self.origin_bilik = None
        self.ruai_t = None          # when fire broke into the ruai
        self.gas_t = None           # when the ruai gas ignited

        if scenario.ignition == "ruai":
            # the ruai is one space: the whole of it catches at once, and gas
            # starts building up straight away
            area = self.house.cells_of_place("ruai")
            self.ruai_t = 0.0
            for c in area:
                self._ignite(c, first=True, quiet=True)
            self._log("critical", f"Ignition - {area[0].label} (whole area)")
            self._log("warning", "Combustible gas building up in the ruai")
        else:
            origin = self.house.by_id(scenario.ignition)
            self.origin_bilik = origin.bilik
            self._ignite(origin, first=True)

    # ---------------------------------------------------------------- events
    def _log(self, level, message):
        self.events.append({"t": round(self.t, 1), "level": level,
                            "message": message})

    def _ignite(self, cell, first=False, quiet=False):
        if cell.state != STATE_SAFE or cell.fuel <= 0:
            return
        cell.state = STATE_BURNING
        cell.ignited_at = self.t
        cell.temp = max(cell.temp, 320.0)
        if not quiet:
            verb = "Ignition" if first else "Fire spread to"
            self._log("critical", f"{verb} {cell.name}")
        if cell.kind == "ruai" and self.ruai_t is None:
            self.ruai_t = self.t
            self._log("warning",
                      "Fire broke into the ruai - combustible gas building up")

    def _back_lag(self, k):
        """Seconds after the gas ignition before the fire reaches the back of
        bilik k: BACK_LAG_MIN_S for the unit nearest the origin, rising to
        BACK_LAG_MAX_S for the farthest. A ruai fire is equally close to every
        unit, so they all take the midpoint."""
        if self.origin_bilik is None:
            return (BACK_LAG_MIN_S + BACK_LAG_MAX_S) / 2
        o, n = self.origin_bilik, self.house.bilik_count
        far, d = max(o, n - 1 - o), abs(k - o)
        if far <= 1:
            return BACK_LAG_MIN_S
        return BACK_LAG_MIN_S + (BACK_LAG_MAX_S - BACK_LAG_MIN_S) * (d - 1) / (far - 1)

    def _gas_flash(self):
        """A burning bilik fills the ruai with unburnt combustible gas.
        GAS_LAG_S seconds after the fire itself breaks into the ruai that gas
        ignites: flame runs the full length of the corridor and into the front
        rooms (ruang, bilik tidur) of every other bilik at once. The dapur at
        the back of each follows _back_lag() seconds later. Until the gas
        ignites no other bilik can catch."""
        self.gas_t = self.t
        units = set()
        for c in self.house.cells:
            other_bilik = (c.place.startswith("bilik-")
                           and c.bilik != self.origin_bilik)
            if other_bilik and c.kind == "dapur":
                if c.state == STATE_SAFE:
                    c.hold_until = self.t + self._back_lag(c.bilik)
            elif c.kind == "ruai" or other_bilik:
                if other_bilik and c.state == STATE_SAFE and c.fuel > 0:
                    units.add(c.bilik)
                self._ignite(c, quiet=True)
        names = ", ".join(f"B{b + 1}" for b in sorted(units))
        self._log("critical",
                  "Combustible gas in the ruai ignited - fire flashed along "
                  "the ruai" + (f" into the front rooms of {names}" if names else ""))

    # ------------------------------------------------------------ suppression
    def _apply_suppression(self):
        for c in self.house.cells:
            c.suppression = 0.0
        if not self.pump_on:
            return

        burning = [c for c in self.house.cells if c.state == STATE_BURNING]
        if not burning:
            return
        target = max(burning, key=lambda c: c.temp)

        target.suppression = FIRE_WATER * self.nozzle.on_source
        for n, _w in target.neighbours:
            n.suppression = FIRE_WATER * self.nozzle.on_neighbour

    # ------------------------------------------------------------------ step
    def step(self, dt=0.5):
        self._apply_suppression()
        cells = self.house.cells
        gains = [0.0] * len(cells)
        index = {id(c): i for i, c in enumerate(cells)}
        # other bilik only catch from the ruai gas ignition, never one by one
        sealed = self.gas_t is None

        for c in cells:
            if c.state != STATE_BURNING:
                continue
            for n, edge in c.neighbours:
                if n.state != STATE_SAFE:
                    continue
                if (sealed and n.place.startswith("bilik-")
                        and n.bilik != self.origin_bilik):
                    continue
                if n.hold_until is not None:
                    continue    # back room: the gas fire reaches it on schedule
                k = (c.coupling * n.coupling * edge
                     * 0.0075 * self.wind["mult"])
                if self.wind["lengthwise"] and n.x > c.x:
                    k *= 1.45
                shield = max(0.0, n.suppression) * 0.85
                gains[index[id(n)]] += (c.temp - n.temp) * k * (1 - shield) * dt

        for i, c in enumerate(cells):
            c.temp += gains[i]
            c.temp += (AMBIENT_C - c.temp) * 0.0065 * dt

            if c.state == STATE_BURNING:
                sup = c.suppression
                burn_mult = (1 - sup * 0.92) if sup > 0 else 1.0
                peak = FIRE_PEAK_C * (0.55 + c.fuel_max * 0.45)
                c.temp += (peak - c.temp) * 0.085 * FIRE_GROWTH * burn_mult * dt
                if sup > 0:
                    c.temp -= sup * 42 * dt
                c.fuel -= 0.0115 * FIRE_GROWTH * burn_mult * dt
                c.smoke = min(100.0, c.smoke + (
                    7.5 * FIRE_GROWTH * burn_mult - (sup * 5 if sup > 0 else 0)
                ) * dt)
                c.co = min(300.0, c.co + 5.2 * FIRE_GROWTH * burn_mult * dt)
                c.humidity = max(12.0, c.humidity - 1.4 * dt)

                if c.fuel <= 0:
                    c.state = STATE_BURNT
                    c.fuel = 0.0
                    self._log("warning", f"{c.name} burnt out")
                elif sup > 0.5 and c.temp < IGNITE_C * 0.72:
                    c.state = STATE_SUPPRESSED
                    c.smoke *= 0.6
                    self._log("ok", f"Knocked down - {c.name}")
            else:
                bleed = sum((n.smoke - c.smoke) * 0.055
                            for n, _w in c.neighbours if n.smoke > c.smoke)
                c.smoke = min(100.0, max(0.0, c.smoke + bleed * dt - 1.1 * dt))
                c.co = max(0.0, c.co - 1.6 * dt)
                if (c.state == STATE_SAFE and c.temp > IGNITE_C and c.fuel > 0
                        and c.hold_until is None):
                    self._ignite(c)

            if c.temp < AMBIENT_C:
                c.temp = AMBIENT_C

        # the gas fire reaches the back of each bilik on its own schedule
        for c in cells:
            if c.hold_until is not None and self.t >= c.hold_until:
                c.hold_until = None
                self._ignite(c)

        if (self.ruai_t is not None and self.gas_t is None
                and self.t >= self.ruai_t + GAS_LAG_S):
            self._gas_flash()

        if self.scenario.system_enabled:
            self._run_detection()

        self.t += dt

    def _run_detection(self):
        if self.detect_t is None:
            for c in self.house.sensor_cells:
                if (c.state == STATE_BURNING
                        or c.smoke > SMOKE_THRESHOLD
                        or c.temp > TEMP_THRESHOLD):
                    self.detect_t = self.t
                    self._log("warning",
                              f"Sensors tripped in "
                              f"{c.label if c.kind == 'ruai' else c.name} - "
                              f"smoke {c.smoke:.0f}%, {c.temp:.0f}C")
                    break

        if (self.detect_t is not None and self.alert_t is None
                and self.t >= self.detect_t + ALERT_LAG_S):
            self.alert_t = self.t
            self._log("info", "Alert pushed to residents and the tuai rumah")

        if (self.alert_t is not None and not self.pump_on
                and self.t >= self.alert_t + PUMP_LAG_S):
            self.pump_on = True
            self.pump_t = self.t
            self._log("info",
                      f"Water pump engaged - {self.nozzle.label.lower()}")

    # ----------------------------------------------------------------- stats
    def stats(self):
        involved = burnt = burning = suppressed = 0
        bilik_hit = set()
        for c in self.house.cells:
            if c.state != STATE_SAFE:
                involved += 1
                if c.state == STATE_BURNT:
                    burnt += 1
                elif c.state == STATE_BURNING:
                    burning += 1
                elif c.state == STATE_SUPPRESSED:
                    suppressed += 1
            if c.place.startswith("bilik-") and c.state != STATE_SAFE:
                bilik_hit.add(c.bilik)
        return {
            "t": round(self.t, 1),
            "involved": involved,
            "burning": burning,
            "burnt": burnt,
            "suppressed": suppressed,
            "bilik_lost": len(bilik_hit),
            "total_cells": len(self.house.cells),
            "total_bilik": self.house.bilik_count,
        }

    def run(self, horizon=HORIZON_S, dt=0.5, sample_every=5.0):
        """Run to the horizon, returning a sampled time series."""
        series = []
        next_sample = 0.0
        while self.t <= horizon:
            if self.t >= next_sample:
                series.append(self.stats())
                next_sample += sample_every
            self.step(dt)
        return series

    def summary(self, horizon=HORIZON_S, dt=0.5):
        series = self.run(horizon=horizon, dt=dt)
        final = self.stats()
        return {
            "scenario": self.scenario.as_dict(),
            "detection_s": self.detect_t,
            "alert_s": self.alert_t,
            "pump_s": self.pump_t,
            "ruai_reached_s": self.ruai_t,
            "gas_ignition_s": self.gas_t,
            "final": final,
            "series": series,
            "events": self.events,
        }


def compare(scenario, horizon=HORIZON_S, dt=0.5):
    """Run the scenario with and without the system and report the delta.

    This is the experiment Dr Sheena asked for: how much extra time does
    FireBomba buy before the fire reaches a given level of involvement?
    """
    on_cfg = Scenario.from_dict({**scenario.as_dict(), "system_enabled": True})
    off_cfg = Scenario.from_dict({**scenario.as_dict(), "system_enabled": False})

    with_system = Simulation(on_cfg).summary(horizon, dt)
    without = Simulation(off_cfg).summary(horizon, dt)

    def time_to(series, n):
        for row in series:
            if row["involved"] >= n:
                return row["t"]
        return None

    deltas = []
    for n in (2, 4, 8, 12, 18, 24):
        a = time_to(with_system["series"], n)
        b = time_to(without["series"], n)
        deltas.append({
            "rooms_involved": n,
            "with_system_s": a,
            "without_system_s": b,
            "time_gained_s": (round(a - b, 1)
                              if a is not None and b is not None else None),
        })

    return {
        "scenario": scenario.as_dict(),
        "with_system": with_system,
        "without_system": without,
        "deltas": deltas,
    }
