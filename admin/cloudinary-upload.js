/**
 * Upload-only Cloudinary media library for Decap CMS.
 *
 * Replaces Cloudinary's login-based media library with an unsigned upload
 * dialog. Preset and size-limit details live in README.md.
 */
(() => {
  "use strict";

  const LIBRARY_NAME = "cloudinary-upload";
  const MAX_EDGE = 2048;
  // Cloudinary presets cannot enforce a byte-size limit, so this is the one
  // client-side guard before uploading.
  const MAX_FILE_SIZE = 10 * 1024 * 1024;
  const LOSSY_QUALITY = 0.9;
  const REQUEST_TIMEOUT = 120000;
  const ISO_SCAN_BYTES = 2 * 1024 * 1024;
  const ANIMATION_SCAN_BYTES = 64 * 1024;

  const EXTENSION_MIME = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    avif: "image/avif",
    heic: "image/heic",
    heif: "image/heif",
  };
  const ALLOWED_TYPES = new Set([
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/avif",
    "image/avif-sequence",
    "image/heic",
    "image/heif",
    "image/heic-sequence",
    "image/heif-sequence",
    "image/x-heic",
    "image/x-heif",
  ]);
  const OUTPUT_TYPE = {
    "image/jpeg": "image/jpeg",
    "image/jpg": "image/jpeg",
    "image/png": "image/png",
    "image/webp": "image/webp",
    "image/avif": "image/webp",
    "image/avif-sequence": "image/webp",
    "image/heic": "image/jpeg",
    "image/heif": "image/jpeg",
    "image/heic-sequence": "image/jpeg",
    "image/heif-sequence": "image/jpeg",
    "image/x-heic": "image/jpeg",
    "image/x-heif": "image/jpeg",
  };
  const EXTENSION_BY_MIME = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/heic": "heic",
    "image/heif": "heif",
  };
  const ANIMATED_EXTENSIONS = new Set(["png", "webp", "avif", "heic", "heif"]);
  const ACCEPT = Object.keys(EXTENSION_MIME)
    .map((extension) => `.${extension}`)
    .concat([...ALLOWED_TYPES])
    .join(",");

  class UploadError extends Error {}

  const extensionOf = (name = "") =>
    (/\.([^.]+)$/.exec(name)?.[1] || "").toLowerCase();

  const typeOf = (file) =>
    (file.type || EXTENSION_MIME[extensionOf(file.name)] || "")
      .toLowerCase()
      .split(";")[0];

  const isAccepted = (file) => {
    const type = typeOf(file);
    const rawType = (file.type || "").toLowerCase().split(";")[0];

    return (
      ALLOWED_TYPES.has(type) ||
      (Boolean(EXTENSION_MIME[extensionOf(file.name)]) &&
        (!rawType || rawType === "application/octet-stream"))
    );
  };

  const formatBytes = (bytes) => {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;

    return `${bytes} bytes`;
  };

  const readPrefix = (file, length) => file.slice(0, length).arrayBuffer();

  const latin1 = new TextDecoder("latin1");
  const ascii = (bytes, offset = 0, length = bytes.length) =>
    latin1.decode(bytes.subarray(offset, offset + length));

  // Canvas would drop every frame but the first, so animated images keep their
  // original bytes.
  async function isAnimated(file) {
    const extension = extensionOf(file.name);

    if (!ANIMATED_EXTENSIONS.has(extension)) return false;

    let buffer;

    try {
      buffer = await readPrefix(file, ANIMATION_SCAN_BYTES);
    } catch {
      return false;
    }

    const bytes = new Uint8Array(buffer);

    if (extension === "png") {
      return (
        ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n" &&
        ascii(bytes).includes("acTL")
      );
    }

    if (extension === "webp") {
      if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") {
        return false;
      }

      const view = new DataView(buffer);

      for (let offset = 12; offset + 8 <= bytes.length; ) {
        const type = ascii(bytes, offset, 4);
        const size = view.getUint32(offset + 4, true);

        if (type === "ANIM" || type === "ANMF") return true;
        if (type === "VP8X" && offset + 9 <= bytes.length) {
          if ((bytes[offset + 8] & 0x02) !== 0) return true;
        }

        offset += 8 + size + (size & 1);
      }

      return false;
    }

    // AVIF/HEIF sequences use an "avis" or "hevc"/"hevx"/"hevm"/"hevs" brand.
    return ["avis", "hevc", "hevx", "hevm", "hevs"].includes(
      ascii(bytes, 8, 4)
    );
  }

  // HEIC/HEIF are not decodable in every browser. Read the primary image's
  // dimensions from the container so small files can still be uploaded.
  async function isoDimensions(file) {
    try {
      const buffer = await readPrefix(file, ISO_SCAN_BYTES);
      const view = new DataView(buffer);
      const text = ascii(new Uint8Array(buffer));
      let largest = null;
      let index = 0;

      while ((index = text.indexOf("ispe", index)) !== -1) {
        const widthOffset = index + 8;
        const heightOffset = index + 12;

        if (heightOffset + 4 <= buffer.byteLength) {
          const width = view.getUint32(widthOffset);
          const height = view.getUint32(heightOffset);

          if (
            width > 0 &&
            height > 0 &&
            width <= 100000 &&
            height <= 100000 &&
            (!largest || width * height > largest.width * largest.height)
          ) {
            largest = { width, height };
          }
        }

        index += 4;
      }

      return largest;
    } catch {
      return null;
    }
  }

  async function decodeImage(file) {
    const objectURL = URL.createObjectURL(file);
    const image = new Image();

    image.src = objectURL;

    try {
      await image.decode();

      if (!image.naturalWidth || !image.naturalHeight) {
        throw new Error("Image has no dimensions.");
      }

      return image;
    } finally {
      URL.revokeObjectURL(objectURL);
    }
  }

  const canvasToBlob = (canvas, type, quality) =>
    new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(
              new UploadError(
                "This browser could not finish resizing the image. Try another image."
              )
            );
          }
        },
        type,
        quality
      );
    });

  const replaceExtension = (name, type) =>
    `${(name || "image").replace(/\.[^.]+$/, "") || "image"}.${
      EXTENSION_BY_MIME[type] || "jpg"
    }`;

  // Downscale once at or below 2048 px; smaller files keep their original
  // bytes. Cloudinary's 10 MB limit is checked after this step.
  async function prepareFile(file) {
    let image;

    try {
      image = await decodeImage(file);
    } catch {
      const dimensions = await isoDimensions(file);

      if (!dimensions) {
        throw new UploadError(
          "This image could not be read in this browser. Try exporting it as JPEG or PNG."
        );
      }

      if (Math.max(dimensions.width, dimensions.height) > MAX_EDGE) {
        if (await isAnimated(file)) return { file, ...dimensions };

        throw new UploadError(
          "This image is larger than 2048 px and could not be resized in this browser. Export it as JPEG or PNG, or open it in a browser that supports the format."
        );
      }

      return { file, ...dimensions };
    }

    const { naturalWidth: width, naturalHeight: height } = image;
    const longestEdge = Math.max(width, height);

    if (longestEdge <= MAX_EDGE) return { file, width, height };
    if (await isAnimated(file)) return { file, width, height };

    const scale = MAX_EDGE / longestEdge;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const outputType = OUTPUT_TYPE[typeOf(file)] || "image/jpeg";
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");

    if (!context) {
      throw new UploadError(
        "This browser could not resize the image. Try another browser."
      );
    }

    canvas.width = targetWidth;
    canvas.height = targetHeight;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";

    // JPEG has no alpha channel; matte transparent pixels to white instead of
    // the browser default black.
    if (outputType === "image/jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, targetWidth, targetHeight);
    }

    context.drawImage(image, 0, 0, targetWidth, targetHeight);

    const blob = await canvasToBlob(
      canvas,
      outputType,
      outputType === "image/png" ? undefined : LOSSY_QUALITY
    );
    const type = blob.type || outputType;

    return {
      file: new File([blob], replaceExtension(file.name, type), {
        type,
        lastModified: Date.now(),
      }),
      width: targetWidth,
      height: targetHeight,
      resized: true,
    };
  }

  // Preset transformations must not be stored; the build applies its own.
  function canonicalUrl(data, cloudName) {
    if (!data || typeof data.secure_url !== "string") {
      throw new UploadError("Cloudinary did not return an image URL.");
    }

    const url = data.secure_url.split("?")[0];
    const marker = "/image/upload/";
    const markerIndex = url.indexOf(marker);
    const version = data.version ? `v${data.version}/` : "";

    if (markerIndex !== -1 && version) {
      const prefix = url.slice(0, markerIndex + marker.length);
      const suffix = url.slice(markerIndex + marker.length);
      const versionIndex = suffix.indexOf(version);

      if (versionIndex !== -1) return prefix + suffix.slice(versionIndex);
    }

    if (data.public_id && data.format) {
      const publicId = data.public_id
        .split("/")
        .map(encodeURIComponent)
        .join("/");

      return `https://res.cloudinary.com/${cloudName}/image/upload/${version}${publicId}.${data.format}`;
    }

    return url;
  }

  // XMLHttpRequest is used instead of fetch for upload progress.
  function uploadFile({
    file,
    cloudName,
    uploadPreset,
    folder,
    onProgress,
    onRequest,
  }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const form = new FormData();

      form.append("file", file, file.name);
      form.append("upload_preset", uploadPreset);

      if (folder) form.append("folder", folder);

      xhr.open(
        "POST",
        `https://api.cloudinary.com/v1_1/${encodeURIComponent(
          cloudName
        )}/image/upload`
      );
      xhr.responseType = "text";
      xhr.timeout = REQUEST_TIMEOUT;

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress(
            Math.min(100, Math.round((event.loaded / event.total) * 100))
          );
        } else {
          onProgress(null);
        }
      };

      xhr.onload = () => {
        onRequest(null);

        let data = null;

        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          data = null;
        }

        if (xhr.status >= 200 && xhr.status < 300 && data?.secure_url) {
          resolve(data);
        } else {
          reject(
            new UploadError(
              data?.error?.message ||
                `Cloudinary rejected the upload (HTTP ${xhr.status}).`
            )
          );
        }
      };

      xhr.onerror = () => {
        onRequest(null);
        reject(
          new UploadError(
            "Could not reach Cloudinary. Check your internet connection and try again."
          )
        );
      };

      xhr.ontimeout = () => {
        onRequest(null);
        reject(
          new UploadError(
            "The upload timed out. Check your connection and try again."
          )
        );
      };

      xhr.onabort = () => {
        onRequest(null);
        reject(new Error("Upload cancelled."));
      };

      onRequest(xhr);
      xhr.send(form);
    });
  }

  function buildDialog() {
    const dialog = document.createElement("dialog");

    dialog.className = "clupload-dialog";
    dialog.tabIndex = -1;
    dialog.setAttribute("aria-labelledby", "clupload-title");
    dialog.setAttribute("aria-describedby", "clupload-desc");
    dialog.innerHTML = `
      <div class="clupload-panel">
        <header class="clupload-header">
          <h2 id="clupload-title" class="clupload-title">Upload image</h2>
          <button type="button" class="clupload-close" aria-label="Close upload dialog">×</button>
        </header>
        <p id="clupload-desc" class="clupload-description">Upload an image to Cloudinary. JPG, PNG, WebP, AVIF, HEIC, or HEIF up to 10 MB.</p>
        <div class="clupload-dropzone" role="button" tabindex="0" aria-describedby="clupload-hint">
          <div class="clupload-drop-icon" aria-hidden="true">↑</div>
          <p class="clupload-drop-title">Drag and drop an image here</p>
          <p id="clupload-hint" class="clupload-hint">or <span class="clupload-link">browse files</span></p>
        </div>
        <input class="clupload-input" type="file" accept="${ACCEPT}" hidden>
        <div class="clupload-status" role="status" aria-live="polite" hidden>
          <div class="clupload-progress" role="progressbar" aria-label="Upload progress" aria-valuemin="0" aria-valuemax="100">
            <div class="clupload-progress-bar"></div>
          </div>
          <p class="clupload-status-text"></p>
        </div>
        <p class="clupload-error" role="alert" tabindex="-1" hidden></p>
        <footer class="clupload-footer">
          <button type="button" class="clupload-button clupload-cancel">Close</button>
        </footer>
      </div>`;

    const find = (selector) => dialog.querySelector(selector);

    return {
      dialog,
      closeButton: find(".clupload-close"),
      cancelButton: find(".clupload-cancel"),
      dropzone: find(".clupload-dropzone"),
      input: find(".clupload-input"),
      status: find(".clupload-status"),
      progress: find(".clupload-progress"),
      bar: find(".clupload-progress-bar"),
      statusText: find(".clupload-status-text"),
      error: find(".clupload-error"),
    };
  }

  function createMediaLibrary({ options, handleInsert } = {}) {
    const config = options?.config || {};
    const cloudName = config.cloud_name;
    const uploadPreset = config.upload_preset;
    const folder = config.folder;

    if (!cloudName || !uploadPreset) {
      throw new Error(
        "cloudinary-upload: cloud_name and upload_preset are required in admin/config.yml."
      );
    }

    if (typeof handleInsert !== "function") {
      throw new Error("cloudinary-upload: Decap did not provide handleInsert.");
    }

    let ui = null;
    let activeRequest = null;
    let session = 0;
    let busy = false;
    let previousOverflow = "";
    let previousFocus = null;

    function setStatus(text, percent) {
      if (!ui) return;

      ui.status.hidden = false;
      ui.statusText.textContent = text;

      if (percent === null || percent === undefined) {
        ui.progress.classList.add("is-indeterminate");
        ui.progress.removeAttribute("aria-valuenow");
        ui.bar.style.width = "";
      } else {
        ui.progress.classList.remove("is-indeterminate");
        ui.progress.setAttribute("aria-valuenow", String(percent));
        ui.bar.style.width = `${percent}%`;
      }
    }

    function clearStatus() {
      if (!ui) return;

      ui.status.hidden = true;
      ui.progress.classList.remove("is-indeterminate");
      ui.bar.style.width = "0%";
    }

    function showError(message) {
      if (!ui) return;

      ui.error.textContent = message;
      ui.error.hidden = false;

      if (!busy) ui.error.focus();
    }

    function clearError() {
      if (!ui) return;

      ui.error.textContent = "";
      ui.error.hidden = true;
    }

    function setBusy(value) {
      if (!ui) return;

      busy = value;
      ui.dialog.classList.toggle("is-busy", value);
      ui.dialog.setAttribute("aria-busy", String(value));
      ui.dropzone.setAttribute("aria-disabled", String(value));
      ui.cancelButton.textContent = value ? "Cancel" : "Close";
    }

    function close() {
      session += 1;

      if (activeRequest) {
        activeRequest.abort();
        activeRequest = null;
      }

      const current = ui;

      if (!current) {
        previousFocus = null;
        busy = false;
        return;
      }

      const { dialog } = current;

      ui = null;

      if (dialog.open) dialog.close();

      dialog.remove();
      document.body.style.overflow = previousOverflow;

      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }

      previousFocus = null;
      busy = false;
    }

    async function startUpload(file) {
      if (!ui || busy) return;

      const run = session;

      clearError();
      setBusy(true);
      setStatus("Preparing image…", null);

      try {
        const prepared = await prepareFile(file);

        if (run !== session) return;

        if (prepared.file.size > MAX_FILE_SIZE) {
          throw new UploadError(
            `${
              prepared.resized ? "The resized image is still" : "This image is"
            } ${formatBytes(
              prepared.file.size
            )}, which is over Cloudinary's 10 MB limit. Try a smaller file.`
          );
        }

        setStatus(
          prepared.resized ? "Uploading resized image… 0%" : "Uploading… 0%",
          0
        );

        const data = await uploadFile({
          file: prepared.file,
          cloudName,
          uploadPreset,
          folder,
          onProgress: (percent) => {
            if (run !== session) return;

            if (percent === null) {
              setStatus("Uploading…", null);
            } else {
              setStatus(
                percent >= 100 ? "Processing image…" : `Uploading… ${percent}%`,
                percent
              );
            }
          },
          onRequest: (request) => {
            if (run === session) activeRequest = request;
          },
        });

        if (run !== session) return;

        handleInsert(canonicalUrl(data, cloudName));
        close();
      } catch (error) {
        if (run !== session) return;

        setBusy(false);
        clearStatus();
        showError(
          error instanceof UploadError
            ? error.message
            : "The image could not be uploaded. Try again."
        );
      }
    }

    function handleFiles(files) {
      if (!files?.length) return;

      if (files.length > 1) {
        showError("Please choose one image at a time.");
        return;
      }

      const file = files[0];

      if (!isAccepted(file)) {
        showError(
          "That file type is not supported. Choose a JPG, PNG, WebP, AVIF, HEIC, or HEIF image."
        );
        return;
      }

      startUpload(file);
    }

    function bindDialog() {
      const { dialog, closeButton, cancelButton, dropzone, input } = ui;

      closeButton.addEventListener("click", close);
      cancelButton.addEventListener("click", close);

      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        close();
      });

      dialog.addEventListener("close", () => {
        if (ui?.dialog === dialog) close();
      });

      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) close();
      });

      dialog.addEventListener("dragover", (event) => event.preventDefault());
      dialog.addEventListener("drop", (event) => event.preventDefault());

      dropzone.addEventListener("click", () => {
        if (!busy) input.click();
      });

      dropzone.addEventListener("keydown", (event) => {
        if ((event.key === "Enter" || event.key === " ") && !busy) {
          event.preventDefault();
          input.click();
        }
      });

      dropzone.addEventListener("dragenter", (event) => {
        event.preventDefault();
        event.stopPropagation();
        dropzone.classList.add("is-dragover");
      });

      dropzone.addEventListener("dragover", (event) => {
        event.preventDefault();
        event.stopPropagation();
        dropzone.classList.add("is-dragover");
      });

      dropzone.addEventListener("dragleave", (event) => {
        if (!dropzone.contains(event.relatedTarget)) {
          dropzone.classList.remove("is-dragover");
        }
      });

      dropzone.addEventListener("drop", (event) => {
        event.preventDefault();
        event.stopPropagation();
        dropzone.classList.remove("is-dragover");
        handleFiles(event.dataTransfer?.files);
      });

      input.addEventListener("change", () => {
        handleFiles(input.files);
        input.value = "";
      });
    }

    function show({ allowMultiple } = {}) {
      if (ui) close();

      if (allowMultiple) {
        console.warn("cloudinary-upload: multiple uploads are not supported.");
      }

      session += 1;
      busy = false;
      previousFocus = document.activeElement;
      previousOverflow = document.body.style.overflow;
      ui = buildDialog();
      bindDialog();
      document.body.append(ui.dialog);
      document.body.style.overflow = "hidden";

      try {
        ui.dialog.showModal();
        ui.dialog.focus();
      } catch (error) {
        close();
        throw error;
      }
    }

    return {
      show,
      hide: close,
      enableStandalone: () => false,
    };
  }

  if (!window.CMS?.registerMediaLibrary) {
    console.error(
      "cloudinary-upload: CMS.registerMediaLibrary is unavailable. Check the Decap CMS script."
    );
    return;
  }

  window.CMS.registerMediaLibrary({
    name: LIBRARY_NAME,
    init: createMediaLibrary,
  });
})();
