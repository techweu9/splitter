(() => {
  "use strict";

  const inPlayables = typeof ytgame !== "undefined" && ytgame.IN_PLAYABLES_ENV;

  // Dev-only test hook, gated behind an unambiguous query flag so it can never
  // accidentally activate inside a real Playables load. Strip before packaging.
  const DEBUG = new URLSearchParams(location.search).has("spdebug");

  // ---------- Canvas setup ----------
  const canvas = document.getElementById("stage");
  const ctx = canvas.getContext("2d");
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  let width = 0;
  let height = 0;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener("resize", resize);
  resize();

  function safeHeight() {
    // Defensive floor: a zero/degenerate viewport (e.g. a container not yet laid out)
    // would otherwise make every size/gap ratio computed from `height` collapse to 0.
    return Math.max(height, 200);
  }

  // ---------- Audio (procedural, no external assets) ----------
  let audioEnabled = inPlayables ? ytgame.system.isAudioEnabled() : true;
  let audioCtx = null;

  function ensureAudioCtx() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    return audioCtx;
  }

  function beep(freq, duration, type = "sine", gain = 0.05) {
    if (!audioEnabled) return;
    try {
      const ac = ensureAudioCtx();
      const osc = ac.createOscillator();
      const g = ac.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      g.gain.value = gain;
      osc.connect(g).connect(ac.destination);
      const now = ac.currentTime;
      g.gain.setValueAtTime(gain, now);
      g.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.start(now);
      osc.stop(now + duration);
    } catch (e) {
      // Audio is best-effort; never let it break gameplay.
    }
  }

  if (inPlayables) {
    ytgame.system.onAudioEnabledChange((enabled) => {
      audioEnabled = enabled;
    });
  }

  // ---------- Persistence ----------
  const SAVE_KEY = "splitter_save_v1";

  async function loadSave() {
    try {
      if (inPlayables) {
        const raw = await ytgame.game.loadData();
        return raw ? JSON.parse(raw) : {};
      }
      const raw = window.localStorage.getItem(SAVE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function saveGame(data) {
    const raw = JSON.stringify(data);
    try {
      if (inPlayables) {
        ytgame.game.saveData(raw);
      } else {
        window.localStorage.setItem(SAVE_KEY, raw);
      }
    } catch (e) {
      // Best-effort save; a failed save should never crash the game.
    }
  }

  function reportScore(value) {
    if (!inPlayables) return;
    ytgame.engagement.sendScore({ value: Math.floor(value) }).catch(() => {});
  }

  function logError() {
    if (inPlayables) {
      try {
        ytgame.health.logError();
      } catch (e) {
        /* best-effort */
      }
    }
  }

  // ---------- Game constants (as ratios of viewport height, so play feels consistent across sizes) ----------
  const PLAYER_X_RATIO = 0.22;
  const MIN_SIZE_RATIO = 0.05; // blob diameter at run start
  // Capped so half of it (the split size) always stays under GAP_MIN_RATIO - otherwise a
  // late-game gap could be too narrow even fully split, an unfair unwinnable-by-skill state.
  const MAX_SIZE_RATIO = 0.16; // blob diameter cap
  const SIZE_GROWTH_PER_SEC = 0.012; // diameter ratio gained per second survived
  const SPLIT_DURATION = 0.45; // seconds the split (half-size) lasts
  const SPLIT_COOLDOWN = 0.25; // seconds after a split ends before another can start
  // Total unavailable window (0.6s) is kept safely under the minimum realistic gap between
  // obstacles even at MAX_SPEED (~0.74s) - otherwise two tight gaps in a row could demand a
  // split that's still on cooldown, an unfair unsurvivable-by-skill scenario, not real difficulty.
  const BASE_SPEED = 340;
  const MAX_SPEED = 760;
  const SPEED_RAMP_PER_SEC = 5;
  const GAP_MIN_RATIO = 0.09; // narrowest possible obstacle gap
  const GAP_MAX_RATIO = 0.42; // widest possible obstacle gap
  const WALL_COLOR = "#ffb64d";
  const WALL_COLOR_TIGHT = "#ff5d73";

  // ---------- State ----------
  const STATE = { LOADING: "loading", READY: "ready", PLAYING: "playing", GAMEOVER: "gameover" };
  let state = STATE.LOADING;
  let highScore = 0;
  let score = 0;
  let speed = BASE_SPEED;
  let elapsed = 0;
  let lastTime = 0;
  let paused = false;

  let baseSizeRatio = MIN_SIZE_RATIO;
  let splitTimer = 0; // > 0 while split is active
  let splitCooldown = 0; // > 0 while split is unavailable
  let flashTimer = 0;

  let obstacles = []; // { x, w, gapCenterRatio, gapHeightRatio, passed }
  let distSinceSpawn = 0;
  let nextSpawnDist = 0;
  let particles = [];

  function playerX() {
    return width * PLAYER_X_RATIO;
  }

  function currentDiameter() {
    const h = safeHeight();
    const effectiveRatio = splitTimer > 0 ? baseSizeRatio * 0.5 : baseSizeRatio;
    return effectiveRatio * h;
  }

  function resetRun() {
    score = 0;
    speed = BASE_SPEED;
    elapsed = 0;
    baseSizeRatio = MIN_SIZE_RATIO;
    splitTimer = 0;
    splitCooldown = 0;
    flashTimer = 0;
    obstacles = [];
    particles = [];
    distSinceSpawn = 0;
    nextSpawnDist = 260 + Math.random() * 160;
  }

  function trySplit() {
    if (state === STATE.READY) {
      startRun();
      return;
    }
    if (state !== STATE.PLAYING) return;
    if (splitTimer > 0 || splitCooldown > 0) return; // already split, or on cooldown
    splitTimer = SPLIT_DURATION;
    beep(560, 0.1, "square", 0.04);
  }

  function startRun() {
    resetRun();
    state = STATE.PLAYING;
  }

  function endRun() {
    state = STATE.GAMEOVER;
    flashTimer = 0.25;
    beep(140, 0.3, "sawtooth", 0.06);
    if (score > highScore) {
      highScore = score;
    }
    saveGame({ highScore });
    reportScore(highScore);
  }

  function spawnObstacle() {
    const gapHeightRatio = GAP_MIN_RATIO + Math.random() * (GAP_MAX_RATIO - GAP_MIN_RATIO);
    obstacles.push({
      x: width + 40,
      w: 34,
      // The player's vertical position is fixed at screen-center, so every gap must be
      // centered there too - this is a pure sizing puzzle, not a positioning one. Only
      // gapHeightRatio varies to create the split-or-not decision.
      gapCenterRatio: 0.5,
      gapHeightRatio,
      passed: false,
    });
  }

  function update(dt) {
    if (state !== STATE.PLAYING) return;

    elapsed += dt;
    speed = Math.min(MAX_SPEED, BASE_SPEED + elapsed * SPEED_RAMP_PER_SEC * 10);
    score += dt * (speed / 10);

    // Blob size / split state machine
    if (splitTimer > 0) {
      splitTimer = Math.max(0, splitTimer - dt);
      if (splitTimer === 0) splitCooldown = SPLIT_COOLDOWN;
    } else {
      if (splitCooldown > 0) splitCooldown = Math.max(0, splitCooldown - dt);
      baseSizeRatio = Math.min(MAX_SIZE_RATIO, baseSizeRatio + dt * SIZE_GROWTH_PER_SEC);
    }
    if (flashTimer > 0) flashTimer = Math.max(0, flashTimer - dt);

    // Spawn obstacles based on distance traveled
    distSinceSpawn += speed * dt;
    const gapScale = Math.max(0.62, 0.55 - (speed - BASE_SPEED) / 3200 + 0.55);
    if (distSinceSpawn >= nextSpawnDist) {
      spawnObstacle();
      distSinceSpawn = 0;
      nextSpawnDist = width * 0.55 * (0.8 + Math.random() * 0.6);
    }

    // Move obstacles + collision
    const px = playerX();
    const h = safeHeight();
    const diameter = currentDiameter();
    const playerTop = h / 2 - diameter / 2;
    const playerBottom = h / 2 + diameter / 2;

    for (let i = obstacles.length - 1; i >= 0; i--) {
      const o = obstacles[i];
      o.x -= speed * dt;

      const overlapsX = px + diameter / 2 > o.x && px - diameter / 2 < o.x + o.w;
      if (overlapsX) {
        const gapTop = o.gapCenterRatio * h - (o.gapHeightRatio * h) / 2;
        const gapBottom = o.gapCenterRatio * h + (o.gapHeightRatio * h) / 2;
        if (playerTop < gapTop || playerBottom > gapBottom) {
          endRun();
          return;
        }
      }

      if (!o.passed && o.x + o.w < px - diameter / 2) {
        o.passed = true;
        beep(760, 0.06, "sine", 0.03);
      }
      if (o.x + o.w < -40) {
        obstacles.splice(i, 1);
      }
    }

    // Trail particles
    if (Math.random() < 0.6) {
      particles.push({ x: px - diameter / 2, y: h / 2 + (Math.random() - 0.5) * diameter * 0.6, life: 0.4, r: 3 + Math.random() * 3 });
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      p.x -= speed * dt * 0.5;
      if (p.life <= 0) particles.splice(i, 1);
    }
  }

  // ---------- Rendering ----------
  function draw() {
    ctx.clearRect(0, 0, width, height);

    const g = ctx.createLinearGradient(0, 0, 0, height);
    g.addColorStop(0, "#0a0a16");
    g.addColorStop(1, "#161027");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);

    const h = safeHeight();

    // Particles (trail)
    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, p.life / 0.4) * 0.5;
      ctx.fillStyle = "#7fe7ff";
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Obstacles (top/bottom walls with a gap)
    for (const o of obstacles) {
      const gapTop = o.gapCenterRatio * h - (o.gapHeightRatio * h) / 2;
      const gapBottom = o.gapCenterRatio * h + (o.gapHeightRatio * h) / 2;
      ctx.fillStyle = o.gapHeightRatio < GAP_MIN_RATIO + (GAP_MAX_RATIO - GAP_MIN_RATIO) * 0.35 ? WALL_COLOR_TIGHT : WALL_COLOR;
      ctx.fillRect(o.x, 0, o.w, gapTop);
      ctx.fillRect(o.x, gapBottom, o.w, h - gapBottom);
    }

    // Player blob
    const px = playerX();
    const diameter = currentDiameter();
    ctx.fillStyle = flashTimer > 0 ? "#ff5d73" : "#7ff0d6";
    if (splitTimer > 0) {
      const offset = diameter * 0.55;
      ctx.beginPath();
      ctx.arc(px - offset / 2, h / 2, diameter / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(px + offset / 2, h / 2, diameter / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(px, h / 2, diameter / 2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Split availability indicator
    ctx.fillStyle = splitCooldown > 0 ? "rgba(127, 240, 214, 0.25)" : "rgba(127, 240, 214, 0.7)";
    ctx.beginPath();
    ctx.arc(px, h / 2 - diameter / 2 - 16, 5, 0, Math.PI * 2);
    ctx.fill();

    // HUD
    ctx.fillStyle = "#eaf6ff";
    ctx.font = "600 22px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(String(Math.floor(score)), 20, 18);

    if (state === STATE.READY) {
      drawCenteredPanel("SPLITTER", "Tap, click, or press Space to split", "Weu Studios");
    } else if (state === STATE.GAMEOVER) {
      drawCenteredPanel(
        "SPLIT FAILED",
        `Score ${Math.floor(score)}   Best ${Math.floor(highScore)}`,
        "Tap to try again"
      );
    }
  }

  function drawCenteredPanel(title, subtitle, footer) {
    ctx.fillStyle = "rgba(10, 10, 20, 0.55)";
    ctx.fillRect(0, 0, width, height);

    ctx.textAlign = "center";
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 40px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillText(title, width / 2, height / 2 - 40);

    ctx.font = "500 18px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillStyle = "#bfe9ff";
    ctx.fillText(subtitle, width / 2, height / 2 + 10);

    ctx.font = "500 14px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillStyle = "#7d8bb0";
    ctx.fillText(footer, width / 2, height / 2 + 46);

    ctx.textAlign = "left";
  }

  // ---------- Main loop ----------
  function frame(t) {
    if (!DEBUG) requestAnimationFrame(frame);
    if (!lastTime) lastTime = t;
    let dt = (t - lastTime) / 1000;
    lastTime = t;
    if (dt < 0) dt = 0;
    if (dt > 0.05) dt = 0.05;

    if (state === STATE.LOADING) {
      state = STATE.READY;
      if (inPlayables) {
        ytgame.game.firstFrameReady();
      }
    }

    if (!paused) {
      update(dt);
    }
    draw();

    if (state === STATE.READY && !window.__splitterGameReadyCalled) {
      window.__splitterGameReadyCalled = true;
      if (inPlayables) {
        ytgame.game.gameReady();
      }
    }
  }

  // ---------- Input ----------
  function onPointerDown(e) {
    e.preventDefault();
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    if (state === STATE.GAMEOVER) {
      startRun();
      return;
    }
    trySplit();
  }
  canvas.addEventListener("pointerdown", onPointerDown, { passive: false });
  window.addEventListener("keydown", (e) => {
    if (e.code === "Space" || e.code === "ArrowUp") {
      e.preventDefault();
      onPointerDown(e);
    }
  });

  if (inPlayables) {
    ytgame.system.onPause(() => {
      paused = true;
    });
    ytgame.system.onResume(() => {
      paused = false;
      lastTime = 0;
    });
  } else {
    document.addEventListener("visibilitychange", () => {
      paused = DEBUG ? false : document.hidden;
      if (!paused) lastTime = 0;
    });
  }

  if (DEBUG) {
    window.__spTick = frame;
    window.__spSplit = trySplit;
    window.__spForceSize = (w, h) => {
      width = w;
      height = h;
      canvas.width = w;
      canvas.height = h;
    };
    window.__spState = () => ({
      state,
      score,
      highScore,
      speed,
      baseSizeRatio,
      splitTimer,
      splitCooldown,
      diameter: currentDiameter(),
      obstacleCount: obstacles.length,
      obstacles: obstacles.map((o) => ({ x: o.x, w: o.w, gapCenterRatio: o.gapCenterRatio, gapHeightRatio: o.gapHeightRatio, passed: o.passed })),
    });
  }

  // ---------- Boot ----------
  loadSave()
    .then((data) => {
      highScore = (data && data.highScore) || 0;
      resetRun();
      if (!DEBUG) requestAnimationFrame(frame);
    })
    .catch((e) => {
      logError();
      resetRun();
      if (!DEBUG) requestAnimationFrame(frame);
    });
})();
