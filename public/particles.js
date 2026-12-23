// Subtle architectural particle canvas tuned for alabaster light (default) & obsidian dark themes.
// Dynamically tracks the exact center & dimensions of #chat-stream / .orbital-welcome
// so the annular starlight ring is always dead-center around "Relay".

const VERTEX_SHADER_SRC = `
  attribute vec4 a_star;   // x: angle, y: radiusNorm, z: size, w: plane
  attribute float a_inner; // 0.0 outer ring, 1.0 inner stream
  attribute float a_hue;   // 0=slate, 1=claude, 2=codex, 3=gemini

  uniform vec2 u_resolution;
  uniform vec2 u_center;       // exact pixel center of the chat stage
  uniform float u_ringRadius;  // exact responsive radius of the annular ring
  uniform float u_dpr;
  uniform float u_time;
  uniform float u_modeMix;     // 0.0 = ambient orbital, 1.0 = annular ring
  uniform vec2 u_mouse;
  uniform vec2 u_mouseVel;
  uniform float u_mouseActive;
  uniform float u_pulse;
  uniform float u_themeLight;  // 1.0 light alabaster, 0.0 dark

  varying float v_alpha;
  varying float v_tint;
  varying float v_hue;

  void main() {
    float w = u_resolution.x;
    float h = u_resolution.y;
    vec2 center = u_center;

    float angle0 = a_star.x;
    float dist0 = a_star.y;
    float mag = a_star.z;
    float plane = a_star.w;

    // Mode A: Quiet ambient orbital drift centered on stage
    float orbitSpeed = (1.15 - 0.52 * dist0) / 34.0;
    float ambAngle = angle0 + u_time * orbitSpeed;
    float spreadR = max(w, h) * 0.62 * (0.16 + 0.84 * sqrt(dist0));
    vec2 ambPos = center + vec2(cos(ambAngle) * spreadR, sin(ambAngle) * spreadR * 0.84);
    float depth = 1.0 + sin(ambAngle) * 0.16;

    if (u_mouseActive > 0.01) {
      vec2 d = ambPos - u_mouse;
      float dLen = length(d);
      float lensR = min(145.0, w * 0.20);
      if (dLen < lensR && dLen > 0.001) {
        float f = pow(1.0 - (dLen / lensR), 2.2) * u_mouseActive;
        float rot = 1.15 * f;
        float c = cos(rot);
        float s = sin(rot);
        vec2 rotated = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
        ambPos = u_mouse + rotated * (1.0 + 0.20 * f);
      }
    }

    // Mode B: Delicate swirling annular ring centered strictly on u_center
    float cycle = (u_time * (0.82 + 0.14 * plane)) / 25.0 + plane * 1.7;
    float life = fract(cycle);
    float ringAngle = angle0 + floor(cycle) * 2.4 + life * (1.15 + 1.2 * life * life);
    float radialCurve = mix(pow(life, 3.6), life * life, a_inner);
    float rNorm = (0.74 + 0.26 * dist0) * (1.0 - radialCurve * 0.84);
    float ringMaxR = u_ringRadius;
    vec2 ringPos = center + vec2(cos(ringAngle), sin(ringAngle)) * (rNorm * ringMaxR);

    if (u_mouseActive > 0.01) {
      vec2 md = ringPos - u_mouse;
      float md2 = dot(md, md);
      float wakeR = min(92.0, ringMaxR * 0.34);
      if (md2 < wakeR * wakeR && md2 > 0.01) {
        float falloff = pow(1.0 - md2 / (wakeR * wakeR), 3.0) * u_mouseActive;
        vec2 push = normalize(md) * 12.0 + clamp(u_mouseVel * 0.4, -12.0, 12.0);
        ringPos += push * falloff;
      }
    }

    vec2 normMouse = (u_mouse / max(u_resolution, vec2(1.0))) - 0.5;
    vec2 parallax = normMouse * vec2(7.0, 5.0) * (plane - 0.5) * u_mouseActive;
    vec2 pos = mix(ambPos, ringPos, u_modeMix) + parallax;

    if (u_pulse > 0.001) {
      vec2 fromCenter = pos - center;
      float fcLen = max(length(fromCenter), 1.0);
      pos += (fromCenter / fcLen) * (u_pulse * 16.0 * (0.4 + 0.6 * plane));
    }

    vec2 clip = (pos / u_resolution) * 2.0 - 1.0;
    clip.y = -clip.y;
    gl_Position = vec4(clip, 0.0, 1.0);

    float twinkle = 0.88 + 0.12 * sin(u_time * (1.3 + plane * 1.8) + angle0 * 6.0);
    float ambSize = mag * depth * 4.2 * twinkle;
    float ringSize = min(1.8, mag) * (mag > 1.24 ? 6.8 : 4.4) * twinkle * (0.92 + plane * 0.08);
    gl_PointSize = clamp(mix(ambSize, ringSize, u_modeMix) * (1.0 + u_pulse * 0.35) * u_dpr, 1.5, 18.0);

    float lane = 0.5 + 0.5 * cos(3.0 * ringAngle + 9.0 * rNorm - u_time * 0.10);
    float lifeFade = min(1.0, min(life * 10.0, (1.0 - life) * 7.5));
    float ringAlpha = lifeFade * (0.42 + 0.58 * lane * lane) * (0.68 + 0.22 * plane);

    vec2 relC = (pos - center) / vec2(max(ringMaxR * 0.58, 120.0), max(ringMaxR * 0.34, 64.0));
    float centerMask = smoothstep(0.35, 1.25, dot(relC, relC));
    ringAlpha *= mix(0.06, 1.0, centerMask);

    float ambAlpha = (0.20 + 0.30 * plane) * twinkle;
    float baseAlpha = mix(ambAlpha, ringAlpha, u_modeMix) + u_pulse * 0.20;
    v_alpha = clamp(baseAlpha * (u_themeLight > 0.5 ? 0.54 : 0.72), 0.0, 0.85);
    v_tint = u_themeLight;
    v_hue = a_hue;
  }
`;

