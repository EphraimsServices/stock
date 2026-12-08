/* Stockline camera barcode add-on. Classic deferred script AFTER categories.js. */
'use strict';
(() => {
  // Guard against the script being included twice (two dialogs with the same
  // IDs and a double-wrapped openEditor).
  if (document.getElementById('barcodeDialog')) return;

  // zxing-wasm v2 API (readBarcodes + hyphenated format names). The IIFE build
  // registers window.ZXingWASM and fetches its .wasm from the same jsDelivr
  // version. Pin an exact 2.x version for production.
  const ZXING_VERSION = '2';
  const LIBRARY_URL = `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_VERSION}/dist/iife/reader/index.js`;
  const READER_OPTIONS = {
    formats: ['EAN-13', 'EAN-8', 'UPC-A', 'UPC-E', 'Code128', 'Code39', 'Code93', 'ITF', 'Codabar'],
    tryHarder: true,
    tryRotate: true,      // barcode held sideways
    tryInvert: false,     // light-on-dark labels are rare; enable if you need them
    tryDownscale: true,
    maxNumberOfSymbols: 1,
  };
  const SCAN_INTERVAL_MS = 125;   // ≈8 fps, as before
  const MAX_FRAME_WIDTH = 1280;   // downscale large camera frames for speed
  const CONFIRMATIONS = 2;        // same value on consecutive frames before accepting

  let libraryPromise;
  let session = null;
  let targetInput = null;
  let triggerButton = null;
  const dialog = document.createElement('dialog');
  dialog.id = 'barcodeDialog'; dialog.className = 'barcode-dialog';
  dialog.setAttribute('aria-labelledby', 'barcodeTitle');
  dialog.innerHTML = `
    <div class="dialogHeader"><div><h2 id="barcodeTitle">Scan product barcode</h2><p class="muted">Place the whole barcode inside the camera view.</p></div><button type="button" id="barcodeClose" class="secondary icon" aria-label="Close barcode scanner">×</button></div>
    <p id="barcodeStatus" class="barcode-status" role="status" aria-live="polite"></p>
    <div id="barcodeReader" class="barcode-reader"></div>
    <div id="barcodeResult" hidden><label>Scanned SKU<input id="barcodeValue" type="text" maxlength="80" autocomplete="off" spellcheck="false"></label><p class="muted">Check the code against the label before using it. Leading zeros are kept.</p></div>
    <p id="barcodeError" class="error" role="alert"></p>
    <div class="dialogFooter"><button type="button" id="barcodeRetry" class="secondary">Restart camera</button><button type="button" id="barcodeCancel" class="secondary">Cancel</button><button type="button" id="barcodeUse" hidden>Use this barcode</button></div>`;
  document.body.append(dialog);
  const get = id => document.getElementById(id);

  // Loads the script AND instantiates the wasm, so a blocked .wasm download
  // is reported here instead of as silent per-frame failures.
  function loadLibrary() {
    if (libraryPromise) return libraryPromise;
    libraryPromise = new Promise((resolve, reject) => {
      let timer, settled = false, script = null;
      const fail = () => {
        if (settled) return; settled = true;
        clearTimeout(timer); script?.remove(); libraryPromise = null;
        reject(Error('Could not load the barcode scanner. Check your connection or content blocker, or type the SKU manually.'));
      };
      const prepare = async () => {
        const Z = window.ZXingWASM;
        if (!Z?.readBarcodes || !Z.prepareZXingModule) return fail();
        try {
          await Z.prepareZXingModule({ fireImmediately: true });
          if (settled) return; settled = true;
          clearTimeout(timer); resolve(Z);
        } catch { fail(); }
      };
      timer = setTimeout(fail, 20000);
      if (window.ZXingWASM) { void prepare(); return; }
      script = document.createElement('script');
      script.src = LIBRARY_URL; script.async = true; script.crossOrigin = 'anonymous';
      script.onload = prepare; script.onerror = fail;
      document.head.append(script);
    });
    return libraryPromise;
  }
  function cameraError(error) {
    const name = error?.name || ''; const message = String(error?.message || error || '');
    if (/NotAllowed|PermissionDenied|permission|denied/i.test(name + ' ' + message)) return 'Camera access was denied or blocked. Allow camera access in this site’s browser settings, then tap Restart camera. You can also enter the SKU manually.';
    if (/NotFound|DevicesNotFound/i.test(name + ' ' + message)) return 'No camera was found. Open this site on a phone with a camera, or type the SKU manually.';
    if (/NotReadable|TrackStart|Could not start/i.test(name + ' ' + message)) return 'The camera could not start. Close other apps or tabs using it, then try again.';
    return message || 'The camera could not start. You can still type the SKU manually.';
  }
  const isActive = s => !s.cancelled && !s.decoded && session === s && dialog.open;

  async function release(s) {
    if (!s) return;
    s.cancelled = true;
    if (s.cleanup) return s.cleanup;
    s.cleanup = (async () => {
      // A permission prompt can outlive the dialog. Stop immediately if a
      // cancelled start later succeeds; do not reuse the reader before cleanup.
      if (s.startPromise) { try { await s.startPromise; } catch {} }
      clearTimeout(s.timer); s.timer = 0;
      if (s.stream) { s.stream.getTracks().forEach(t => t.stop()); s.stream = null; }
      if (s.video) { try { s.video.pause(); } catch {} s.video.srcObject = null; s.video.remove(); s.video = null; }
      s.running = false;
    })();
    await s.cleanup;
  }
  async function openCamera(s) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    s.stream = stream; // release() stops it even if we were cancelled meanwhile
    if (s.cancelled) return;
    const [track] = stream.getVideoTracks();
    try {
      if (track?.getCapabilities?.().focusMode?.includes('continuous')) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      }
    } catch {}
    const video = document.createElement('video');
    video.className = 'barcode-video';
    video.muted = true; video.playsInline = true; video.autoplay = true;
    video.setAttribute('playsinline', ''); video.setAttribute('aria-hidden', 'true');
    video.style.cssText = 'display:block;width:100%;height:auto;';
    video.srcObject = stream;
    get('barcodeReader').replaceChildren(video);
    s.video = video;
    await video.play();
    if (!video.videoWidth) await new Promise(r => video.addEventListener('loadedmetadata', r, { once: true }));
  }
  function scanLoop(s, Z) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const tick = async () => {
      s.timer = 0;
      if (!isActive(s)) return;
      const v = s.video;
      if (v && v.readyState >= 2 && v.videoWidth) {
        const scale = Math.min(1, MAX_FRAME_WIDTH / v.videoWidth);
        const w = Math.round(v.videoWidth * scale), h = Math.round(v.videoHeight * scale);
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        ctx.drawImage(v, 0, 0, w, h);
        let results = [];
        try { results = await Z.readBarcodes(ctx.getImageData(0, 0, w, h), READER_OPTIONS); }
        catch (error) { console.warn('Stockline barcode decode failed:', error); }
        if (!isActive(s)) return;
        const hit = results.find(r => r.isValid && r.text);
        if (hit) {
          const value = String(hit.text).trim();
          if (!value || value.length > 80) {
            s.lastText = ''; s.hits = 0;
            get('barcodeError').textContent = 'This barcode is empty or longer than the 80-character SKU limit. Scan another label.';
          } else {
            s.hits = value === s.lastText ? s.hits + 1 : 1; s.lastText = value;
            if (s.hits >= CONFIRMATIONS) {
              s.decoded = true;
              console.info('Stockline decoded barcode:', value, hit.format);
              void acceptScan(s, value);
              return;
            }
          }
        }
      }
      if (isActive(s)) s.timer = setTimeout(tick, SCAN_INTERVAL_MS);
    };
    void tick();
  }
  async function startCamera() {
    if (!dialog.open) return;
    const previous = session;
    if (previous) previous.cancelled = true;
    const s = { stream: null, video: null, timer: 0, running: false, cancelled: false, decoded: false, startPromise: null, cleanup: null, lastText: '', hits: 0 }; session = s;
    get('barcodeRetry').disabled = true; get('barcodeError').textContent = '';
    get('barcodeResult').hidden = true; get('barcodeUse').hidden = true;
    get('barcodeReader').hidden = false; get('barcodeStatus').textContent = 'Preparing camera…';
    try {
      await release(previous);
      if (s.cancelled || session !== s || !dialog.open) return;
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw Error('Camera scanning requires HTTPS and a supported browser. Open the hosted site directly in Safari, Chrome, or Firefox, or enter the SKU manually.');
      const Z = await loadLibrary();
      if (s.cancelled || session !== s || !dialog.open) return;
      get('barcodeStatus').textContent = 'Allow camera access if asked, then aim at the barcode.';
      s.startPromise = openCamera(s);
      await s.startPromise; s.running = true;
      if (s.cancelled || session !== s || !dialog.open) { await release(s); return; }
      get('barcodeStatus').textContent = 'Scanning… Hold steady with the full barcode visible and well lit.';
      scanLoop(s, Z);
    } catch (error) {
      if (!s.cancelled && session === s && dialog.open) { get('barcodeError').textContent = cameraError(error); get('barcodeStatus').textContent = 'Scanner unavailable. Manual SKU entry still works.'; }
    } finally {
      if (session === s && dialog.open) get('barcodeRetry').disabled = false;
    }
  }
  async function acceptScan(s, value) {
    const destination = targetInput;

    // Stop scanning and release the camera first.
    await release(s);

    if (session !== s || !dialog.open) return;

    const barcode = String(value).trim();

    if (!barcode || barcode.length > 80) {
      get('barcodeError').textContent =
        'The barcode must contain between 1 and 80 characters.';
      return;
    }

    if (!destination?.isConnected) {
      closeScanner();
      return;
    }

    // SEARCH: insert the barcode and search immediately.
    if (destination === $('search')) {
      destination.value = barcode;

      // Clear filters so they do not hide the scanned product.
      $('filter').value = 'all';

      const categoryFilter = document.getElementById('categoryFilter');
      if (categoryFilter) {
        categoryFilter.value = '';
      }

      destination.dispatchEvent(
        new Event('input', { bubbles: true })
      );

      closeScanner();

      setTimeout(() => {
        if (destination.isConnected) destination.focus();
      }, 0);

      return;
    }
    // In Add Item, an existing scanned SKU opens stock changes.
    if (
      destination === $('fields').querySelector('input[name="SKU"]') &&
      typeof window.stocklineUseExistingScannedSKU === 'function' &&
      window.stocklineUseExistingScannedSKU(barcode, closeScanner)
    ) {
      return;
    }
    // SKU: fill the field without submitting the product.
    if (!$('editor').open) {
      closeScanner();
      return;
    }

    destination.value = barcode;

    destination.dispatchEvent(
      new Event('input', { bubbles: true })
    );

    destination.dispatchEvent(
      new Event('change', { bubbles: true })
    );

    closeScanner();

    setTimeout(() => {
      if (destination.isConnected && $('editor').open) {
        destination.focus();
      }
    }, 0);
  }
  function closeScanner() {
    if (dialog.open) dialog.close();
  }
  dialog.addEventListener('close', () => {
    const old = session; if (old) old.cancelled = true;
    void release(old);
    // Keep the session reference until cleanup finishes, so rapid reopening
    // waits before attaching another camera to the same reader element.
    if (triggerButton?.isConnected) triggerButton.focus();
  });
  get('barcodeClose').onclick = closeScanner; get('barcodeCancel').onclick = closeScanner;
  get('barcodeRetry').onclick = () => { get('barcodeRetry').textContent = 'Restart camera'; void startCamera(); };
  get('barcodeUse').onclick = () => {
    const value = get('barcodeValue').value.trim();
    if (!value || value.length > 80) { get('barcodeError').textContent = 'Enter a barcode between 1 and 80 characters.'; return; }
    // When opened from Search, use the barcode as a search query.
    if (targetInput === $('search')) {
      targetInput.value = value;

      // Clear filters so they don't hide the scanned product.
      $('filter').value = 'all';

      const categoryFilter = document.getElementById('categoryFilter');
      if (categoryFilter) {
        categoryFilter.value = '';
      }

      targetInput.dispatchEvent(new Event('input', { bubbles: true }));

      closeScanner();

      // Restore focus after the scanner's normal close handler finishes.
      setTimeout(() => $('search').focus(), 0);
      return;
    }
    if (!targetInput?.isConnected || !$('editor').open) { closeScanner(); return; }
    const duplicate = state.items.find(p => p.ID !== selected?.ID && String(p.SKU || '').trim().toLowerCase() === value.toLowerCase());
    if (duplicate) { get('barcodeError').textContent = 'That SKU is already used by ' + duplicate.Name + '. Scan another item or cancel.'; return; }
    targetInput.value = value;
    targetInput.dispatchEvent(new Event('input', { bubbles: true }));
    targetInput.dispatchEvent(new Event('change', { bubbles: true }));
    closeScanner(); targetInput.focus();
  };

  const SCAN_ICON = '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 7V4h3m10 0h3v3M4 17v3h3m10 0h3v-3M7 8v8m3-8v8m3-8v8m4-8v8"/></svg><span>Scan</span>';

  const previousOpenEditor = openEditor;
  openEditor = function openEditorWithBarcode(action, id) {
    previousOpenEditor(action, id);
    if (!$('editor').open || !['addItem', 'editItem'].includes(action)) return;
    const input = $('fields').querySelector('input[name="SKU"]');
    if (!input || input.closest('.sku-scan-row')) return;
    input.autocomplete = 'off'; input.spellcheck = false; input.type = 'text';
    const row = document.createElement('div'); row.className = 'sku-scan-row';
    input.parentElement.insertBefore(row, input); row.append(input);
    const button = document.createElement('button'); button.type = 'button'; button.className = 'sku-scan-button secondary';
    button.setAttribute('aria-label', 'Scan a barcode into the SKU field'); button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'barcodeDialog');
    button.innerHTML = SCAN_ICON;
    button.onclick = event => {
      event.preventDefault(); targetInput = input; triggerButton = button;
      get('barcodeError').textContent = ''; get('barcodeRetry').textContent = 'Restart camera';
      get('barcodeTitle').textContent = 'Scan product barcode';
      get('barcodeUse').textContent = 'Use this barcode';
      dialog.showModal();
      void startCamera();
    };
    row.append(button);
  };

  // Add a scanner button beside the inventory search field.
  const searchInput = $('search');

  if (searchInput && !document.getElementById('searchBarcodeButton')) {
    const searchRow = document.createElement('div');
    searchRow.className = 'sku-scan-row search-scan-row';

    searchInput.parentElement.insertBefore(searchRow, searchInput);
    searchRow.append(searchInput);

    const searchButton = document.createElement('button');
    searchButton.id = 'searchBarcodeButton';
    searchButton.type = 'button';
    searchButton.className = 'sku-scan-button secondary';

    searchButton.setAttribute('aria-label', 'Scan a barcode to search inventory');
    searchButton.setAttribute('aria-haspopup', 'dialog');
    searchButton.setAttribute('aria-controls', 'barcodeDialog');

    searchButton.innerHTML = SCAN_ICON;

    searchButton.onclick = event => {
      event.preventDefault();

      targetInput = searchInput;
      triggerButton = searchButton;

      get('barcodeTitle').textContent = 'Scan to search inventory';
      get('barcodeUse').textContent = 'Search this barcode';
      get('barcodeError').textContent = '';
      get('barcodeRetry').textContent = 'Restart camera';

      dialog.showModal();
      void startCamera();
    };

    searchRow.append(searchButton);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && dialog.open) closeScanner(); });
  window.addEventListener('pagehide', () => { if (session) void release(session); });
})();