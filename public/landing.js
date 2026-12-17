// Landing/marketing page only. Two independent, best-effort enhancements:
// a procedural "silk" shader background (progressive enhancement -- the
// hero's CSS background already looks correct with no canvas at all) and
// the CEO-video play button. Neither has any dependency on the app shell.

function createSilkRenderer(canvas, videoFrame, copy) {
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
    uniform float uFrameRadius;
    uniform float uRipplePhase;
    uniform vec3 uCopyEdge;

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
        fbm(p + 3.5 * q + vec2(1.7, 9.2)),
        fbm(p + 3.5 * q + vec2(8.3, 2.8))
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
      float density = mistDensity(p);
      float glow = smoothstep(0.22, 0.88, density);

      // LUX brand palette: deep cobalt through the brand's own royal blue,
      // with a brushed-silver sheen (not icy blue-white) to match the
      // wordmark's chrome bevel highlight.
      vec3 deep = vec3(0.035, 0.067, 0.243);
      vec3 mid = vec3(0.071, 0.129, 0.580);
      vec3 sheen = vec3(0.769, 0.804, 0.863);

      vec3 color = mix(deep, mid, glow);
      color = mix(color, sheen, glow * glow * 0.22);

      // Size the wave to the player so the brightest edge clears its frame.
      float spread = smoothstep(0.0, 0.6, uRipplePhase);
      float radius = uFrameRadius * mix(0.5, 2.35, spread);
      float softness = clamp(uFrameRadius * 0.26, 0.065, 0.13);
      float waveDistance = abs(distance(p, uRippleCenter) - radius);
      float falloff = 1.0 - smoothstep(0.01, softness, waveDistance);
      float envelope = smoothstep(0.04, 0.18, uRipplePhase) * (1.0 - smoothstep(0.28, 0.60, uRipplePhase));
      float besideCopy = smoothstep(uCopyEdge.x - 0.10, uCopyEdge.x + 0.14, p.x);
      float belowCopy = 1.0 - smoothstep(uCopyEdge.y - 0.09, uCopyEdge.y + 0.025, p.y);
      float brightness = mix(0.12, 0.57, mix(besideCopy, belowCopy, uCopyEdge.z));
      color += vec3(0.68, 0.76, 0.96) * falloff * envelope * brightness;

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
  const radiusLocation = gl.getUniformLocation(program, 'uFrameRadius');
  const phaseLocation = gl.getUniformLocation(program, 'uRipplePhase');
  const copyEdgeLocation = gl.getUniformLocation(program, 'uCopyEdge');

  function draw(phase) {
    gl.uniform1f(phaseLocation, phase);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function resize() {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const frame = videoFrame.getBoundingClientRect();
    const copyBounds = copy.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = Math.max(1, Math.floor(bounds.width * dpr));
    const height = Math.max(1, Math.floor(bounds.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform2f(resolutionLocation, width, height);
    const xScale = width / (bounds.width * height);
    gl.uniform2f(rippleCenterLocation,
      (frame.left + frame.width / 2 - bounds.left) * xScale,
      (bounds.bottom - frame.top - frame.height / 2) / bounds.height);
    gl.uniform1f(radiusLocation, Math.hypot(frame.width * xScale, frame.height / bounds.height) / 2);
    gl.uniform3f(copyEdgeLocation, (copyBounds.right - bounds.left) * xScale,
      (bounds.bottom - copyBounds.bottom) / bounds.height, frame.top >= copyBounds.bottom ? 1 : 0);
  }
  return { resize, draw };
}

function initHeroRipple() {
  const canvas = document.getElementById('lp-silk-canvas');
  const hero = canvas?.closest('.lp-hero');
  const copy = hero?.querySelector('.lp-hero-copy');
  const videoFrame = document.getElementById('lp-hero-video-frame');
  const toggle = document.getElementById('lp-motion-toggle');
  if (!copy || !videoFrame || !toggle) return;

  const cycleMs = 8000;
  hero.style.setProperty('--lp-ripple-cycle', `${cycleMs}ms`);
  const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
  let renderer = createSilkRenderer(canvas, videoFrame, copy);
  hero.dataset.rippleRenderer = renderer ? 'webgl' : 'css';
  canvas.hidden = !renderer;
  let videoVisible = typeof IntersectionObserver === 'undefined';
  let pausedByUser = false;
  let frameRequest = null;
  let previousTick = null;
  let lastPaint = -Infinity;
  let elapsed = 0;
  let drawnPhase = 0;

  function redraw() {
    renderer?.resize();
    renderer?.draw(drawnPhase);
  }

  function tick(now) {
    elapsed = (elapsed + now - (previousTick ?? now)) % cycleMs;
    previousTick = now;
    const phase = elapsed / cycleMs;
    if (phase < 0.60 && now - lastPaint >= 1000 / 30) {
      drawnPhase = phase;
      lastPaint = now;
      renderer.draw(phase);
    } else if (phase >= 0.60 && drawnPhase !== 0) {
      drawnPhase = 0;
      renderer.draw(0);
    }
    frameRequest = requestAnimationFrame(tick);
  }

  function syncMotion() {
    const enabled = !motionPreference.matches && !pausedByUser;
    const running = enabled && videoVisible && !document.hidden;
    hero.dataset.rippleMotion = enabled ? (running ? 'running' : 'paused') : 'off';
    toggle.hidden = motionPreference.matches;
    toggle.textContent = pausedByUser ? 'Resume background motion' : 'Pause background motion';
    if (!running || !renderer) {
      if (frameRequest !== null) cancelAnimationFrame(frameRequest);
      frameRequest = null;
      previousTick = null;
    } else if (frameRequest === null) {
      frameRequest = requestAnimationFrame(tick);
    }
    if (!enabled) {
      elapsed = 0;
      drawnPhase = 0;
      renderer?.draw(0);
    }
  }

  redraw();
  if (renderer) {
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(redraw);
      observer.observe(canvas);
      observer.observe(videoFrame);
      observer.observe(copy);
    } else {
      window.addEventListener('resize', redraw);
    }
    canvas.addEventListener('webglcontextlost', () => {
      renderer = null;
      canvas.hidden = true;
      hero.dataset.rippleRenderer = 'css';
      syncMotion();
    });
  }
  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(([entry]) => {
      videoVisible = entry.intersectionRatio >= 0.08;
      syncMotion();
    }, { threshold: 0.08 });
    observer.observe(videoFrame);
  }
  toggle.addEventListener('click', () => {
    pausedByUser = !pausedByUser;
    syncMotion();
  });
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

initHeroRipple();
initVideoPlayers();