const FRAGMENT_SHADER_SRC = `
  precision mediump float;
  uniform sampler2D u_sprite;
  varying float v_alpha;
  varying float v_tint;
  varying float v_hue;

  void main() {
    vec4 tex = texture2D(u_sprite, gl_PointCoord);

    vec3 lightSlate  = vec3(0.42, 0.44, 0.49);
    vec3 lightClaude = vec3(0.78, 0.39, 0.26);
    vec3 lightCodex  = vec3(0.06, 0.54, 0.42);
    vec3 lightGemini = vec3(0.18, 0.41, 0.85);

    vec3 darkSlate   = vec3(0.74, 0.79, 0.88);
    vec3 darkClaude  = vec3(0.88, 0.51, 0.38);
    vec3 darkCodex   = vec3(0.18, 0.76, 0.60);
    vec3 darkGemini  = vec3(0.40, 0.78, 0.96);

    vec3 colLight = lightSlate;
    vec3 colDark  = darkSlate;
    if (v_hue > 0.5 && v_hue < 1.5) {
      colLight = lightClaude;
      colDark  = darkClaude;
    } else if (v_hue >= 1.5 && v_hue < 2.5) {
      colLight = lightCodex;
      colDark  = darkCodex;
    } else if (v_hue >= 2.5) {
      colLight = lightGemini;
      colDark  = darkGemini;
    }

    vec3 rgb = mix(colDark, colLight, v_tint);
    float a = tex.a * v_alpha;
    gl_FragColor = vec4(rgb * a, a);
  }
`;

function createSoftDotSprite() {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0.0, 'rgba(255,255,255,1.0)');
  g.addColorStop(0.24, 'rgba(255,255,255,0.82)');
  g.addColorStop(0.52, 'rgba(255,255,255,0.22)');
  g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return c;
}

