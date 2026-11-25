/* sim.js — fire growth, detection and suppression model.
 *
 * JavaScript port of digital-twin/engine/simulation.py. Keep the two in step;
 * SPREAD_K and COOL_K matter most.
 *
 * LAYOUT
 *   Six bilik (family units) along one building. Each bilik is a self-contained
 *   dwelling of three rooms: dapur at the back, then bilik tidur and ruang.
 *
 *   The ruai is COMMUNAL. It is not divided per family: it is one undivided
 *   covered corridor running the full 36 m of the building. It is segmented
 *   internally only so fire can travel along it, and those segments carry a
 *   high edge weight because there is no wall between them. That corridor is
 *   what turns a one-family fire into a whole-longhouse fire.
 */
var FB = FB || {};

(function (FB) {
  "use strict";

  /* ---------------------------------------------------------- constants */
  var BILIK_COUNT = 6;        // default layout; a live layout may differ
  var BILIK_W = 6.0;          // metres across the building
  var BILIK_D = 11.0;         // metres deep (dapur + living rooms)
  var RUAI_D  = 5.0;

  var AMBIENT  = 28;
  var IGNITE_T = 250;
  var SMOKE_TH = 38;
  var TEMP_TH  = 57;
  var ALERT_LAG = 2;
  var GAS_LAG   = 60;       // fire reaches the ruai -> built-up gas ignites (keep equal to GAS_LAG_S in engine/fire.py)
  var PUMP_LAG  = 9;
  /* After the ruai gas ignites, the front rooms of each other bilik catch at
     once, but the fire takes BACK_LAG_MIN..MAX seconds to reach the dapur at
     the back: the unit nearest the origin takes the least, the farthest the
     most (keep equal to BACK_LAG_*_S in engine/fire.py) */
  var BACK_LAG_MIN = 30;
  var BACK_LAG_MAX = 40;
  var HORIZON   = 600;

  var SPREAD_K = 0.0075;
  var COOL_K   = 0.0065;

  var TOTAL_W = BILIK_COUNT * BILIK_W;              // 36 m
  var TOTAL_H = BILIK_D + RUAI_D;                   // 16 m
  var RUAI_Y  = BILIK_D;

  /* Room templates inside one bilik, in local metres. */
  var BILIK_ROOMS = [
    { key: "dapur", label: "Dapur",       x: 0.0, y: 0.0, w: 6.0, h: 4.0, fuel: 1.00, couple: 1.00 },
    { key: "tidur", label: "Bilik Tidur", x: 0.0, y: 4.0, w: 3.2, h: 7.0, fuel: 0.88, couple: 0.90 },
    { key: "ruang", label: "Ruang",       x: 3.2, y: 4.0, w: 2.8, h: 7.0, fuel: 0.92, couple: 0.95 }
  ];

  var RUAI_FUEL = 0.72, RUAI_COUPLE = 1.35;

  /* Edge weight multipliers. An open space conducts far better than a wall. */
  var EDGE = {
    wall: 1.00,       // shared party or partition wall
    door: 1.25,       // doorway between rooms
    open: 2.40        // no division at all, e.g. along the ruai
  };

  /* One fire model for every scenario. The fire station attacks a longhouse
     fire the same way whatever started it, so the simulation no longer
     distinguishes fire classes: timber-frame growth, peak and water response
     apply throughout. */
  var FIRE = { growth: 1.00, peak: 780, water: 0.85 };

  var NOZ = {
    direct: { label: "Direct spray", onSource: 1.00, onNeighbour: 0.15,
      note: "All water on the seat of the fire. Fastest knockdown." },
    perimeter: { label: "Perimeter containment", onSource: 0.45, onNeighbour: 0.80,
      note: "Client guidance: wet the sides to stop spread rather than attacking the seat." }
  };

  var WIND = [{ mult: 0.75, dir: 0 }, { mult: 1.00, dir: 1 }, { mult: 1.45, dir: 1 }];

  /* ------------------------------------------------------------- layout */
  /* A layout says how many bilik there are and which database room id sits in
     each slot. Slot -> { roomId, name } or null for a slot with no sensor.
       { source, bilik: [{ number, short, rooms: {dapur, tidur, ruang} }],
         ruai: {roomId, name} | null }
     The default layout is the six-bilik model the simulation was built on,
     with room ids 1-18 for the bilik and 19 for the ruai. */
  function defaultLayout() {
    var bilik = [], n = 1, k, r;
    for (k = 0; k < BILIK_COUNT; k++) {
      var rooms = {};
      for (r = 0; r < BILIK_ROOMS.length; r++) {
        rooms[BILIK_ROOMS[r].key] = { roomId: n++, name: null };
      }
      bilik.push({ number: "Bilik " + (k + 1), short: "B" + (k + 1), rooms: rooms });
    }
    return {
      source: "default", bilik: bilik,
      ruai: { roomId: 19, name: null }
    };
  }

  function layoutWidth(layout) { return layout.bilik.length * BILIK_W; }

  /* ------------------------------------------------------------- places */
  /* A "place" is what the user selects and the 2D plan draws: one bilik, or
     the whole ruai. */
  function buildPlaces(layout) {
    var places = [], k, total = layoutWidth(layout);
    var live = layout.source === "database";
    for (k = 0; k < layout.bilik.length; k++) {
      places.push({
        id: "bilik-" + k, kind: "bilik", index: k,
        label: layout.bilik[k].number, short: layout.bilik[k].short,
        x: k * BILIK_W, y: 0, w: BILIK_W, h: BILIK_D
      });
    }
    if (!live || layout.ruai) places.push({
      id: "ruai", kind: "ruai", index: -1,
      label: "Ruai", short: "Ruai",
      sub: "Shared covered corridor",
      x: 0, y: RUAI_Y, w: total, h: RUAI_D
    });
    return places;
  }

  /* -------------------------------------------------------------- cells */
  function makeCell(o) {
    return {
      id: o.id, place: o.place, kind: o.kind, label: o.label, name: o.name,
      x: o.x, y: o.y, w: o.w, h: o.h,
      fuelMax: o.fuel, fuel: o.fuel, couple: o.couple, sensors: o.sensors,
      bilik: o.bilik, roomId: o.roomId == null ? null : o.roomId,
      unmonitored: !o.sensors,
      temp: AMBIENT, smoke: 0, co: 0, state: "safe", supp: 0, nb: [],
      holdUntil: -1     // a back room waiting for the gas fire to reach it
    };
  }

  function buildCells(layout) {
    var cells = [], byId = {}, k, r, t, count = layout.bilik.length;
    /* a database layout draws only the rooms that exist; the default plan
       always has all three rooms and the ruai */
    var live = layout.source === "database";

    for (k = 0; k < count; k++) {
      for (r = 0; r < BILIK_ROOMS.length; r++) {
        t = BILIK_ROOMS[r];
        var slot = layout.bilik[k].rooms[t.key] || null;
        if (live && !slot) continue;
        var label = (slot && slot.name) || t.label;
        var c = makeCell({
          id: "b" + k + "-" + t.key, place: "bilik-" + k, kind: t.key,
          label: label, name: layout.bilik[k].short + " · " + label,
          x: k * BILIK_W + t.x, y: t.y, w: t.w, h: t.h,
          fuel: t.fuel, couple: t.couple, bilik: k,
          sensors: !!slot, roomId: slot ? slot.roomId : null
        });
        cells.push(c); byId[c.id] = c;
      }
    }
    for (k = 0; k < count && (!live || layout.ruai); k++) {
      var ru = makeCell({
        id: "ruai-" + k, place: "ruai", kind: "ruai",
        label: "Ruai", name: "Ruai · bay " + (k + 1),
        x: k * BILIK_W, y: RUAI_Y, w: BILIK_W, h: RUAI_D,
        fuel: RUAI_FUEL, couple: RUAI_COUPLE, bilik: k,
        sensors: !!layout.ruai, roomId: layout.ruai ? layout.ruai.roomId : null
      });
      cells.push(ru); byId[ru.id] = ru;
    }

    /* explicit adjacency, each edge carrying its own weight */
    function link(a, b, weight) {
      var ca = byId[a], cb = byId[b];
      if (!ca || !cb) return;
      ca.nb.push({ c: cb, k: weight });
      cb.nb.push({ c: ca, k: weight });
    }

    for (k = 0; k < count; k++) {
      /* inside one bilik */
      link("b" + k + "-dapur", "b" + k + "-tidur", EDGE.wall);
      link("b" + k + "-dapur", "b" + k + "-ruang", EDGE.door);
      link("b" + k + "-tidur", "b" + k + "-ruang", EDGE.door);

      /* bilik out to the communal corridor */
      link("b" + k + "-ruang", "ruai-" + k, EDGE.door);
      link("b" + k + "-tidur", "ruai-" + k, EDGE.wall);

      /* No links between neighbouring bilik. A fire does not burn through
         the party wall; it leaves its unit through the ruai (see gasFlash). */

      /* the ruai is undivided, so its bays conduct freely */
      if (k + 1 < count) link("ruai-" + k, "ruai-" + (k + 1), EDGE.open);
    }

    return cells;
  }

  /* --------------------------------------------------------- simulation */
  function Sim(cfg, layout) {
    this.cfg = cfg;
    this.layout = layout || defaultLayout();
    this.cells = buildCells(this.layout);
    this.places = buildPlaces(this.layout);
    this.t = 0;
    this.detectT = -1;
    this.alertT = -1;
    this.pumpT = -1;
    this.pumpOn = false;
    this.events = [];
    this.series = [];
    /* the bilik the fire started in, or -1 for a ruai ignition */
    this.originBilik = -1;
    this.ruaiT = -1;                // when fire broke into the ruai, -1 = not yet
    this.gasT = -1;                 // when the ruai gas ignited, -1 = not yet
    if (cfg.ignition === "ruai") {
      /* the ruai is one space: the whole of it catches, and gas starts
         building up straight away */
      var area = this.cellsOfPlace("ruai");
      this.ruaiT = 0;
      for (var k = 0; k < area.length; k++) this.ignite(area[k], true, true);
      if (area.length) {
        this.log("red", "Ignition — " + area[0].label + " (whole area)");
        this.log("amber", "Combustible gas building up in the ruai");
      }
    } else if (this.cells.length) {
      var origin = this.cellAt(cfg.ignition);
      this.originBilik = origin.bilik;
      this.ignite(origin, true);
    }
  }

  /* Live mode: show real sensor readings instead of running the model. The
     caller supplies getReading(cell) -> {temp, smoke, co, flame} or null. A cell
     with no fresh reading is flagged noData and shown at ambient. */
  Sim.prototype.applyLive = function (getReading) {
    for (var i = 0; i < this.cells.length; i++) {
      var c = this.cells[i], r = getReading(c);
      c.supp = 0;
      if (!r) {
        c.noData = true;
        c.temp = AMBIENT; c.smoke = 0; c.co = 0; c.state = "safe";
        continue;
      }
      c.noData = false;
      c.temp = r.temp; c.smoke = r.smoke; c.co = r.co;
      c.state = r.flame ? "burning" : "safe";
    }
  };

  Sim.prototype.cellAt = function (id) {
    for (var i = 0; i < this.cells.length; i++) {
      if (this.cells[i].id === id) return this.cells[i];
    }
    return this.cells[0];
  };
  Sim.prototype.cellsOfPlace = function (placeId) {
    return this.cells.filter(function (c) { return c.place === placeId; });
  };
  Sim.prototype.placeAt = function (id) {
    for (var i = 0; i < this.places.length; i++) {
      if (this.places[i].id === id) return this.places[i];
    }
    return this.places[0];
  };

  Sim.prototype.log = function (tone, text) {
    this.events.push({ t: this.t, tone: tone, text: text });
    if (this.events.length > 200) this.events.shift();
  };

  Sim.prototype.ignite = function (c, first, quiet) {
    if (c.state !== "safe" || c.fuel <= 0) return;
    c.state = "burning";
    c.temp = Math.max(c.temp, 320);
    if (!quiet) this.log("red", (first ? "Ignition — " : "Fire spread to ") + c.name);
    if (c.kind === "ruai" && this.ruaiT < 0) {
      this.ruaiT = this.t;
      this.log("amber", "Fire broke into the ruai — combustible gas building up");
    }
  };

  /* Seconds after the gas ignition before the fire reaches the back of
     bilik k: BACK_LAG_MIN for the unit nearest the origin, rising to
     BACK_LAG_MAX for the farthest. A ruai fire is equally close to every unit,
     so they all take the midpoint. */
  Sim.prototype.backLag = function (k) {
    if (this.originBilik < 0) return (BACK_LAG_MIN + BACK_LAG_MAX) / 2;
    var o = this.originBilik, n = this.layout.bilik.length;
    var far = Math.max(o, n - 1 - o), d = Math.abs(k - o);
    if (far <= 1) return BACK_LAG_MIN;
    return BACK_LAG_MIN + (BACK_LAG_MAX - BACK_LAG_MIN) * (d - 1) / (far - 1);
  };

  /* A burning bilik fills the ruai with unburnt combustible gas. GAS_LAG
     seconds after the fire itself breaks into the ruai that gas ignites: flame
     runs the full length of the corridor and into the front rooms (ruang,
     bilik tidur) of every other bilik at once. The dapur at the back of each
     follows backLag() seconds later. A fire that starts in the ruai builds up
     gas the same way, from t = 0, and then does the same to every bilik.
     Until the gas ignites no other bilik can catch (see the sealed check in
     step). */
  Sim.prototype.gasFlash = function () {
    var i, c, hit = {};
    this.gasT = this.t;
    for (i = 0; i < this.cells.length; i++) {
      c = this.cells[i];
      if (c.place.indexOf("bilik-") === 0 && c.bilik !== this.originBilik &&
          c.kind === "dapur") {
        if (c.state === "safe") c.holdUntil = this.t + this.backLag(c.bilik);
      } else if (c.kind === "ruai" ||
          (c.place.indexOf("bilik-") === 0 && c.bilik !== this.originBilik)) {
        if (c.state === "safe" && c.fuel > 0 && c.kind !== "ruai") hit[c.bilik] = 1;
        this.ignite(c, false, true);
      }
    }
    var units = Object.keys(hit).map(function (k) {
      return this.layout.bilik[k].short;
    }, this);
    this.log("red", "Combustible gas in the ruai ignited — fire flashed along the ruai" +
             (units.length ? " into the front rooms of " + units.join(", ") : ""));
  };

  Sim.prototype.step = function (dt) {
    var f = FIRE,
        nz = NOZ[this.cfg.nozzle],
        wd = WIND[this.cfg.wind],
        cells = this.cells, i, j, c, e;

    for (i = 0; i < cells.length; i++) cells[i].supp = 0;

    if (this.pumpOn) {
      var tgt = null, hot = -1;
      for (i = 0; i < cells.length; i++) {
        if (cells[i].state === "burning" && cells[i].temp > hot) {
          hot = cells[i].temp; tgt = cells[i];
        }
      }
      if (tgt) {
        tgt.supp = f.water * nz.onSource;
        for (j = 0; j < tgt.nb.length; j++) {
          tgt.nb[j].c.supp = f.water * nz.onNeighbour;
        }
      }
    }

    var gains = new Float32Array(cells.length), idx = {};
    for (i = 0; i < cells.length; i++) idx[cells[i].id] = i;
    /* other bilik only catch from the ruai gas ignition, never one by one */
    var sealed = this.gasT < 0;
    for (i = 0; i < cells.length; i++) {
      c = cells[i];
      if (c.state !== "burning") continue;
      for (j = 0; j < c.nb.length; j++) {
        e = c.nb[j];
        if (e.c.state !== "safe") continue;
        if (sealed && e.c.place.indexOf("bilik-") === 0 && e.c.bilik !== this.originBilik) continue;
        if (e.c.holdUntil >= 0) continue;     // back room: reached on schedule
        var k = c.couple * e.c.couple * e.k * SPREAD_K * wd.mult;
        if (wd.dir === 1 && e.c.x > c.x) k *= 1.45;
        gains[idx[e.c.id]] += (c.temp - e.c.temp) * k * (1 - Math.max(0, e.c.supp) * 0.85) * dt;
      }
    }

    for (i = 0; i < cells.length; i++) {
      c = cells[i];
      c.temp += gains[i];
      c.temp += (AMBIENT - c.temp) * COOL_K * dt;

      if (c.state === "burning") {
        var sup = c.supp;
        var bm = sup > 0 ? (1 - sup * 0.92) : 1;
        var peak = f.peak * (0.55 + c.fuelMax * 0.45);
        c.temp += (peak - c.temp) * 0.085 * f.growth * bm * dt;
        if (sup > 0) c.temp -= sup * 42 * dt;
        c.fuel -= 0.0115 * f.growth * bm * dt;
        c.smoke = Math.min(100, c.smoke + (7.5 * f.growth * bm - (sup > 0 ? sup * 5 : 0)) * dt);
        c.co = Math.min(300, c.co + 5.2 * f.growth * bm * dt);
        if (c.fuel <= 0) {
          c.state = "burnt"; c.fuel = 0;
          this.log("amber", c.name + " burnt out");
        } else if (sup > 0.5 && c.temp < IGNITE_T * 0.72) {
          c.state = "suppressed"; c.smoke *= 0.6;
          this.log("green", "Knocked down — " + c.name);
        }
      } else {
        var bleed = 0;
        for (j = 0; j < c.nb.length; j++) {
          if (c.nb[j].c.smoke > c.smoke) bleed += (c.nb[j].c.smoke - c.smoke) * 0.055;
        }
        c.smoke = Math.min(100, Math.max(0, c.smoke + bleed * dt - 1.1 * dt));
        c.co = Math.max(0, c.co - 1.6 * dt);
        if (c.state === "safe" && c.temp > IGNITE_T && c.fuel > 0 && c.holdUntil < 0) this.ignite(c);
      }
      if (c.temp < AMBIENT) c.temp = AMBIENT;
    }

    /* the gas fire reaches the back of each bilik on its own schedule */
    for (i = 0; i < cells.length; i++) {
      c = cells[i];
      if (c.holdUntil >= 0 && this.t >= c.holdUntil) {
        c.holdUntil = -1;
        this.ignite(c);
      }
    }

    if (this.ruaiT >= 0 && this.gasT < 0 && this.t >= this.ruaiT + GAS_LAG) this.gasFlash();
    if (this.cfg.system) this._detect();
    this.t += dt;
  };

  Sim.prototype._detect = function () {
    var i, c;
    if (this.detectT < 0) {
      for (i = 0; i < this.cells.length; i++) {
        c = this.cells[i];
        if (!c.sensors) continue;
        if (c.state === "burning" || c.smoke > SMOKE_TH || c.temp > TEMP_TH) {
          this.detectT = this.t;
          this.log("amber", "Sensors tripped in " +
                   (c.kind === "ruai" ? c.label : c.name) + " — smoke " +
                   Math.round(c.smoke) + "%, " + Math.round(c.temp) + "°C");
          break;
        }
      }
    }
    if (this.detectT >= 0 && this.alertT < 0 && this.t >= this.detectT + ALERT_LAG) {
      this.alertT = this.t;
      this.log("blue", "Alert pushed to residents and the tuai rumah");
    }
    if (this.alertT >= 0 && !this.pumpOn && this.t >= this.alertT + PUMP_LAG) {
      this.pumpOn = true;
      this.pumpT = this.t;
      this.log("blue", "Water pump engaged — " + NOZ[this.cfg.nozzle].label.toLowerCase());
    }
  };

  Sim.prototype.stats = function () {
    var inv = 0, bil = {}, i, c;
    for (i = 0; i < this.cells.length; i++) {
      c = this.cells[i];
      if (c.state !== "safe") inv++;
      if (c.place.indexOf("bilik-") === 0 && c.state !== "safe") bil[c.bilik] = 1;
    }
    return {
      involved: inv,
      total: this.cells.length,
      bilik: Object.keys(bil).length,
      bilikTotal: this.layout.bilik.length
    };
  };

  /* Worst state across a place, for the overview strip. */
  Sim.prototype.placeStatus = function (placeId) {
    var cs = this.cellsOfPlace(placeId), hot = AMBIENT, st = "safe", any = false;
    for (var i = 0; i < cs.length; i++) {
      if (cs[i].temp > hot) hot = cs[i].temp;
      if (cs[i].state === "burning") { st = "burning"; any = true; }
      else if (cs[i].state === "burnt" && st !== "burning") { st = "burnt"; any = true; }
      else if (cs[i].state === "suppressed" && st === "safe") { st = "suppressed"; any = true; }
    }
    return { temp: hot, state: st, involved: any };
  };

  function baseline(cfg) {
    var b = new Sim({
      ignition: cfg.ignition,
      nozzle: cfg.nozzle, wind: cfg.wind, system: false
    });
    var out = [], dt = 0.5, t;
    for (t = 0; t <= HORIZON; t += dt) {
      if (t % 5 < dt) out.push({ t: t, v: b.stats().involved });
      b.step(dt);
    }
    return out;
  }

  /* ------------------------------------------------------------ exports */
  FB.config = {
    BILIK_COUNT: BILIK_COUNT, BILIK_W: BILIK_W, BILIK_D: BILIK_D,
    RUAI_D: RUAI_D, RUAI_Y: RUAI_Y,
    BILIK_ROOMS: BILIK_ROOMS,
    AMBIENT: AMBIENT, IGNITE_T: IGNITE_T,
    SMOKE_TH: SMOKE_TH, TEMP_TH: TEMP_TH,
    ALERT_LAG: ALERT_LAG, PUMP_LAG: PUMP_LAG, GAS_LAG: GAS_LAG, HORIZON: HORIZON,
    BACK_LAG_MIN: BACK_LAG_MIN, BACK_LAG_MAX: BACK_LAG_MAX,
    SPREAD_K: SPREAD_K, COOL_K: COOL_K,
    TOTAL_W: TOTAL_W, TOTAL_H: TOTAL_H, EDGE: EDGE
  };
  FB.NOZ = NOZ;
  FB.WIND = WIND;
  FB.buildCells = buildCells;
  FB.buildPlaces = buildPlaces;
  FB.defaultLayout = defaultLayout;
  /* Point the renderers' shared dimensions at a layout. Call before drawing. */
  FB.useLayout = function (layout) {
    FB.config.BILIK_COUNT = layout.bilik.length;
    FB.config.TOTAL_W = layoutWidth(layout);
  };
  FB.Sim = Sim;
  FB.baseline = baseline;

})(FB);
