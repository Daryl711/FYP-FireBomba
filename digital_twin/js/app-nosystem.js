/* app-nosystem.js — application shell for no-system.html.
 *
 * Runs the same fire model as the main twin (sim.js) with the FireBomba system
 * absent: no sensors, no alert, no pump. It shows how the fire develops on its
 * own and records when it passes the milestones that matter to the fire
 * station: leaving the room of origin, reaching the communal ruai, crossing
 * into a neighbouring family's bilik, and engulfing the longhouse.
 *
 * Load order matters: sim.js, render2d.js, render3d.js, then this file.
 */
var FB = FB || {};

(function (FB) {
  "use strict";

  var cfg = FB.config;
  var $ = function (id) { return document.getElementById(id); };

  /* ------------------------------------------------------------- state */
  var scenario = {
    ignition: "b2-dapur", nozzle: "direct", wind: 1,
    system: false, noSensors: true
  };
  var sim, projected, marks;

  var running = false, speed = 1, selected = "b2-dapur", view = "2d";
  var place = "bilik-2";
  var lastFrame = performance.now(), serieT = 0;

  /* ------------------------------------------------------------ helpers */
  function mmss(s) {
    if (s == null || s < 0) return "—";
    var m = Math.floor(s / 60), x = Math.floor(s % 60);
    return (m < 10 ? "0" : "") + m + ":" + (x < 10 ? "0" : "") + x;
  }

  function fresh() {
    sim = new FB.Sim(scenario);
    projected = FB.baseline(scenario);
    marks = { spread: null, ruai: null, next: null, half: null, all: null };
    sim.series.push({ t: 0, v: sim.stats().involved });
  }

  /* ---------------------------------------------------------- milestones */
  /* Which bilik the fire started in, or -1 for a communal-area ignition. */
  function originBilik() {
    var ig = scenario.ignition;
    if (ig === "ruai") return -1;
    return sim.cellAt(ig).bilik;
  }

  function checkMilestones() {
    var s = sim.stats(), t = sim.t, home = originBilik(), i, c;
    var ruai = false, otherBilik = false;
    for (i = 0; i < sim.cells.length; i++) {
      c = sim.cells[i];
      if (c.state === "safe") continue;
      if (c.kind === "ruai") ruai = true;
      if (c.place.indexOf("bilik-") === 0 && c.bilik !== home) otherBilik = true;
    }
    function hit(key, cond, text) {
      if (marks[key] === null && cond) {
        marks[key] = t;
        if (text) sim.log("amber", text);
      }
    }
    hit("spread", s.involved >= 2 && home >= 0, "Fire has spread beyond the room of origin");
    /* the sim logs reaching the ruai and the gas ignition itself */
    hit("ruai", ruai && scenario.ignition !== "ruai", null);
    /* a ruai ignition has no home bilik, so any bilik counts */
    hit("next", otherBilik, null);
    hit("half", s.involved >= Math.ceil(s.total / 2), "Half the longhouse is involved");
    hit("all", s.bilik >= s.bilikTotal, "Every bilik is involved");
  }

  /* ------------------------------------------------------------- chart */
  var chart = $("chart"), xc = chart.getContext("2d");

  function drawChart() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var W = chart.clientWidth, H = chart.clientHeight;
    if (chart.width !== W * dpr || chart.height !== H * dpr) {
      chart.width = W * dpr; chart.height = H * dpr;
    }
    xc.setTransform(dpr, 0, 0, dpr, 0, 0);
    xc.clearRect(0, 0, W, H);

    var pl = 26, pr = 8, pt = 10, pb = 18;
    var iw = W - pl - pr, ih = H - pt - pb, maxV = sim.cells.length;

    xc.strokeStyle = "#2C2826";
    xc.lineWidth = 1;
    for (var g = 0; g <= 2; g++) {
      var yy = pt + ih - (g / 2) * ih;
      xc.beginPath(); xc.moveTo(pl, yy); xc.lineTo(W - pr, yy); xc.stroke();
      xc.fillStyle = "#6E6560";
      xc.font = '9px "JetBrains Mono", monospace';
      xc.textAlign = "right";
      xc.fillText(Math.round(g / 2 * maxV), pl - 5, yy + 3);
    }

    function line(data, color, dashed) {
      xc.save();
      xc.strokeStyle = color;
      xc.lineWidth = 2;
      if (dashed) xc.setLineDash([4, 3]);
      xc.beginPath();
      for (var i = 0; i < data.length; i++) {
        var X = pl + (data[i].t / cfg.HORIZON) * iw;
        var Y = pt + ih - (Math.min(data[i].v, maxV) / maxV) * ih;
        if (i) xc.lineTo(X, Y); else xc.moveTo(X, Y);
      }
      xc.stroke();
      xc.restore();
    }
    line(projected, "#6E6560", true);
    line(sim.series, "#E8312A", false);

    xc.fillStyle = "#6E6560";
    xc.font = '9px "JetBrains Mono", monospace';
    xc.textAlign = "center";
    xc.fillText("0", pl, H - 5);
    xc.fillText("5m", pl + iw / 2, H - 5);
    xc.fillText("10m", W - pr, H - 5);
  }

  /* ---------------------------------------------------------- panel sync */
  function syncTelemetry() {
    var c = sim.cellAt(selected);
    $("telName").textContent = c.name;
    $("telState").textContent = c.state.toUpperCase();
    $("telState").style.color =
      c.state === "burning" ? "#E8312A" :
      c.state === "burnt" ? "#6E6560" : "#A8A09B";

    $("gT").innerHTML = Math.round(c.temp) + "<span> °C</span>";
    $("gS").innerHTML = Math.round(c.smoke) + "<span> %</span>";
    $("gC").innerHTML = Math.round(c.co) + "<span> ppm</span>";

    var flame = c.state === "burning";
    $("gF").textContent = flame ? "BURNING" : c.state === "burnt" ? "Burnt out" : "None";
    $("gF").style.color = flame ? "#E8312A" : c.state === "burnt" ? "#6E6560" : "#2ED08A";

    $("bT").style.width = Math.min(100, (c.temp - cfg.AMBIENT) / 8.7) + "%";
    $("bT").style.background = c.temp > cfg.TEMP_TH ? "#E8312A" : "#2ED08A";
    $("bS").style.width = c.smoke + "%";
    $("bS").style.background = c.smoke > cfg.SMOKE_TH ? "#E8312A" : "#4A9BFF";
    $("bC").style.width = Math.min(100, c.co / 3) + "%";
    $("bC").style.background = c.co > 60 ? "#E8312A" : "#F5A623";
    $("bF").style.width = (flame ? 100 : 0) + "%";
    $("bF").style.background = "#E8312A";
  }

  function syncMetrics() {
    var s = sim.stats(), burning = 0, burnt = 0, i;
    for (i = 0; i < sim.cells.length; i++) {
      if (sim.cells[i].state === "burning") burning++;
      else if (sim.cells[i].state === "burnt") burnt++;
    }
    $("mRooms").textContent = s.involved + " / " + s.total;
    $("mBurning").textContent = burning;
    $("mBurnt").textContent = burnt;
    $("mBilik").textContent = s.bilik + " / " + s.bilikTotal;

    $("tSpread").textContent = originBilik() < 0 ? "n/a" : mmss(marks.spread);
    $("tRuai").textContent = scenario.ignition === "ruai" ? "origin" : mmss(marks.ruai);
    $("tNext").textContent = mmss(marks.next);
    $("tHalf").textContent = mmss(marks.half);
    $("tAll").textContent = mmss(marks.all);

    var html = "";
    for (var j = sim.events.length - 1; j >= 0; j--) {
      var e = sim.events[j];
      html += '<div class="ev ' + e.tone + '"><span class="ts">' + mmss(e.t) +
              '</span><span class="tx">' + e.text + "</span></div>";
    }
    $("log").innerHTML = html;
  }

  function rebuild() {
    fresh();
    running = false;
    serieT = 0;
    $("playBtn").textContent = "▶ Run";
    $("playBtn").classList.add("primary");
    buildPlaceBar();
    syncTelemetry();
    syncMetrics();
    drawChart();
  }

  /* ---------------------------------------------------- place selector */
  function buildPlaceBar() {
    var bar = $("places");
    bar.innerHTML = "";
    sim.places.forEach(function (p) {
      var b = document.createElement("button");
      b.textContent = p.short;
      b.dataset.place = p.id;
      if (p.kind !== "bilik") b.className = "communal";
      b.onclick = function () { setPlace(p.id); };
      bar.appendChild(b);
    });
    markPlaceBar();
  }
  function markPlaceBar() {
    document.querySelectorAll("#places button").forEach(function (b) {
      b.classList.toggle("on", b.dataset.place === place);
      var st = sim.placeStatus(b.dataset.place);
      var dot = b.querySelector(".dot");
      if (st.involved && !dot) {
        dot = document.createElement("span");
        dot.className = "dot";
        b.appendChild(dot);
      } else if (!st.involved && dot) {
        b.removeChild(dot);
      }
    });
  }
  function setPlace(id) {
    place = id;
    markPlaceBar();
    var cs = sim.cellsOfPlace(id);
    if (cs.length && sim.cellAt(selected).place !== id) selected = cs[0].id;
    syncTelemetry();
  }

  /* --------------------------------------------------------- selection */
  function pick(id) {
    selected = id;
    var pc = sim.cellAt(id);
    if (pc.place !== place) { place = pc.place; markPlaceBar(); }
    /* before the clock starts, clicking also moves the ignition point */
    if (!running && sim.t === 0) {
      scenario.ignition = pc.kind === "ruai" ? pc.place : id;
      rebuild();
    }
    syncTelemetry();
  }

  /* ------------------------------------------------------------- views */
  function setView(next) {
    if (next === "3d") {
      if (!FB.Render3D.init($("gl"), sim.cells)) {
        $("glmsg").classList.add("show");
        $("v3d").classList.add("on");
        $("v2d").classList.remove("on");
        $("c2d").style.display = "none";
        $("gl").style.display = "none";
        return;
      }
      view = "3d";
      $("v3d").classList.add("on");
      $("v2d").classList.remove("on");
      $("c2d").style.display = "none";
      $("gl").style.display = "block";
      $("cams").classList.add("show");
      $("roofBtn").classList.add("show");
      $("wallBtn").classList.add("show");
      $("places").style.display = "none";
      $("stageTag").textContent = "3D LONGHOUSE · " + cfg.BILIK_COUNT + " BILIK ON STILTS";
      $("hint").textContent = "Drag to orbit · scroll to zoom · click a room to select";
    } else {
      view = "2d";
      $("glmsg").classList.remove("show");
      $("v2d").classList.add("on");
      $("v3d").classList.remove("on");
      $("gl").style.display = "none";
      $("c2d").style.display = "block";
      $("cams").classList.remove("show");
      $("roofBtn").classList.remove("show");
      $("wallBtn").classList.remove("show");
      $("places").style.display = "flex";
      $("stageTag").textContent = "FLOOR PLAN";
      $("hint").textContent = "Click a room to set the ignition point";
    }
  }

  /* ---------------------------------------------------------- controls */
  function wireControls() {
    $("playBtn").onclick = function () {
      running = !running;
      this.textContent = running ? "❚❚ Pause" : "▶ Run";
      this.classList.toggle("primary", !running);
    };
    $("resetBtn").onclick = rebuild;

    document.querySelectorAll("[data-sp]").forEach(function (b) {
      b.onclick = function () {
        document.querySelectorAll("[data-sp]").forEach(function (o) { o.classList.remove("on"); });
        b.classList.add("on");
        speed = +b.dataset.sp;
      };
    });

    $("v2d").onclick = function () { setView("2d"); };
    $("v3d").onclick = function () { setView("3d"); };
    $("glback").onclick = function () { setView("2d"); };

    $("roofBtn").onclick = function () {
      this.classList.toggle("on");
      FB.Render3D.setRoof(this.classList.contains("on"));
    };
    $("wallBtn").onclick = function () {
      this.classList.toggle("on");
      FB.Render3D.setWalls(this.classList.contains("on"));
    };
    document.querySelectorAll("[data-cam]").forEach(function (b) {
      b.onclick = function () { FB.Render3D.setCamera(b.dataset.cam); };
    });

    $("c2d").addEventListener("click", function (e) {
      if (view !== "2d") return;
      var hit = FB.Render2D.hitTest(sim, e.clientX, e.clientY, place);
      if (!hit) return;
      if (hit.place) setPlace(hit.place);
      else if (hit.cell) pick(hit.cell);
    });

    FB.Render3D.attachControls($("gl"), pick, function () { return view === "3d"; });
    window.addEventListener("resize", drawChart);
  }

  /* ------------------------------------------------------------- loop */
  function frame(now) {
    var dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;

    if (running && sim.t < cfg.HORIZON) {
      var sub = dt * speed, chunks = Math.ceil(sub / 0.12);
      for (var i = 0; i < chunks; i++) {
        sim.step(sub / chunks);
        checkMilestones();
      }
      serieT += sub;
      if (serieT >= 5) {
        serieT = 0;
        sim.series.push({ t: sim.t, v: sim.stats().involved });
        drawChart();
      }
      if (sim.t >= cfg.HORIZON) {
        running = false;
        $("playBtn").textContent = "▶ Run";
        $("playBtn").classList.add("primary");
      }
    }

    $("clock").textContent = mmss(sim.t);
    $("trackFill").style.width = Math.min(100, (sim.t / cfg.HORIZON) * 100) + "%";

    if (view === "2d") { FB.Render2D.draw(sim, selected, place); markPlaceBar(); }
    else FB.Render3D.draw(sim, selected);

    syncTelemetry();
    syncMetrics();
    requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------- boot */
  function start() {
    fresh();
    $("gasLag").textContent = cfg.GAS_LAG;     // note follows sim.js
    $("backLag").textContent = cfg.BACK_LAG_MIN + "–" + cfg.BACK_LAG_MAX;
    FB.Render2D.init($("c2d"));
    buildPlaceBar();
    wireControls();
    syncTelemetry();
    syncMetrics();
    drawChart();
    setView("2d");
    requestAnimationFrame(frame);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }

})(FB);
