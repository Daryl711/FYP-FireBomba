"""Fire behaviour constants for the FireBomba digital twin.

Growth follows the standard t-squared fire growth categories used in
NFPA 72 / ISO 834. A single fire model is used for every scenario: on the fire
station's advice, the way a longhouse fire is fought does not depend on its
class, so fire classes are not modelled.
"""

AMBIENT_C = 28.0        # ambient temperature, degrees C
IGNITE_C = 250.0        # timber piloted ignition threshold, degrees C
SMOKE_THRESHOLD = 38.0  # % obscuration that trips a sensor
TEMP_THRESHOLD = 57.0   # degrees C that trips a sensor
ALERT_LAG_S = 2.0       # detection -> push notification
PUMP_LAG_S = 9.0        # notification -> resident confirms pump
# after the gas ignites, the front rooms of each other bilik catch at once but
# the fire takes BACK_LAG_MIN_S..MAX_S to reach the dapur at the back: nearest
# unit to the origin the least, farthest the most (keep equal to BACK_LAG_* in
# js/sim.js)
BACK_LAG_MIN_S = 30.0
BACK_LAG_MAX_S = 40.0
GAS_LAG_S = 60.0        # fire reaches the ruai -> built-up gas ignites (keep equal to GAS_LAG in js/sim.js)
HORIZON_S = 600.0       # default simulation horizon


# One fire model for every scenario. The fire station attacks a longhouse fire
# the same way whatever started it, so the simulation no longer distinguishes
# fire classes: timber-frame growth, peak and water response apply throughout.
FIRE_GROWTH = 1.00      # multiplier on t-squared growth
FIRE_PEAK_C = 780.0     # fully developed temperature, degrees C
FIRE_WATER = 0.85       # suppression coefficient of the pump's water


class NozzleMode:
    def __init__(self, key, label, on_source, on_neighbour, note):
        self.key = key
        self.label = label
        self.on_source = on_source
        self.on_neighbour = on_neighbour
        self.note = note


NOZZLE_MODES = {
    "direct": NozzleMode(
        "direct", "Direct spray", 1.00, 0.15,
        "All water on the seat of the fire. Fastest knockdown.",
    ),
    "perimeter": NozzleMode(
        "perimeter", "Perimeter containment", 0.45, 0.80,
        "Client guidance: wet the sides to stop spread rather than attacking "
        "the seat. Slower knockdown, better containment.",
    ),
}


WIND_LEVELS = {
    0: {"label": "Still air", "mult": 0.75, "lengthwise": False},
    1: {"label": "Breeze", "mult": 1.00, "lengthwise": True},
    2: {"label": "Strong wind", "mult": 1.45, "lengthwise": True},
}
