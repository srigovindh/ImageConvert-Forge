/**
 * imageConverter.js  v3.0
 * ─────────────────────────────────────────────────────────────────────────────
 * Converts images (HEIC, HEIF, WebP, GIF, PNG, JPEG, BMP, TIFF, AVIF)
 * to a target format and renames the file accordingly.
 *
 * Changelog
 * ─────────────────────────────────────────────────────────────────────────────
 * v3.0 (current)
 *   • CRITICAL FIX: OutSystems BinaryData is a Base64 string, not raw bytes.
 *     Added base64ToUint8Array() and base64ToBlob() helpers.
 *     browserConvertImage() now auto-detects Base64 input and decodes it
 *     before constructing the Blob — fixes "The source image could not be
 *     decoded." for ALL image types (JPG, PNG, WebP, GIF, HEIC, etc.).
 *   • Added empty-blob guard: throws a clear message if the decoded Blob
 *     has 0 bytes so misconfigured inputs are caught immediately.
 *   • Error messages now include blob size to aid debugging.
 *
 * v2.0
 *   • MIME type always derived from filename extension before decoding —
 *     fixes the same error when Blob arrives as application/octet-stream.
 *   • Added resolveMime(), getExtension(), EXT_TO_MIME map.
 *   • Added mimeOverride param to browserConvertImage().
 *   • HEIC detection: extension-first, magic-byte fallback.
 *
 * v1.0
 *   • Initial release — browser (Canvas + heic2any) and Node.js (sharp +
 *     heic-convert) implementations with unified convertImage() entry point.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Browser dependency (HEIC/HEIF only):
 *   <script src="https://cdn.jsdelivr.net/npm/heic2any/dist/heic2any.min.js"></script>
 *
 * Node.js dependencies:
 *   npm install sharp heic-convert
 * ─────────────────────────────────────────────────────────────────────────────
 */


/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 1 — SHARED CONSTANTS & UTILITIES
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Supported output formats → MIME type + canonical file extension.
 */
const FORMAT_MAP = {
  jpeg: { mime: "image/jpeg", ext: "jpg"  },
  jpg:  { mime: "image/jpeg", ext: "jpg"  },
  png:  { mime: "image/png",  ext: "png"  },
  webp: { mime: "image/webp", ext: "webp" },
  gif:  { mime: "image/gif",  ext: "gif"  },
  bmp:  { mime: "image/bmp",  ext: "bmp"  },
  tiff: { mime: "image/tiff", ext: "tiff" },
  avif: { mime: "image/avif", ext: "avif" },
};

/**
 * File extension → correct MIME type.
 * Used to fix Blobs that arrive as application/octet-stream.
 */
const EXT_TO_MIME = {
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
  png:  "image/png",
  webp: "image/webp",
  gif:  "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  bmp:  "image/bmp",
  tiff: "image/tiff",
  tif:  "image/tiff",
  avif: "image/avif",
};

/* ─── String / MIME helpers ─────────────────────────────────────────────── */

/**
 * Extract the lowercase extension from a filename.
 * @param {string} filename  e.g. "photo.HEIC"
 * @returns {string}         e.g. "heic"
 */
function getExtension(filename) {
  return (filename || "").split(".").pop().toLowerCase().trim();
}

/**
 * Resolve the correct MIME type for a source file.
 * Priority: mimeOverride → filename extension → existing Blob type → fallback.
 *
 * @param {string} filename       - e.g. "photo.webp"
 * @param {string} [blobType]     - The Blob/File's current .type
 * @param {string} [mimeOverride] - Caller-supplied MIME (highest priority)
 * @returns {string}
 */
function resolveMime(filename, blobType, mimeOverride) {
  if (mimeOverride && mimeOverride !== "application/octet-stream") {
    return mimeOverride;
  }
  const ext = getExtension(filename);
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  if (blobType && blobType !== "application/octet-stream") return blobType;
  return "application/octet-stream";
}

