(() => {
  "use strict";

  const CONFIG = {
    frameCount: 76,
    framePath: (index) => `frames/ezgif-frame-${String(index + 1).padStart(3, "0")}.jpg`,
    // Snappy exponential inertia: eliminates lag while smoothing discrete wheel steps
    lerpSpeed: 16,
    subFrameBlend: true,
    focalPoint: { x: 0.5, y: 0.02 },
    maxDpr: 1.5,
  };

  const canvas = document.getElementById("sequence-canvas");
  // Avoid desynchronized: true so mobile GPUs never tear/flicker during alpha compositing
  const ctx = canvas.getContext("2d", { alpha: true });
  const maskCanvas = document.createElement("canvas");
  const maskCtx = maskCanvas.getContext("2d", { alpha: true });
  const coarsePointerQuery = window.matchMedia("(pointer: coarse)");

  const preloader = document.getElementById("preloader");
  const preloaderBar = document.getElementById("preloader-bar");
  const preloaderTrack = preloader.querySelector(".preloader__track");
  const preloaderPercent = document.getElementById("preloader-percent");
  const scrollCue = document.getElementById("scroll-cue");
  const progressFill = document.getElementById("scroll-progress-fill");

  const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const frames = new Array(CONFIG.frameCount);

  let targetProgress = 0;
  let currentProgress = 0;
  let lastRenderedFrame = -1;
  let lastTimestamp = 0;
  let canvasWidth = 0;
  let canvasHeight = 0;
  let maxScrollable = 0;
  let sourceRatio = 16 / 9;
  let drawRect = { x: 0, y: 0, width: 0, height: 0 };

  let lastCueHidden = null;
  let lastProgressBar = -1;
  let isReady = false;
  let rafId = null;

  let canvasResizeObserver = null;
  let bodyResizeObserver = null;
  let revealObserver = null;
  let pendingReveals = [];

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function isFrameReady(frame) {
    if (!frame) return false;
    if (typeof ImageBitmap !== "undefined" && frame instanceof ImageBitmap) {
      return frame.width > 0;
    }
    return frame.complete && frame.naturalWidth > 0;
  }

  function getFrameDimensions(frame) {
    if (typeof ImageBitmap !== "undefined" && frame instanceof ImageBitmap) {
      return { width: frame.width, height: frame.height };
    }
    return { width: frame.naturalWidth, height: frame.naturalHeight };
  }

  /**
   * Cache total scrollable height outside the scroll/rAF hot path to avoid layout thrashing.
   */
  function updateScrollBounds() {
    maxScrollable = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    targetProgress = maxScrollable > 0 ? clamp(window.scrollY / maxScrollable, 0, 1) : 0;
  }

  /**
   * Compute cover draw rectangle once on resize rather than per frame.
   */
  function updateDrawRect() {
    if (canvasWidth === 0 || canvasHeight === 0) return;

    const canvasRatio = canvasWidth / canvasHeight;
    let drawWidth;
    let drawHeight;

    if (canvasRatio > sourceRatio) {
      drawWidth = canvasWidth;
      drawHeight = canvasWidth / sourceRatio;
    } else {
      drawHeight = canvasHeight;
      drawWidth = canvasHeight * sourceRatio;
    }

    drawRect = {
      x: (canvasWidth - drawWidth) * CONFIG.focalPoint.x,
      y: (canvasHeight - drawHeight) * CONFIG.focalPoint.y,
      width: drawWidth,
      height: drawHeight,
    };
  }

  /**
   * Draw an elliptical radial gradient onto the offscreen mask canvas.
   */
  function drawEllipticalMask(cx, cy, rx, ry, stops) {
    maskCtx.save();
    maskCtx.translate(cx, cy);
    maskCtx.scale(rx, ry);

    const grad = maskCtx.createRadialGradient(0, 0, 0, 0, 0, 1);
    for (let i = 0; i < stops.length; i++) {
      grad.addColorStop(stops[i][0], stops[i][1]);
    }

    maskCtx.fillStyle = grad;
    maskCtx.fillRect(-1, -1, 2, 2);
    maskCtx.restore();
  }

  /**
   * Pre-bake portrait feather mask once per resize so CSS mask-composite never runs per frame.
   */
  function buildMaskCanvas(width, height, dpr) {
    maskCanvas.width = Math.max(1, Math.round(width * dpr));
    maskCanvas.height = Math.max(1, Math.round(height * dpr));
    maskCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    maskCtx.clearRect(0, 0, width, height);
    maskCtx.globalCompositeOperation = "source-over";

    if (window.innerWidth <= 600) {
      drawEllipticalMask(width * 0.5, height * 0.56, width * 0.46, height * 0.78, [
        [0, "rgba(0,0,0,1)"],
        [0.5, "rgba(0,0,0,1)"],
        [0.7, "rgba(0,0,0,0.72)"],
        [0.95, "rgba(0,0,0,0)"],
        [1, "rgba(0,0,0,0)"],
      ]);

      maskCtx.globalCompositeOperation = "destination-in";
      const vGrad = maskCtx.createLinearGradient(0, 0, 0, height);
      vGrad.addColorStop(0, "rgba(0,0,0,0)");
      vGrad.addColorStop(0.12, "rgba(0,0,0,1)");
      vGrad.addColorStop(0.68, "rgba(0,0,0,1)");
      vGrad.addColorStop(1, "rgba(0,0,0,0)");
      maskCtx.fillStyle = vGrad;
      maskCtx.fillRect(0, 0, width, height);
    } else {
      drawEllipticalMask(width * 0.5, height * 0.24, width * 0.36, height * 0.28, [
        [0, "rgba(0,0,0,1)"],
        [0.62, "rgba(0,0,0,1)"],
        [0.82, "rgba(0,0,0,0.45)"],
        [0.98, "rgba(0,0,0,0)"],
        [1, "rgba(0,0,0,0)"],
      ]);

      drawEllipticalMask(width * 0.5, height * 0.68, width * 0.48, height * 0.52, [
        [0, "rgba(0,0,0,1)"],
        [0.5, "rgba(0,0,0,1)"],
        [0.76, "rgba(0,0,0,0.5)"],
        [0.98, "rgba(0,0,0,0)"],
        [1, "rgba(0,0,0,0)"],
      ]);

      maskCtx.globalCompositeOperation = "destination-in";
      const vGrad = maskCtx.createLinearGradient(0, 0, 0, height);
      vGrad.addColorStop(0, "rgba(0,0,0,0)");
      vGrad.addColorStop(0.1, "rgba(0,0,0,1)");
      vGrad.addColorStop(0.76, "rgba(0,0,0,1)");
      vGrad.addColorStop(1, "rgba(0,0,0,0)");
      maskCtx.fillStyle = vGrad;
      maskCtx.fillRect(0, 0, width, height);
    }

    maskCtx.globalCompositeOperation = "source-over";
  }

  /**
   * Resize canvas backing store only when pixel dimensions actually change to prevent flicker.
   */
  function resizeCanvas() {
    const deviceDpr = window.devicePixelRatio || 1;
    const cappedDpr = window.innerWidth <= 600 ? Math.min(deviceDpr, 1.25) : Math.min(deviceDpr, CONFIG.maxDpr);
    const rect = canvas.getBoundingClientRect();
    const nextCssWidth = rect.width;
    const nextCssHeight = rect.height;

    if (nextCssWidth === 0 || nextCssHeight === 0) return;

    const targetPixelWidth = Math.max(1, Math.round(nextCssWidth * cappedDpr));
    const targetPixelHeight = Math.max(1, Math.round(nextCssHeight * cappedDpr));

    if (
      targetPixelWidth === canvas.width &&
      targetPixelHeight === canvas.height &&
      nextCssWidth === canvasWidth &&
      nextCssHeight === canvasHeight
    ) {
      updateScrollBounds();
      return;
    }

    canvasWidth = nextCssWidth;
    canvasHeight = nextCssHeight;
    canvas.width = targetPixelWidth;
    canvas.height = targetPixelHeight;
    ctx.setTransform(cappedDpr, 0, 0, cappedDpr, 0, 0);

    updateDrawRect();
    buildMaskCanvas(canvasWidth, canvasHeight, cappedDpr);
    updateScrollBounds();

    lastRenderedFrame = -1;
    renderFrame(currentProgress * (CONFIG.frameCount - 1));
  }

  /**
   * Render a fractional frame with optional sub-frame blend and single-pass GPU alpha mask.
   */
  function renderFrame(frameFloat) {
    if (canvasWidth === 0 || canvasHeight === 0) return;

    const maxIndex = CONFIG.frameCount - 1;
    const clamped = clamp(frameFloat, 0, maxIndex);
    const baseIndex = Math.floor(clamped);
    const nextIndex = Math.min(baseIndex + 1, maxIndex);
    const fraction = clamped - baseIndex;

    const baseFrame = frames[baseIndex];
    if (!isFrameReady(baseFrame)) return;

    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvasWidth, canvasHeight);

    ctx.drawImage(baseFrame, drawRect.x, drawRect.y, drawRect.width, drawRect.height);

    if (CONFIG.subFrameBlend && nextIndex !== baseIndex && fraction > 0.004) {
      const nextFrame = frames[nextIndex];
      if (isFrameReady(nextFrame)) {
        ctx.globalAlpha = fraction;
        ctx.drawImage(nextFrame, drawRect.x, drawRect.y, drawRect.width, drawRect.height);
      }
    }

    ctx.globalCompositeOperation = "destination-in";
    ctx.globalAlpha = 1;
    ctx.drawImage(maskCanvas, 0, 0, canvasWidth, canvasHeight);
    ctx.globalCompositeOperation = "source-over";
  }

  /**
   * Update UI indicators only when values meaningfully change.
   */
  function updateIndicators(progress, scrollY) {
    const shouldHideCue = scrollY > 24 || progress > 0.02;
    if (shouldHideCue !== lastCueHidden) {
      lastCueHidden = shouldHideCue;
      scrollCue.classList.toggle("is-hidden", shouldHideCue);
    }

    if (Math.abs(progress - lastProgressBar) > 0.0002) {
      lastProgressBar = progress;
      progressFill.style.transform = `scale3d(${progress.toFixed(4)}, 1, 1)`;
    }
  }

  /**
   * On-demand animation loop with delta-time exponential inertia; sleeps when settled.
   */
  function tick(now) {
    const dt = Math.min((now - lastTimestamp) / 1000, 0.05);
    lastTimestamp = now;

    const scrollY = window.scrollY;
    targetProgress = maxScrollable > 0 ? clamp(scrollY / maxScrollable, 0, 1) : 0;

    if (reducedMotionQuery.matches) {
      currentProgress = targetProgress;
    } else {
      const alpha = 1 - Math.exp(-CONFIG.lerpSpeed * dt);
      currentProgress += (targetProgress - currentProgress) * alpha;
      if (Math.abs(targetProgress - currentProgress) < 0.00015) {
        currentProgress = targetProgress;
      }
    }

    const frameFloat = currentProgress * (CONFIG.frameCount - 1);
    if (Math.abs(frameFloat - lastRenderedFrame) > 0.0004) {
      renderFrame(frameFloat);
      lastRenderedFrame = frameFloat;
    }

    updateIndicators(currentProgress, scrollY);

    if (Math.abs(targetProgress - currentProgress) > 0.00015) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = null;
    }
  }

  /**
   * Reveal any elements already inside or scrolled past above the viewport (handles fast jumps).
   */
  function revealPassedElements() {
    if (pendingReveals.length === 0) return;
    const cutoff = window.innerHeight * 0.98;
    const remaining = [];

    for (let i = 0; i < pendingReveals.length; i++) {
      const el = pendingReveals[i];
      if (el.getBoundingClientRect().top <= cutoff) {
        el.classList.add("is-visible");
        if (revealObserver) revealObserver.unobserve(el);
      } else {
        remaining.push(el);
      }
    }

    pendingReveals = remaining;
  }

  function onScroll() {
    if (!isReady) return;
    if (pendingReveals.length > 0) {
      revealPassedElements();
    }
    if (rafId === null) {
      lastTimestamp = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  function onResize() {
    updateScrollBounds();
    onScroll();
  }

  /**
   * Reveal sections cleanly as they enter or pass above the viewport.
   */
  function initScrollReveals() {
    const targets = document.querySelectorAll(".reveal-on-scroll");
    if (!("IntersectionObserver" in window) || reducedMotionQuery.matches) {
      targets.forEach((el) => el.classList.add("is-visible"));
      return;
    }

    pendingReveals = Array.from(targets);

    revealObserver = new IntersectionObserver(
      (entries, obs) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            obs.unobserve(entry.target);
            pendingReveals = pendingReveals.filter((el) => el !== entry.target);
          }
        });
      },
      { threshold: 0.01, rootMargin: "0px 0px -10px 0px" }
    );

    targets.forEach((el) => revealObserver.observe(el));
    revealPassedElements();
  }

  /**
   * Preload and GPU-decode all 76 portrait frames into ImageBitmaps when supported.
   */
  function preloadFrames() {
    let loaded = 0;
    let firstFrameDrawn = false;

    const finishLoading = () => {
      if (isReady) return;
      isReady = true;
      document.body.classList.remove("is-loading");
      preloader.classList.add("is-hidden");

      requestAnimationFrame(() => {
        document.body.classList.add("hero-entered");
      });

      updateScrollBounds();
      currentProgress = targetProgress;
      renderFrame(currentProgress * (CONFIG.frameCount - 1));
      updateIndicators(currentProgress, window.scrollY);

      window.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("touchmove", onScroll, { passive: true });
      window.addEventListener("resize", onResize, { passive: true });
    };

    const updateProgress = () => {
      const pct = Math.round((loaded / CONFIG.frameCount) * 100);
      preloaderBar.style.width = `${pct}%`;
      preloaderTrack.setAttribute("aria-valuenow", String(pct));
      preloaderPercent.textContent = `${pct}%`;

      if (loaded >= CONFIG.frameCount) {
        finishLoading();
      }
    };

    const useCompactBitmaps = window.innerWidth <= 768 || coarsePointerQuery.matches;
    const scratchCanvas = useCompactBitmaps ? document.createElement("canvas") : null;
    const scratchCtx = scratchCanvas ? scratchCanvas.getContext("2d", { alpha: false }) : null;
    if (scratchCanvas) {
      scratchCanvas.width = 720;
      scratchCanvas.height = 405;
    }

    for (let i = 0; i < CONFIG.frameCount; i++) {
      const img = new Image();
      img.decoding = "async";
      img.src = CONFIG.framePath(i);
      frames[i] = img;

      const storeFrame = (decodedFrame) => {
        frames[i] = decodedFrame;
        if (i === 0) {
          const dims = getFrameDimensions(decodedFrame);
          if (dims.width > 0 && dims.height > 0) {
            sourceRatio = dims.width / dims.height;
            updateDrawRect();
          }
        }

        loaded += 1;
        if (i === 0 && !firstFrameDrawn) {
          firstFrameDrawn = true;
          renderFrame(0);
        }
        updateProgress();
      };

      const decodeToBitmap = () => {
        if (typeof window.createImageBitmap === "function") {
          let source = img;
          if (scratchCtx && img.naturalWidth > 720) {
            scratchCtx.drawImage(img, 0, 0, 720, 405);
            source = scratchCanvas;
          }
          window.createImageBitmap(source).then(
            (bitmap) => storeFrame(bitmap),
            () => storeFrame(img)
          );
        } else {
          storeFrame(img);
        }
      };

      img.addEventListener("load", () => {
        if (typeof img.decode === "function") {
          img.decode().then(decodeToBitmap, decodeToBitmap);
        } else {
          decodeToBitmap();
        }
      });

      img.addEventListener("error", () => {
        loaded += 1;
        updateProgress();
      });
    }
  }

  function cleanup() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("touchmove", onScroll);
    window.removeEventListener("resize", onResize);
    if (canvasResizeObserver) canvasResizeObserver.disconnect();
    if (bodyResizeObserver) bodyResizeObserver.disconnect();
    if (revealObserver) revealObserver.disconnect();
  }

  resizeCanvas();
  if ("ResizeObserver" in window) {
    canvasResizeObserver = new ResizeObserver(resizeCanvas);
    canvasResizeObserver.observe(canvas);

    bodyResizeObserver = new ResizeObserver(updateScrollBounds);
    bodyResizeObserver.observe(document.body);
  } else {
    window.addEventListener("resize", resizeCanvas, { passive: true });
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(updateScrollBounds, () => {});
  }

  function restoreOnPageShow(event) {
    if (!event.persisted || !isReady) return;
    resizeCanvas();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("touchmove", onScroll, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    onScroll();
  }

  window.addEventListener("pagehide", cleanup, { passive: true });
  window.addEventListener("pageshow", restoreOnPageShow, { passive: true });

  initScrollReveals();
  preloadFrames();
})();
