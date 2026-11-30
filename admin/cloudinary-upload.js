/**
 * Upload-only Cloudinary media library for Decap CMS.
 *
 * Cloudinary's built-in media library requires a Cloudinary login and can be
 * blocked by third-party cookie restrictions. This library replaces it with a
 * small dialog that uploads directly with an unsigned upload preset.
 */
(function () {
  "use strict";

  var MEDIA_LIBRARY_NAME = "cloudinary-upload";
  var CLOUDINARY_HOST = "res.cloudinary.com";
  var CLOUDINARY_UPLOAD_PATH = "/image/upload/";
  var MAX_FILE_SIZE = 10 * 1024 * 1024;
  var MAX_LONG_EDGE = 2048;
  var JPEG_QUALITY = 0.9;
  var REQUEST_TIMEOUT = 120000;

  var EXTENSIONS = ["jpg", "jpeg", "png", "webp", "avif", "heic", "heif"];
  var EXTENSION_SET = {};
  var MIME_BY_EXTENSION = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    avif: "image/avif",
    heic: "image/heic",
    heif: "image/heif",
  };
  var ALLOWED_TYPES = {
    "image/jpeg": true,
    "image/png": true,
    "image/webp": true,
    "image/avif": true,
    "image/heic": true,
    "image/heif": true,
  };
  var EXTENSION_BY_MIME = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/heic": "heic",
    "image/heif": "heif",
  };
  var OUTPUT_TYPE_BY_INPUT = {
    "image/jpeg": "image/jpeg",
    "image/png": "image/png",
    "image/webp": "image/webp",
    "image/avif": "image/webp",
    "image/heic": "image/jpeg",
    "image/heif": "image/jpeg",
  };

  EXTENSIONS.forEach(function (extension) {
    EXTENSION_SET[extension] = true;
  });

  function UserError(message) {
    this.name = "UserError";
    this.message = message;
    this.stack = new Error(message).stack;
  }
  UserError.prototype = Object.create(Error.prototype);
  UserError.prototype.constructor = UserError;

  function FileTooLargeError(size) {
    UserError.call(
      this,
      "This image is " +
        formatBytes(size) +
        ", which is over Cloudinary's 10 MB limit. Try a smaller file."
    );
    this.name = "FileTooLargeError";
  }
  FileTooLargeError.prototype = Object.create(UserError.prototype);
  FileTooLargeError.prototype.constructor = FileTooLargeError;

  /**
   * Returns a lower-case file extension without the dot.
   * @param {string} name - file name
   * @returns {string} - extension
   */
  function getExtension(name) {
    var match = /\.([^.]+)$/.exec(name || "");

    return match ? match[1].toLowerCase() : "";
  }

  /**
   * Reads image dimensions from the ISOBMFF `ispe` boxes used by HEIC/HEIF and
   * AVIF. This lets the uploader check dimensions when the browser cannot
   * decode the format natively.
   * @param {File} file - source file
   * @returns {Promise<{width: number, height: number}|null>} - dimensions
   */
  function getIsoBmffDimensions(file) {
    return readPrefix(file, 2 * 1024 * 1024)
      .then(function (buffer) {
        var view = new DataView(buffer);
        var text = ascii(new Uint8Array(buffer), 0, buffer.byteLength);
        var index = 0;
        var largest = null;

        while ((index = text.indexOf("ispe", index)) !== -1) {
          var widthOffset = index + 8;
          var heightOffset = index + 12;

          if (heightOffset + 4 <= buffer.byteLength) {
            var width = view.getUint32(widthOffset, false);
            var height = view.getUint32(heightOffset, false);

            if (
              width > 0 &&
              height > 0 &&
              width <= 100000 &&
              height <= 100000 &&
              (!largest || width * height > largest.width * largest.height)
            ) {
              largest = { width: width, height: height };
            }
          }

          index += 4;
        }

        return largest;
      })
      .catch(function () {
        return null;
      });
  }

  /**
   * Returns the most useful MIME type for a file.
   * @param {File} file - selected file
   * @returns {string} - MIME type or an empty string
   */
  function getFileType(file) {
    return (file.type || MIME_BY_EXTENSION[getExtension(file.name)] || "")
      .toLowerCase()
      .split(";")[0];
  }

  /**
   * Formats bytes for display.
   * @param {number} bytes - byte count
   * @returns {string} - human-readable size
   */
  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) {
      return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    }

    if (bytes >= 1024) {
      return Math.round(bytes / 1024) + " KB";
    }

    return bytes + " bytes";
  }

  /**
   * Accepts known image MIME types, plus HEIC/HEIF files with missing or
   * generic MIME types (some operating systems do not report those).
   * @param {File} file - selected file
   * @returns {boolean} - whether the file is an accepted image
   */
  function isAcceptedImage(file) {
    var type = getFileType(file);
    var extension = getExtension(file.name);

    if (ALLOWED_TYPES[type]) return true;

    return (
      EXTENSION_SET[extension] === true &&
      (!type || type === "application/octet-stream")
    );
  }

  /**
   * Reads the first bytes of a file as an ArrayBuffer.
   * @param {File} file - source file
   * @param {number} length - maximum number of bytes
   * @returns {Promise<ArrayBuffer>} - file prefix
   */
  function readPrefix(file, length) {
    return file.slice(0, length).arrayBuffer();
  }

  /**
   * Reads ASCII bytes from a buffer.
   * @param {Uint8Array} bytes - buffer
   * @param {number} offset - start offset
   * @param {number} length - byte count
   * @returns {string} - ASCII string
   */
  function ascii(bytes, offset, length) {
    var output = "";

    for (
      var index = 0;
      index < length && offset + index < bytes.length;
      index++
    ) {
      output += String.fromCharCode(bytes[offset + index]);
    }

    return output;
  }

  /**
   * Detects animated PNG, WebP, AVIF, and HEIF sequences. Animated images are
   * not canvas-resized because that would drop every frame but the first.
   * @param {File} file - source file
   * @returns {Promise<boolean>} - whether the image is animated
   */
  function isAnimatedImage(file) {
    var extension = getExtension(file.name);

    if (["png", "webp", "avif", "heic", "heif"].indexOf(extension) === -1) {
      return Promise.resolve(false);
    }

    return readPrefix(file, 65536)
      .then(function (buffer) {
        var bytes = new Uint8Array(buffer);

        if (extension === "png") {
          return (
            ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n" &&
            ascii(bytes, 0, bytes.length).indexOf("acTL") !== -1
          );
        }

        if (extension === "webp") {
          if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") {
            return false;
          }

          var view = new DataView(buffer);
          var offset = 12;

          while (offset + 8 <= bytes.length) {
            var type = ascii(bytes, offset, 4);
            var size = view.getUint32(offset + 4, true);

            if (type === "ANIM" || type === "ANMF") return true;

            if (type === "VP8X" && offset + 9 <= bytes.length) {
              if ((bytes[offset + 8] & 0x02) !== 0) return true;
            }

            offset += 8 + size + (size & 1);
          }

          return false;
        }

        // AVIF/HEIF sequences use an "avis" or "hevc"/"hevx"/"hevm"/"hevs"
        // major brand.
        var brand = ascii(bytes, 8, 4);

        return (
          brand === "avis" ||
          brand === "hevc" ||
          brand === "hevx" ||
          brand === "hevm" ||
          brand === "hevs"
        );
      })
      .catch(function () {
        return false;
      });
  }

  /**
   * Loads and decodes an image using the browser's native decoder.
   * @param {File} file - source image
   * @returns {Promise<HTMLImageElement>} - decoded image
   */
  function decodeImage(file) {
    var objectURL = URL.createObjectURL(file);
    var image = new Image();

    image.src = objectURL;

    return image
      .decode()
      .then(function () {
        if (!image.naturalWidth || !image.naturalHeight) {
          throw new Error("Image has no dimensions.");
        }

        return image;
      })
      .finally(function () {
        URL.revokeObjectURL(objectURL);
      });
  }

  /**
   * Encodes a canvas as a Blob.
   * @param {HTMLCanvasElement} canvas - source canvas
   * @param {string} type - output MIME type
   * @param {number} quality - encoder quality for lossy formats
   * @returns {Promise<Blob>} - encoded image
   */
  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(
        function (blob) {
          if (blob) {
            resolve(blob);
          } else {
            reject(
              new UserError(
                "This browser could not finish resizing the image. Try another image."
              )
            );
          }
        },
        type,
        quality
      );
    });
  }

  /**
   * Replaces a file's extension to match its encoded MIME type.
   * @param {string} name - original file name
   * @param {string} type - encoded MIME type
   * @returns {string} - updated file name
   */
  function replaceFileExtension(name, type) {
    var extension = EXTENSION_BY_MIME[type] || "jpg";
    var base = (name || "image").replace(/\.[^.]+$/, "");

    return (base || "image") + "." + extension;
  }

  /**
   * Prepares a file for upload. Images over 2048 px are downscaled once;
   * smaller images keep their original bytes. Animated images are not
   * resized because canvas would flatten them to one frame.
   * @param {File} file - selected file
   * @returns {Promise<{file: File, width?: number, height?: number, resized: boolean, animated?: boolean}>} - prepared file
   */
  function prepareFile(file) {
    return decodeImage(file).then(
      function (image) {
        var width = image.naturalWidth;
        var height = image.naturalHeight;
        var longestEdge = Math.max(width, height);

        if (longestEdge <= MAX_LONG_EDGE) {
          return {
            file: file,
            width: width,
            height: height,
            resized: false,
          };
        }

        return isAnimatedImage(file).then(function (animated) {
          if (animated) {
            return {
              file: file,
              width: width,
              height: height,
              resized: false,
              animated: true,
            };
          }

          var scale = MAX_LONG_EDGE / longestEdge;
          var targetWidth = Math.max(1, Math.round(width * scale));
          var targetHeight = Math.max(1, Math.round(height * scale));
          var canvas = document.createElement("canvas");
          var context = canvas.getContext("2d");
          var inputType = getFileType(file);
          var outputType = OUTPUT_TYPE_BY_INPUT[inputType] || "image/jpeg";

          canvas.width = targetWidth;
          canvas.height = targetHeight;

          if (!context) {
            throw new UserError(
              "This browser could not resize the image. Try another browser."
            );
          }

          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = "high";

          // JPEG has no alpha channel; matte transparent pixels to white
          // instead of the browser default black.
          if (outputType === "image/jpeg") {
            context.fillStyle = "#ffffff";
            context.fillRect(0, 0, targetWidth, targetHeight);
          }

          context.drawImage(image, 0, 0, targetWidth, targetHeight);

          return canvasToBlob(
            canvas,
            outputType,
            outputType === "image/png" ? undefined : JPEG_QUALITY
          ).then(function (blob) {
            var type = blob.type || outputType;

            return {
              file: new File([blob], replaceFileExtension(file.name, type), {
                type: type,
                lastModified: Date.now(),
              }),
              width: targetWidth,
              height: targetHeight,
              resized: true,
            };
          });
        });
      },
      function () {
        // Native HEIC/HEIF decoding is limited to some browsers. Read the
        // dimensions from the container so files that are already small enough
        // can still be uploaded unchanged.
        return getIsoBmffDimensions(file).then(function (dimensions) {
          if (!dimensions) {
            throw new UserError(
              "This image could not be read in this browser. Try exporting it as JPEG or PNG."
            );
          }

          if (Math.max(dimensions.width, dimensions.height) > MAX_LONG_EDGE) {
            return isAnimatedImage(file).then(function (animated) {
              if (animated) {
                return {
                  file: file,
                  width: dimensions.width,
                  height: dimensions.height,
                  resized: false,
                  animated: true,
                };
              }

              throw new UserError(
                "This image is larger than 2048 px and could not be resized in this browser. Export it as JPEG or PNG, or open it in a browser that supports the format."
              );
            });
          }

          return {
            file: file,
            width: dimensions.width,
            height: dimensions.height,
            resized: false,
          };
        });
      }
    );
  }

  /**
   * Extracts a canonical, transformation-free Cloudinary delivery URL.
   * @param {object} data - Cloudinary upload response
   * @param {string} cloudName - Cloudinary cloud name
   * @returns {string} - canonical URL
   */
  function getCanonicalURL(data, cloudName) {
    if (!data || typeof data.secure_url !== "string") {
      throw new UserError("Cloudinary did not return an image URL.");
    }

    var secureURL = data.secure_url.split("?")[0];
    var markerIndex = secureURL.indexOf(CLOUDINARY_UPLOAD_PATH);

    if (markerIndex !== -1 && data.version) {
      var prefix = secureURL.slice(
        0,
        markerIndex + CLOUDINARY_UPLOAD_PATH.length
      );
      var suffix = secureURL.slice(markerIndex + CLOUDINARY_UPLOAD_PATH.length);
      var versionSegment = "v" + data.version + "/";

      if (suffix.indexOf(versionSegment) === 0) {
        return secureURL;
      }

      var versionIndex = suffix.indexOf(versionSegment);

      if (versionIndex !== -1) {
        return prefix + suffix.slice(versionIndex);
      }
    }

    if (
      typeof data.public_id === "string" &&
      typeof data.format === "string" &&
      data.format
    ) {
      var publicId = data.public_id
        .split("/")
        .map(encodeURIComponent)
        .join("/");
      var versionPath = data.version ? "v" + data.version + "/" : "";

      return (
        "https://" +
        CLOUDINARY_HOST +
        "/" +
        cloudName +
        CLOUDINARY_UPLOAD_PATH +
        versionPath +
        publicId +
        "." +
        data.format
      );
    }

    return secureURL;
  }

  /**
   * Uploads a file with XMLHttpRequest so upload progress is available.
   * @param {object} options - request options
   * @param {File} options.file - prepared file
   * @param {string} options.cloudName - Cloudinary cloud name
   * @param {string} options.uploadPreset - unsigned upload preset
   * @param {string} [options.folder] - optional Cloudinary folder
   * @param {function(number|null): void} options.onProgress - progress callback
   * @param {function(XMLHttpRequest): void} options.onRequest - request callback
   * @returns {Promise<object>} - Cloudinary upload response
   */
  function upload(options) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var form = new FormData();

      form.append("file", options.file, options.file.name);
      form.append("upload_preset", options.uploadPreset);

      if (options.folder) {
        form.append("folder", options.folder);
      }

      xhr.open(
        "POST",
        "https://api.cloudinary.com/v1_1/" +
          encodeURIComponent(options.cloudName) +
          "/image/upload"
      );
      xhr.responseType = "text";
      xhr.timeout = REQUEST_TIMEOUT;

      xhr.upload.onprogress = function (event) {
        if (event.lengthComputable && event.total > 0) {
          options.onProgress(
            Math.min(100, Math.round((event.loaded / event.total) * 100))
          );
        } else {
          options.onProgress(null);
        }
      };

      xhr.onload = function () {
        options.onRequest(null);

        var data;

        try {
          data = JSON.parse(xhr.responseText);
        } catch (error) {
          data = null;
        }

        if (xhr.status >= 200 && xhr.status < 300 && data && data.secure_url) {
          resolve(data);
        } else {
          reject(
            new UserError(
              (data && data.error && data.error.message) ||
                "Cloudinary rejected the upload (HTTP " + xhr.status + ")."
            )
          );
        }
      };

      xhr.onerror = function () {
        options.onRequest(null);
        reject(
          new UserError(
            "Could not reach Cloudinary. Check your internet connection and try again."
          )
        );
      };

      xhr.ontimeout = function () {
        options.onRequest(null);
        reject(
          new UserError(
            "The upload timed out. Check your connection and try again."
          )
        );
      };

      xhr.onabort = function () {
        options.onRequest(null);

        var abortError = new Error("Upload cancelled.");
        abortError.name = "AbortError";
        reject(abortError);
      };

      options.onRequest(xhr);
      xhr.send(form);
    });
  }

  /**
   * Creates a DOM element with attributes and children.
   * @param {string} tag - element tag
   * @param {object} attributes - attributes
   * @param {string|Node|Array} children - child content
   * @returns {HTMLElement} - created element
   */
  function element(tag, attributes, children) {
    var node = document.createElement(tag);

    Object.keys(attributes || {}).forEach(function (key) {
      var value = attributes[key];

      if (value === undefined || value === null || value === false) return;

      if (key === "className") {
        node.className = value;
      } else if (key === "textContent") {
        node.textContent = value;
      } else {
        node.setAttribute(key, value === true ? "" : String(value));
      }
    });

    (Array.isArray(children) ? children : [children]).forEach(function (child) {
      if (child === undefined || child === null) return;

      node.append(
        child instanceof Node ? child : document.createTextNode(String(child))
      );
    });

    return node;
  }

  /**
   * Creates the upload media library instance.
   * @param {object} options - media library init options
   * @returns {object} - Decap media library instance
   */
  function createMediaLibrary(options) {
    var config = (options && options.options && options.options.config) || {};
    var handleInsert = options && options.handleInsert;
    var cloudName = config.cloud_name;
    var uploadPreset = config.upload_preset;
    var folder = config.folder;
    var modal = null;
    var previousFocus = null;
    var previousOverflow = "";
    var cancelled = false;
    var busy = false;
    var activeRequest = null;

    if (!cloudName || !uploadPreset) {
      throw new Error(
        "The cloudinary-upload media library needs cloud_name and upload_preset in admin/config.yml."
      );
    }

    function setStatus(text, percent) {
      if (!modal) return;

      var status = modal.querySelector(".clupload-status");
      var progress = modal.querySelector(".clupload-progress");
      var bar = modal.querySelector(".clupload-progress-bar");
      var statusText = modal.querySelector(".clupload-status-text");

      status.hidden = false;
      statusText.textContent = text;

      if (percent === null || percent === undefined) {
        progress.classList.add("is-indeterminate");
        progress.removeAttribute("aria-valuenow");
        bar.style.width = "";
      } else {
        progress.classList.remove("is-indeterminate");
        progress.setAttribute("aria-valuenow", String(percent));
        bar.style.width = percent + "%";
      }
    }

    function clearStatus() {
      if (!modal) return;

      modal.querySelector(".clupload-status").hidden = true;
      modal
        .querySelector(".clupload-progress")
        .classList.remove("is-indeterminate");
      modal.querySelector(".clupload-progress-bar").style.width = "0%";
    }

    function showError(message) {
      if (!modal) return;

      var error = modal.querySelector(".clupload-error");

      error.textContent = message;
      error.hidden = false;

      if (!busy) error.focus();
    }

    function clearError() {
      if (!modal) return;

      var error = modal.querySelector(".clupload-error");

      error.textContent = "";
      error.hidden = true;
    }

    function setBusy(value) {
      if (!modal) return;

      busy = value;
      modal
        .querySelector(".clupload-dialog")
        .classList.toggle("is-busy", value);
      modal
        .querySelector(".clupload-dialog")
        .setAttribute("aria-busy", value ? "true" : "false");
      modal
        .querySelector(".clupload-dropzone")
        .setAttribute("aria-disabled", value ? "true" : "false");
      modal.querySelector(".clupload-cancel").textContent = value
        ? "Cancel"
        : "Close";
    }

    function focusableElements() {
      if (!modal) return [];

      return Array.prototype.slice
        .call(
          modal.querySelectorAll(
            "button:not([disabled]), [href], input:not([disabled]):not([type='hidden']), [tabindex]:not([tabindex='-1'])"
          )
        )
        .filter(function (node) {
          return node.offsetParent !== null;
        });
    }

    function onKeyDown(event) {
      if (!modal) return;

      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }

      if (event.key !== "Tab") return;

      var elements = focusableElements();

      if (elements.length === 0) return;

      var first = elements[0];
      var last = elements[elements.length - 1];
      var active = document.activeElement;
      var dialog = modal.querySelector(".clupload-dialog");

      if (event.shiftKey && (active === first || active === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    function close() {
      cancelled = true;

      if (activeRequest) {
        activeRequest.abort();
        activeRequest = null;
      }

      if (modal) {
        modal.remove();
        modal = null;
        document.body.style.overflow = previousOverflow;
      }

      document.removeEventListener("keydown", onKeyDown);

      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }

      previousFocus = null;
      busy = false;
    }

    function startUpload(file) {
      if (busy) return;

      clearError();
      setBusy(true);
      setStatus("Preparing image…", null);

      prepareFile(file)
        .then(function (prepared) {
          if (cancelled) return;

          if (prepared.file.size > MAX_FILE_SIZE) {
            throw new FileTooLargeError(prepared.file.size);
          }

          setStatus(
            prepared.resized ? "Uploading resized image… 0%" : "Uploading… 0%",
            0
          );

          return upload({
            file: prepared.file,
            cloudName: cloudName,
            uploadPreset: uploadPreset,
            folder: folder,
            onProgress: function (percent) {
              if (percent === null) {
                setStatus("Uploading…", null);
              } else {
                setStatus(
                  percent >= 100
                    ? "Processing image…"
                    : "Uploading… " + percent + "%",
                  percent
                );
              }
            },
            onRequest: function (request) {
              activeRequest = request;
            },
          }).then(function (data) {
            if (cancelled) return;

            var url = getCanonicalURL(data, cloudName);

            handleInsert(url);
            close();
          });
        })
        .catch(function (error) {
          if (cancelled || error.name === "AbortError") return;

          setBusy(false);
          clearStatus();
          showError(
            error instanceof UserError
              ? error.message
              : "The image could not be uploaded. Try again."
          );
        });
    }

    function handleFiles(files) {
      if (!files || files.length === 0) return;

      if (files.length > 1) {
        showError("Please choose one image at a time.");
        return;
      }

      var file = files[0];

      if (!isAcceptedImage(file)) {
        showError(
          "That file type is not supported. Choose a JPG, PNG, WebP, AVIF, HEIC, or HEIF image."
        );
        return;
      }

      startUpload(file);
    }

    function buildModal() {
      var backdrop = element("div", { className: "clupload-backdrop" });
      var dialog = element("div", {
        className: "clupload-dialog",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "clupload-title",
        "aria-describedby": "clupload-desc",
        tabindex: "-1",
      });
      var header = element("div", { className: "clupload-header" });
      var title = element("h2", {
        id: "clupload-title",
        className: "clupload-title",
        textContent: "Upload image",
      });
      var closeButton = element("button", {
        type: "button",
        className: "clupload-close",
        "aria-label": "Close upload dialog",
        textContent: "×",
      });
      var description = element("p", {
        id: "clupload-desc",
        className: "clupload-description",
        textContent:
          "Upload an image to Cloudinary. JPG, PNG, WebP, AVIF, HEIC, or HEIF up to 10 MB.",
      });
      var dropzone = element(
        "div",
        {
          className: "clupload-dropzone",
          role: "button",
          tabindex: "0",
          "aria-describedby": "clupload-hint",
        },
        [
          element("div", {
            className: "clupload-drop-icon",
            "aria-hidden": "true",
            textContent: "↑",
          }),
          element("p", {
            className: "clupload-drop-title",
            textContent: "Drag and drop an image here",
          }),
          element(
            "p",
            {
              id: "clupload-hint",
              className: "clupload-hint",
            },
            [
              "or ",
              element("span", {
                className: "clupload-link",
                textContent: "browse files",
              }),
            ]
          ),
        ]
      );
      var input = element("input", {
        className: "clupload-input",
        type: "file",
        accept: EXTENSIONS.map(function (extension) {
          return "." + extension;
        })
          .concat(Object.keys(ALLOWED_TYPES))
          .join(","),
        hidden: true,
      });
      var status = element(
        "div",
        {
          className: "clupload-status",
          role: "status",
          "aria-live": "polite",
          hidden: true,
        },
        [
          element(
            "div",
            {
              className: "clupload-progress",
              role: "progressbar",
              "aria-valuemin": "0",
              "aria-valuemax": "100",
            },
            element("div", { className: "clupload-progress-bar" })
          ),
          element("p", { className: "clupload-status-text" }),
        ]
      );
      var error = element("p", {
        className: "clupload-error",
        role: "alert",
        tabindex: "-1",
        hidden: true,
      });
      var footer = element("div", { className: "clupload-footer" });
      var cancelButton = element("button", {
        type: "button",
        className: "clupload-button clupload-cancel",
        textContent: "Close",
      });

      header.append(title, closeButton);
      footer.append(cancelButton);
      dialog.append(
        header,
        description,
        dropzone,
        input,
        status,
        error,
        footer
      );
      backdrop.append(dialog);

      closeButton.addEventListener("click", close);
      cancelButton.addEventListener("click", close);
      backdrop.addEventListener("click", function (event) {
        if (event.target === backdrop) close();
      });
      backdrop.addEventListener("dragover", function (event) {
        event.preventDefault();
      });
      backdrop.addEventListener("drop", function (event) {
        event.preventDefault();
      });

      dropzone.addEventListener("click", function () {
        if (!busy) input.click();
      });
      dropzone.addEventListener("keydown", function (event) {
        if ((event.key === "Enter" || event.key === " ") && !busy) {
          event.preventDefault();
          input.click();
        }
      });
      dropzone.addEventListener("dragenter", function (event) {
        event.preventDefault();
        event.stopPropagation();
        dropzone.classList.add("is-dragover");
      });
      dropzone.addEventListener("dragover", function (event) {
        event.preventDefault();
        event.stopPropagation();
        dropzone.classList.add("is-dragover");
      });
      dropzone.addEventListener("dragleave", function (event) {
        if (!dropzone.contains(event.relatedTarget)) {
          dropzone.classList.remove("is-dragover");
        }
      });
      dropzone.addEventListener("drop", function (event) {
        event.preventDefault();
        event.stopPropagation();
        dropzone.classList.remove("is-dragover");
        handleFiles(event.dataTransfer && event.dataTransfer.files);
      });
      input.addEventListener("change", function () {
        handleFiles(input.files);
        input.value = "";
      });

      return backdrop;
    }

    return {
      show: function () {
        if (modal) close();

        cancelled = false;
        previousFocus = document.activeElement;
        previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        modal = buildModal();
        document.body.append(modal);
        document.addEventListener("keydown", onKeyDown);
        modal.querySelector(".clupload-dialog").focus();
      },
      hide: close,
      enableStandalone: function () {
        return false;
      },
    };
  }

  if (window.CMS && typeof window.CMS.registerMediaLibrary === "function") {
    window.CMS.registerMediaLibrary({
      name: MEDIA_LIBRARY_NAME,
      init: createMediaLibrary,
    });
  }
})();