/**
 * Replace the extension in a filename with the target format's extension.
 *
 * @param {string} originalName  - e.g. "photo.heic"
 * @param {string} targetFormat  - e.g. "png"
 * @returns {string}             - e.g. "photo.png"
 */
function renameFile(originalName, targetFormat) {
  const fmt  = targetFormat.toLowerCase().replace(/^\./, "");
  const info = FORMAT_MAP[fmt];
  if (!info) throw new Error(`Unsupported target format: "${targetFormat}"`);
  const base = (originalName || "image").replace(/\.[^/.]+$/, "");
  return `${base}.${info.ext}`;
}

/**
 * Detect HEIC / HEIF via magic bytes (ftyp box at offset 4).
 * Fallback for when the file extension is missing or untrustworthy.
 *
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {boolean}
 */
function isHeicBuffer(buffer) {
  try {
    const view = new Uint8Array(
      buffer instanceof ArrayBuffer ? buffer : buffer.buffer,
      0,
      12
    );
    // Bytes 4–7 must spell "ftyp"
    if (!(
      view[4] === 0x66 && // f
      view[5] === 0x74 && // t
      view[6] === 0x79 && // y
      view[7] === 0x70    // p
    )) return false;
    // Bytes 8–11 are the major brand.
    // AVIF files also have an "ftyp" box but brand "avif"/"avis" — exclude them.
    // Only treat heic / heif / mif1 / msf1 brands as HEIC.
    const brand = String.fromCharCode(view[8], view[9], view[10], view[11]);
    return ["heic", "heif", "mif1", "msf1"].includes(brand);
  } catch {
    return false;
  }
}

/* ─── Base64 helpers (v3.0 — critical for OutSystems BinaryData) ────────── */

/**
 * Detect whether a value is a Base64 string (with or without a data-URI prefix).
 * OutSystems BinaryData is always a Base64 string, never a typed array.
 *
 * @param {*} value
 * @returns {boolean}
 */
function isBase64String(value) {
  if (typeof value !== "string") return false;
  // Accept data URIs:  "data:image/jpeg;base64,/9j/..."
  if (value.startsWith("data:")) return true;
  // Accept plain Base64 (only valid Base64 characters + padding)
  return /^[A-Za-z0-9+/\r\n]+=*$/.test(value.trim());
}

/**
 * Decode a Base64 string (plain or data-URI) to a Uint8Array.
 *
 * This is the KEY fix for OutSystems:
 *   BinaryData arrives as Base64 text, e.g. "/9j/4AAQSkZJRgAB..."
 *   Passing that string directly to new Blob([string]) wraps the ASCII
 *   text characters, NOT the binary image data — causing decode failures.
 *   This function converts it to real binary bytes first.
 *
 * @param {string} base64  - Plain Base64 or "data:<mime>;base64,<data>"
 * @returns {Uint8Array}
 */
function base64ToUint8Array(base64) {
  const raw    = base64.includes(",") ? base64.split(",")[1] : base64;
  const binary = atob(raw.trim());
  const bytes  = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decode a Base64 string to a Blob with the given MIME type.
 *
 * @param {string} base64    - Plain Base64 or data-URI
 * @param {string} mimeType  - e.g. "image/jpeg"
 * @returns {Blob}
 */
function base64ToBlob(base64, mimeType) {
  return new Blob([base64ToUint8Array(base64)], { type: mimeType });
}


/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 2 — BROWSER IMPLEMENTATION
   ───────────────────────────────────────────────────────────────────────────
   Handles ALL of these input scenarios automatically:
     A) File / Blob with correct MIME     (standard browser file picker)
     B) File / Blob with wrong MIME       (application/octet-stream)
     C) Base64 string (plain or data-URI) (OutSystems BinaryData) ← v3.0 fix
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Convert an image to the target format in the browser.
 *
 * @param {File|Blob|string} inputFile     - Image as File, Blob, or Base64 string.
 * @param {string}           targetFormat  - "png"|"jpeg"|"webp"|"gif"|"bmp"|"tiff"|"avif"
 * @param {string}           [originalName]- Filename (required when inputFile is Base64).
 * @param {number}           [quality=0.92]- Lossy quality 0–1.
 * @param {string}           [mimeOverride]- Force a specific source MIME type.
 * @returns {Promise<{ blob: Blob, fileName: string }>}
 */