function makeLehmerPrng(seed = 4242) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 48271) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function generateStars(count) {
  const rand = makeLehmerPrng(4242);
  const starData = new Float32Array(count * 4);
  const innerData = new Float32Array(count);
  const hueData = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    const angle = rand() * Math.PI * 2;
    const dist = Math.pow(rand(), 0.72);
    const brightRoll = rand();
    const mag = brightRoll > 0.88 ? 1.2 + rand() * 0.65 : 0.45 + rand() * 0.65;
    const plane = rand();
    starData[i * 4 + 0] = angle;
    starData[i * 4 + 1] = dist;
    starData[i * 4 + 2] = mag;
    starData[i * 4 + 3] = plane;
    innerData[i] = i % 3 === 0 ? 1.0 : 0.0;

    const hRoll = rand();
    if (hRoll < 0.76) hueData[i] = 0.0;
    else if (hRoll < 0.84) hueData[i] = 1.0;
    else if (hRoll < 0.92) hueData[i] = 2.0;
    else hueData[i] = 3.0;
  }
  return { starData, innerData, hueData, count };
}

function measureStageCenter() {
  const welcome = document.querySelector('.orbital-welcome');
  const stream = document.getElementById('chat-stream');
  const streamRect = stream?.getBoundingClientRect();
  if (welcome && streamRect && streamRect.width > 120 && streamRect.height > 120) {
    const wRect = welcome.getBoundingClientRect();
    return {
      cx: wRect.left + wRect.width * 0.5,
      cy: wRect.top + wRect.height * 0.5,
      ringRadius: Math.max(150, Math.min(streamRect.width, streamRect.height) * 0.44),
    };
  }
  if (streamRect && streamRect.width > 120 && streamRect.height > 120) {
    return {
      cx: streamRect.left + streamRect.width * 0.5,
      cy: streamRect.top + streamRect.height * 0.5,
      ringRadius: Math.max(150, Math.min(streamRect.width, streamRect.height) * 0.44),
    };
  }
  return {
    cx: window.innerWidth * 0.5,
    cy: window.innerHeight * 0.5,
    ringRadius: Math.min(window.innerWidth, window.innerHeight) * 0.36,
  };
}

export function initStarfield(canvas) {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const initialCenter = measureStageCenter();
  const state = {
    mode: 'ring',
    modeMix: 1,
    targetModeMix: 1,
    paused: reducedMotion,
    themeLight: 1.0,
    pulse: 0,
    cx: initialCenter.cx,
    cy: initialCenter.cy,
    ringRadius: initialCenter.ringRadius,
    mouseX: initialCenter.cx,
    mouseY: initialCenter.cy,
    targetMouseX: initialCenter.cx,
    targetMouseY: initialCenter.cy,
    mouseVelX: 0,
    mouseVelY: 0,
    mouseActive: 0,
  };

  window.addEventListener(
    'pointermove',
    (e) => {
      state.mouseVelX = e.clientX - state.targetMouseX;
      state.mouseVelY = e.clientY - state.targetMouseY;
      state.targetMouseX = e.clientX;
      state.targetMouseY = e.clientY;
      state.mouseActive = 1;
    },
    { passive: true }
  );

  window.addEventListener(
    'pointerleave',
    () => {
      state.mouseActive = 0;
    },
    { passive: true }
  );

  const gl = canvas.getContext('webgl', {
    alpha: true,
    antialias: false,
    depth: false,
    premultipliedAlpha: true,
    powerPreference: 'low-power',
  });

  if (gl) {
    return runWebGlEngine(canvas, gl, state);
  }
  return run2dFallback(canvas, state);
}

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(sh) || 'Shader compile error');
  }
  return sh;
}

