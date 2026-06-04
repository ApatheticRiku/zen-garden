/* =====================================================================
 * Zen Garden — layered sand, smooth rakes, rake-around-rocks.
 * Pure Canvas2D, no dependencies. State persists in localStorage.
 * ===================================================================== */
(() => {
  "use strict";

  // ----- DOM -----
  const canvas = document.getElementById("garden");
  const ctx = canvas.getContext("2d");
  const clearBtn = document.getElementById("clearBtn");
  const newRocksBtn = document.getElementById("newRocksBtn");
  const tineSlider = document.getElementById("tineSlider");
  const tineValue = document.getElementById("tineValue");

  // Rake tine configuration (4-7 tines, like a real zen rake).
  // spacingPx is the perpendicular distance between adjacent tines, in
  // canvas pixels. The rake is centered on the pointer; tines are
  // spread symmetrically about 0.
  let tineCount = parseInt(tineSlider.value, 10) || 5;
  let tineSpacingPx = 22; // perpendicular distance between tines

  // Hard ceiling on samples per stroke. With a 4px step, a single
  // continuous sweep across a 4000px canvas would only generate ~1000
  // samples; a generous ceiling of 4000 leaves headroom for slow drags
  // while preventing pathological growth when the pointer is held still
  // and the OS keeps firing micro-move events.
  const MAX_SAMPLES_PER_STROKE = 4000;
  // Soft target for the in-progress rake. While drawing we keep
  // currentRake.samples below this size by in-place downsampling, so
  // the per-frame redraw cost stays bounded no matter how long the
  // user drags. The on-commit ceiling (above) is the hard cap.
  const LIVE_SAMPLE_TARGET = 600;
  // Minimum ms between accepted samples while drawing. Micro-jitter
  // during a held pause gets filtered out before it can grow the buffer.
  const MIN_SAMPLE_INTERVAL_MS = 8;
  let lastSampleTime = 0;

  // ----- Constants -----
  const STORAGE_KEY = "zenGarden.v1";
  const COLORS = {
    sandBase: "#dec391",
    sandWarmRGB: "236, 213, 164",
    sandCoolRGB: "165, 134, 86",
    sandRake: "rgba(110, 80, 45, 0.045)",
    grooveHalo: "rgba(82, 55, 22, 0.30)",
    grooveMid: "rgba(50, 32, 10, 0.55)",
    grooveCore: "rgba(28, 16, 4, 0.85)",
    grooveEdge: "rgba(255, 240, 210, 0.18)",
    rockTop: "#6a6a72",
    rockMid: "#3a3a40",
    rockBottom: "#13131a",
    rockShadow: "rgba(20, 12, 4, 0.45)",
    rockRim: "rgba(255, 255, 255, 0.12)",
  };

  // ----- State -----
  // Geometry is in NORMALIZED coords [0,1] so it scales on resize.
  let width = 0;
  let height = 0;
  let dpr = 1;
  let sandCanvas = null;

  // Backing canvas for committed strokes. Once a stroke is committed,
  // it is baked into this canvas exactly once. Per-frame redraws then
  // just drawImage() this canvas — cost is O(1) in strokes.length
  // instead of O(strokes.length * tineCount * passes).
  let strokesCanvas = null;
  let strokesCtx = null;
  // True when committed strokes have changed and the backing canvas
  // must be re-baked. The first redraw after a commit / clear / new
  // rocks flips this true; the redraw flips it back to false.
  let strokesDirty = true;
  // Sand changes on resize only; flag is set in resize() to skip the
  // heavy sand regeneration on every redraw.
  let sandDirty = true;

  let rocks = [];
  let strokes = [];

  let isDrawing = false;
  let currentRake = null; // { samples: [{ nx, ny, angle }], tineCount, tineSpacing }
  let liveRafId = 0;
  let liveDirty = false;

  // ====================================================================
  // Canvas sizing + DPR
  // ====================================================================
  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = rect.width;
    height = rect.height;
    dpr = Math.max(1, window.devicePixelRatio || 1);

    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Recreate the strokes backing canvas at the new size. It uses the
    // same DPR scaling as the main canvas so the drawn image lines up
    // pixel-perfectly.
    strokesCanvas = document.createElement("canvas");
    strokesCanvas.width = canvas.width;
    strokesCanvas.height = canvas.height;
    strokesCtx = strokesCanvas.getContext("2d");
    strokesCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    sandCanvas = null; // regenerate at the new size
    sandDirty = true;
    strokesDirty = true; // backing canvas is empty after resize
    scheduleLiveRender();
  }

  // ====================================================================
  // Procedural sand texture
  //   1. Base color
  //   2. Many soft warm/cool radial patches for low-freq color variation
  //   3. Faint pre-existing rake sweeps (suggests a worked garden)
  //   4. Per-pixel grain noise via getImageData (adds tactile grit)
  //   5. Tiny darker sand specks
  //   6. Center light + edge vignette
  // ====================================================================
  function generateSand() {
    const off = document.createElement("canvas");
    off.width = canvas.width;
    off.height = canvas.height;
    const o = off.getContext("2d");

    // 1. Base
    o.fillStyle = COLORS.sandBase;
    o.fillRect(0, 0, off.width, off.height);

    // 2. Patchy low-freq color variation
    const patches = Math.floor((off.width * off.height) / 3500);
    for (let i = 0; i < patches; i++) {
      const x = Math.random() * off.width;
      const y = Math.random() * off.height;
      const r = 25 + Math.random() * 110;
      const warm = Math.random() < 0.5;
      const intensity = 0.04 + Math.random() * 0.08;
      const rgb = warm ? COLORS.sandWarmRGB : COLORS.sandCoolRGB;
      const grad = o.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, "rgba(" + rgb + ", " + intensity.toFixed(3) + ")");
      grad.addColorStop(1, "rgba(" + rgb + ", 0)");
      o.fillStyle = grad;
      o.beginPath();
      o.arc(x, y, r, 0, Math.PI * 2);
      o.fill();
    }

    // 3. Faint pre-existing rake sweeps
    o.strokeStyle = COLORS.sandRake;
    o.lineWidth = 1.4;
    o.lineCap = "round";
    const sweeps = 26;
    for (let i = 0; i < sweeps; i++) {
      const yBase = (i / sweeps) * off.height + (Math.random() - 0.5) * 28;
      const segs = 8;
      o.beginPath();
      for (let s = 0; s <= segs; s++) {
        const x = (s / segs) * off.width;
        const y =
          yBase +
          Math.sin(s * 0.7 + i * 0.9) * 16 +
          (Math.random() - 0.5) * 6;
        if (s === 0) o.moveTo(x, y);
        else o.lineTo(x, y);
      }
      o.stroke();
    }

    // 4. Per-pixel grain (real pixel-level noise for tactile grit)
    const id = o.getImageData(0, 0, off.width, off.height);
    const data = id.data;
    const total = off.width * off.height;
    for (let i = 0; i < total; i++) {
      const idx = i * 4;
      const n = (Math.random() - 0.5) * 26;
      data[idx] = Math.max(0, Math.min(255, data[idx] + n));
      data[idx + 1] = Math.max(0, Math.min(255, data[idx + 1] + n * 0.92));
      data[idx + 2] = Math.max(0, Math.min(255, data[idx + 2] + n * 0.55));
    }
    o.putImageData(id, 0, 0);

    // 5. Darker specks
    const specks = Math.floor((off.width * off.height) / 1400);
    for (let i = 0; i < specks; i++) {
      const x = Math.random() * off.width;
      const y = Math.random() * off.height;
      const r = 0.35 + Math.random() * 0.8;
      o.fillStyle =
        "rgba(80, 55, 25, " + (0.35 + Math.random() * 0.4).toFixed(3) + ")";
      o.beginPath();
      o.arc(x, y, r, 0, Math.PI * 2);
      o.fill();
    }

    // 6. Center light + edge vignette
    const grad = o.createRadialGradient(
      off.width * 0.5,
      off.height * 0.45,
      0,
      off.width * 0.5,
      off.height * 0.55,
      Math.max(off.width, off.height) * 0.85
    );
    grad.addColorStop(0, "rgba(255, 248, 220, 0.10)");
    grad.addColorStop(0.55, "rgba(0, 0, 0, 0)");
    grad.addColorStop(1, "rgba(60, 35, 10, 0.22)");
    o.fillStyle = grad;
    o.fillRect(0, 0, off.width, off.height);

    return off;
  }

  // Normalized -> pixel helpers
  const pxX = (nx) => nx * width;
  const pxY = (ny) => ny * height;
  const pxR = (r) => r * Math.min(width, height);

  // ====================================================================
  // Catmull-Rom -> cubic Bezier path tracing
  //   Builds ONE continuous cubic-Bezier path through all sampled points.
  //   Uniform Catmull-Rom (tension=1) — smooth, natural-looking curve
  //   that passes through every point. Each segment is one cubic Bezier
  //   with control points 1/6 of the way toward neighbors.
  // ====================================================================
  function traceSmoothPath(ctx, pts) {
    if (pts.length === 0) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    if (pts.length === 1) return;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = i > 0 ? pts[i - 1] : pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = i + 2 < pts.length ? pts[i + 2] : pts[i + 1];
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      ctx.bezierCurveTo(c1x, c1y, c2x, c2y, p2.x, p2.y);
    }
  }

  // ====================================================================
  // Rake stroke — multi-tine, multi-pass
  //   Each saved sample carries (nx, ny, angle) where angle is the
  //   smoothed direction of motion in radians. For each tine k in
  //   [-N/2, +N/2] we offset the center by k * spacing along the
  //   perpendicular (-sin, cos), giving parallel grooves centered
  //   on the pointer. The rake keeps a consistent orientation across
  //   samples (tine row stays perpendicular to motion).
  //
  //   Pass 1: wide diffuse halo (low-alpha, no shadow blur)
  //   Pass 2: medium darker body
  //   Pass 3: thin dark core
  //   Pass 4: tiny bright edge highlight
  //
  //   The `target` ctx is the destination. The default is the main
  //   canvas, but during commit we pass the strokes backing canvas
  //   so the stroke is baked once instead of re-rendered per frame.
  // ====================================================================
  function drawStroke(stroke, target) {
    const c = target || ctx;
    const samples = stroke.samples || stroke.points; // tolerate old format
    const tineCount = stroke.tineCount || 1;
    const spacing = stroke.tineSpacing || 0;
    if (!samples || samples.length === 0) return;

    // Pre-compute per-tine point lists in pixel space.
    // tineIndex k in [-(N-1)/2 .. (N-1)/2]; for even N, offset by 0.5.
    const tineIndices = [];
    for (let k = 0; k < tineCount; k++) {
      tineIndices.push(k - (tineCount - 1) / 2);
    }

    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";

    if (samples.length === 1) {
      // Tap-without-drag: N small soft dots along the (default) perpendicular
      const s = samples[0];
      const cx = pxX(s.nx);
      const cy = pxY(s.ny);
      const a = s.angle || 0;
      const nx = -Math.sin(a);
      const ny = Math.cos(a);
      c.fillStyle = "rgba(50, 32, 10, 0.55)";
      for (let i = 0; i < tineIndices.length; i++) {
        const k = tineIndices[i];
        const dx = nx * (k * spacing);
        const dy = ny * (k * spacing);
        c.beginPath();
        c.arc(cx + dx, cy + dy, 5, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();
      return;
    }

    // Build all tine paths first
    const tinePaths = [];
    for (let i = 0; i < tineIndices.length; i++) {
      const k = tineIndices[i];
      const pts = new Array(samples.length);
      for (let j = 0; j < samples.length; j++) {
        const s = samples[j];
        const a = s.angle || 0;
        const nx = -Math.sin(a);
        const ny = Math.cos(a);
        const offX = nx * (k * spacing);
        const offY = ny * (k * spacing);
        pts[j] = { x: pxX(s.nx) + offX, y: pxY(s.ny) + offY };
      }
      tinePaths.push(pts);
    }

    // Pass 1: wide diffuse halo — low-alpha, no shadow. Replaces the
    // old shadowBlur=9 pass which was the dominant cost in profile.
    c.strokeStyle = COLORS.grooveHalo;
    c.lineWidth = 13;
    for (let i = 0; i < tinePaths.length; i++) {
      traceSmoothPath(c, tinePaths[i]);
      c.stroke();
    }

    // Pass 2: medium darker body
    c.strokeStyle = COLORS.grooveMid;
    c.lineWidth = 5;
    for (let i = 0; i < tinePaths.length; i++) {
      traceSmoothPath(c, tinePaths[i]);
      c.stroke();
    }

    // Pass 3: sharp dark core
    c.strokeStyle = COLORS.grooveCore;
    c.lineWidth = 1.6;
    for (let i = 0; i < tinePaths.length; i++) {
      traceSmoothPath(c, tinePaths[i]);
      c.stroke();
    }

    // Pass 4: subtle bright edge highlight
    c.strokeStyle = COLORS.grooveEdge;
    c.lineWidth = 0.6;
    for (let i = 0; i < tinePaths.length; i++) {
      traceSmoothPath(c, tinePaths[i]);
      c.stroke();
    }

    c.restore();
  }

  // ====================================================================
  // Rocks — irregular ellipses with a soft cast shadow
  //   Subtle radial wobble (3-8% radius variation) gives a natural pebble
  //   shape. Drawn AFTER strokes (with the rocks themselves NOT clipped)
  //   so the rake lines visually stop at each rock's boundary.
  // ====================================================================
  function rockPathLocal(ctx, rx, ry, seed) {
    const segs = 40;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const wobble =
        1 +
        0.05 * Math.sin(a * 4 + seed) +
        0.035 * Math.cos(a * 7 + seed * 2.1) +
        0.022 * Math.sin(a * 11 + seed * 3.3);
      const px = Math.cos(a) * rx * wobble;
      const py = Math.sin(a) * ry * wobble;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function drawRock(rock) {
    const x = pxX(rock.x);
    const y = pxY(rock.y);
    const rx = pxR(rock.rx);
    const ry = pxR(rock.ry);
    const rot = rock.rot || 0;
    const seed = rock.seed || 0;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);

    // Cast shadow: a slightly offset, squashed invisible shape with a soft
    // shadow blur. Only the shadow is visible against the sand, giving a
    // natural contact shadow that follows the rock's outline.
    ctx.save();
    ctx.translate(rx * 0.12, ry * 0.30);
    ctx.scale(1.08, 0.82);
    ctx.shadowColor = COLORS.rockShadow;
    ctx.shadowBlur = 9;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = "rgba(0, 0, 0, 0.001)";
    ctx.beginPath();
    rockPathLocal(ctx, rx, ry, seed);
    ctx.fill();
    ctx.restore();

    // Reset shadow before drawing the body
    ctx.shadowColor = "rgba(0, 0, 0, 0)";
    ctx.shadowBlur = 0;

    // Body: radial gradient — bright on upper-left, dark on lower-right
    const grad = ctx.createRadialGradient(
      -rx * 0.4,
      -ry * 0.5,
      rx * 0.06,
      0,
      0,
      Math.max(rx, ry) * 1.05
    );
    grad.addColorStop(0, COLORS.rockTop);
    grad.addColorStop(0.45, COLORS.rockMid);
    grad.addColorStop(1, COLORS.rockBottom);
    ctx.fillStyle = grad;
    ctx.beginPath();
    rockPathLocal(ctx, rx, ry, seed);
    ctx.fill();

    // Inner shadow at the bottom (sand meets the underside)
    const grad2 = ctx.createLinearGradient(0, -ry, 0, ry);
    grad2.addColorStop(0, "rgba(0, 0, 0, 0)");
    grad2.addColorStop(0.65, "rgba(0, 0, 0, 0)");
    grad2.addColorStop(1, "rgba(0, 0, 0, 0.45)");
    ctx.fillStyle = grad2;
    ctx.beginPath();
    rockPathLocal(ctx, rx, ry, seed);
    ctx.fill();

    // Faint rim highlight along the top
    ctx.strokeStyle = COLORS.rockRim;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    rockPathLocal(ctx, rx * 0.97, ry * 0.97, seed);
    ctx.stroke();

    ctx.restore();
  }

  function drawRocks() {
    for (let i = 0; i < rocks.length; i++) drawRock(rocks[i]);
  }

  // ====================================================================
  // Clipping strokes to the area OUTSIDE the rocks (even-odd rule).
  //   Path = (outer rect) XOR (each rock) → strokes draw everywhere
  //   except inside any rock shape. Must pair with ctx.restore().
  // ====================================================================
  function applyRockClip() {
    if (rocks.length === 0) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    for (const rock of rocks) {
      const x = pxX(rock.x);
      const y = pxY(rock.y);
      const rx = pxR(rock.rx);
      const ry = pxR(rock.ry);
      const rot = rock.rot || 0;
      const seed = rock.seed || 0;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      rockPathLocal(ctx, rx, ry, seed);
      ctx.restore();
    }
    ctx.clip("evenodd");
  }

  // ====================================================================
  // Painting
  //
  //   Layer order (back to front):
  //     1. Sand texture (offscreen, generated once per size)
  //     2. Committed strokes (offscreen backing canvas, baked once
  //        per stroke — never re-stroked per frame)
  //     3. In-progress rake (stroked live, clipped to rock-avoidance
  //        mask, so the user sees their drag flow around rocks)
  //     4. Rocks (with their own contact shadows on top of everything)
  // ====================================================================

  function ensureSand() {
    if (sandDirty || !sandCanvas) {
      sandCanvas = generateSand();
      sandDirty = false;
    }
  }

  /**
   * Repaint the committed-strokes backing canvas from scratch. Called
   * when `strokesDirty` is true (after a commit, clear, new rocks, or
   * resize). Strokes drawn into a saved-state localStorage load that
   * are already marked `baked:true` are skipped; their pixels are
   * already in the backing canvas.
   */
  function rebakeStrokes() {
    if (!strokesCtx) return;
    strokesCtx.clearRect(0, 0, width, height);
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      // Always rebake to keep the backing canvas in sync with the
      // logical strokes[] state (handles Clear, New Rocks, resize).
      drawStroke(s, strokesCtx);
    }
    strokesDirty = false;
  }

  function paintBase() {
    ensureSand();
    ctx.drawImage(sandCanvas, 0, 0, width, height);
    if (strokesDirty) rebakeStrokes();
    ctx.drawImage(strokesCanvas, 0, 0, width, height);
  }

  function redraw() {
    paintBase();
    // Only the live, in-progress rake needs the rock-avoidance clip.
    // Committed strokes were already baked with their own clip, so
    // re-clipping them on every frame is unnecessary work.
    if (currentRake) {
      applyRockClip();
      drawStroke(currentRake);
      ctx.restore();
    }
    drawRocks();
  }

  function scheduleLiveRender() {
    liveDirty = true;
    if (liveRafId) return;
    liveRafId = requestAnimationFrame(() => {
      liveRafId = 0;
      if (!liveDirty) return;
      liveDirty = false;
      paintBase();
      if (currentRake) {
        applyRockClip();
        drawStroke(currentRake);
        ctx.restore();
      }
      drawRocks();
    });
  }

  // ====================================================================
  // Rock generation — 3..5 rocks, well-separated, with shape seeds
  // ====================================================================
  function generateRocks() {
    const count = 3 + Math.floor(Math.random() * 3);
    const result = [];
    const minDistN = 0.28;
    const margin = 0.1;
    let tries = 0;
    while (result.length < count && tries < 600) {
      tries++;
      const rx = 0.05 + Math.random() * 0.05; // 5–10% of min dim
      const ry = 0.04 + Math.random() * 0.04;
      const x = margin + Math.random() * (1 - 2 * margin);
      const y = margin + Math.random() * (1 - 2 * margin);
      let ok = true;
      for (let i = 0; i < result.length; i++) {
        const r = result[i];
        if (Math.hypot(r.x - x, r.y - y) < minDistN) {
          ok = false;
          break;
        }
      }
      if (ok) {
        result.push({
          x,
          y,
          rx,
          ry,
          rot: Math.random() * Math.PI * 2,
          seed: Math.random() * 100,
        });
      }
    }
    while (result.length < count) {
      result.push({
        x: 0.2 + Math.random() * 0.6,
        y: 0.2 + Math.random() * 0.6,
        rx: 0.06 + Math.random() * 0.03,
        ry: 0.05 + Math.random() * 0.03,
        rot: Math.random() * Math.PI * 2,
        seed: Math.random() * 100,
      });
    }
    return result;
  }

  // ====================================================================
  // Persistence (localStorage)
  // ====================================================================
  function saveState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ rocks: rocks, strokes: strokes })
      );
    } catch (_) {
      /* localStorage may be disabled / full — fail silently */
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (data && Array.isArray(data.rocks)) rocks = data.rocks;
      if (data && Array.isArray(data.strokes)) {
        // Migrate old format (points[]) -> new (samples[] w/ angle) and
        // fill in tine count / spacing for legacy single-groove strokes.
        strokes = data.strokes.map((s) => {
          if (Array.isArray(s.samples)) {
            const samples =
              s.samples.length > MAX_SAMPLES_PER_STROKE
                ? downsampleSamples(s.samples, MAX_SAMPLES_PER_STROKE)
                : s.samples;
            return {
              samples: samples,
              tineCount: s.tineCount || 1,
              tineSpacing: s.tineSpacing || 0,
            };
          }
          // Legacy: convert points to samples with angle=0 (no rake row info)
          const samples = (s.points || []).map((p) => ({
            nx: p.nx,
            ny: p.ny,
            angle: 0,
          }));
          return { samples: samples, tineCount: 1, tineSpacing: 0 };
        });
      }
      // Add seed to any rocks that don't have one (older state format)
      for (let i = 0; i < rocks.length; i++) {
        if (rocks[i].seed == null) rocks[i].seed = Math.random() * 100;
      }
      return rocks.length > 0 || strokes.length > 0;
    } catch (_) {
      return false;
    }
  }

  // ====================================================================
  // Input — pointer events unify mouse, touch, and pen
  // ====================================================================
  function getPos(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      nx: (e.clientX - rect.left) / width,
      ny: (e.clientY - rect.top) / height,
    };
  }

  function startDraw(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    isDrawing = true;
    lastSampleTime = 0; // accept the first sample immediately
    // First sample: angle is 0 (rake "lies down" flat) — the first
    // segment's real direction will set the orientation as the user drags.
    currentRake = {
      samples: [{ nx: 0, ny: 0, angle: 0 }],
      tineCount: tineCount,
      tineSpacing: tineSpacingPx,
    };
    const first = getPos(e);
    currentRake.samples[0].nx = first.nx;
    currentRake.samples[0].ny = first.ny;
    scheduleLiveRender();
    if (canvas.setPointerCapture && e.pointerId != null) {
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (_) {
        /* ignore */
      }
    }
  }

  function moveDraw(e) {
    if (!isDrawing) return;
    const p = getPos(e);
    const samples = currentRake.samples;
    const last = samples[samples.length - 1];
    const dx = (p.nx - last.nx) * width;
    const dy = (p.ny - last.ny) * height;
    const dist = Math.hypot(dx, dy);
    if (dist < 2) return;

    // Time-throttle: a held-still pointer with micro-jitter still fires
    // pointermove events. Without this, a long pause could grow the
    // sample buffer to tens of thousands, freezing the renderer.
    const now = performance.now();
    if (now - lastSampleTime < MIN_SAMPLE_INTERVAL_MS) return;
    lastSampleTime = now;

    // Hard ceiling — if we hit the cap, drop this move entirely so
    // we don't half-step into a final tine. The stroke will be
    // downsampled on commit so curves stay smooth.
    if (samples.length >= MAX_SAMPLES_PER_STROKE) return;

    // Interpolate intermediate points so fast moves still produce a
    // smooth curve. Each interpolated point also carries the motion
    // angle (in radians) of the segment it sits on.
    const stepPx = 4;
    let steps = Math.max(1, Math.floor(dist / stepPx));
    // Cap steps so a single fast event can't blow past the ceiling
    const remaining = MAX_SAMPLES_PER_STROKE - samples.length;
    if (steps > remaining) steps = remaining;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const nx = last.nx + (p.nx - last.nx) * t;
      const ny = last.ny + (p.ny - last.ny) * t;
      // angle is the atan2 of the segment from last -> p
      const angle = Math.atan2(dy, dx);
      samples.push({ nx: nx, ny: ny, angle: angle });
    }

    // Live soft cap: keep the working buffer small so the per-frame
    // render stays cheap regardless of drag length. Only do this once
    // we're meaningfully over the target so we don't thrash on small
    // strokes. We use stride 1.5x so we don't downsample every event.
    if (samples.length > LIVE_SAMPLE_TARGET * 1.5) {
      currentRake.samples = downsampleSamples(
        samples,
        LIVE_SAMPLE_TARGET
      );
      // scheduleLiveRender uses the current buffer; this is fine since
      // it's the last thing we do in this call.
    }
    scheduleLiveRender();
  }

  function endDraw() {
    if (!isDrawing) return;
    isDrawing = false;
    if (currentRake && currentRake.samples.length > 1) {
      // Smooth the per-sample angles with a moving average (window=5)
      // so the tine row never snaps, even when the user makes sharp
      // direction changes.
      const samples = currentRake.samples;
      const raw = samples.map((s) => s.angle);
      const smoothed = new Array(raw.length);
      const W = 5;
      let sumSin = 0;
      let sumCos = 0;
      const half = Math.floor(W / 2);
      for (let i = 0; i < raw.length; i++) {
        const lo = Math.max(0, i - half);
        const hi = Math.min(raw.length - 1, i + half);
        if (i === 0) {
          for (let k = lo; k <= hi; k++) {
            sumSin += Math.sin(raw[k]);
            sumCos += Math.cos(raw[k]);
          }
        } else {
          if (lo > 0) {
            sumSin -= Math.sin(raw[lo - 1]);
            sumCos -= Math.cos(raw[lo - 1]);
          }
          if (hi < raw.length - 1) {
            sumSin += Math.sin(raw[hi + 1]);
            sumCos += Math.cos(raw[hi + 1]);
          }
        }
        smoothed[i] = Math.atan2(sumSin, sumCos);
      }
      for (let i = 0; i < samples.length; i++) {
        samples[i].angle = smoothed[i];
      }

      // Defensive cap: if a stroke somehow accumulated more than the
      // ceiling (e.g. loaded from old localStorage state with no cap),
      // downsample it before committing so the strokes[] array stays
      // small enough to redraw cheaply.
      if (samples.length > MAX_SAMPLES_PER_STROKE) {
        currentRake.samples = downsampleSamples(samples, MAX_SAMPLES_PER_STROKE);
      }

      strokes.push(currentRake);
      strokesDirty = true; // backing canvas needs rebake
      saveState();
    }
    currentRake = null;
    scheduleLiveRender();
  }

  /**
   * Uniform-stride downsampler. Always keeps the first and last sample;
   * picks intermediate samples by even stride. Preserves the curve
   * shape well enough for the Catmull-Rom renderer.
   */
  function downsampleSamples(samples, target) {
    if (samples.length <= target) return samples;
    const out = new Array(target);
    const last = samples.length - 1;
    for (let i = 0; i < target; i++) {
      const idx = Math.round((i / (target - 1)) * last);
      out[i] = samples[idx];
    }
    return out;
  }

  canvas.addEventListener("pointerdown", startDraw);
  canvas.addEventListener("pointermove", moveDraw);
  canvas.addEventListener("pointerup", endDraw);
  canvas.addEventListener("pointercancel", endDraw);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  // ====================================================================
  // Toolbar
  // ====================================================================
  clearBtn.addEventListener("click", () => {
    strokes = [];
    strokesDirty = true; // backing canvas needs rebake (clear)
    scheduleLiveRender();
    saveState();
  });

  newRocksBtn.addEventListener("click", () => {
    rocks = generateRocks();
    scheduleLiveRender();
    saveState();
  });

  // Rake tine slider — 4 to 7 tines (a real zen garden rake range)
  tineSlider.addEventListener("input", () => {
    tineCount = parseInt(tineSlider.value, 10);
    tineValue.textContent = String(tineCount);
  });

  // ====================================================================
  // Resize (debounced)
  // ====================================================================
  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = 0;
      resize();
    }, 100);
  });

  // ====================================================================
  // Init
  // ====================================================================
  if (!loadState()) {
    rocks = generateRocks();
  }
  resize();
})();