async function browserConvertImage(
  inputFile,
  targetFormat,
  originalName,
  quality = 0.92,
  mimeOverride
) {
  // ── Validate target format ─────────────────────────────────────────────────
  const format = targetFormat.toLowerCase().replace(/^\./, "");
  const info   = FORMAT_MAP[format];
  if (!info) throw new Error(`Unsupported target format: "${format}"`);

  const name        = originalName ?? inputFile?.name ?? "image";
  const newFileName = renameFile(name, format);

  // ── Step 1: Normalise input → ArrayBuffer ──────────────────────────────────
  // v3.0: OutSystems passes BinaryData as a Base64 string.
  //       Detect this and decode to real bytes before anything else.
  let arrayBuf;
  if (isBase64String(inputFile)) {
    // Case C — Base64 string (OutSystems BinaryData)
    arrayBuf = base64ToUint8Array(inputFile).buffer;
  } else if (inputFile instanceof Blob) {
    // Case A / B — File or Blob
    arrayBuf = await inputFile.arrayBuffer();
  } else {
    throw new Error(
      `Unsupported input type: "${typeof inputFile}".\n` +
      `Pass a File, Blob, or Base64 string.`
    );
  }

  // ── Step 2: Re-wrap as Blob with the correct MIME type ─────────────────────
  // Resolves MIME from filename extension, overriding any wrong/missing type.
  const correctMime = resolveMime(name, inputFile?.type, mimeOverride);
  let   sourceBlob  = new Blob([arrayBuf], { type: correctMime });

  // ── Step 3: Guard against empty input ─────────────────────────────────────
  if (sourceBlob.size === 0) {
    throw new Error(
      `Input image "${name}" decoded to 0 bytes.\n` +
      `If using OutSystems, ensure the BinaryData attribute is not empty ` +
      `and that base64ToUint8Array() is called before creating the Blob.`
    );
  }

  // ── Step 4a: Decode TIFF via UTIF.js ─────────────────────────────────────
  // Browsers do NOT support TIFF in createImageBitmap() or <img>.
  // UTIF.js decodes the raw bytes to an RGBA pixel array, which we paint
  // onto a canvas and re-wrap as a PNG blob for the rest of the pipeline.
  const srcExt = getExtension(name);
  const isTiff =
    ["tiff", "tif"].includes(srcExt) ||
    correctMime === "image/tiff"      ||
    correctMime === "image/x-tiff";

  if (isTiff) {
    if (typeof UTIF === "undefined") {
      throw new Error(
        "UTIF.js is not loaded. Add it before imageConverter.js:\n" +
        "Upload UTIF_patched.js to OutSystems Scripts and load it after pako.min.js."
      );
    }
    const ifds = UTIF.decode(arrayBuf);
    if (!ifds || ifds.length === 0) {
      throw new Error(`UTIF could not find any images in "${name}".`);
    }
    UTIF.decodeImage(arrayBuf, ifds[0]);
    const ifd    = ifds[0];
    const width  = ifd.width;
    const height = ifd.height;
    const rgba   = new Uint8ClampedArray(ifd.data.buffer);
    const tiffCanvas  = document.createElement("canvas");
    tiffCanvas.width  = width;
    tiffCanvas.height = height;
    tiffCanvas.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
    sourceBlob = await new Promise((res, rej) =>
      tiffCanvas.toBlob(b => b ? res(b) : rej(new Error("TIFF canvas.toBlob() returned null")), "image/png")
    );
  }

  // ── Step 4b: Decode HEIC / HEIF (AVIF is handled natively — skip heic2any) ──
  const isAvif =
    ["avif", "avis"].includes(srcExt) ||
    correctMime === "image/avif";

  if (!isAvif && !isTiff) {
    // Only run HEIC detection when the file is definitely not AVIF.
    // isHeicBuffer() now brand-checks bytes 8–11 to avoid false-positives,
    // but the explicit isAvif guard above is a second safety net.
    const isHeic =
      ["heic", "heif"].includes(srcExt) ||
      correctMime === "image/heic"       ||
      correctMime === "image/heif"       ||
      isHeicBuffer(arrayBuf);

    if (isHeic) {
      if (typeof heic2any === "undefined") {
        throw new Error(
          "heic2any is not loaded. Add this before imageConverter.js:\n" +
          '<script src="https://cdn.jsdelivr.net/npm/heic2any/dist/heic2any.min.js"></script>'
        );
      }
      let converted = await heic2any({ blob: sourceBlob, toType: "image/png" });
      sourceBlob    = Array.isArray(converted) ? converted[0] : converted;
    }
  }

  // ── Step 5: Decode to ImageBitmap ─────────────────────────────────────────
  let bitmap;
  try {
    bitmap = await createImageBitmap(sourceBlob);
  } catch (err) {
    throw new Error(
      `Could not decode image "${name}".\n` +
      `  MIME : ${sourceBlob.type}\n` +
      `  Size : ${sourceBlob.size} bytes\n` +
      `  Error: ${err.message}\n\n` +
      `Common causes:\n` +
      `  1. OutSystems BinaryData was passed without Base64 decoding.\n` +
      `     Fix: ensure inputFile is the Base64 string from BinaryData, not\n` +
      `     a raw Blob constructed from it without decoding.\n` +
      `  2. The file is corrupt or the extension doesn't match the content.\n` +
      `  3. TIFF input must be decoded via UTIF.js (Step 4a) — if you see this\n` +
      `     for a .tiff file, UTIF_patched.js is missing or failed to load.`
    );
  }

  // ── Step 6: Draw onto canvas ───────────────────────────────────────────────
  const canvas = document.createElement("canvas");
  canvas.width  = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close();

  // ── Step 7: GIF guard ─────────────────────────────────────────────────────
  // Canvas API cannot encode GIF — fall back to PNG with a warning.
  let exportMime = info.mime;
  let exportExt  = info.ext;
  if (format === "gif") {
    console.warn(
      "[imageConverter] Browsers cannot encode GIF via the Canvas API.\n" +
      "Falling back to PNG. For true GIF encoding use gif.js:\n" +
      "https://jnordberg.github.io/gif.js/"
    );
    exportMime = "image/png";
    exportExt  = "png";
  }

  // ── Step 8: Encode to target format ───────────────────────────────────────
  const resultBlob = await new Promise((resolve, reject) => {
    const q =
      exportMime === "image/jpeg" || exportMime === "image/webp"
        ? quality
        : undefined;
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("canvas.toBlob() returned null"))),
      exportMime,
      q
    );
  });

  return {
    blob:     resultBlob,
    fileName: exportExt !== info.ext ? renameFile(name, exportExt) : newFileName,
  };
}