function runWebGlEngine(canvas, gl, state) {
  let program;
  try {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'Program link error');
    }
  } catch {
    return run2dFallback(canvas, state);
  }

  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const starCount = window.innerWidth < 800 ? 2200 : 4200;
  const { starData, innerData, hueData, count } = generateStars(starCount);

  const bindAttr = (name, data, size) => {
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  };
  bindAttr('a_star', starData, 4);
  bindAttr('a_inner', innerData, 1);
  bindAttr('a_hue', hueData, 1);

  const sprite = createSoftDotSprite();
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sprite);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const uniforms = {
    resolution: gl.getUniformLocation(program, 'u_resolution'),
    center: gl.getUniformLocation(program, 'u_center'),
    ringRadius: gl.getUniformLocation(program, 'u_ringRadius'),
    dpr: gl.getUniformLocation(program, 'u_dpr'),
    time: gl.getUniformLocation(program, 'u_time'),
    modeMix: gl.getUniformLocation(program, 'u_modeMix'),
    mouse: gl.getUniformLocation(program, 'u_mouse'),
    mouseVel: gl.getUniformLocation(program, 'u_mouseVel'),
    mouseActive: gl.getUniformLocation(program, 'u_mouseActive'),
    pulse: gl.getUniformLocation(program, 'u_pulse'),
    themeLight: gl.getUniformLocation(program, 'u_themeLight'),
    sprite: gl.getUniformLocation(program, 'u_sprite'),
  };
  gl.uniform1i(uniforms.sprite, 0);

  let dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
  let width = window.innerWidth;
  let height = window.innerHeight;

  function resize() {
    dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    gl.viewport(0, 0, canvas.width, canvas.height);
    const m = measureStageCenter();
    state.cx = m.cx;
    state.cy = m.cy;
    state.ringRadius = m.ringRadius;
  }
  resize();
  window.addEventListener('resize', resize);

  let elapsed = 0;
  let lastTs = performance.now();

  function frame(ts) {
    // Background decoration: 60 frames a second at most, also on a 144 Hz screen.
    if (ts - lastTs < 15) {
      requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min((ts - lastTs) / 1000, 0.05);
    lastTs = ts;
    if (!state.paused) elapsed += dt;

    // Continuously track exact center (handles sidebar/inspector collapse smoothly)
    const target = measureStageCenter();
    const k = Math.min(1, dt * 10);
    state.cx += (target.cx - state.cx) * k;
    state.cy += (target.cy - state.cy) * k;
    state.ringRadius += (target.ringRadius - state.ringRadius) * k;

    state.modeMix += (state.targetModeMix - state.modeMix) * Math.min(1, dt * 4.5);
    state.mouseX += (state.targetMouseX - state.mouseX) * Math.min(1, dt * 8.0);
    state.mouseY += (state.targetMouseY - state.mouseY) * Math.min(1, dt * 8.0);
    state.mouseVelX *= 0.88;
    state.mouseVelY *= 0.88;
    state.pulse *= Math.pow(0.08, dt);
    if (state.pulse < 0.002) state.pulse = 0;

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.uniform2f(uniforms.resolution, width, height);
    gl.uniform2f(uniforms.center, state.cx, state.cy);
    gl.uniform1f(uniforms.ringRadius, state.ringRadius);
    gl.uniform1f(uniforms.dpr, dpr);
    gl.uniform1f(uniforms.time, elapsed);
    gl.uniform1f(uniforms.modeMix, state.modeMix);
    gl.uniform2f(uniforms.mouse, state.mouseX, state.mouseY);
    gl.uniform2f(uniforms.mouseVel, state.mouseVelX, state.mouseVelY);
    gl.uniform1f(uniforms.mouseActive, state.mouseActive);
    gl.uniform1f(uniforms.pulse, state.pulse);
    gl.uniform1f(uniforms.themeLight, state.themeLight);

    gl.drawArrays(gl.POINTS, 0, count);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  return {
    setMode(mode) {
      state.mode = mode;
      state.targetModeMix = mode === 'ring' ? 1.0 : 0.0;
    },
    recenter() {
      const m = measureStageCenter();
      state.cx = m.cx;
      state.cy = m.cy;
      state.ringRadius = m.ringRadius;
    },
    triggerPulse() {
      state.pulse = 1.0;
    },
    setTheme(theme) {
      state.themeLight = theme === 'light' ? 1.0 : 0.0;
    },
    togglePause() {
      state.paused = !state.paused;
      return state.paused;
    },
    isPaused() {
      return state.paused;
    },
  };
}

function run2dFallback(canvas, state) {
  const ctx = canvas.getContext('2d');
  const { starData, hueData, count } = generateStars(600);
  const colorsLight = ['#7a7f8a', '#c86442', '#0e8a6b', '#2f68d8'];
  const colorsDark = ['#94a3b8', '#e08262', '#28c29a', '#65c9f5'];

  let width = window.innerWidth;
  let height = window.innerHeight;
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  resize();
  window.addEventListener('resize', resize);

  let elapsed = 0;
  let lastTs = performance.now();

  function frame(ts) {
    // Background decoration: 60 frames a second at most, also on a 144 Hz screen.
    if (ts - lastTs < 15) {
      requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min((ts - lastTs) / 1000, 0.05);
    lastTs = ts;
    if (!state.paused) elapsed += dt;
    state.modeMix += (state.targetModeMix - state.modeMix) * Math.min(1, dt * 4.5);

    const m = measureStageCenter();
    state.cx += (m.cx - state.cx) * Math.min(1, dt * 10);
    state.cy += (m.cy - state.cy) * Math.min(1, dt * 10);
    state.ringRadius += (m.ringRadius - state.ringRadius) * Math.min(1, dt * 10);

    ctx.clearRect(0, 0, width, height);
    const cx = state.cx;
    const cy = state.cy;
    const maxR = Math.max(width, height) * 0.6;
    const ringR = state.ringRadius;
    const palette = state.themeLight > 0.5 ? colorsLight : colorsDark;

    for (let i = 0; i < count; i += 1) {
      const a0 = starData[i * 4];
      const d0 = starData[i * 4 + 1];
      const mag = starData[i * 4 + 2];
      const plane = starData[i * 4 + 3];

      const ambA = a0 + elapsed * ((1.1 - 0.5 * d0) / 34);
      const ax = cx + Math.cos(ambA) * maxR * (0.16 + 0.84 * Math.sqrt(d0));
      const ay = cy + Math.sin(ambA) * maxR * 0.84 * (0.16 + 0.84 * Math.sqrt(d0));

      const life = ((elapsed * (0.82 + 0.14 * plane)) / 25 + plane) % 1;
      const ra = a0 + life * 1.6;
      const rr = (0.74 + 0.26 * d0) * (1 - life * life * 0.8) * ringR;
      const rx = cx + Math.cos(ra) * rr;
      const ry = cy + Math.sin(ra) * rr;

      const x = ax + (rx - ax) * state.modeMix;
      const y = ay + (ry - ay) * state.modeMix;

      ctx.globalAlpha = (0.18 + 0.26 * plane) * (state.themeLight > 0.5 ? 0.7 : 0.9);
      ctx.fillStyle = palette[Math.round(hueData[i])] || palette[0];
      ctx.beginPath();
      ctx.arc(x, y, Math.max(0.8, mag * 1.4), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  return {
    setMode(mode) {
      state.mode = mode;
      state.targetModeMix = mode === 'ring' ? 1.0 : 0.0;
    },
    recenter() {
      const m = measureStageCenter();
      state.cx = m.cx;
      state.cy = m.cy;
      state.ringRadius = m.ringRadius;
    },
    triggerPulse() {
      state.pulse = 1.0;
    },
    setTheme(theme) {
      state.themeLight = theme === 'light' ? 1.0 : 0.0;
    },
    togglePause() {
      state.paused = !state.paused;
      return state.paused;
    },
    isPaused() {
      return state.paused;
    },
  };
}
