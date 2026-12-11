/**
 * H2S Dose Reader Pro — Industrial Safety & Telemetry Engine
 * Multi-Worker Background Hazard Session Tracker + Zero-Mean Facial Matching
 * Dual-Time Exposure Telemetry (Active Hazard Zone Time vs Full Shift 8h TWA)
 */

document.addEventListener('DOMContentLoaded', () => {
  // ==========================================
  // 1. Application State & Biometric Store
  // ==========================================
  const state = {
    currentScreen: 'scan-screen',
    userRole: 'worker', // 'worker' | 'admin'
    activeWorkerId: null, // Initially null - strictly requires authentic face match
    activeWorkerName: null,
    workerId: null,
    shiftDate: new Date().toISOString().split('T')[0],
    shiftHours: 8.0,       // Full daily shift duration (for 8-hr regulatory TWA)
    activeZoneHours: 8.0,  // Active time inside toxic H2S area for current worker
    faceVerified: false,
    verifiedWorker: null,
    latestResult: null,
    activeStripStream: null,
    activeFaceStream: null,
    activeEnrollStream: null,
    alignmentAnimationFrame: null,
    sampledColors: {
      whiteRef: null,
      greyRef: null,
      redRef: null,
      refStrip: null,
      exposedStrip: null
    },
    // Real Enrolled Face Database
    enrolledFaces: JSON.parse(localStorage.getItem('h2s_enrolled_faces') || '[]'),
    // Multi-Worker Independent Hazard Zone Sessions (persisted in localStorage)
    workerSessions: JSON.parse(localStorage.getItem('h2s_worker_sessions') || '{}'),
    logs: JSON.parse(localStorage.getItem('h2s_dosimeter_logs') || '[]'),
    // IoT Edge-to-Cloud Storage Configuration & Store-and-Forward Outbox
    iotConfig: JSON.parse(localStorage.getItem('h2s_iot_cloud_config') || 'null') || {
      provider: 'ntfy',
      channelId: 'kec-h2s-plant-01',
      customUrl: '',
      deviceId: 'EDGE-GW-' + Math.random().toString(36).substring(2, 6).toUpperCase()
    },
    iotOutbox: JSON.parse(localStorage.getItem('h2s_iot_outbox') || '[]'),
    iotAutoPollInterval: null,
    faceQualityTimer: null,
    enrollQualityTimer: null,
    activeQrStream: null,
    qrScanAnimFrame: null,
    currentQrWorker: null
  };

  localStorage.setItem('h2s_iot_cloud_config', JSON.stringify(state.iotConfig));

  // Starter compliance history
  if (state.logs.length === 0) {
    state.logs = [
      { id: Date.now() - 86400000 * 2, workerId: 'EMP-101', shiftDate: '2026-08-28', shiftHours: 8.0, activeZoneHours: 8.0, dose: '22.4', doseNum: 22.4, twaPpm: '2.80', twaNum: 2.80, zoneConcPpm: '2.80', zoneConcNum: 2.80, status: 'Normal Exposure (< 10 ppm)', statusClass: 'status-safe', scannedAt: '2026-08-28 17:30' },
      { id: Date.now() - 86400000, workerId: 'EMP-101', shiftDate: '2026-08-29', shiftHours: 8.0, activeZoneHours: 2.0, dose: '38.6', doseNum: 38.6, twaPpm: '4.83', twaNum: 4.83, zoneConcPpm: '19.30', zoneConcNum: 19.30, status: '8h Safe • Zone High STEL', statusClass: 'status-warn', scannedAt: '2026-08-29 17:32' },
      { id: Date.now() - 86400000 * 3, workerId: 'EMP-102', shiftDate: '2026-08-27', shiftHours: 8.0, activeZoneHours: 8.0, dose: '92.0', doseNum: 92.0, twaPpm: '11.50', twaNum: 11.50, zoneConcPpm: '11.50', zoneConcNum: 11.50, status: 'Elevated — Monitor', statusClass: 'status-warn', scannedAt: '2026-08-27 18:00' }
    ];
    localStorage.setItem('h2s_dosimeter_logs', JSON.stringify(state.logs));
  }

  // ==========================================
  // MULTI-WORKER INDEPENDENT SESSION MANAGER
  // ==========================================
  function getWorkerSession(workerId, workerName) {
    const idKey = workerId.toUpperCase();
    if (!state.workerSessions[idKey]) {
      state.workerSessions[idKey] = {
        workerId: workerId,
        name: workerName || workerId,
        isInsideZone: false,
        zoneEntryTimestamp: null,
        accumulatedSeconds: 0,
        lastExitTime: 'None'
      };
      localStorage.setItem('h2s_worker_sessions', JSON.stringify(state.workerSessions));
    }
    return state.workerSessions[idKey];
  }

  function saveWorkerSession(workerId, sessionData) {
    const idKey = workerId.toUpperCase();
    state.workerSessions[idKey] = sessionData;
    localStorage.setItem('h2s_worker_sessions', JSON.stringify(state.workerSessions));
  }

  function getWorkerTotalZoneSeconds(session) {
    if (!session) return 0;
    let total = session.accumulatedSeconds || 0;
    if (session.isInsideZone && session.zoneEntryTimestamp) {
      const elapsedSinceEntry = Math.max(0, Math.floor((Date.now() - session.zoneEntryTimestamp) / 1000));
      total += elapsedSinceEntry;
    }
    return total;
  }

  function formatDuration(totalSeconds) {
    const hrs = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;
    return `${String(hrs).padStart(2, '0')}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  }

  // ==========================================
  // ROBUST ELLIPTICAL ZERO-MEAN BIOMETRIC FACE ENGINE (v2 - 128-D)
  // ==========================================
  function analyzeFaceQuality(videoOrCanvas) {
    const srcW = videoOrCanvas.videoWidth || videoOrCanvas.width;
    const srcH = videoOrCanvas.videoHeight || videoOrCanvas.height;
    if (!srcW || !srcH) return { ok: false, reason: 'Initializing camera...' };

    const tempCanvas = document.createElement('canvas');
    const w = 64, h = 80;
    tempCanvas.width = w;
    tempCanvas.height = h;
    const tCtx = tempCanvas.getContext('2d', { willReadFrequently: true });

    const baseDim = Math.min(srcW, srcH);
    const cropW = baseDim * 0.56;
    const cropH = baseDim * 0.70;
    const sx = (srcW - cropW) / 2;
    const sy = (srcH - cropH) / 2;

    tCtx.drawImage(videoOrCanvas, sx, sy, cropW, cropH, 0, 0, w, h);
    const data = tCtx.getImageData(0, 0, w, h).data;

    let sumL = 0, sumL2 = 0, count = 0;
    const cx = w / 2, cy = h / 2, rx = w * 0.45, ry = h * 0.46;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const nx = (x - cx) / rx;
        const ny = (y - cy) / ry;
        if (nx * nx + ny * ny > 1.0) continue;

        const idx = (y * w + x) * 4;
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        sumL += lum;
        sumL2 += lum * lum;
        count++;
      }
    }

    if (count === 0) return { ok: false, reason: 'Frame empty' };
    const meanL = sumL / count;
    const variance = Math.max(0, (sumL2 / count) - (meanL * meanL));
    const stdL = Math.sqrt(variance);

    if (meanL < 22) return { ok: false, reason: 'Too dark — add light' };
    if (meanL > 242) return { ok: false, reason: 'Too bright — reduce glare' };
    if (stdL < 9.0) return { ok: false, reason: 'No face detected in oval' };

    return { ok: true, reason: 'Face Centered ✓ Hold still', meanL, stdL };
  }

  function extractFaceBiometricVector(videoOrCanvas, shiftX = 0, shiftY = 0, scale = 1.0) {
    const normW = 80;
    const normH = 96;
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = normW;
    tempCanvas.height = normH;
    const tCtx = tempCanvas.getContext('2d', { willReadFrequently: true });

    const srcW = videoOrCanvas.videoWidth || videoOrCanvas.width;
    const srcH = videoOrCanvas.videoHeight || videoOrCanvas.height;
    if (!srcW || !srcH) return null;

    // Tight elliptical-proportioned face crop centered inside the reticle
    const baseDim = Math.min(srcW, srcH);
    const cropW = baseDim * 0.56 * scale;
    const cropH = baseDim * 0.70 * scale;
    const sx = Math.max(0, Math.min(srcW - cropW, (srcW - cropW) / 2 + shiftX * cropW));
    const sy = Math.max(0, Math.min(srcH - cropH, (srcH - cropH) / 2 + shiftY * cropH));

    tCtx.drawImage(videoOrCanvas, sx, sy, cropW, cropH, 0, 0, normW, normH);

    const imgData = tCtx.getImageData(0, 0, normW, normH);
    const data = imgData.data;

    // Build elliptical face mask & percentile contrast stretching inside face oval
    const cx = normW / 2;
    const cy = normH / 2;
    const rx = normW * 0.46;
    const ry = normH * 0.46;
    const mask = new Uint8Array(normW * normH);
    const lumArr = new Float32Array(normW * normH);
    const rgArr = new Float32Array(normW * normH);
    const gbArr = new Float32Array(normW * normH);
    const insideLums = [];

    for (let y = 0; y < normH; y++) {
      for (let x = 0; x < normW; x++) {
        const pos = y * normW + x;
        const nx = (x - cx) / rx;
        const ny = (y - cy) / ry;
        if (nx * nx + ny * ny <= 1.0) {
          mask[pos] = 1;
          const idx = pos * 4;
          const r = data[idx], g = data[idx + 1], b = data[idx + 2];
          const l = 0.299 * r + 0.587 * g + 0.114 * b;
          lumArr[pos] = l;
          rgArr[pos] = r - g;
          gbArr[pos] = g - b;
          insideLums.push(l);
        }
      }
    }

    if (insideLums.length < 100) return null;

    // Percentile contrast stretch (5th to 95th) for lighting invariance
    insideLums.sort((a, b) => a - b);
    const pLow = insideLums[Math.floor(insideLums.length * 0.05)];
    const pHigh = insideLums[Math.floor(insideLums.length * 0.95)];
    const span = Math.max(15, pHigh - pLow);

    for (let i = 0; i < lumArr.length; i++) {
      if (mask[i]) {
        lumArr[i] = Math.max(0, Math.min(255, ((lumArr[i] - pLow) / span) * 255));
      }
    }

    // 1. 8x8 elliptical-masked spatial luminance grid (64 dims)
    const grid = 8;
    const blockW = normW / grid;
    const blockH = normH / grid;
    const rawLum = [];
    let sumLum = 0;

    for (let gy = 0; gy < grid; gy++) {
      for (let gx = 0; gx < grid; gx++) {
        let blockL = 0, count = 0;
        const startX = Math.floor(gx * blockW), endX = Math.floor((gx + 1) * blockW);
        const startY = Math.floor(gy * blockH), endY = Math.floor((gy + 1) * blockH);

        for (let y = startY; y < endY; y++) {
          for (let x = startX; x < endX; x++) {
            const pos = y * normW + x;
            if (mask[pos]) {
              blockL += lumArr[pos];
              count++;
            }
          }
        }
        const avgVal = count > 0 ? (blockL / count) : 128;
        rawLum.push({ val: avgVal, active: count > 0 });
        if (count > 0) sumLum += avgVal;
      }
    }

    const activeCount = rawLum.filter(c => c.active).length || 1;
    const meanLum = sumLum / activeCount;
    let varLum = 0;
    const zeroMeanLum = rawLum.map(c => {
      const diff = c.active ? (c.val - meanLum) : 0;
      varLum += diff * diff;
      return diff;
    });
    const stdLum = Math.sqrt(varLum / activeCount) || 1;
    const normalizedLum = zeroMeanLum.map(v => v / stdLum);

    // 2. 4x4 Directional Sobel Gradients (32 dims) + 4x4 Zero-Mean Chromatic R-G/G-B (32 dims)
    const gradGrid = 4;
    const gBlockW = normW / gradGrid;
    const gBlockH = normH / gradGrid;
    const gradientFeatures = [];
    const chromaRG = [];
    const chromaGB = [];

    for (let gy = 0; gy < gradGrid; gy++) {
      for (let gx = 0; gx < gradGrid; gx++) {
        let dxSum = 0, dySum = 0, rgSum = 0, gbSum = 0, gCount = 0;
        const startX = Math.max(1, Math.floor(gx * gBlockW));
        const endX = Math.min(normW - 2, Math.floor((gx + 1) * gBlockW));
        const startY = Math.max(1, Math.floor(gy * gBlockH));
        const endY = Math.min(normH - 2, Math.floor((gy + 1) * gBlockH));

        for (let y = startY; y < endY; y += 2) {
          for (let x = startX; x < endX; x += 2) {
            const pos = y * normW + x;
            if (!mask[pos]) continue;

            dxSum += (lumArr[pos + 1] - lumArr[pos - 1]);
            dySum += (lumArr[pos + normW] - lumArr[pos - normW]);
            rgSum += rgArr[pos];
            gbSum += gbArr[pos];
            gCount++;
          }
        }

        gradientFeatures.push(gCount > 0 ? (dxSum / gCount) / 80.0 : 0);
        gradientFeatures.push(gCount > 0 ? (dySum / gCount) / 80.0 : 0);
        chromaRG.push(gCount > 0 ? (rgSum / gCount) : 0);
        chromaGB.push(gCount > 0 ? (gbSum / gCount) : 0);
      }
    }

    // Zero-mean normalize chromatic arrays so warm/cool room tint cancels out
    const normZeroMean = (arr) => {
      const m = arr.reduce((a, b) => a + b, 0) / arr.length;
      const centered = arr.map(v => v - m);
      const sd = Math.sqrt(centered.reduce((a, b) => a + b * b, 0) / arr.length) || 1;
      return centered.map(v => v / sd);
    };

    const fullVector = normalizedLum
      .concat(gradientFeatures)
      .concat(normZeroMean(chromaRG))
      .concat(normZeroMean(chromaGB));

    let norm = 0;
    for (let i = 0; i < fullVector.length; i++) norm += fullVector[i] * fullVector[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < fullVector.length; i++) fullVector[i] /= norm;

    return fullVector;
  }

  // Backward-compatible 96-D extractor for legacy enrolled profiles already saved in localStorage
  function extractLegacyFaceVector96(videoOrCanvas) {
    const tempCanvas = document.createElement('canvas');
    const normSize = 80;
    tempCanvas.width = normSize;
    tempCanvas.height = normSize;
    const tCtx = tempCanvas.getContext('2d', { willReadFrequently: true });

    const srcW = videoOrCanvas.videoWidth || videoOrCanvas.width;
    const srcH = videoOrCanvas.videoHeight || videoOrCanvas.height;
    if (!srcW || !srcH) return null;

    const cropDim = Math.min(srcW, srcH) * 0.70;
    const sx = (srcW - cropDim) / 2;
    const sy = (srcH - cropDim) / 2;
    tCtx.drawImage(videoOrCanvas, sx, sy, cropDim, cropDim, 0, 0, normSize, normSize);

    const data = tCtx.getImageData(0, 0, normSize, normSize).data;
    const grid = 8, blockSize = normSize / grid, rawLum = [];
    let sumLum = 0;

    for (let gy = 0; gy < grid; gy++) {
      for (let gx = 0; gx < grid; gx++) {
        let blockL = 0, count = 0;
        for (let y = Math.floor(gy * blockSize); y < Math.floor((gy + 1) * blockSize); y++) {
          for (let x = Math.floor(gx * blockSize); x < Math.floor((gx + 1) * blockSize); x++) {
            const idx = (y * normSize + x) * 4;
            blockL += 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
            count++;
          }
        }
        const avgVal = count > 0 ? (blockL / count) : 128;
        rawLum.push(avgVal);
        sumLum += avgVal;
      }
    }

    const mean = sumLum / rawLum.length;
    let variance = 0;
    const zeroMeanLum = rawLum.map(v => { const d = v - mean; variance += d * d; return d; });
    const stdDev = Math.sqrt(variance / rawLum.length) || 1;
    const normalizedLum = zeroMeanLum.map(val => val / stdDev);

    const gradGrid = 4, gBlock = normSize / gradGrid, gradientFeatures = [];
    for (let gy = 0; gy < gradGrid; gy++) {
      for (let gx = 0; gx < gradGrid; gx++) {
        let dxSum = 0, dySum = 0, gCount = 0;
        for (let y = Math.floor(gy * gBlock) + 1; y < Math.floor((gy + 1) * gBlock) - 1; y += 2) {
          for (let x = Math.floor(gx * gBlock) + 1; x < Math.floor((gx + 1) * gBlock) - 1; x += 2) {
            const idxR = (y * normSize + (x + 1)) * 4, idxL = (y * normSize + (x - 1)) * 4;
            const idxD = ((y + 1) * normSize + x) * 4, idxU = ((y - 1) * normSize + x) * 4;
            const lumR = 0.299 * data[idxR] + 0.587 * data[idxR+1] + 0.114 * data[idxR+2];
            const lumL = 0.299 * data[idxL] + 0.587 * data[idxL+1] + 0.114 * data[idxL+2];
            const lumD = 0.299 * data[idxD] + 0.587 * data[idxD+1] + 0.114 * data[idxD+2];
            const lumU = 0.299 * data[idxU] + 0.587 * data[idxU+1] + 0.114 * data[idxU+2];
            dxSum += (lumR - lumL); dySum += (lumD - lumU); gCount++;
          }
        }
        gradientFeatures.push(gCount > 0 ? (dxSum / gCount) / 100.0 : 0);
        gradientFeatures.push(gCount > 0 ? (dySum / gCount) / 100.0 : 0);
      }
    }

    const fullVector = normalizedLum.concat(gradientFeatures);
    let norm = Math.sqrt(fullVector.reduce((s, v) => s + v * v, 0)) || 1;
    return fullVector.map(v => v / norm);
  }

  function computeZeroMeanCorrelation(vecA, vecB) {
    if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
    let dot = 0;
    for (let i = 0; i < vecA.length; i++) {
      dot += vecA[i] * vecB[i];
    }
    return Math.max(0, Math.min(100, dot * 100));
  }

  function updateEnrolledBadgeUI() {
    const count = state.enrolledFaces.length;
    const dbFaceCount = document.getElementById('dbFaceCount');
    if (dbFaceCount) dbFaceCount.textContent = count;

    if (count > 0 && !state.faceVerified) {
      const names = state.enrolledFaces.map(f => f.name || f.workerId).join(', ');
      if (displayWorkerSub) {
        displayWorkerSub.textContent = `Enrolled: ${names}. Scan face to unlock.`;
      }
    }
  }

  // ==========================================
  // PHYSICAL CARD GEOMETRY SPECIFICATIONS
  // ==========================================
  const ZONES = {
    whiteRef:     { xPct: [0.18, 0.30], yPct: [0.08, 0.44], name: "WHITE", color: "#06B6D4" },
    greyRef:      { xPct: [0.32, 0.43], yPct: [0.08, 0.44], name: "GREY",  color: "#A855F7" },
    redRef:       { xPct: [0.45, 0.55], yPct: [0.08, 0.44], name: "RED",   color: "#F43F5E" },
    refStrip:     { xPct: [0.58, 0.94], yPct: [0.08, 0.44], name: "REF STRIP", color: "#10B981" },
    exposedStrip: { xPct: [0.06, 0.94], yPct: [0.52, 0.92], name: "EXPOSED STRIP", color: "#F59E0B" }
  };

  function getOuterCardRect(frameWidth, frameHeight) {
    let cardWidth = Math.round(frameWidth * 0.86);
    let cardHeight = Math.round(cardWidth / 2.1);

    if (cardHeight > frameHeight * 0.72) {
      cardHeight = Math.round(frameHeight * 0.72);
      cardWidth = Math.round(cardHeight * 2.1);
    }

    const cardX = Math.round((frameWidth - cardWidth) / 2);
    const cardY = Math.round((frameHeight - cardHeight) / 2);

    return { x: cardX, y: cardY, width: cardWidth, height: cardHeight };
  }

  function getZonePixels(zone, outerRect) {
    return {
      x: outerRect.x + zone.xPct[0] * outerRect.width,
      y: outerRect.y + zone.yPct[0] * outerRect.height,
      w: (zone.xPct[1] - zone.xPct[0]) * outerRect.width,
      h: (zone.yPct[1] - zone.yPct[0]) * outerRect.height
    };
  }

  function getAverageRGBFromZone(canvasCtx, zoneRect) {
    const startX = Math.max(0, Math.round(zoneRect.x));
    const startY = Math.max(0, Math.round(zoneRect.y));
    const width = Math.min(canvasCtx.canvas.width - startX, Math.round(zoneRect.w));
    const height = Math.min(canvasCtx.canvas.height - startY, Math.round(zoneRect.h));

    if (width <= 0 || height <= 0) return { r: 0, g: 0, b: 0 };

    const imgData = canvasCtx.getImageData(startX, startY, width, height);
    const data = imgData.data;
    let rSum = 0, gSum = 0, bSum = 0, count = 0;

    const step = (width * height > 4000) ? 2 : 1;
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        const idx = (y * width + x) * 4;
        rSum += data[idx];
        gSum += data[idx + 1];
        bSum += data[idx + 2];
        count++;
      }
    }

    return {
      r: count > 0 ? Math.round(rSum / count) : 0,
      g: count > 0 ? Math.round(gSum / count) : 0,
      b: count > 0 ? Math.round(bSum / count) : 0
    };
  }

  // Header Elements
  const headerRoleTag = document.getElementById('headerRoleTag');
  const headerRoleText = document.getElementById('headerRoleText');
  const adminPortalToggleBtn = document.getElementById('adminPortalToggleBtn');
  const headerEnrollFaceBtn = document.getElementById('headerEnrollFaceBtn');
  const adminLoginModal = document.getElementById('adminLoginModal');
  const closeAdminModalBtn = document.getElementById('closeAdminModalBtn');
  const adminPinInput = document.getElementById('adminPinInput');
  const submitAdminPinBtn = document.getElementById('submitAdminPinBtn');
  const adminPinErrorMsg = document.getElementById('adminPinErrorMsg');

  // Screen 1 DOM Elements
  const displayWorkerName = document.getElementById('displayWorkerName');
  const displayWorkerSub = document.getElementById('displayWorkerSub');
  const workerAvatarBox = document.getElementById('workerAvatarBox');
  const stripLockStatusTag = document.getElementById('stripLockStatusTag');
  const stripScanControls = document.getElementById('stripScanControls');
  const stripDropzoneText = document.getElementById('stripDropzoneText');

  const openEnrollFaceBtn = document.getElementById('openEnrollFaceBtn');
  const startLiveFaceScanBtn = document.getElementById('startLiveFaceScanBtn');
  const openAllWorkerQrBtn = document.getElementById('openAllWorkerQrBtn');
  const startLiveQrScanBtn = document.getElementById('startLiveQrScanBtn');
  const clearEnrolledFacesBtn = document.getElementById('clearEnrolledFacesBtn');

  // Worker Separate QR Badge & Live QR Scanner Modal Elements
  const workerQrModal = document.getElementById('workerQrModal');
  const closeWorkerQrModalBtn = document.getElementById('closeWorkerQrModalBtn');
  const qrWorkerSelectorRow = document.getElementById('qrWorkerSelectorRow');
  const qrBadgeAvatar = document.getElementById('qrBadgeAvatar');
  const qrBadgeWorkerTitle = document.getElementById('qrBadgeWorkerTitle');
  const workerQrContainer = document.getElementById('workerQrContainer');
  const qrBadgeTokenSub = document.getElementById('qrBadgeTokenSub');
  const downloadWorkerQrBtn = document.getElementById('downloadWorkerQrBtn');
  const enrollAnotherForQrBtn = document.getElementById('enrollAnotherForQrBtn');

  const liveQrScanModal = document.getElementById('liveQrScanModal');
  const closeLiveQrScanBtn = document.getElementById('closeLiveQrScanBtn');
  const cancelLiveQrScanBtn = document.getElementById('cancelLiveQrScanBtn');
  const qrVideoFeed = document.getElementById('qrVideoFeed');
  const qrScanCanvas = document.getElementById('qrScanCanvas');
  const qrScanStatusText = document.getElementById('qrScanStatusText');

  const zoneTrackerCardTitle = document.getElementById('zoneTrackerCardTitle');
  const shiftHoursInput = document.getElementById('shiftHoursInput');
  const activeZoneHoursInput = document.getElementById('activeZoneHoursInput');
  const zoneLiveBadge = document.getElementById('zoneLiveBadge');
  const zoneStatusIndicator = document.getElementById('zoneStatusIndicator');
  const zoneTimerLabel = document.getElementById('zoneTimerLabel');
  const zoneTimerClock = document.getElementById('zoneTimerClock');
  const zoneTimestampMeta = document.getElementById('zoneTimestampMeta');
  const zoneToggleBtn = document.getElementById('zoneToggleBtn');
  const zoneToggleBtnText = document.getElementById('zoneToggleBtnText');
  const workerRosterList = document.getElementById('workerRosterList');

  const fileInput = document.getElementById('fileInput');
  const demoSampleBtn = document.getElementById('demoSampleBtn');

  // Biometric Face Verification Modal Elements
  const liveFaceModal = document.getElementById('liveFaceModal');
  const closeLiveFaceBtn = document.getElementById('closeLiveFaceBtn');
  const faceVideoFeed = document.getElementById('faceVideoFeed');
  const faceScanStatusMsg = document.getElementById('faceScanStatusMsg');
  const faceConfidenceVal = document.getElementById('faceConfidenceVal');
  const faceConfidenceFill = document.getElementById('faceConfidenceFill');
  const faceCaptureVerifyBtn = document.getElementById('faceCaptureVerifyBtn');
  const verifyFaceReticle = document.getElementById('verifyFaceReticle');
  const verifyLiveQualityPill = document.getElementById('verifyLiveQualityPill');

  // Face ID Enrollment Modal Elements
  const enrollFaceModal = document.getElementById('enrollFaceModal');
  const closeEnrollModalBtn = document.getElementById('closeEnrollModalBtn');
  const enrollWorkerIdInput = document.getElementById('enrollWorkerIdInput');
  const enrollWorkerNameInput = document.getElementById('enrollWorkerNameInput');
  const enrollVideoFeed = document.getElementById('enrollVideoFeed');
  const enrollCaptureCanvas = document.getElementById('enrollCaptureCanvas');
  const saveEnrollFaceBtn = document.getElementById('saveEnrollFaceBtn');
  const enrollFaceReticle = document.getElementById('enrollFaceReticle');
  const enrollLiveQualityPill = document.getElementById('enrollLiveQualityPill');

  // IoT Cloud Storage & Control Room DOM Elements
  const iotStatusDot = document.getElementById('iotStatusDot');
  const iotStatusTitle = document.getElementById('iotStatusTitle');
  const iotStatusSub = document.getElementById('iotStatusSub');
  const quickSyncCloudBtn = document.getElementById('quickSyncCloudBtn');
  const openCloudConfigBtn = document.getElementById('openCloudConfigBtn');
  const cloudBadgeTag = document.getElementById('cloudBadgeTag');
  const cloudChannelDisplay = document.getElementById('cloudChannelDisplay');
  const cloudOutboxCount = document.getElementById('cloudOutboxCount');
  const cloudFlushCount = document.getElementById('cloudFlushCount');
  const cloudPullNowBtn = document.getElementById('cloudPullNowBtn');
  const cloudFlushOutboxBtn = document.getElementById('cloudFlushOutboxBtn');
  const cloudAutoPollToggle = document.getElementById('cloudAutoPollToggle');
  const dashCloudConfigBtn = document.getElementById('dashCloudConfigBtn');

  const cloudConfigModal = document.getElementById('cloudConfigModal');
  const closeCloudConfigBtn = document.getElementById('closeCloudConfigBtn');
  const cancelCloudConfigBtn = document.getElementById('cancelCloudConfigBtn');
  const saveCloudConfigBtn = document.getElementById('saveCloudConfigBtn');
  const cloudProviderSelect = document.getElementById('cloudProviderSelect');
  const cloudChannelField = document.getElementById('cloudChannelField');
  const cloudChannelInput = document.getElementById('cloudChannelInput');
  const cloudCustomUrlField = document.getElementById('cloudCustomUrlField');
  const cloudCustomUrlInput = document.getElementById('cloudCustomUrlInput');
  const cloudDeviceIdLabel = document.getElementById('cloudDeviceIdLabel');
  const cloudExternalViewerLink = document.getElementById('cloudExternalViewerLink');

  // Screen 2 Alignment Camera & Review Elements
  const liveAlignmentSection = document.getElementById('liveAlignmentSection');
  const capturedReviewSection = document.getElementById('capturedReviewSection');
  const stripVideoFeed = document.getElementById('stripVideoFeed');
  const alignmentOverlayCanvas = document.getElementById('alignmentOverlayCanvas');
  const overlayCtx = alignmentOverlayCanvas ? alignmentOverlayCanvas.getContext('2d') : null;

  const captureStripBtn = document.getElementById('captureStripBtn');
  const liveDemoSampleBtn = document.getElementById('liveDemoSampleBtn');
  const retakePhotoBtn = document.getElementById('retakePhotoBtn');
  const computeDoseBtn = document.getElementById('computeDoseBtn');
  const photoCanvas = document.getElementById('photoCanvas');
  const photoCtx = photoCanvas ? photoCanvas.getContext('2d', { willReadFrequently: true }) : null;

  const readoutWhite = document.getElementById('readoutWhite');
  const readoutGrey = document.getElementById('readoutGrey');
  const readoutRed = document.getElementById('readoutRed');
  const readoutRefStrip = document.getElementById('readoutRefStrip');
  const readoutStrip = document.getElementById('readoutStrip');

  // Screen 3 Result Elements (Tri-Metric Cockpit)
  const resultDoseVal = document.getElementById('resultDoseVal');
  const resultTwaVal = document.getElementById('resultTwaVal');
  const resultZoneConcVal = document.getElementById('resultZoneConcVal');
  const resultShiftHoursLabel = document.getElementById('resultShiftHoursLabel');
  const resultActiveHoursLabel = document.getElementById('resultActiveHoursLabel');
  const resultStatusBadge = document.getElementById('resultStatusBadge');
  const resultZoneStatusBadge = document.getElementById('resultZoneStatusBadge');
  const resultZoneHoursInput = document.getElementById('resultZoneHoursInput');
  const resultZoneBtns = document.querySelectorAll('.result-zone-btn');

  const rawSwatch = document.getElementById('rawSwatch');
  const correctedSwatch = document.getElementById('correctedSwatch');
  const rawRgbText = document.getElementById('rawRgbText');
  const correctedRgbText = document.getElementById('correctedRgbText');
  const resultCurveChartContainer = document.getElementById('resultCurveChartContainer');

  // Screen 4 Audit & Privacy Elements
  const workerPrivacyBanner = document.getElementById('workerPrivacyBanner');
  const privacyWorkerIdText = document.getElementById('privacyWorkerIdText');
  const adminMasterBanner = document.getElementById('adminMasterBanner');
  const exitAdminModeBtn = document.getElementById('exitAdminModeBtn');
  const logSearchInput = document.getElementById('logSearchInput');
  const logTableBody = document.getElementById('logTableBody');
  const exportCsvBtn = document.getElementById('exportCsvBtn');
  const exportCsvBtnText = document.getElementById('exportCsvBtnText');
  const clearLogBtn = document.getElementById('clearLogBtn');
  const statTotal = document.getElementById('statTotal');
  const statTotalLabel = document.getElementById('statTotalLabel');
  const statNormal = document.getElementById('statNormal');
  const statElevatedHigh = document.getElementById('statElevatedHigh');

  updateEnrolledBadgeUI();
  updateRoleUI();
  updateIoTStatusUI();

  // ==========================================
  // IOT CLOUD STORAGE & STORE-AND-FORWARD ENGINE
  // ==========================================
  const iotBroadcastChannel = (typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('h2s_iot_bus') : null;
  if (iotBroadcastChannel) {
    iotBroadcastChannel.onmessage = (ev) => {
      if (ev.data && ev.data.packet) {
        mergeRemotePacketIntoState(ev.data.packet);
      }
    };
  }

  function updateIoTStatusUI(syncingNow = false) {
    const outboxLen = state.iotOutbox.length;
    const isOnline = navigator.onLine;
    const cfg = state.iotConfig;
    const targetLabel = cfg.provider === 'firebase' ? 'Firebase/REST DB' : cfg.channelId;

    if (cloudChannelDisplay) cloudChannelDisplay.textContent = targetLabel;
    if (cloudOutboxCount) cloudOutboxCount.textContent = outboxLen;
    if (cloudFlushCount) cloudFlushCount.textContent = outboxLen;

    if (iotStatusDot) {
      iotStatusDot.className = 'iot-dot ' + (syncingNow ? 'dot-syncing' : (isOnline && outboxLen === 0 ? 'dot-online' : 'dot-offline'));
    }

    if (iotStatusTitle) {
      if (syncingNow) {
        iotStatusTitle.textContent = '☁️ Syncing Telemetry to Cloud...';
      } else if (!isOnline) {
        iotStatusTitle.textContent = '📡 Offline Edge Mode (Store-and-Forward)';
      } else if (outboxLen > 0) {
        iotStatusTitle.textContent = `⏳ ${outboxLen} Telemetry Packet(s) Queued`;
      } else {
        iotStatusTitle.textContent = '☁️ IoT Cloud Connected & Synced';
      }
    }

    if (iotStatusSub) {
      iotStatusSub.textContent = `Channel: ${targetLabel} • Outbox: ${outboxLen}`;
    }

    if (cloudBadgeTag) {
      if (!isOnline) {
        cloudBadgeTag.textContent = '● Offline Buffer';
        cloudBadgeTag.style.background = 'var(--color-amber-light)';
        cloudBadgeTag.style.color = 'var(--color-amber)';
        cloudBadgeTag.style.borderColor = 'var(--color-amber-border)';
      } else if (outboxLen > 0) {
        cloudBadgeTag.textContent = `⏳ ${outboxLen} Pending`;
        cloudBadgeTag.style.background = 'var(--color-amber-light)';
        cloudBadgeTag.style.color = 'var(--color-amber)';
        cloudBadgeTag.style.borderColor = 'var(--color-amber-border)';
      } else {
        cloudBadgeTag.textContent = '● Cloud Synced';
        cloudBadgeTag.style.background = 'var(--color-emerald-light)';
        cloudBadgeTag.style.color = 'var(--color-emerald)';
        cloudBadgeTag.style.borderColor = 'var(--color-emerald-border)';
      }
    }
  }

  function buildIoTPacket(eventType, payload) {
    return Object.assign({
      packetId: 'PKT-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
      deviceId: state.iotConfig.deviceId,
      channelId: state.iotConfig.channelId,
      eventType,
      createdAtIso: new Date().toISOString()
    }, payload);
  }

  function enqueueAndSyncIoTEvent(eventType, payload) {
    const packet = buildIoTPacket(eventType, payload);
    state.iotOutbox.push(packet);
    localStorage.setItem('h2s_iot_outbox', JSON.stringify(state.iotOutbox));

    if (iotBroadcastChannel) {
      iotBroadcastChannel.postMessage({ packet });
    }

    updateIoTStatusUI();
    flushIoTOutbox();
    return packet;
  }

  async function postPacketToCloud(packet) {
    const cfg = state.iotConfig;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      let url = '';
      let options = { method: 'POST', body: JSON.stringify(packet), signal: controller.signal };

      if (cfg.provider === 'firebase' && cfg.customUrl && cfg.customUrl.trim()) {
        url = cfg.customUrl.trim();
        options.headers = { 'Content-Type': 'application/json' };
      } else {
        const cleanChannel = (cfg.channelId || 'kec-h2s-plant-01').replace(/[^a-zA-Z0-9_-]/g, '');
        url = `https://ntfy.sh/${encodeURIComponent(cleanChannel)}`;
        // Plain text JSON body avoids CORS preflight issues while preserving full structured JSON
        options.headers = { 'Content-Type': 'text/plain;charset=UTF-8' };
      }

      const resp = await fetch(url, options);
      clearTimeout(timeoutId);
      return resp.ok;
    } catch (err) {
      clearTimeout(timeoutId);
      console.warn('[IoT Cloud Sync] Queued in offline outbox:', err.message || err);
      return false;
    }
  }

  async function flushIoTOutbox(showFeedback = false) {
    if (state.iotOutbox.length === 0) {
      updateIoTStatusUI();
      if (showFeedback) alert('✅ All IoT telemetry packets are already synced to Cloud Storage!');
      return;
    }

    if (!navigator.onLine) {
      updateIoTStatusUI();
      if (showFeedback) alert(`📡 Device is currently OFFLINE.\n\n${state.iotOutbox.length} packet(s) remain safely buffered in Edge Store-and-Forward Outbox and will auto-sync when internet returns.`);
      return;
    }

    updateIoTStatusUI(true);
    const remaining = [];
    let syncedCount = 0;

    for (const pkt of state.iotOutbox) {
      const ok = await postPacketToCloud(pkt);
      if (ok) {
        syncedCount++;
        const matchingLog = state.logs.find(l => l.packetId === pkt.packetId || l.id === pkt.logId);
        if (matchingLog) matchingLog.cloudSynced = true;
      } else {
        remaining.push(pkt);
      }
    }

    state.iotOutbox = remaining;
    localStorage.setItem('h2s_iot_outbox', JSON.stringify(state.iotOutbox));
    localStorage.setItem('h2s_dosimeter_logs', JSON.stringify(state.logs));
    updateIoTStatusUI(false);
    renderDashboard();

    if (showFeedback) {
      if (remaining.length === 0) {
        alert(`☁️ CLOUD SYNC COMPLETE!\n\nSuccessfully pushed ${syncedCount} telemetry packet(s) to Cloud Storage (${state.iotConfig.provider === 'firebase' ? 'Firebase/REST' : state.iotConfig.channelId}).`);
      } else {
        alert(`⚠️ Synced ${syncedCount} packet(s), ${remaining.length} packet(s) could not reach the cloud endpoint and remain queued safely.`);
      }
    }
  }

  function mergeRemotePacketIntoState(packet) {
    if (!packet || !packet.eventType || !packet.workerId) return false;
    let changed = false;

    if (packet.eventType === 'STRIP_SCAN' || packet.eventType === 'STEL_ALERT') {
      const exists = state.logs.some(l => (packet.packetId && l.packetId === packet.packetId) || (packet.logId && l.id === packet.logId));
      if (!exists) {
        state.logs.unshift({
          id: packet.logId || Date.now(),
          packetId: packet.packetId,
          workerId: packet.workerId,
          shiftDate: packet.shiftDate || new Date().toISOString().split('T')[0],
          shiftHours: packet.shiftHours || 8.0,
          activeZoneHours: packet.activeZoneHours || 8.0,
          dose: String(packet.dose || '0.0'),
          doseNum: parseFloat(packet.doseNum || packet.dose || 0),
          twaPpm: String(packet.twaPpm || '0.00'),
          twaNum: parseFloat(packet.twaNum || packet.twaPpm || 0),
          zoneConcPpm: String(packet.zoneConcPpm || '0.00'),
          zoneConcNum: parseFloat(packet.zoneConcNum || packet.zoneConcPpm || 0),
          status: packet.status || 'Synced from Cloud',
          statusClass: packet.statusClass || 'status-safe',
          scannedAt: packet.scannedAt || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          cloudSynced: true
        });
        localStorage.setItem('h2s_dosimeter_logs', JSON.stringify(state.logs));
        changed = true;
      }
    } else if (packet.eventType === 'ZONE_CHECKIN' || packet.eventType === 'ZONE_CHECKOUT') {
      if (packet.deviceId !== state.iotConfig.deviceId) {
        const session = getWorkerSession(packet.workerId, packet.workerName || packet.workerId);
        if (!session.lastPacketId || session.lastPacketId !== packet.packetId) {
          session.isInsideZone = (packet.eventType === 'ZONE_CHECKIN');
          session.zoneEntryTimestamp = packet.zoneEntryTimestamp || (session.isInsideZone ? Date.now() : null);
          if (typeof packet.accumulatedSeconds === 'number') session.accumulatedSeconds = packet.accumulatedSeconds;
          if (packet.lastExitTime) session.lastExitTime = packet.lastExitTime;
          session.lastPacketId = packet.packetId;
          saveWorkerSession(packet.workerId, session);
          changed = true;
        }
      }
    }

    if (changed) {
      renderDashboard();
      renderMultiWorkerRoster();
    }
    return changed;
  }

  async function pullFromCloudStorage(showFeedback = false) {
    if (!navigator.onLine) {
      if (showFeedback) alert('📡 Offline: Cannot fetch remote cloud feed without internet.');
      return;
    }

    const cfg = state.iotConfig;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    let mergedCount = 0;

    try {
      updateIoTStatusUI(true);
      if (cfg.provider === 'firebase' && cfg.customUrl && cfg.customUrl.trim()) {
        const resp = await fetch(cfg.customUrl.trim(), { signal: controller.signal });
        clearTimeout(timeoutId);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const jsonObj = await resp.json();
        if (jsonObj && typeof jsonObj === 'object') {
          Object.values(jsonObj).forEach(pkt => {
            if (mergeRemotePacketIntoState(pkt)) mergedCount++;
          });
        }
      } else {
        const cleanChannel = (cfg.channelId || 'kec-h2s-plant-01').replace(/[^a-zA-Z0-9_-]/g, '');
        const resp = await fetch(`https://ntfy.sh/${encodeURIComponent(cleanChannel)}/json?poll=1&since=12h`, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        const lines = text.trim().split('\n');
        lines.forEach(line => {
          if (!line) return;
          try {
            const msg = JSON.parse(line);
            if (msg && msg.event === 'message' && msg.message) {
              const pkt = JSON.parse(msg.message);
              if (mergeRemotePacketIntoState(pkt)) mergedCount++;
            }
          } catch (_) { /* ignore non-JSON stream events */ }
        });
      }

      updateIoTStatusUI(false);
      if (showFeedback) {
        alert(`☁️ Cloud Feed Checked!\n\nNew remote worker packets synced: ${mergedCount}`);
      }
    } catch (err) {
      clearTimeout(timeoutId);
      updateIoTStatusUI(false);
      if (showFeedback) {
        alert(`⚠️ Cloud fetch failed: ${err.message || err}\nLocal offline records remain intact.`);
      }
    }
  }

  function openCloudConfigModal() {
    if (!cloudConfigModal) return;
    if (cloudProviderSelect) cloudProviderSelect.value = state.iotConfig.provider || 'ntfy';
    if (cloudChannelInput) cloudChannelInput.value = state.iotConfig.channelId || 'kec-h2s-plant-01';
    if (cloudCustomUrlInput) cloudCustomUrlInput.value = state.iotConfig.customUrl || '';
    if (cloudDeviceIdLabel) cloudDeviceIdLabel.textContent = state.iotConfig.deviceId;
    toggleCloudProviderFields();
    cloudConfigModal.style.display = 'flex';
  }

  function toggleCloudProviderFields() {
    const provider = cloudProviderSelect ? cloudProviderSelect.value : 'ntfy';
    const isFirebase = provider === 'firebase';
    if (cloudChannelField) cloudChannelField.style.display = isFirebase ? 'none' : 'flex';
    if (cloudCustomUrlField) cloudCustomUrlField.style.display = isFirebase ? 'flex' : 'none';
    if (cloudExternalViewerLink) {
      const ch = (cloudChannelInput ? cloudChannelInput.value : state.iotConfig.channelId) || 'kec-h2s-plant-01';
      cloudExternalViewerLink.href = isFirebase ? (cloudCustomUrlInput ? cloudCustomUrlInput.value || '#' : '#') : `https://ntfy.sh/${encodeURIComponent(ch)}`;
    }
  }

  if (cloudProviderSelect) cloudProviderSelect.addEventListener('change', toggleCloudProviderFields);
  if (cloudChannelInput) cloudChannelInput.addEventListener('input', toggleCloudProviderFields);
  if (openCloudConfigBtn) openCloudConfigBtn.addEventListener('click', openCloudConfigModal);
  if (dashCloudConfigBtn) dashCloudConfigBtn.addEventListener('click', openCloudConfigModal);
  if (closeCloudConfigBtn) closeCloudConfigBtn.addEventListener('click', () => { cloudConfigModal.style.display = 'none'; });
  if (cancelCloudConfigBtn) cancelCloudConfigBtn.addEventListener('click', () => { cloudConfigModal.style.display = 'none'; });

  if (saveCloudConfigBtn) {
    saveCloudConfigBtn.addEventListener('click', () => {
      state.iotConfig.provider = cloudProviderSelect ? cloudProviderSelect.value : 'ntfy';
      state.iotConfig.channelId = (cloudChannelInput ? cloudChannelInput.value.trim() : '') || 'kec-h2s-plant-01';
      state.iotConfig.customUrl = cloudCustomUrlInput ? cloudCustomUrlInput.value.trim() : '';
      localStorage.setItem('h2s_iot_cloud_config', JSON.stringify(state.iotConfig));
      cloudConfigModal.style.display = 'none';
      updateIoTStatusUI();
      flushIoTOutbox(false);
      pullFromCloudStorage(true);
    });
  }

  if (quickSyncCloudBtn) quickSyncCloudBtn.addEventListener('click', () => flushIoTOutbox(true));
  if (cloudFlushOutboxBtn) cloudFlushOutboxBtn.addEventListener('click', () => flushIoTOutbox(true));
  if (cloudPullNowBtn) cloudPullNowBtn.addEventListener('click', () => pullFromCloudStorage(true));

  if (cloudAutoPollToggle) {
    cloudAutoPollToggle.addEventListener('change', (e) => {
      if (e.target.checked) {
        pullFromCloudStorage(false);
        if (state.iotAutoPollInterval) clearInterval(state.iotAutoPollInterval);
        state.iotAutoPollInterval = setInterval(() => {
          flushIoTOutbox(false);
          pullFromCloudStorage(false);
        }, 5000);
      } else {
        if (state.iotAutoPollInterval) {
          clearInterval(state.iotAutoPollInterval);
          state.iotAutoPollInterval = null;
        }
      }
    });
  }

  window.addEventListener('online', () => {
    updateIoTStatusUI();
    flushIoTOutbox(false);
  });
  window.addEventListener('offline', () => updateIoTStatusUI());

  // ==========================================
  // REAL-TIME GLOBAL BACKGROUND MULTI-WORKER TICKER
  // ==========================================
  setInterval(runGlobalWorkerSessionTicker, 1000);

  function runGlobalWorkerSessionTicker() {
    // 1. Update the currently logged-in worker's personal card (if authenticated)
    if (state.faceVerified && state.activeWorkerId) {
      const activeSession = getWorkerSession(state.activeWorkerId, state.activeWorkerName);
      const totalSecs = getWorkerTotalZoneSeconds(activeSession);
      const formattedClock = formatDuration(totalSecs);

      if (zoneTimerClock) {
        zoneTimerClock.textContent = activeSession.isInsideZone 
          ? `${formattedClock} (Inside Zone)` 
          : `${formattedClock} (Clean Air)`;
      }

      const activeHours = Math.max(0.1, totalSecs / 3600);
      state.activeZoneHours = activeHours;
      if (activeZoneHoursInput && document.activeElement !== activeZoneHoursInput) {
        activeZoneHoursInput.value = activeHours.toFixed(1);
      }
      if (resultZoneHoursInput && document.activeElement !== resultZoneHoursInput) {
        resultZoneHoursInput.value = activeHours.toFixed(1);
      }

      if (zoneLiveBadge) {
        if (activeSession.isInsideZone) {
          zoneLiveBadge.textContent = 'Inside H₂S Zone';
          zoneLiveBadge.style.background = '#FEF2F2';
          zoneLiveBadge.style.color = '#DC2626';
          zoneLiveBadge.style.borderColor = '#FECACA';
        } else {
          zoneLiveBadge.textContent = 'Outside Zone';
          zoneLiveBadge.style.background = '#ECFDF5';
          zoneLiveBadge.style.color = '#059669';
          zoneLiveBadge.style.borderColor = '#A7F3D0';
        }
      }

      if (zoneStatusIndicator) {
        zoneStatusIndicator.className = activeSession.isInsideZone 
          ? 'zone-status-indicator inside-zone' 
          : 'zone-status-indicator outside-zone';
      }

      if (zoneToggleBtn) {
        zoneToggleBtn.className = activeSession.isInsideZone 
          ? 'btn-zone-toggle btn-zone-exit' 
          : 'btn-zone-toggle btn-zone-enter';
      }

      if (zoneToggleBtnText) {
        zoneToggleBtnText.textContent = activeSession.isInsideZone 
          ? `🔴 Check-Out ${state.activeWorkerName}: Exited to Clean Air` 
          : `🟢 Check-In ${state.activeWorkerName}: Entering H₂S Zone`;
      }

      if (zoneTimestampMeta) {
        zoneTimestampMeta.textContent = activeSession.lastExitTime !== 'None' 
          ? `Last Exit: ${activeSession.lastExitTime}` 
          : 'Last Exit: None';
      }
    }

    // 2. Render the Live Fleet Roster for all enrolled workers
    renderMultiWorkerRoster();
  }

  function renderMultiWorkerRoster() {
    if (!workerRosterList) return;

    if (state.enrolledFaces.length === 0) {
      workerRosterList.innerHTML = `
        <div style="font-size: 0.72rem; color: var(--text-muted); text-align: center; padding: 8px;">
          No workers enrolled yet. Enroll faces above to track background hazard sessions.
        </div>
      `;
      return;
    }

    let html = '';
    state.enrolledFaces.forEach(worker => {
      const session = getWorkerSession(worker.workerId, worker.name);
      const totalSecs = getWorkerTotalZoneSeconds(session);
      const isInside = session.isInsideZone;
      const isCurrent = state.faceVerified && state.activeWorkerId === worker.workerId;

      html += `
        <div class="worker-roster-item ${isInside ? 'active-hazard' : ''}">
          <div style="display: flex; align-items: center; gap: 6px;">
            <span style="font-size: 0.95rem;">${isInside ? '🔴' : '🟢'}</span>
            <div>
              <div class="roster-worker-name">${escapeHtml(worker.name || worker.workerId)} <span style="font-size: 0.65rem; color: var(--text-muted);">(${escapeHtml(worker.workerId)})</span> ${isCurrent ? '<strong style="color:var(--color-blue); font-size:0.65rem;">[YOU]</strong>' : ''}</div>
              <div style="font-size: 0.65rem; color: ${isInside ? 'var(--color-ruby)' : 'var(--text-secondary)'}; font-weight: 700;">
                ${isInside ? 'Inside H₂S Danger Zone' : 'Clean Air'}
              </div>
            </div>
          </div>
          <div style="display: flex; align-items: center; gap: 8px;">
            <div style="text-align: right;">
              <div class="roster-timer-text" style="color: ${isInside ? 'var(--color-ruby)' : 'var(--color-blue)'};">${formatDuration(totalSecs)}</div>
              <div style="font-size: 0.62rem; color: var(--text-muted);">Active Time</div>
            </div>
            <button type="button" class="btn-iot-mini roster-qr-btn" data-worker-id="${escapeHtml(worker.workerId)}" title="View Worker QR Badge" style="border-color: var(--color-blue-border); color: var(--color-blue);">
              🪪 QR
            </button>
          </div>
        </div>
      `;
    });

    workerRosterList.innerHTML = html;
    workerRosterList.querySelectorAll('.roster-qr-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openWorkerQrBadgeModal(btn.dataset.workerId);
      });
    });
  }

  // ==========================================
  // PER-WORKER UNIQUE QR CODE GENERATOR & SCANNER
  // ==========================================
  function ensureWorkerQrToken(worker) {
    if (!worker.qrToken) {
      const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
      worker.qrToken = `QR-${worker.workerId.toUpperCase()}-${rand}`;
      localStorage.setItem('h2s_enrolled_faces', JSON.stringify(state.enrolledFaces));
    }
    return worker.qrToken;
  }

  // Backfill unique QR tokens for any already-enrolled workers
  if (state.enrolledFaces.length > 0) {
    let updatedTokens = false;
    state.enrolledFaces.forEach(w => {
      if (!w.qrToken) {
        const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
        w.qrToken = `QR-${w.workerId.toUpperCase()}-${rand}`;
        updatedTokens = true;
      }
    });
    if (updatedTokens) {
      localStorage.setItem('h2s_enrolled_faces', JSON.stringify(state.enrolledFaces));
    }
  }

  function renderSelectedWorkerQr(worker) {
    if (!worker || !workerQrContainer) return;
    state.currentQrWorker = worker;
    const token = ensureWorkerQrToken(worker);

    if (qrBadgeWorkerTitle) {
      qrBadgeWorkerTitle.textContent = `${worker.workerId} • ${worker.name}`;
    }
    if (qrBadgeTokenSub) {
      qrBadgeTokenSub.textContent = `Unique Pass Token: ${token}`;
    }
    if (qrBadgeAvatar) {
      if (worker.avatarUrl) {
        qrBadgeAvatar.innerHTML = `<img src="${worker.avatarUrl}">`;
        qrBadgeAvatar.className = 'id-avatar-box verified';
      } else {
        qrBadgeAvatar.textContent = '👤';
        qrBadgeAvatar.className = 'id-avatar-box';
      }
    }

    workerQrContainer.innerHTML = '';
    const qrPayload = JSON.stringify({
      app: 'H2S-PRO',
      workerId: worker.workerId,
      name: worker.name,
      qrToken: token
    });

    if (typeof QRCode === 'function') {
      new QRCode(workerQrContainer, {
        text: qrPayload,
        width: 176,
        height: 176,
        colorDark: '#0F172A',
        colorLight: '#FFFFFF',
        correctLevel: QRCode.CorrectLevel.M
      });
    } else {
      workerQrContainer.innerHTML = `<span style="font-size:0.75rem; color:var(--color-ruby);">QR generator library unavailable</span>`;
    }

    // Highlight active worker pill
    if (qrWorkerSelectorRow) {
      qrWorkerSelectorRow.querySelectorAll('.qr-worker-pill').forEach(pill => {
        const isSel = pill.dataset.workerId.toUpperCase() === worker.workerId.toUpperCase();
        pill.style.background = isSel ? 'var(--color-blue)' : 'var(--bg-surface-subtle)';
        pill.style.color = isSel ? '#FFFFFF' : 'var(--text-primary)';
        pill.style.borderColor = isSel ? 'var(--color-blue)' : 'var(--border-subtle)';
      });
    }
  }

  function openWorkerQrBadgeModal(preferredWorkerId = null) {
    if (state.enrolledFaces.length === 0) {
      alert('⚠️ No workers enrolled yet!\n\nEnroll a worker face first to generate their unique QR badge.');
      window.openFaceEnrollmentModal();
      return;
    }

    if (qrWorkerSelectorRow) {
      qrWorkerSelectorRow.innerHTML = '';
      state.enrolledFaces.forEach(w => {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'btn-iot-mini qr-worker-pill';
        pill.dataset.workerId = w.workerId;
        pill.textContent = `${w.workerId} (${w.name})`;
        pill.addEventListener('click', () => renderSelectedWorkerQr(w));
        qrWorkerSelectorRow.appendChild(pill);
      });
    }

    const targetId = preferredWorkerId || state.activeWorkerId || state.enrolledFaces[0].workerId;
    const worker = state.enrolledFaces.find(w => w.workerId.toUpperCase() === targetId.toUpperCase()) || state.enrolledFaces[0];

    renderSelectedWorkerQr(worker);
    if (workerQrModal) workerQrModal.style.display = 'flex';
  }

  if (openAllWorkerQrBtn) {
    openAllWorkerQrBtn.addEventListener('click', () => openWorkerQrBadgeModal());
  }
  if (closeWorkerQrModalBtn) {
    closeWorkerQrModalBtn.addEventListener('click', () => {
      if (workerQrModal) workerQrModal.style.display = 'none';
    });
  }
  if (enrollAnotherForQrBtn) {
    enrollAnotherForQrBtn.addEventListener('click', () => {
      if (workerQrModal) workerQrModal.style.display = 'none';
      window.openFaceEnrollmentModal();
    });
  }

  if (downloadWorkerQrBtn) {
    downloadWorkerQrBtn.addEventListener('click', () => {
      const w = state.currentQrWorker;
      if (!w || !workerQrContainer) return;

      const qrCanvas = workerQrContainer.querySelector('canvas');
      const qrImg = workerQrContainer.querySelector('img');

      const badgeCanvas = document.createElement('canvas');
      badgeCanvas.width = 340;
      badgeCanvas.height = 420;
      const bCtx = badgeCanvas.getContext('2d');

      bCtx.fillStyle = '#FFFFFF';
      bCtx.fillRect(0, 0, 340, 420);
      bCtx.fillStyle = '#0F172A';
      bCtx.fillRect(0, 0, 340, 72);

      bCtx.fillStyle = '#FFFFFF';
      bCtx.font = 'bold 18px sans-serif';
      bCtx.textAlign = 'center';
      bCtx.fillText('H₂S DOSE READER PRO', 170, 32);
      bCtx.font = 'bold 12px monospace';
      bCtx.fillStyle = '#38BDF8';
      bCtx.fillText('WORKER SAFETY QR PASS', 170, 54);

      if (qrCanvas) {
        bCtx.drawImage(qrCanvas, 70, 96, 200, 200);
      } else if (qrImg && qrImg.complete) {
        bCtx.drawImage(qrImg, 70, 96, 200, 200);
      }

      bCtx.fillStyle = '#0F172A';
      bCtx.font = 'bold 20px monospace';
      bCtx.fillText(`${w.workerId}`, 170, 336);
      bCtx.font = 'bold 16px sans-serif';
      bCtx.fillStyle = '#2563EB';
      bCtx.fillText(`${w.name}`, 170, 362);
      bCtx.font = '11px monospace';
      bCtx.fillStyle = '#64748B';
      bCtx.fillText(`Token: ${w.qrToken || ''}`, 170, 392);

      const link = document.createElement('a');
      link.download = `${w.workerId}_${w.name.replace(/\s+/g, '_')}_QR_Badge.png`;
      link.href = badgeCanvas.toDataURL('image/png');
      link.click();
    });
  }

  function unlockWorkerSession(matchedWorker, authLabel) {
    state.faceVerified = true;
    state.verifiedWorker = matchedWorker;
    state.workerId = matchedWorker.workerId;
    state.activeWorkerId = matchedWorker.workerId;
    state.activeWorkerName = matchedWorker.name;
    state.shiftHours = parseFloat(matchedWorker.shiftHours) || 8.0;

    const session = getWorkerSession(matchedWorker.workerId, matchedWorker.name);
    const totalSecs = getWorkerTotalZoneSeconds(session);
    state.activeZoneHours = Math.max(0.1, totalSecs / 3600);

    updateRoleUI();

    if (displayWorkerName) displayWorkerName.textContent = `${matchedWorker.workerId} • ${matchedWorker.name}`;
    if (displayWorkerSub) displayWorkerSub.textContent = `✓ ${authLabel} • Profile Unlocked`;
    if (zoneTrackerCardTitle) zoneTrackerCardTitle.textContent = `📍 Personal Zone Tracker: ${matchedWorker.name} (${matchedWorker.workerId})`;

    if (workerAvatarBox) {
      if (matchedWorker.avatarUrl) {
        workerAvatarBox.innerHTML = `<img src="${matchedWorker.avatarUrl}">`;
      } else {
        workerAvatarBox.textContent = '✓';
      }
      workerAvatarBox.className = 'id-avatar-box verified';
    }
    if (stripLockStatusTag) {
      stripLockStatusTag.textContent = '✓ Verified';
      stripLockStatusTag.style.background = 'var(--color-emerald-light)';
      stripLockStatusTag.style.color = 'var(--color-emerald)';
      stripLockStatusTag.style.borderColor = 'var(--color-emerald-border)';
    }

    if (stripScanControls) {
      stripScanControls.classList.remove('locked');
      if (stripDropzoneText) stripDropzoneText.textContent = '📸 Tap to open alignment camera for card photo';
    }

    runGlobalWorkerSessionTicker();
    return { session, totalSecs };
  }

  function startLiveQrScan() {
    if (state.enrolledFaces.length === 0) {
      alert('⚠️ No workers enrolled yet!\n\nEnroll a worker first to generate their QR pass.');
      window.openFaceEnrollmentModal();
      return;
    }
    if (typeof jsQR !== 'function') {
      alert('QR decoder library not loaded.');
      return;
    }

    if (liveQrScanModal) liveQrScanModal.style.display = 'flex';
    if (qrScanStatusText) qrScanStatusText.textContent = '🔍 Searching for Worker QR Code...';

    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 } }
      })
      .then((stream) => {
        state.activeQrStream = stream;
        qrVideoFeed.srcObject = stream;
        qrVideoFeed.setAttribute('playsinline', true);
        qrVideoFeed.play();
        state.qrScanAnimFrame = requestAnimationFrame(tickQrScanner);
      })
      .catch((err) => {
        console.warn('QR camera error:', err);
        alert('Camera access required to scan worker QR badge.');
        stopQrScanCamera();
      });
    }
  }

  function stopQrScanCamera() {
    if (state.qrScanAnimFrame) {
      cancelAnimationFrame(state.qrScanAnimFrame);
      state.qrScanAnimFrame = null;
    }
    if (state.activeQrStream) {
      state.activeQrStream.getTracks().forEach(track => track.stop());
      state.activeQrStream = null;
    }
    if (liveQrScanModal) liveQrScanModal.style.display = 'none';
  }

  function tickQrScanner() {
    if (!state.activeQrStream) return;

    if (qrVideoFeed && qrVideoFeed.readyState === qrVideoFeed.HAVE_ENOUGH_DATA && qrScanCanvas) {
      qrScanCanvas.width = qrVideoFeed.videoWidth;
      qrScanCanvas.height = qrVideoFeed.videoHeight;
      const qCtx = qrScanCanvas.getContext('2d', { willReadFrequently: true });
      qCtx.drawImage(qrVideoFeed, 0, 0, qrScanCanvas.width, qrScanCanvas.height);

      const imgData = qCtx.getImageData(0, 0, qrScanCanvas.width, qrScanCanvas.height);
      const code = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'dontInvert' });

      if (code && code.data) {
        try {
          const parsed = JSON.parse(code.data);
          if (parsed && parsed.app === 'H2S-PRO' && parsed.workerId && parsed.qrToken) {
            const matched = state.enrolledFaces.find(w =>
              w.workerId.toUpperCase() === String(parsed.workerId).toUpperCase() &&
              w.qrToken === parsed.qrToken
            );

            if (matched) {
              stopQrScanCamera();
              const { session, totalSecs } = unlockWorkerSession(matched, `QR Pass Verified (${matched.qrToken})`);
              alert(`✅ WORKER QR PASS VERIFIED!\n\nWorker: ${matched.name} (${matched.workerId})\nActive H₂S Time: ${formatDuration(totalSecs)}\nStatus: ${session.isInsideZone ? '🔴 Running in Hazard Area' : '🟢 In Clean Air'}`);
              return;
            } else {
              if (qrScanStatusText) qrScanStatusText.textContent = '❌ Unknown/Revoked Worker QR Badge!';
            }
          } else {
            if (qrScanStatusText) qrScanStatusText.textContent = '⚠️ Not a valid H2S Worker QR Pass';
          }
        } catch (_) {
          if (qrScanStatusText) qrScanStatusText.textContent = '⚠️ Unrecognized QR format';
        }
      }
    }

    state.qrScanAnimFrame = requestAnimationFrame(tickQrScanner);
  }

  if (startLiveQrScanBtn) startLiveQrScanBtn.addEventListener('click', startLiveQrScan);
  if (closeLiveQrScanBtn) closeLiveQrScanBtn.addEventListener('click', stopQrScanCamera);
  if (cancelLiveQrScanBtn) cancelLiveQrScanBtn.addEventListener('click', stopQrScanCamera);

  // ==========================================
  // 2. STEP 1: ENROLL / REGISTER REAL WORKER FACE (WITH QUALITY & MULTI-FRAME)
  // ==========================================
  function updateLiveQualityIndicator(videoEl, pillEl, reticleEl) {
    if (!videoEl || !pillEl) return;
    const q = analyzeFaceQuality(videoEl);
    pillEl.textContent = q.reason;
    pillEl.className = 'face-quality-pill ' + (q.ok ? 'ready' : 'warn');
    if (reticleEl) {
      reticleEl.style.borderColor = q.ok ? '#10B981' : '#F59E0B';
    }
  }

  window.openFaceEnrollmentModal = function() {
    if (enrollFaceModal) enrollFaceModal.style.display = 'flex';
    if (enrollLiveQualityPill) {
      enrollLiveQualityPill.textContent = 'Starting camera...';
      enrollLiveQualityPill.className = 'face-quality-pill';
    }
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
      })
      .then((stream) => {
        state.activeEnrollStream = stream;
        enrollVideoFeed.srcObject = stream;
        enrollVideoFeed.play();
        if (state.enrollQualityTimer) clearInterval(state.enrollQualityTimer);
        state.enrollQualityTimer = setInterval(() => {
          updateLiveQualityIndicator(enrollVideoFeed, enrollLiveQualityPill, enrollFaceReticle);
        }, 350);
      })
      .catch((err) => {
        console.warn('Enroll camera error:', err);
        alert('Camera access required to enroll face.');
      });
    }
  };

  if (openEnrollFaceBtn) openEnrollFaceBtn.addEventListener('click', window.openFaceEnrollmentModal);

  function stopEnrollCamera() {
    if (state.enrollQualityTimer) {
      clearInterval(state.enrollQualityTimer);
      state.enrollQualityTimer = null;
    }
    if (state.activeEnrollStream) {
      state.activeEnrollStream.getTracks().forEach(track => track.stop());
      state.activeEnrollStream = null;
    }
    if (enrollFaceModal) enrollFaceModal.style.display = 'none';
  }

  if (closeEnrollModalBtn) closeEnrollModalBtn.addEventListener('click', stopEnrollCamera);

  if (saveEnrollFaceBtn) {
    saveEnrollFaceBtn.addEventListener('click', () => {
      if (!enrollVideoFeed || enrollVideoFeed.videoWidth === 0) {
        alert('Camera stream not ready. Please allow camera access.');
        return;
      }

      const quality = analyzeFaceQuality(enrollVideoFeed);
      if (!quality.ok) {
        alert(`⚠️ Face Not Clear: ${quality.reason}\n\nPlease center your face inside the oval reticle in even lighting.`);
        return;
      }

      const workerId = (enrollWorkerIdInput ? enrollWorkerIdInput.value.trim() : '') || 'EMP-101';
      const workerName = (enrollWorkerNameInput ? enrollWorkerNameInput.value.trim() : '') || 'Worker';

      const vec1 = extractFaceBiometricVector(enrollVideoFeed, 0, 0, 1.0);
      if (!vec1) {
        alert('Could not detect face in frame. Please center your face.');
        return;
      }

      // Multi-frame denoised enrollment (2 rapid frames averaged)
      saveEnrollFaceBtn.disabled = true;
      saveEnrollFaceBtn.textContent = '⏳ Capturing biometric template...';

      setTimeout(() => {
        const vec2 = extractFaceBiometricVector(enrollVideoFeed, 0, 0, 1.0) || vec1;
        const avgVec = vec1.map((v, idx) => (v + vec2[idx]) * 0.5);
        let norm = Math.sqrt(avgVec.reduce((s, v) => s + v * v, 0)) || 1;
        const finalVector = avgVec.map(v => v / norm);

        enrollCaptureCanvas.width = 160;
        enrollCaptureCanvas.height = 160;
        const eCtx = enrollCaptureCanvas.getContext('2d');
        const minD = Math.min(enrollVideoFeed.videoWidth, enrollVideoFeed.videoHeight);
        const sx = (enrollVideoFeed.videoWidth - minD) / 2;
        const sy = (enrollVideoFeed.videoHeight - minD) / 2;
        eCtx.drawImage(enrollVideoFeed, sx, sy, minD, minD, 0, 0, 160, 160);
        const photoSnapshotUrl = enrollCaptureCanvas.toDataURL('image/jpeg', 0.85);

        const existingIndex = state.enrolledFaces.findIndex(f => f.workerId.toUpperCase() === workerId.toUpperCase());
        const existingToken = existingIndex >= 0 ? state.enrolledFaces[existingIndex].qrToken : null;
        const qrToken = existingToken || (`QR-${workerId.toUpperCase()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`);

        const newEnrolledFace = {
          workerId,
          name: workerName,
          shiftHours: 8.0,
          version: 2,
          qrToken,
          vector: finalVector,
          avatarUrl: photoSnapshotUrl,
          enrolledAt: new Date().toISOString()
        };

        if (existingIndex >= 0) {
          state.enrolledFaces[existingIndex] = newEnrolledFace;
        } else {
          state.enrolledFaces.push(newEnrolledFace);
        }

        getWorkerSession(workerId, workerName);
        localStorage.setItem('h2s_enrolled_faces', JSON.stringify(state.enrolledFaces));
        updateEnrolledBadgeUI();
        renderMultiWorkerRoster();

        saveEnrollFaceBtn.disabled = false;
        saveEnrollFaceBtn.textContent = '💾 Capture & Save Face Biometric';
        stopEnrollCamera();

        openWorkerQrBadgeModal(workerId);
      }, 140);
    });
  }

  if (clearEnrolledFacesBtn) {
    clearEnrolledFacesBtn.addEventListener('click', () => {
      if (confirm('Clear all enrolled worker faces and hazard timers from database?')) {
        state.enrolledFaces = [];
        state.workerSessions = {};
        localStorage.removeItem('h2s_enrolled_faces');
        localStorage.removeItem('h2s_worker_sessions');
        state.faceVerified = false;
        state.activeWorkerId = null;
        state.activeWorkerName = null;
        if (displayWorkerName) displayWorkerName.textContent = 'Awaiting Enrolled Face';
        if (displayWorkerSub) displayWorkerSub.textContent = 'Enroll worker face, then scan same person to unlock';
        if (workerAvatarBox) {
          workerAvatarBox.textContent = '👤';
          workerAvatarBox.className = 'id-avatar-box';
        }
        if (stripLockStatusTag) {
          stripLockStatusTag.textContent = '⚠️ Locked';
          stripLockStatusTag.style.background = 'var(--color-amber-light)';
          stripLockStatusTag.style.color = 'var(--color-amber)';
          stripLockStatusTag.style.borderColor = 'var(--color-amber-border)';
        }
        if (stripScanControls) {
          stripScanControls.classList.add('locked');
          if (stripDropzoneText) stripDropzoneText.textContent = '🔒 Verify Enrolled Worker Face to Unlock Camera';
        }
        updateEnrolledBadgeUI();
        renderMultiWorkerRoster();
        updateRoleUI();
        alert('Database cleared.');
      }
    });
  }

  // ==========================================
  // 3. STEP 2: SCAN & VERIFY LIVE FACE (INDIVIDUAL DISCRIMINATION)
  // ==========================================
  if (startLiveFaceScanBtn) {
    startLiveFaceScanBtn.addEventListener('click', startLiveFaceVerification);
  }

  function startLiveFaceVerification() {
    if (state.enrolledFaces.length === 0) {
      alert('⚠️ NO FACES ENROLLED IN DATABASE!\n\nPlease tap "1. Enroll Worker Face to Database" first to register.');
      window.openFaceEnrollmentModal();
      return;
    }

    if (liveFaceModal) liveFaceModal.style.display = 'flex';
    if (faceScanStatusMsg) faceScanStatusMsg.textContent = 'Align your face in the reticle & tap "Verify"...';
    if (faceConfidenceVal) faceConfidenceVal.textContent = '--';
    if (faceConfidenceFill) faceConfidenceFill.style.width = '0%';
    if (verifyLiveQualityPill) {
      verifyLiveQualityPill.textContent = 'Starting camera...';
      verifyLiveQualityPill.className = 'face-quality-pill';
    }

    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
      })
      .then((stream) => {
        state.activeFaceStream = stream;
        faceVideoFeed.srcObject = stream;
        faceVideoFeed.play();
        if (state.faceQualityTimer) clearInterval(state.faceQualityTimer);
        state.faceQualityTimer = setInterval(() => {
          updateLiveQualityIndicator(faceVideoFeed, verifyLiveQualityPill, verifyFaceReticle);
        }, 350);
      })
      .catch((err) => {
        console.warn('Face camera access error:', err);
        alert('Camera access required for live face verification.');
      });
    }
  }

  function stopFaceVerificationCamera() {
    if (state.faceQualityTimer) {
      clearInterval(state.faceQualityTimer);
      state.faceQualityTimer = null;
    }
    if (state.activeFaceStream) {
      state.activeFaceStream.getTracks().forEach(track => track.stop());
      state.activeFaceStream = null;
    }
    if (liveFaceModal) liveFaceModal.style.display = 'none';
  }

  if (closeLiveFaceBtn) closeLiveFaceBtn.addEventListener('click', stopFaceVerificationCamera);

  if (faceCaptureVerifyBtn) {
    faceCaptureVerifyBtn.addEventListener('click', executeRealFaceVerification);
  }

  function executeRealFaceVerification() {
    if (!faceVideoFeed || faceVideoFeed.videoWidth === 0) {
      alert('Camera stream not ready. Align face in frame.');
      return;
    }

    const quality = analyzeFaceQuality(faceVideoFeed);
    if (!quality.ok) {
      if (faceScanStatusMsg) faceScanStatusMsg.textContent = `⚠️ ${quality.reason}`;
      alert(`⚠️ Face Not Detected Clearly: ${quality.reason}\n\nPlease center your face inside the oval reticle in even lighting.`);
      return;
    }

    // Extract multi-alignment candidate descriptors (handles natural head shifts & distance changes)
    const offsets = [
      [0, 0, 1.0],
      [-0.05, 0, 1.0], [0.05, 0, 1.0],
      [0, -0.05, 1.0], [0, 0.05, 1.0],
      [-0.04, -0.04, 1.0], [0.04, 0.04, 1.0],
      [0, 0, 0.92], [0, 0, 1.08]
    ];

    const v2Candidates = offsets
      .map(([dx, dy, sc]) => extractFaceBiometricVector(faceVideoFeed, dx, dy, sc))
      .filter(Boolean);

    if (v2Candidates.length === 0) {
      alert('Face not detected clearly. Please center your face inside the oval.');
      return;
    }

    const legacyCandidate96 = state.enrolledFaces.some(f => f.vector && f.vector.length === 96)
      ? extractLegacyFaceVector96(faceVideoFeed)
      : null;

    let highestScore = -100;
    let matchedWorker = null;

    state.enrolledFaces.forEach(enrolled => {
      if (!enrolled.vector) return;

      if (enrolled.vector.length === 96 && legacyCandidate96) {
        const legacyScore = computeZeroMeanCorrelation(legacyCandidate96, enrolled.vector);
        if (legacyScore > highestScore) {
          highestScore = legacyScore;
          matchedWorker = enrolled;
        }
      } else {
        v2Candidates.forEach(cand => {
          const score = computeZeroMeanCorrelation(cand, enrolled.vector);
          if (score > highestScore) {
            highestScore = score;
            matchedWorker = enrolled;
          }
        });
      }
    });

    const displayScore = Math.max(0, highestScore);
    if (faceConfidenceVal) faceConfidenceVal.textContent = `${displayScore.toFixed(1)}% Match`;
    if (faceConfidenceFill) faceConfidenceFill.style.width = `${Math.min(100, displayScore)}%`;

    const STRICT_THRESHOLD = (matchedWorker && matchedWorker.vector && matchedWorker.vector.length === 96) ? 55.0 : 58.0;

    if (highestScore >= STRICT_THRESHOLD && matchedWorker) {
      // ✅ SUCCESSFUL AUTHENTICATION OF SPECIFIC INDIVIDUAL
      faceConfidenceFill.style.background = '#059669';
      if (faceScanStatusMsg) faceScanStatusMsg.textContent = `✅ Authenticated: ${matchedWorker.name} (${matchedWorker.workerId})`;

      setTimeout(() => {
        stopFaceVerificationCamera();
        const { session, totalSecs } = unlockWorkerSession(matchedWorker, `Active User Session • Face Match: ${displayScore.toFixed(1)}%`);
        alert(`✅ AUTHENTICATION CONFIRMED!\n\nWelcome: ${matchedWorker.name} (${matchedWorker.workerId})\nMatch Score: ${displayScore.toFixed(1)}%\nCurrent Active H2S Hazard Time: ${formatDuration(totalSecs)}\nStatus: ${session.isInsideZone ? '🔴 Running in Hazard Area' : '🟢 In Clean Air'}`);
      }, 350);
    } else {
      faceConfidenceFill.style.background = '#DC2626';
      if (faceScanStatusMsg) {
        faceScanStatusMsg.textContent = `❌ Access Denied: Match ${displayScore.toFixed(1)}% (< ${STRICT_THRESHOLD}% Threshold)`;
      }

      alert(`❌ ACCESS DENIED: FACE NOT RECOGNIZED!\n\nBest Match Score: ${displayScore.toFixed(1)}% (Below ${STRICT_THRESHOLD}% threshold).\n\nIf you are an enrolled worker and lighting changed drastically, re-enroll in even light.\nThe system remains LOCKED.`);
    }
  }

  // ==========================================
  // 4. MULTI-WORKER ZONE IN/OUT CHECK-IN TOGGLE
  // ==========================================
  if (zoneToggleBtn) {
    zoneToggleBtn.addEventListener('click', toggleCurrentWorkerZoneEntryExit);
  }

  function toggleCurrentWorkerZoneEntryExit() {
    if (!state.faceVerified || !state.activeWorkerId) {
      alert('⚠️ Please scan your Face ID first to check into or out of the hazard zone!');
      startLiveFaceVerification();
      return;
    }

    const session = getWorkerSession(state.activeWorkerId, state.activeWorkerName);
    session.isInsideZone = !session.isInsideZone;

    if (session.isInsideZone) {
      // Worker starts active zone exposure
      session.zoneEntryTimestamp = Date.now();
      saveWorkerSession(state.activeWorkerId, session);
      enqueueAndSyncIoTEvent('ZONE_CHECKIN', {
        workerId: state.activeWorkerId,
        workerName: state.activeWorkerName,
        zoneEntryTimestamp: session.zoneEntryTimestamp,
        accumulatedSeconds: session.accumulatedSeconds || 0
      });
      alert(`🔴 CHECK-IN RECORDED!\nWorker: ${state.activeWorkerName} (${state.activeWorkerId})\nStatus: Entered H₂S Hazard Area.\nTimer running & event queued for IoT Cloud Sync.`);
    } else {
      // Worker leaves to clean air
      const elapsedSinceEntry = session.zoneEntryTimestamp ? Math.max(0, Math.floor((Date.now() - session.zoneEntryTimestamp) / 1000)) : 0;
      session.accumulatedSeconds = (session.accumulatedSeconds || 0) + elapsedSinceEntry;
      session.zoneEntryTimestamp = null;
      session.lastExitTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      saveWorkerSession(state.activeWorkerId, session);

      const totalSecs = session.accumulatedSeconds;
      const computedHours = Math.max(0.1, totalSecs / 3600);
      syncActiveZoneHoursUI(computedHours);

      enqueueAndSyncIoTEvent('ZONE_CHECKOUT', {
        workerId: state.activeWorkerId,
        workerName: state.activeWorkerName,
        accumulatedSeconds: totalSecs,
        lastExitTime: session.lastExitTime
      });

      alert(`🟢 CHECK-OUT RECORDED!\nWorker: ${state.activeWorkerName} (${state.activeWorkerId})\nStatus: Exited to Clean Air.\nTotal Active Exposure Today: ${formatDuration(totalSecs)} (${computedHours.toFixed(2)} hrs).`);
    }

    runGlobalWorkerSessionTicker();
  }

  function syncActiveZoneHoursUI(hours) {
    state.activeZoneHours = Math.max(0.1, hours);
    const hoursStr = state.activeZoneHours.toFixed(1);

    if (activeZoneHoursInput) activeZoneHoursInput.value = hoursStr;
    if (resultZoneHoursInput) resultZoneHoursInput.value = hoursStr;

    resultZoneBtns.forEach(btn => {
      btn.classList.toggle('active', parseFloat(btn.dataset.hours) === state.activeZoneHours);
    });

    if (state.latestResult) {
      recomputeResultWithDurations(state.shiftHours, state.activeZoneHours);
    }
  }

  if (activeZoneHoursInput) {
    activeZoneHoursInput.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (!isNaN(val) && val > 0) syncActiveZoneHoursUI(val);
    });
  }

  if (resultZoneHoursInput) {
    resultZoneHoursInput.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (!isNaN(val) && val > 0) syncActiveZoneHoursUI(val);
    });
  }

  resultZoneBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const hours = parseFloat(btn.dataset.hours) || 8.0;
      syncActiveZoneHoursUI(hours);
    });
  });

  if (shiftHoursInput) {
    shiftHoursInput.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (!isNaN(val) && val > 0) {
        state.shiftHours = val;
        if (state.latestResult) recomputeResultWithDurations(state.shiftHours, state.activeZoneHours);
      }
    });
  }

  function recomputeResultWithDurations(shiftHrs, activeZoneHrs) {
    if (!state.latestResult) return;
    const dose = state.latestResult.doseNum;

    const twaPpm = (dose / Math.max(0.1, shiftHrs));
    const zoneConcPpm = (dose / Math.max(0.1, activeZoneHrs));

    state.latestResult.shiftHours = shiftHrs;
    state.latestResult.activeZoneHours = activeZoneHrs;
    state.latestResult.twaPpm = twaPpm.toFixed(2);
    state.latestResult.twaNum = twaPpm;
    state.latestResult.zoneConcPpm = zoneConcPpm.toFixed(2);
    state.latestResult.zoneConcNum = zoneConcPpm;

    let status = '8h Normal Exposure (< 10 ppm)';
    let statusClass = 'status-safe';

    if (dose >= DOSE_THRESHOLD_HIGH || twaPpm >= TWA_THRESHOLD_HIGH || zoneConcPpm >= 15.0) {
      status = '🔴 Danger — STEL / Action Required';
      statusClass = 'status-danger';
    } else if (dose >= DOSE_THRESHOLD_LOW || twaPpm >= TWA_THRESHOLD_LOW || zoneConcPpm >= 10.0) {
      status = '🟡 Elevated — Monitor in Zone';
      statusClass = 'status-warn';
    }

    state.latestResult.status = status;
    state.latestResult.statusClass = statusClass;

    if (state.logs.length > 0) {
      state.logs[0].shiftHours = shiftHrs;
      state.logs[0].activeZoneHours = activeZoneHrs;
      state.logs[0].twaPpm = twaPpm.toFixed(2);
      state.logs[0].twaNum = twaPpm;
      state.logs[0].zoneConcPpm = zoneConcPpm.toFixed(2);
      state.logs[0].zoneConcNum = zoneConcPpm;
      state.logs[0].status = status;
      state.logs[0].statusClass = statusClass;
      localStorage.setItem('h2s_dosimeter_logs', JSON.stringify(state.logs));
    }

    displayResult(state.latestResult);
  }

  // ==========================================
  // 5. ROLE-BASED ACCESS CONTROL (RBAC) LOGIC
  // ==========================================
  function updateRoleUI() {
    if (state.userRole === 'admin') {
      if (headerRoleTag) {
        headerRoleTag.className = 'role-indicator-pill role-pill-admin';
        if (headerRoleText) headerRoleText.textContent = '🛡️ Admin Master View';
      }
      if (adminPortalToggleBtn) {
        adminPortalToggleBtn.textContent = '🚪 Exit Admin';
        adminPortalToggleBtn.style.color = '#DC2626';
      }
      if (adminMasterBanner) adminMasterBanner.style.display = 'flex';
      if (workerPrivacyBanner) workerPrivacyBanner.style.display = 'none';
      if (clearLogBtn) clearLogBtn.style.display = 'inline-flex';
      if (exportCsvBtnText) exportCsvBtnText.textContent = 'Export Master Compliance CSV';
      if (statTotalLabel) statTotalLabel.textContent = 'Company Shifts';
    } else {
      if (headerRoleTag) {
        headerRoleTag.className = 'role-indicator-pill role-pill-worker';
        if (headerRoleText) {
          headerRoleText.textContent = state.faceVerified && state.activeWorkerId 
            ? `Worker: ${state.activeWorkerId}` 
            : 'Verify ID';
        }
      }
      if (adminPortalToggleBtn) {
        adminPortalToggleBtn.textContent = '🛡️ Admin';
        adminPortalToggleBtn.style.color = '';
      }
      if (adminMasterBanner) adminMasterBanner.style.display = 'none';
      if (workerPrivacyBanner) {
        workerPrivacyBanner.style.display = 'flex';
        if (privacyWorkerIdText) {
          privacyWorkerIdText.textContent = state.faceVerified && state.activeWorkerId 
            ? `${state.activeWorkerId} (${state.activeWorkerName || ''})` 
            : 'Awaiting Enrolled Face';
        }
      }
      if (clearLogBtn) clearLogBtn.style.display = 'none';
      if (exportCsvBtnText) {
        exportCsvBtnText.textContent = state.faceVerified && state.activeWorkerId 
          ? `Export (${state.activeWorkerId} CSV)` 
          : 'Export CSV';
      }
      if (statTotalLabel) statTotalLabel.textContent = 'My Shift Logs';
    }

    renderDashboard();
  }

  window.openAdminLoginModal = function() {
    if (adminPinInput) adminPinInput.value = '';
    if (adminPinErrorMsg) adminPinErrorMsg.style.display = 'none';
    if (adminLoginModal) adminLoginModal.style.display = 'flex';
    setTimeout(() => { if (adminPinInput) adminPinInput.focus(); }, 100);
  };

  window.closeAdminModal = function() {
    if (adminLoginModal) adminLoginModal.style.display = 'none';
  };

  window.exitAdminMode = function() {
    state.userRole = 'worker';
    updateRoleUI();
  };

  window.handleAdminHeaderBtnClick = function() {
    if (state.userRole === 'admin') {
      window.exitAdminMode();
    } else {
      window.openAdminLoginModal();
    }
  };

  window.handleAdminPinSubmit = function() {
    const pin = (adminPinInput ? adminPinInput.value : '').trim();
    if (pin === 'admin123' || pin === '9999') {
      state.userRole = 'admin';
      if (adminLoginModal) adminLoginModal.style.display = 'none';
      updateRoleUI();
      switchScreen('dashboard-screen');
    } else {
      if (adminPinErrorMsg) adminPinErrorMsg.style.display = 'block';
    }
  };

  if (adminLoginModal) {
    adminLoginModal.addEventListener('click', (e) => {
      if (e.target === adminLoginModal) adminLoginModal.style.display = 'none';
    });
  }

  if (adminPinInput) {
    adminPinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') window.handleAdminPinSubmit();
    });
  }

  // ==========================================
  // 6. Navigation & Screen Switching
  // ==========================================
  const navStepBtns = document.querySelectorAll('.nav-tab-item, .nav-step-btn');
  const screens = document.querySelectorAll('.screen-view');

  function switchScreen(screenId) {
    state.currentScreen = screenId;
    screens.forEach(s => s.classList.remove('active'));
    navStepBtns.forEach(t => t.classList.remove('active'));

    const targetScreen = document.getElementById(screenId);
    if (targetScreen) {
      targetScreen.classList.add('active');
      targetScreen.scrollTop = 0;
    }

    const targetTab = document.querySelector(`.nav-tab-item[data-screen="${screenId}"], .nav-step-btn[data-screen="${screenId}"]`);
    if (targetTab) targetTab.classList.add('active');

    if (screenId === 'calibrate-screen') {
      startStripCameraStream();
    } else {
      stopStripCameraStream();
    }

    if (screenId === 'dashboard-screen') {
      renderDashboard();
    }
  }

  navStepBtns.forEach(tab => {
    tab.addEventListener('click', () => {
      const targetScreen = tab.dataset.screen;
      if ((targetScreen === 'calibrate-screen' || targetScreen === 'result-screen') && !state.faceVerified) {
        alert('⚠️ Mandatory Step: Please enroll and verify your Face ID first!');
        startLiveFaceVerification();
        return;
      }
      switchScreen(targetScreen);
    });
  });

  window.switchScreen = switchScreen;

  // ==========================================
  // 7. STRIP INGESTION TRIGGERS (SCREEN 1)
  // ==========================================
  if (stripScanControls) {
    stripScanControls.addEventListener('click', () => {
      if (!state.faceVerified) {
        alert('⚠️ Mandatory Step: Please verify your Face ID first to unlock strip camera!');
        startLiveFaceVerification();
        return;
      }
      switchScreen('calibrate-screen');
    });
  }

  if (fileInput) {
    fileInput.addEventListener('change', (e) => {
      if (!state.faceVerified) {
        alert('⚠️ Mandatory Step: Please verify your Face ID first!');
        return;
      }

      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (event) => {
        const img = new Image();
        img.onload = () => {
          processStaticImageWithAlignment(img);
          switchScreen('calibrate-screen');
        };
        img.src = event.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  if (demoSampleBtn) {
    demoSampleBtn.addEventListener('click', () => {
      if (!state.faceVerified) {
        alert('⚠️ Please enroll your face and scan to verify before testing the sample card.');
        startLiveFaceVerification();
        return;
      }
      generateAndProcessDemoCard();
      switchScreen('calibrate-screen');
    });
  }

  if (liveDemoSampleBtn) {
    liveDemoSampleBtn.addEventListener('click', () => {
      generateAndProcessDemoCard();
    });
  }

  // ==========================================
  // 8. SCREEN 2: HORIZONTAL CARD ALIGNMENT & SAMPLING
  // ==========================================
  function startStripCameraStream() {
    if (capturedReviewSection) capturedReviewSection.style.display = 'none';
    if (liveAlignmentSection) liveAlignmentSection.style.display = 'flex';

    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
      })
      .then((stream) => {
        state.activeStripStream = stream;
        stripVideoFeed.srcObject = stream;
        stripVideoFeed.setAttribute('playsinline', true);
        stripVideoFeed.play();
        requestAnimationFrame(renderAlignmentOverlayFrame);
      })
      .catch((err) => {
        console.warn('Camera failed or permission denied:', err);
      });
    }
  }

  function stopStripCameraStream() {
    if (state.activeStripStream) {
      state.activeStripStream.getTracks().forEach(track => track.stop());
      state.activeStripStream = null;
    }
    if (state.alignmentAnimationFrame) {
      cancelAnimationFrame(state.alignmentAnimationFrame);
      state.alignmentAnimationFrame = null;
    }
  }

  function renderAlignmentOverlayFrame() {
    if (!state.activeStripStream || state.currentScreen !== 'calibrate-screen') return;

    if (stripVideoFeed && stripVideoFeed.videoWidth > 0 && alignmentOverlayCanvas && overlayCtx) {
      const vw = stripVideoFeed.videoWidth;
      const vh = stripVideoFeed.videoHeight;

      if (alignmentOverlayCanvas.width !== vw || alignmentOverlayCanvas.height !== vh) {
        alignmentOverlayCanvas.width = vw;
        alignmentOverlayCanvas.height = vh;
      }

      drawAlignmentOverlay(overlayCtx, vw, vh);
    }

    state.alignmentAnimationFrame = requestAnimationFrame(renderAlignmentOverlayFrame);
  }

  function drawAlignmentOverlay(cCtx, width, height) {
    cCtx.clearRect(0, 0, width, height);

    const outerRect = getOuterCardRect(width, height);

    cCtx.fillStyle = 'rgba(0, 0, 0, 0.45)';
    cCtx.fillRect(0, 0, width, height);
    cCtx.clearRect(outerRect.x, outerRect.y, outerRect.width, outerRect.height);

    cCtx.strokeStyle = '#FFFFFF';
    cCtx.lineWidth = 3;
    cCtx.strokeRect(outerRect.x, outerRect.y, outerRect.width, outerRect.height);

    const bracketLen = Math.round(outerRect.width * 0.08);
    cCtx.strokeStyle = '#38BDF8';
    cCtx.lineWidth = 4;
    cCtx.beginPath();
    cCtx.moveTo(outerRect.x, outerRect.y + bracketLen);
    cCtx.lineTo(outerRect.x, outerRect.y);
    cCtx.lineTo(outerRect.x + bracketLen, outerRect.y);
    cCtx.moveTo(outerRect.x + outerRect.width - bracketLen, outerRect.y);
    cCtx.lineTo(outerRect.x + outerRect.width, outerRect.y);
    cCtx.lineTo(outerRect.x + outerRect.width, outerRect.y + bracketLen);
    cCtx.moveTo(outerRect.x, outerRect.y + outerRect.height - bracketLen);
    cCtx.lineTo(outerRect.x, outerRect.y + outerRect.height);
    cCtx.lineTo(outerRect.x + bracketLen, outerRect.y + outerRect.height);
    cCtx.moveTo(outerRect.x + outerRect.width - bracketLen, outerRect.y + outerRect.height);
    cCtx.lineTo(outerRect.x + outerRect.width, outerRect.y + outerRect.height);
    cCtx.lineTo(outerRect.x + outerRect.width, outerRect.y + outerRect.height - bracketLen);
    cCtx.stroke();

    const dividerY = outerRect.y + outerRect.height * 0.48;
    cCtx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    cCtx.lineWidth = 1.5;
    cCtx.setLineDash([6, 4]);
    cCtx.beginPath();
    cCtx.moveTo(outerRect.x, dividerY);
    cCtx.lineTo(outerRect.x + outerRect.width, dividerY);
    cCtx.stroke();
    cCtx.setLineDash([]);

    Object.keys(ZONES).forEach(key => {
      const zone = ZONES[key];
      const zPx = getZonePixels(zone, outerRect);

      cCtx.fillStyle = hexToRgba(zone.color, 0.20);
      cCtx.fillRect(zPx.x, zPx.y, zPx.w, zPx.h);

      cCtx.strokeStyle = zone.color;
      cCtx.lineWidth = 2;
      cCtx.setLineDash([4, 3]);
      cCtx.strokeRect(zPx.x, zPx.y, zPx.w, zPx.h);
      cCtx.setLineDash([]);

      cCtx.fillStyle = zone.color;
      cCtx.font = `bold ${Math.max(10, Math.round(outerRect.width * 0.024))}px sans-serif`;
      cCtx.textAlign = 'left';
      cCtx.textBaseline = 'bottom';
      cCtx.fillText(zone.name, zPx.x + 2, zPx.y - 2);
    });
  }

  function hexToRgba(hex, alpha) {
    let c = hex.substring(1);
    if (c.length === 3) c = c.split('').map(x => x + x).join('');
    const num = parseInt(c, 16);
    return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
  }

  if (captureStripBtn) {
    captureStripBtn.addEventListener('click', () => {
      if (!stripVideoFeed || stripVideoFeed.videoWidth === 0) {
        alert('Camera stream not ready. Please ensure camera access is allowed.');
        return;
      }

      const vw = stripVideoFeed.videoWidth;
      const vh = stripVideoFeed.videoHeight;

      photoCanvas.width = vw;
      photoCanvas.height = vh;
      photoCtx.drawImage(stripVideoFeed, 0, 0, vw, vh);

      const outerRect = getOuterCardRect(vw, vh);
      sampleZonesAndDisplay(photoCtx, outerRect);

      stopStripCameraStream();

      if (liveAlignmentSection) liveAlignmentSection.style.display = 'none';
      if (capturedReviewSection) capturedReviewSection.style.display = 'flex';
    });
  }

  function sampleZonesAndDisplay(canvasCtx, outerRect) {
    const whitePx = getZonePixels(ZONES.whiteRef, outerRect);
    const greyPx = getZonePixels(ZONES.greyRef, outerRect);
    const redPx = getZonePixels(ZONES.redRef, outerRect);
    const refStripPx = getZonePixels(ZONES.refStrip, outerRect);
    const stripPx = getZonePixels(ZONES.exposedStrip, outerRect);

    const whiteRgb = getAverageRGBFromZone(canvasCtx, whitePx);
    const greyRgb = getAverageRGBFromZone(canvasCtx, greyPx);
    const redRgb = getAverageRGBFromZone(canvasCtx, redPx);
    const refStripRgb = getAverageRGBFromZone(canvasCtx, refStripPx);
    const stripRgb = getAverageRGBFromZone(canvasCtx, stripPx);

    state.sampledColors = {
      whiteRef: whiteRgb,
      greyRef: greyRgb,
      redRef: redRgb,
      refStrip: refStripRgb,
      exposedStrip: stripRgb
    };

    drawCaptureConfirmationOverlay(canvasCtx, outerRect);
    updateReadoutCards(whiteRgb, greyRgb, redRgb, refStripRgb, stripRgb);
  }

  function drawCaptureConfirmationOverlay(canvasCtx, outerRect) {
    canvasCtx.strokeStyle = '#38BDF8';
    canvasCtx.lineWidth = 3;
    canvasCtx.strokeRect(outerRect.x, outerRect.y, outerRect.width, outerRect.height);

    Object.keys(ZONES).forEach(key => {
      const zone = ZONES[key];
      const zPx = getZonePixels(zone, outerRect);

      canvasCtx.fillStyle = hexToRgba(zone.color, 0.22);
      canvasCtx.fillRect(zPx.x, zPx.y, zPx.w, zPx.h);

      canvasCtx.strokeStyle = zone.color;
      canvasCtx.lineWidth = 2.5;
      canvasCtx.strokeRect(zPx.x, zPx.y, zPx.w, zPx.h);

      canvasCtx.fillStyle = '#FFFFFF';
      canvasCtx.font = `bold ${Math.max(11, Math.round(outerRect.width * 0.025))}px sans-serif`;
      canvasCtx.textAlign = 'left';
      canvasCtx.textBaseline = 'top';
      canvasCtx.shadowColor = 'rgba(0,0,0,0.85)';
      canvasCtx.shadowBlur = 4;
      canvasCtx.fillText(`✓ ${zone.name}`, zPx.x + 3, zPx.y + 3);
      canvasCtx.shadowBlur = 0;
    });
  }

  function updateReadoutCards(wRgb, gRgb, rRgb, refRgb, sRgb) {
    if (readoutWhite) {
      readoutWhite.querySelector('.rgb-display-text').textContent = `(${wRgb.r},${wRgb.g},${wRgb.b})`;
      readoutWhite.querySelector('.swatch-mini-bar').style.backgroundColor = `rgb(${wRgb.r}, ${wRgb.g}, ${wRgb.b})`;
    }
    if (readoutGrey) {
      readoutGrey.querySelector('.rgb-display-text').textContent = `(${gRgb.r},${gRgb.g},${gRgb.b})`;
      readoutGrey.querySelector('.swatch-mini-bar').style.backgroundColor = `rgb(${gRgb.r}, ${gRgb.g}, ${gRgb.b})`;
    }
    if (readoutRed) {
      readoutRed.querySelector('.rgb-display-text').textContent = `(${rRgb.r},${rRgb.g},${rRgb.b})`;
      readoutRed.querySelector('.swatch-mini-bar').style.backgroundColor = `rgb(${rRgb.r}, ${rRgb.g}, ${rRgb.b})`;
    }
    if (readoutRefStrip) {
      readoutRefStrip.querySelector('.rgb-display-text').textContent = `(${refRgb.r},${refRgb.g},${refRgb.b})`;
      readoutRefStrip.querySelector('.swatch-mini-bar').style.backgroundColor = `rgb(${refRgb.r}, ${refRgb.g}, ${refRgb.b})`;
    }
    if (readoutStrip) {
      readoutStrip.querySelector('.rgb-display-text').textContent = `(${sRgb.r},${sRgb.g},${sRgb.b})`;
      readoutStrip.querySelector('.swatch-mini-bar').style.backgroundColor = `rgb(${sRgb.r}, ${sRgb.g}, ${sRgb.b})`;
    }
  }

  if (retakePhotoBtn) {
    retakePhotoBtn.addEventListener('click', () => {
      startStripCameraStream();
    });
  }

  function processStaticImageWithAlignment(img) {
    stopStripCameraStream();

    const maxDim = 1000;
    let w = img.width;
    let h = img.height;
    if (w > maxDim || h > maxDim) {
      if (w > h) {
        h = Math.round((h * maxDim) / w);
        w = maxDim;
      } else {
        w = Math.round((w * maxDim) / h);
        h = maxDim;
      }
    }

    photoCanvas.width = w;
    photoCanvas.height = h;
    photoCtx.drawImage(img, 0, 0, w, h);

    const outerRect = getOuterCardRect(w, h);
    sampleZonesAndDisplay(photoCtx, outerRect);

    if (liveAlignmentSection) liveAlignmentSection.style.display = 'none';
    if (capturedReviewSection) capturedReviewSection.style.display = 'flex';
  }

  function generateAndProcessDemoCard() {
    stopStripCameraStream();

    const cw = 800;
    const ch = 500;
    photoCanvas.width = cw;
    photoCanvas.height = ch;

    photoCtx.fillStyle = '#0F172A';
    photoCtx.fillRect(0, 0, cw, ch);

    const outerRect = getOuterCardRect(cw, ch);

    photoCtx.fillStyle = '#E2E8F0';
    photoCtx.fillRect(outerRect.x, outerRect.y, outerRect.width, outerRect.height);

    photoCtx.fillStyle = '#CBD5E1';
    photoCtx.fillRect(outerRect.x + outerRect.width * 0.04, outerRect.y + outerRect.height * 0.08, outerRect.width * 0.11, outerRect.height * 0.36);
    photoCtx.fillStyle = '#334155';
    photoCtx.font = 'bold 16px monospace';
    photoCtx.fillText('⛶', outerRect.x + outerRect.width * 0.07, outerRect.y + outerRect.height * 0.30);

    const whitePx = getZonePixels(ZONES.whiteRef, outerRect);
    photoCtx.fillStyle = 'rgb(250, 250, 246)';
    photoCtx.fillRect(whitePx.x, whitePx.y, whitePx.w, whitePx.h);

    const greyPx = getZonePixels(ZONES.greyRef, outerRect);
    photoCtx.fillStyle = 'rgb(170, 185, 205)';
    photoCtx.fillRect(greyPx.x, greyPx.y, greyPx.w, greyPx.h);

    const redPx = getZonePixels(ZONES.redRef, outerRect);
    photoCtx.fillStyle = 'rgb(205, 35, 45)';
    photoCtx.fillRect(redPx.x, redPx.y, redPx.w, redPx.h);

    const refStripPx = getZonePixels(ZONES.refStrip, outerRect);
    photoCtx.fillStyle = 'rgb(248, 246, 240)';
    photoCtx.fillRect(refStripPx.x, refStripPx.y, refStripPx.w, refStripPx.h);

    const stripPx = getZonePixels(ZONES.exposedStrip, outerRect);
    photoCtx.fillStyle = 'rgb(195, 155, 125)';
    photoCtx.fillRect(stripPx.x, stripPx.y, stripPx.w, stripPx.h);

    sampleZonesAndDisplay(photoCtx, outerRect);

    if (liveAlignmentSection) liveAlignmentSection.style.display = 'none';
    if (capturedReviewSection) capturedReviewSection.style.display = 'flex';
  }

  // ==========================================
  // 9. DOSE COMPUTATION & DUAL-TIME TELEMETRY
  // ==========================================
  if (computeDoseBtn) {
    computeDoseBtn.addEventListener('click', () => {
      if (!state.sampledColors.whiteRef || !state.sampledColors.refStrip || !state.sampledColors.exposedStrip) {
        alert('Please capture an aligned card photo first.');
        return;
      }

      const shiftHrs = parseFloat(shiftHoursInput ? shiftHoursInput.value : 8.0) || state.shiftHours || 8.0;
      const zoneHrs = parseFloat(activeZoneHoursInput ? activeZoneHoursInput.value : 8.0) || state.activeZoneHours || 8.0;
      state.shiftHours = shiftHrs;
      state.activeZoneHours = zoneHrs;

      const result = computeDoseAlgorithm(
        state.sampledColors.whiteRef,
        state.sampledColors.greyRef,
        state.sampledColors.refStrip,
        state.sampledColors.exposedStrip,
        shiftHrs,
        zoneHrs
      );

      state.latestResult = result;
      autoSaveResultToDatabase(result);

      displayResult(result);
      switchScreen('result-screen');
    });
  }

  function computeDoseAlgorithm(whiteRef, greyRef, refStrip, stripRaw, shiftHrs, zoneHrs) {
    const scaleR = whiteRef.r > 0 ? 255 / whiteRef.r : 1;
    const scaleG = whiteRef.g > 0 ? 255 / whiteRef.g : 1;
    const scaleB = whiteRef.b > 0 ? 255 / whiteRef.b : 1;

    const correctedR = Math.min(255, Math.max(0, Math.round(stripRaw.r * scaleR)));
    const correctedG = Math.min(255, Math.max(0, Math.round(stripRaw.g * scaleG)));
    const correctedB = Math.min(255, Math.max(0, Math.round(stripRaw.b * scaleB)));

    const refCorrR = Math.min(255, Math.max(0, Math.round(refStrip.r * scaleR)));
    const refCorrG = Math.min(255, Math.max(0, Math.round(refStrip.g * scaleG)));
    const refCorrB = Math.min(255, Math.max(0, Math.round(refStrip.b * scaleB)));

    const luminance = 0.299 * correctedR + 0.587 * correctedG + 0.114 * correctedB;
    const refLuminance = 0.299 * refCorrR + 0.587 * refCorrG + 0.114 * refCorrB;

    const darkness = Math.min(255, Math.max(0, 255 - luminance));

    const dose = typeof getCalibratedDose === 'function' ? getCalibratedDose(darkness) : 0;
    
    const validShiftHrs = Math.max(0.1, shiftHrs || state.shiftHours || 8.0);
    const validZoneHrs = Math.max(0.1, zoneHrs || state.activeZoneHours || validShiftHrs);

    const twaPpm = (dose / validShiftHrs);
    const zoneConcPpm = (dose / validZoneHrs);

    let status = '8h Normal Exposure (< 10 ppm)';
    let statusClass = 'status-safe';

    if (dose >= DOSE_THRESHOLD_HIGH || twaPpm >= TWA_THRESHOLD_HIGH || zoneConcPpm >= 15.0) {
      status = '🔴 Danger — STEL / Action Required';
      statusClass = 'status-danger';
    } else if (dose >= DOSE_THRESHOLD_LOW || twaPpm >= TWA_THRESHOLD_LOW || zoneConcPpm >= 10.0) {
      status = '🟡 Elevated — Monitor in Zone';
      statusClass = 'status-warn';
    }

    let zoneStatus = '🟢 Active Task Zone Intensity: Safe (< 10 ppm)';
    let zoneStatusClass = 'status-safe';

    if (zoneConcPpm >= 15.0) {
      zoneStatus = `🔴 Active Zone STEL Hazard: ${zoneConcPpm.toFixed(1)} ppm (> 15 ppm Ceiling Limit!)`;
      zoneStatusClass = 'status-danger';
    } else if (zoneConcPpm >= 10.0) {
      zoneStatus = `🟡 Active Zone Warning: ${zoneConcPpm.toFixed(1)} ppm (Elevated Task Intensity)`;
      zoneStatusClass = 'status-warn';
    }

    const workerId = state.verifiedWorker ? state.verifiedWorker.workerId : (state.workerId || 'EMP-101');
    const shiftDate = state.verifiedWorker ? (state.verifiedWorker.shiftDate || state.shiftDate) : state.shiftDate;

    return {
      workerId,
      shiftDate,
      shiftHours: validShiftHrs,
      activeZoneHours: validZoneHrs,
      whiteRef,
      greyRef,
      refStrip,
      stripRaw,
      scaleFactors: { r: scaleR.toFixed(3), g: scaleG.toFixed(3), b: scaleB.toFixed(3) },
      correctedStrip: { r: correctedR, g: correctedG, b: correctedB },
      luminance: luminance.toFixed(1),
      refLuminance: refLuminance.toFixed(1),
      darkness: darkness.toFixed(1),
      darknessNum: darkness,
      dose: dose.toFixed(1),
      doseNum: dose,
      twaPpm: twaPpm.toFixed(2),
      twaNum: twaPpm,
      zoneConcPpm: zoneConcPpm.toFixed(2),
      zoneConcNum: zoneConcPpm,
      status,
      statusClass,
      zoneStatus,
      zoneStatusClass,
      scannedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };
  }

  function autoSaveResultToDatabase(res) {
    const logId = Date.now();
    const isStelAlert = res.zoneConcNum >= 15.0 || res.twaNum >= 10.0;
    const eventType = isStelAlert ? 'STEL_ALERT' : 'STRIP_SCAN';

    const logEntry = {
      id: logId,
      packetId: null,
      workerId: res.workerId,
      shiftDate: res.shiftDate,
      shiftHours: res.shiftHours,
      activeZoneHours: res.activeZoneHours,
      dose: res.dose,
      doseNum: res.doseNum,
      twaPpm: res.twaPpm,
      twaNum: res.twaNum,
      zoneConcPpm: res.zoneConcPpm,
      zoneConcNum: res.zoneConcNum,
      status: res.status,
      statusClass: res.statusClass,
      scannedAt: new Date().toLocaleDateString() + ' ' + res.scannedAt,
      cloudSynced: false
    };

    const pkt = enqueueAndSyncIoTEvent(eventType, {
      logId,
      workerId: res.workerId,
      workerName: state.activeWorkerName || res.workerId,
      shiftDate: res.shiftDate,
      shiftHours: res.shiftHours,
      activeZoneHours: res.activeZoneHours,
      dose: res.dose,
      doseNum: res.doseNum,
      twaPpm: res.twaPpm,
      twaNum: res.twaNum,
      zoneConcPpm: res.zoneConcPpm,
      zoneConcNum: res.zoneConcNum,
      status: res.status,
      statusClass: res.statusClass,
      scannedAt: logEntry.scannedAt
    });

    logEntry.packetId = pkt.packetId;
    state.logs.unshift(logEntry);
    localStorage.setItem('h2s_dosimeter_logs', JSON.stringify(state.logs));
  }

  // ==========================================
  // 10. DISPLAY RESULT & CONTINUOUS SPLINE
  // ==========================================
  function displayResult(res) {
    if (resultDoseVal) resultDoseVal.textContent = res.dose;
    if (resultTwaVal) resultTwaVal.textContent = res.twaPpm;
    if (resultZoneConcVal) resultZoneConcVal.textContent = res.zoneConcPpm;
    if (resultShiftHoursLabel) resultShiftHoursLabel.textContent = res.shiftHours.toFixed(1);
    if (resultActiveHoursLabel) resultActiveHoursLabel.textContent = res.activeZoneHours.toFixed(1);

    if (resultStatusBadge) {
      resultStatusBadge.textContent = `8h Full-Shift TWA: ${res.twaPpm} ppm (${res.twaNum < 10 ? 'Pass' : 'Exceeded'})`;
      resultStatusBadge.className = `safety-status-banner ${res.twaNum >= 15 ? 'status-danger' : (res.twaNum >= 10 ? 'status-warn' : 'status-safe')}`;
    }

    if (resultZoneStatusBadge) {
      resultZoneStatusBadge.textContent = res.zoneStatus || `Active Task Zone: ${res.zoneConcPpm} ppm`;
      resultZoneStatusBadge.className = `safety-status-banner ${res.zoneStatusClass || 'status-safe'}`;
    }

    const rawRgbStr = `rgb(${res.stripRaw.r}, ${res.stripRaw.g}, ${res.stripRaw.b})`;
    const corrRgbStr = `rgb(${res.correctedStrip.r}, ${res.correctedStrip.g}, ${res.correctedStrip.b})`;

    if (rawSwatch) rawSwatch.style.backgroundColor = rawRgbStr;
    if (correctedSwatch) correctedSwatch.style.backgroundColor = corrRgbStr;

    if (rawRgbText) rawRgbText.textContent = `RGB(${res.stripRaw.r}, ${res.stripRaw.g}, ${res.stripRaw.b})`;
    if (correctedRgbText) correctedRgbText.textContent = `RGB(${res.correctedStrip.r}, ${res.correctedStrip.g}, ${res.correctedStrip.b})`;

    renderContinuousCalibrationChart(resultCurveChartContainer, res.darknessNum, res.doseNum);
  }

  function renderContinuousCalibrationChart(container, activeDarkness, activeDose) {
    if (!container) return;
    container.innerHTML = '';
    const svgWidth = 500;
    const svgHeight = 140;
    const pad = 30;

    const maxD = 110.0;
    const maxK = 255.0;

    const sampleStep = 5;
    const pointsSvg = [];
    for (let k = 0; k <= maxK; k += sampleStep) {
      const dose = typeof getCalibratedDose === 'function' ? getCalibratedDose(k) : 0;
      const x = pad + (k / maxK) * (svgWidth - pad * 2);
      const y = (svgHeight - pad) - (dose / maxD) * (svgHeight - pad * 2);
      pointsSvg.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }

    const activeX = pad + (activeDarkness / maxK) * (svgWidth - pad * 2);
    const activeY = (svgHeight - pad) - (activeDose / maxD) * (svgHeight - pad * 2);

    const svgHtml = `
      <svg viewBox="0 0 ${svgWidth} ${svgHeight}">
        <line x1="${pad}" y1="${svgHeight - pad}" x2="${svgWidth - 10}" y2="${svgHeight - pad}" stroke="#E2E8F0" stroke-width="1.5"/>
        <line x1="${pad}" y1="10" x2="${pad}" y2="${svgHeight - pad}" stroke="#E2E8F0" stroke-width="1.5"/>
        
        <text x="${svgWidth / 2}" y="${svgHeight - 6}" font-size="10" fill="#64748B" font-weight="700" text-anchor="middle">Darkness Index ΔD (0 - 255)</text>
        <text x="12" y="${svgHeight / 2}" font-size="10" fill="#64748B" font-weight="700" text-anchor="middle" transform="rotate(-90 12 ${svgHeight / 2})">Dose (ppm·hr)</text>

        <polyline points="${pointsSvg.join(' ')}" fill="none" stroke="#2563EB" stroke-width="3" stroke-linecap="round"/>

        <circle cx="${activeX}" cy="${activeY}" r="7" fill="#D97706" stroke="#FFFFFF" stroke-width="2"/>
        <text x="${activeX + 10}" y="${activeY - 6}" font-size="10" font-weight="900" fill="#0F172A">${activeDose.toFixed(1)} ppm·hr (${(activeDose / state.activeZoneHours).toFixed(1)} ppm in zone)</text>
      </svg>
    `;

    container.innerHTML = svgHtml;
  }

  // ==========================================
  // 11. AUDIT LOG & COMPLIANCE OPERATIONS
  // ==========================================
  function renderDashboard() {
    if (!logTableBody) return;
    const query = (logSearchInput ? logSearchInput.value : '').toLowerCase().trim();
    const activeId = state.activeWorkerId || state.workerId;

    let roleFilteredLogs = [];
    if (state.userRole === 'admin') {
      roleFilteredLogs = state.logs.filter(log => {
        return log.workerId.toLowerCase().includes(query) || (log.shiftDate && log.shiftDate.includes(query)) || (log.status && log.status.toLowerCase().includes(query));
      });
      if (statTotal) statTotal.textContent = state.logs.length;
      if (statNormal) statNormal.textContent = state.logs.filter(l => l.status.includes('Normal') || l.status.includes('Safe')).length;
      if (statElevatedHigh) statElevatedHigh.textContent = state.logs.filter(l => !l.status.includes('Normal') && !l.status.includes('Safe')).length;
    } else {
      if (!state.faceVerified || !activeId) {
        logTableBody.innerHTML = `
          <tr>
            <td colspan="8" style="text-align: center; color: var(--text-muted); padding: 28px;">
              🔒 <strong>Worker Privacy Shield</strong><br>
              <span style="font-size:0.75rem;">Enroll and verify your Face ID on Step 1 to unlock records.</span>
            </td>
          </tr>
        `;
        if (statTotal) statTotal.textContent = '0';
        if (statNormal) statNormal.textContent = '0';
        if (statElevatedHigh) statElevatedHigh.textContent = '0';
        return;
      }

      const myLogs = state.logs.filter(log => log.workerId.toUpperCase() === activeId.toUpperCase());
      roleFilteredLogs = myLogs.filter(log => {
        return (log.shiftDate && log.shiftDate.includes(query)) || (log.scannedAt && log.scannedAt.toLowerCase().includes(query)) || (log.status && log.status.toLowerCase().includes(query));
      });
      if (statTotal) statTotal.textContent = myLogs.length;
      if (statNormal) statNormal.textContent = myLogs.filter(l => l.status.includes('Normal') || l.status.includes('Safe')).length;
      if (statElevatedHigh) statElevatedHigh.textContent = myLogs.filter(l => !l.status.includes('Normal') && !l.status.includes('Safe')).length;
    }

    logTableBody.innerHTML = '';

    if (roleFilteredLogs.length === 0) {
      logTableBody.innerHTML = `
        <tr>
          <td colspan="8" style="text-align: center; color: var(--text-muted); padding: 24px;">
            ${state.userRole === 'admin' ? 'No matching company records.' : `No exposure logs for Worker ID: <strong>${activeId}</strong>.`}
          </td>
        </tr>
      `;
      return;
    }

    roleFilteredLogs.forEach(log => {
      const tr = document.createElement('tr');
      const shiftHrs = log.shiftHours ? `${parseFloat(log.shiftHours).toFixed(1)}h` : '8.0h';
      const activeHrs = log.activeZoneHours ? `${parseFloat(log.activeZoneHours).toFixed(1)}h` : shiftHrs;
      const twaDisplay = log.twaPpm ? `${log.twaPpm}` : `${(parseFloat(log.dose) / (log.shiftHours || 8)).toFixed(2)}`;
      const zoneDisplay = log.zoneConcPpm ? `${log.zoneConcPpm}` : twaDisplay;
      const cloudBadge = log.cloudSynced
        ? '<span class="sync-badge sync-badge-synced">☁️ Synced</span>'
        : (log.packetId ? '<span class="sync-badge sync-badge-queued">⏳ Queued</span>' : '<span class="sync-badge sync-badge-local">Local</span>');

      tr.innerHTML = `
        <td><strong style="font-family: var(--font-mono); color: #2563EB;">${escapeHtml(log.workerId)}</strong></td>
        <td>${escapeHtml(log.shiftDate)}</td>
        <td><span class="tag-subtle" style="font-size:0.68rem;">${escapeHtml(shiftHrs)} / <strong style="color:var(--color-amber);">${escapeHtml(activeHrs)}</strong></span></td>
        <td><strong>${escapeHtml(log.dose)}</strong></td>
        <td><span style="color: #2563EB; font-family: var(--font-mono); font-weight:700;">${escapeHtml(twaDisplay)}</span></td>
        <td><strong style="color: var(--color-amber); font-family: var(--font-mono);">${escapeHtml(zoneDisplay)}</strong></td>
        <td>${cloudBadge}</td>
        <td><span class="safety-status-banner ${log.statusClass || 'status-safe'}" style="font-size:0.65rem; padding:2px 6px;">${escapeHtml(log.status)}</span></td>
      `;
      logTableBody.appendChild(tr);
    });
  }

  if (logSearchInput) logSearchInput.addEventListener('input', renderDashboard);

  if (exportCsvBtn) {
    exportCsvBtn.addEventListener('click', () => {
      const activeId = state.activeWorkerId || state.workerId;
      if (state.userRole === 'worker' && (!state.faceVerified || !activeId)) {
        alert('Please verify your Face ID first to export your personal records.');
        return;
      }

      let logsToExport = state.userRole === 'admin' ? state.logs : state.logs.filter(l => l.workerId.toUpperCase() === activeId.toUpperCase());

      if (logsToExport.length === 0) {
        alert('No records available to export.');
        return;
      }

      const headers = ['Worker ID', 'Shift Date', 'Shift Hours', 'Active Zone Hours', 'Cumulative Dose (ppm·hr)', '8h Shift TWA (ppm)', 'Active Zone Conc (ppm)', 'Safety Status', 'Timestamp'];
      const csvRows = [headers.join(',')];

      logsToExport.forEach(log => {
        const hours = log.shiftHours || 8.0;
        const activeHours = log.activeZoneHours || hours;
        const twa = log.twaPpm || (parseFloat(log.dose) / hours).toFixed(2);
        const zoneConc = log.zoneConcPpm || (parseFloat(log.dose) / activeHours).toFixed(2);
        csvRows.push([
          `"${log.workerId}"`,
          `"${log.shiftDate}"`,
          `"${hours}"`,
          `"${activeHours}"`,
          `"${log.dose}"`,
          `"${twa}"`,
          `"${zoneConc}"`,
          `"${log.status}"`,
          `"${log.scannedAt}"`
        ].join(','));
      });

      const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `h2s_compliance_audit_${state.userRole === 'admin' ? 'master_company' : activeId}_${new Date().toISOString().split('T')[0]}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  }

  if (clearLogBtn) {
    clearLogBtn.addEventListener('click', () => {
      if (state.userRole !== 'admin') return;
      if (confirm('Permanently clear all compliance logs in company database?')) {
        state.logs = [];
        localStorage.removeItem('h2s_dosimeter_logs');
        renderDashboard();
      }
    });
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (m) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m];
    });
  }
});