/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 3 — NODE.JS IMPLEMENTATION
   ───────────────────────────────────────────────────────────────────────────
   Install:  npm install sharp heic-convert
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Convert an image file to the target format in Node.js.
 *
 * @param {string}  inputPath     - Path to the source image.
 * @param {string}  targetFormat  - "png"|"jpeg"|"webp"|"gif"|"tiff"|"avif"
 * @param {string}  [outputDir]   - Output directory (defaults to same dir as input).
 * @param {number}  [quality=92]  - Lossy quality 1–100.
 * @returns {Promise<{ outputPath: string, fileName: string }>}
 *
 * @example
 *   const { outputPath } = await nodeConvertImage('./photo.heic', 'jpeg', './output');
 */
async function nodeConvertImage(inputPath, targetFormat, outputDir, quality = 92) {
  const fs          = await import("fs/promises");
  const path        = await import("path");
  const sharp       = (await import("sharp")).default;
  const heicConvert = (await import("heic-convert")).default;

  const format = targetFormat.toLowerCase().replace(/^\./, "");
  const info   = FORMAT_MAP[format];
  if (!info) throw new Error(`Unsupported target format: "${format}"`);

  const srcName    = path.basename(inputPath);
  const srcExt     = getExtension(srcName);
  const fileName   = renameFile(srcName, format);
  const dir        = outputDir ?? path.dirname(inputPath);
  const outputPath = path.join(dir, fileName);

  let inputBuffer = await fs.readFile(inputPath);

  // Decode HEIC / HEIF to PNG buffer before handing to sharp
  if (["heic", "heif"].includes(srcExt) || isHeicBuffer(inputBuffer.buffer)) {
    inputBuffer = await heicConvert({ buffer: inputBuffer, format: "PNG", quality: 1 });
  }

  let pipeline = sharp(inputBuffer);

  switch (format) {
    case "jpeg":
    case "jpg":
      pipeline = pipeline.jpeg({ quality });
      break;
    case "png":
      pipeline = pipeline.png({ compressionLevel: Math.round((100 - quality) / 11) });
      break;
    case "webp":
      pipeline = pipeline.webp({ quality });
      break;
    case "gif":
      pipeline = pipeline.gif();
      break;
    case "tiff":
      pipeline = pipeline.tiff({ quality });
      break;
    case "avif":
      pipeline = pipeline.avif({ quality });
      break;
    case "bmp":
      throw new Error(
        "sharp does not support BMP output. " +
        "Export as PNG instead, or use the 'bmp-js' npm package."
      );
    default:
      throw new Error(`No sharp encoder for format: "${format}"`);
  }

  await pipeline.toFile(outputPath);
  return { outputPath, fileName };
}


