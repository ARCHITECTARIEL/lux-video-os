// Landing/marketing page only. Two independent, best-effort enhancements:
// a procedural "silk" shader background (progressive enhancement -- the
// hero's CSS background already looks correct with no canvas at all) and
// the CEO-video play button. Neither has any dependency on the app shell.

function initSilkBackground() {
  const canvas = document.getElementById('lp-silk-canvas');
  const videoFrame = document.getElementById('lp-hero-video-frame');
  if (!canvas || !videoFrame) return;
  const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
  const rippleDurationMs = 4600;
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false }) || canvas.getContext('experimental-webgl');
  if (!gl) return; // dark CSS background is the fallback -- no error state needed

  const vertexSource = `
    attribute vec2 aPosition;
    void main() { gl_Position = vec4(aPosition, 0.0, 1.0); }
  `;

  // Domain-warped fBm for the flow, a ridged transform for creases, and a
  // finite-difference normal for a simple directional sheen -- the classic
  // "procedural cloth" recipe (Inigo Quilez's domain-warping technique),
  // implemented from scratch here rather than borrowed.
  const fragmentSource = `
    precision highp float;
    uniform vec2 uResolution;
    uniform vec2 uRippleCenter;
    uniform float uTime;

    float hash(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }

    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      float a = hash(i);
      float b = hash(i + vec2(1.0, 0.0));
      float c = hash(i + vec2(0.0, 1.0));
      float d = hash(i + vec2(1.0, 1.0));
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(a, b, u.x) + (c - a) * u.y * (1.0 - u.x) + (d - b) * u.x * u.y;
    }

    float fbm(vec2 p) {
      float value = 0.0;
      float amplitude = 0.5;
      for (int i = 0; i < 5; i++) {
        value += amplitude * noise(p);
        p *= 2.02;
        amplitude *= 0.5;
      }
      return value;
    }

    float warpedFbm(vec2 p) {
      vec2 q = vec2(fbm(p), fbm(p + vec2(5.2, 1.3)));
      vec2 r = vec2(
        fbm(p + 3.5 * q + vec2(1.7, 9.2) + 0.12 * uTime),
        fbm(p + 3.5 * q + vec2(8.3, 2.8) + 0.09 * uTime)
      );
      return fbm(p + 3.5 * r);
    }

    // Volumetric density, not a surface height -- no normal map, no specular
    // glint. That lighting model is what read as "liquid/wavy" before; a
    // mist is diffuse, so it's built from two soft, differently-scaled fbm
    // layers blended together (a large slow bank plus finer drifting
    // detail) instead of one ridge-sharpened surface.
    float mistDensity(vec2 p) {
      float bank = fbm(p * 0.6);
      float detail = warpedFbm(p * 1.4);
      return mix(bank, detail, 0.55);
    }

    void main() {
      vec2 uv = gl_FragCoord.xy / uResolution.xy;
      vec2 p = uv;
      p.x *= uResolution.x / uResolution.y;
      // Slow upward drift (mist rising) instead of the old anisotropic
      // stretch that produced directional silk-like folds.
      vec2 drifting = p + vec2(0.0, -uTime * 0.015);

      float density = mistDensity(drifting);
      float glow = smoothstep(0.22, 0.88, density);

      // LUX brand palette: deep cobalt through the brand's own royal blue,
      // with a brushed-silver sheen (not icy blue-white) to match the
      // wordmark's chrome bevel highlight.
      vec3 deep = vec3(0.035, 0.067, 0.243);
      vec3 mid = vec3(0.071, 0.129, 0.580);
      vec3 sheen = vec3(0.769, 0.804, 0.863);

      vec3 color = mix(deep, mid, glow);
      color = mix(color, sheen, glow * glow * 0.22);

      // One soft introduction behind the video, with zero strength at both ends.
      float phase = clamp(uTime / ${rippleDurationMs / 1000}, 0.0, 1.0);
      float radius = mix(0.08, 1.1, phase);
      float falloff = 1.0 - smoothstep(0.025, 0.15, abs(distance(p, uRippleCenter) - radius));
      float envelope = smoothstep(0.0, 0.16, phase) * (1.0 - smoothstep(0.5, 1.0, phase));
      color += sheen * falloff * envelope * 0.34;

      gl_FragColor = vec4(color, 1.0);
    }
  `;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compile(gl.FRAGMENT_SHADER, fragmentSource);
  if (!vertexShader || !fragmentShader) return;

  const program = gl.createProgram();
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);

  const positionBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const positionLocation = gl.getAttribLocation(program, 'aPosition');
  gl.enableVertexAttribArray(positionLocation);
  gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

  const resolutionLocation = gl.getUniformLocation(program, 'uResolution');
  const rippleCenterLocation = gl.getUniformLocation(program, 'uRippleCenter');
  const timeLocation = gl.getUniformLocation(program, 'uTime');

  let frameRequest = null;
  let startedAt = null;
  let elapsed = 0;

  function draw() {
    gl.uniform1f(timeLocation, motionPreference.matches ? 0 : elapsed / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function resize() {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const frame = videoFrame.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = Math.max(1, Math.floor(bounds.width * dpr));
    const height = Math.max(1, Math.floor(bounds.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform2f(resolutionLocation, width, height);
    gl.uniform2f(rippleCenterLocation,
      (frame.left + frame.width / 2 - bounds.left) * width / (bounds.width * height),
      (bounds.bottom - frame.top - frame.height / 2) / bounds.height);
    draw();
  }

  function tick(now) {
    frameRequest = null;
    startedAt ??= now - elapsed;
    elapsed = Math.min(now - startedAt, rippleDurationMs);
    draw();
    if (elapsed < rippleDurationMs) frameRequest = requestAnimationFrame(tick);
  }

  function syncMotion() {
    if (document.hidden || motionPreference.matches) {
      if (frameRequest !== null) cancelAnimationFrame(frameRequest);
      frameRequest = null;
      startedAt = null;
      if (motionPreference.matches) draw();
    } else if (frameRequest === null && elapsed < rippleDurationMs) {
      frameRequest = requestAnimationFrame(tick);
    }
  }
  resize();
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    observer.observe(videoFrame);
  } else {
    window.addEventListener('resize', resize);
  }
  document.addEventListener('visibilitychange', syncMotion);
  motionPreference.addEventListener?.('change', syncMotion);
  syncMotion();
}

// One play button per video slot across the page (hero example, three
// Examples cards, two presentation-choice cards, founder video) -- each
// button's data-play attribute names the <video> id it controls, so this
// wires all of them from one pass instead of one hardcoded pair per slot.
function initVideoPlayers() {
  for (const playButton of document.querySelectorAll('[data-play]')) {
    const video = document.getElementById(playButton.dataset.play);
    if (!video) continue;
    playButton.addEventListener('click', () => {
      // Pause all other videos before starting this one
      for (const other of document.querySelectorAll('video')) {
        if (other !== video && !other.paused) other.pause();
      }
      video.play().catch(() => {});
      playButton.hidden = true;
    });
    video.addEventListener('play', () => {
      for (const other of document.querySelectorAll('video')) {
        if (other !== video && !other.paused) other.pause();
      }
      playButton.hidden = true;
    });
    video.addEventListener('pause', () => {
      playButton.hidden = false;
    });
    video.addEventListener('ended', () => {
      playButton.hidden = false;
    });
  }
  // The hero's "Watch a real example" link both scrolls to and starts the
  // hero video, standing in for a normal in-page anchor once a real source
  // exists; harmless no-op today since there is no source to play yet.
  const watchLink = document.querySelector('[data-play-target]');
  if (watchLink) {
    watchLink.addEventListener('click', (event) => {
      const video = document.getElementById(watchLink.dataset.playTarget);
      if (!video?.currentSrc) return; // let the anchor's default scroll happen either way
      event.preventDefault();
      video.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
      video.play();
    });
  }
}

initSilkBackground();
initVideoPlayers();