/* ═══════════════════════════════════════════════════════════════════════════
   SECTION 4 — UNIFIED ENTRY POINT
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Convert an image to a target format with automatic filename update.
 * Auto-selects browser or Node.js implementation based on runtime.
 *
 * Browser inputs : File, Blob, or Base64 string (OutSystems BinaryData).
 * Node.js inputs : file-path string.
 *
 * @param {File|Blob|string}  input         - Image source.
 * @param {string}            targetFormat  - Desired output format.
 * @param {object}            [options]
 * @param {string}            [options.originalName] - (browser) Original filename.
 * @param {string}            [options.mimeOverride] - (browser) Force source MIME.
 * @param {string}            [options.outputDir]    - (node)    Output directory.
 * @param {number}            [options.quality]      - Compression quality.
 * @returns {Promise<{ blob?: Blob, fileName: string, outputPath?: string }>}
 */
async function convertImage(input, targetFormat, options = {}) {
  const isNode =
    typeof process !== "undefined" &&
    process.versions != null &&
    process.versions.node != null;

  if (isNode) {
    if (typeof input !== "string") {
      throw new Error("Node.js mode: `input` must be a file-path string.");
    }
    return nodeConvertImage(input, targetFormat, options.outputDir, options.quality);
  }

  // Browser — accepts File, Blob, or Base64 string
  if (typeof input !== "string" && !(input instanceof Blob)) {
    throw new Error("Browser mode: `input` must be a File, Blob, or Base64 string.");
  }
  return browserConvertImage(
    input,
    targetFormat,
    options.originalName,
    options.quality,
    options.mimeOverride
  );
}


/* ═══════════════════════════════════════════════════════════════════════════
   EXPORTS
   ═══════════════════════════════════════════════════════════════════════════ */

if (typeof module !== "undefined") {
  module.exports = {
    convertImage,
    browserConvertImage,
    nodeConvertImage,
    renameFile,
    resolveMime,
    getExtension,
    isHeicBuffer,
    isBase64String,
    base64ToUint8Array,
    base64ToBlob,
    FORMAT_MAP,
    EXT_TO_MIME,
  };
}

if (typeof window !== "undefined") {
  window.convertImage        = convertImage;
  window.browserConvertImage = browserConvertImage;
  window.renameFile          = renameFile;
  window.resolveMime         = resolveMime;
  window.base64ToUint8Array  = base64ToUint8Array;
  window.base64ToBlob        = base64ToBlob;
  window.isBase64String      = isBase64String;
}


/* ═══════════════════════════════════════════════════════════════════════════
   USAGE EXAMPLES
   ═══════════════════════════════════════════════════════════════════════════

   ── OUTSYSTEMS CLIENT ACTION (JavaScript node) ───────────────────────────

   Inputs  : ImageBinary    (BinaryData)
             OriginalFileName (Text)
             TargetFormat   (Text)   e.g. "png", "jpeg", "webp"
   Outputs : ConvertedBinary (BinaryData)
             NewFileName    (Text)

   // OutSystems BinaryData is a Base64 string.
   // Pass it directly — browserConvertImage() detects and decodes it
   // automatically via isBase64String() + base64ToUint8Array().

   convertImage(
     $parameters.ImageBinary,          // Base64 string — handled automatically
     $parameters.TargetFormat,
     { originalName: $parameters.OriginalFileName, quality: 0.92 }
   ).then(function(result) {
     var reader = new FileReader();
     reader.onloadend = function() {
       // Split off the "data:image/png;base64," prefix
       $parameters.ConvertedBinary = reader.result.split(',')[1];
       $parameters.NewFileName     = result.fileName;
       $resolve();
     };
     reader.readAsDataURL(result.blob);
   }).catch(function(err) { $reject(err.message); });


   ── BROWSER (plain HTML file picker) ─────────────────────────────────────

   <!-- Load heic2any for HEIC/HEIF support, then this script -->
   <script src="https://cdn.jsdelivr.net/npm/heic2any/dist/heic2any.min.js"></script>
   <script src="imageConverter.js"></script>

   <input type="file" id="fileInput" accept="image/*,.heic,.heif" />
   <select id="fmt">
     <option value="png">PNG</option>
     <option value="jpeg">JPEG</option>
     <option value="webp">WebP</option>
     <option value="avif">AVIF</option>
   </select>
   <button onclick="handleConvert()">Convert & Download</button>

   <script>
     async function handleConvert() {
       const file   = document.getElementById('fileInput').files[0];
       const format = document.getElementById('fmt').value;
       if (!file) return alert('Select an image first.');

       const { blob, fileName } = await convertImage(file, format, {
         originalName: file.name,
         quality: 0.92,
       });

       const a = document.createElement('a');
       a.href     = URL.createObjectURL(blob);
       a.download = fileName;
       a.click();
     }
   </script>


   ── NODE.JS ──────────────────────────────────────────────────────────────

   // Install: npm install sharp heic-convert
   const { convertImage } = require('./imageConverter');

   // HEIC → JPEG
   const { outputPath } = await convertImage('./photo.HEIC', 'jpeg', {
     outputDir: './output',
     quality: 90,
   });
   console.log('Saved:', outputPath); // ./output/photo.jpg

   // WebP → PNG
   await convertImage('./banner.webp', 'png', { outputDir: './dist' });

   // GIF → WebP
   await convertImage('./loading.gif', 'webp', { quality: 85 });

   // JPEG → AVIF
   await convertImage('./photo.jpg', 'avif', { quality: 80 });

   ═══════════════════════════════════════════════════════════════════════════ */
