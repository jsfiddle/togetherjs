/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/* The call's user interface: the dock buttons and the video panel.
 *
 * Audio playback is deliberately kept out of the video tiles — one hidden
 * <audio> element per peer — so that closing the video panel does not mute
 * the call.
 */

import TogetherJS from "../core/togetherjs.js";
import $ from "../dom/dom.js";
import util from "../core/util.js";
import session from "../core/session.js";
import peers from "../core/peers.js";
import { need } from "../core/registry.js";
import windowing from "../ui/windowing.js";
import ui, { uiString } from "../ui/ui.js";
import storage from "../core/storage.js";
import media, { mediaSupported, requiresSecureContext } from "./media.js";
import mesh from "./mesh.js";
import speaking from "./speaking.js";

var rtcUi = util.Module("rtcUi");

/** Audio sinks and video tiles, keyed by peer clientId. */
var audioElements = new Map();
var videoStreams = new Map();
var videoTiles = new Map();
// The permissions prompt can outlive hangup. Only the current button action
// for each kind may update the controls when it completes.
var pending = new Map();

/* The button's states. The old markup split these into "outgoing" and
   "incoming", a distinction that only made sense when there was exactly one
   1:1 offer in flight; with a mesh the button reflects our own state. */
function audioButton(state) {
  var selector = "#togetherjs-audio-" + state;
  if (!$(selector).length) {
    return;
  }
  ui.displayToggle(selector);
  var button = $("#togetherjs-audio-button");
  var label = uiString(
    state === "active" ? "mute" : state === "muted" ? "unmute" : "turn-on-microphone",
  );
  button.attr({ title: label, "aria-label": label });
  button.toggleClass("togetherjs-rtc-on", state === "active");
  if (state === "incoming") {
    button.addClass("togetherjs-animated").addClass("togetherjs-color-alert");
  } else {
    button.removeClass("togetherjs-animated").removeClass("togetherjs-color-alert");
  }
}

function videoButtonState(on) {
  var label = uiString(on ? "turn-off-camera" : "turn-on-camera");
  ui.displayToggle(on ? "#togetherjs-video-on" : "#togetherjs-video-off");
  $("#togetherjs-video-button")
    .attr({ title: label, "aria-label": label })
    .toggleClass("togetherjs-rtc-on", on);
}

function refreshButtons() {
  if (!ui.container) return;
  if (!session.RTCSupported) {
    audioButton("unavailable");
  } else if (!mesh.isActive() || !media.hasAudio()) {
    audioButton("ready");
  } else if (media.isMuted()) {
    audioButton("muted");
  } else {
    audioButton("active");
  }
  $("#togetherjs-rtc-button").toggleClass("togetherjs-hidden", !mesh.isActive());
  $("#togetherjs-rtc-hangup").toggleClass("togetherjs-hidden", !mesh.isActive() && !pending.size);
  $("#togetherjs-rtc-mute-tip").toggleClass(
    "togetherjs-hidden",
    !media.hasAudio() || media.isMuted() || media.hasVideo(),
  );
  videoButtonState(media.hasVideo());
  updateSelfPreview();
  refreshVideoPanel();
}

/****************************************
 * Media elements
 */

function audioElementFor(peerId) {
  var existing = audioElements.get(peerId);
  if (existing) {
    return existing;
  }
  var el = document.createElement("audio");
  el.autoplay = true;
  el.setAttribute("data-togetherjs-peer", peerId);
  ui.container.append($(el));
  audioElements.set(peerId, el);
  return el;
}

function attach(el, stream) {
  el.srcObject = stream;
  var playing = el.play();
  if (playing && playing.catch) {
    playing.catch(function (err) {
      // Autoplay can be blocked until the user interacts with the page; the
      // call is connected either way, just silent until then.
      console.warn("TogetherJS RTC: could not autoplay media:", err);
    });
  }
}

function createTile(peerId) {
  var peer = peers.getPeer(peerId, null, true);
  var tile = $(
    '<div class="togetherjs-video-tile">' +
      "<video autoplay playsinline muted></video>" +
      '<div class="togetherjs-video-avatar"></div>' +
      '<div class="togetherjs-video-label"><span class="togetherjs-video-name"></span>' +
      '<span class="togetherjs-video-muted">&#128263;</span></div>' +
      "</div>",
  );
  tile.attr("data-togetherjs-peer", peerId);
  tile.find(".togetherjs-video-muted").attr("title", uiString("muted"));
  tile.find(".togetherjs-video-name").text(peer ? peer.name || peer.defaultName : "");
  if (peer && peer.avatar) {
    tile.find(".togetherjs-video-avatar").css({ backgroundImage: "url(" + peer.avatar + ")" });
  }
  if (peer && peer.color) {
    tile.css({ borderColor: peer.color });
  }
  $("#togetherjs-video-tiles").append(tile);
  videoTiles.set(peerId, tile);
  return tile;
}

/* Both sides negotiate video even in an audio-only call. The stream and
   advertised camera state can arrive in either order. replaceTrack() also
   reuses that stream across camera toggles without firing another track event. */
function renderPeerVideo(peerId) {
  var stream = videoStreams.get(peerId);
  var state = mesh.stateFor(peerId);
  var tile = videoTiles.get(peerId);
  if (stream && state && state.video) {
    if (!tile) {
      tile = createTile(peerId);
      tile.addClass("togetherjs-video-live");
    }
    var video = tile.find("video")[0];
    if (video.srcObject !== stream) attach(video, stream);
    tile.find(".togetherjs-video-muted").toggleClass("togetherjs-hidden", state.audio);
  } else if (tile) {
    tile.find("video")[0].srcObject = null;
    tile.remove();
    videoTiles.delete(peerId);
  }
  refreshVideoPanel();
}

function removePeerMedia(peerId) {
  speaking.unwatch(peerId);
  var audio = audioElements.get(peerId);
  if (audio) {
    audio.srcObject = null;
    $(audio).remove();
    audioElements.delete(peerId);
  }
  videoStreams.delete(peerId);
  renderPeerVideo(peerId);
}

function removeAllPeerMedia() {
  Array.from(audioElements.keys()).forEach(removePeerMedia);
  Array.from(videoStreams.keys()).forEach(removePeerMedia);
}

/** The self-preview is the first tile, mirrored so it reads like a mirror. */
function updateSelfPreview() {
  var tile = $("#togetherjs-video-self");
  if (!tile.length) {
    return;
  }
  var video = tile.find("video")[0];
  var track = media.get("video");
  tile.toggleClass("togetherjs-video-live", !!track);
  if (track) {
    if (!video.srcObject || video.srcObject.getVideoTracks()[0] !== track) {
      attach(video, new MediaStream([track]));
    }
    tile.show();
  } else {
    video.srcObject = null;
    tile.hide();
  }
}

function refreshVideoPanel() {
  var hasTiles = videoTiles.size > 0 || media.hasVideo();
  $("#togetherjs-video-empty").toggleClass("togetherjs-hidden", hasTiles);
}

/****************************************
 * Wiring
 */

function updateAvailability() {
  if (!ui.container) return;
  var disabled = TogetherJS.config.get("disableWebRTC");
  var video = !disabled && session.RTCSupported && TogetherJS.config.get("enableVideo");
  if (disabled) {
    mesh.stop();
  } else if (!video) {
    stopCamera();
  }
  $("#togetherjs-audio-button").toggleClass("togetherjs-hidden", disabled);
  $("#togetherjs-video-button").toggleClass("togetherjs-hidden", !video);
  $("#togetherjs-video").toggleClass("togetherjs-hidden", !video);
  $("#togetherjs-rtc-video-device")
    .closest(".togetherjs-rtc-device-row")
    .toggleClass("togetherjs-hidden", !video);
}

// Register once for the lifetime of the module, including session restarts.
TogetherJS.config.track("disableWebRTC", updateAvailability);
TogetherJS.config.track("enableVideo", updateAvailability);

session.on("ui-ready", function () {
  var rtc = need("webrtc");
  updateAvailability();
  refreshButtons();

  $("#togetherjs-audio-button").click(function () {
    if (!session.RTCSupported) {
      windowing.show(
        requiresSecureContext() ? "#togetherjs-rtc-needs-https" : "#togetherjs-rtc-not-supported",
      );
    } else if (mesh.isActive() && media.hasAudio()) {
      rtc.toggleMute();
    } else {
      // A video-only call can acquire the microphone later.
      start("audio");
    }
  });

  $("#togetherjs-video-button").click(function () {
    if (media.hasVideo()) {
      stopCamera();
    } else {
      start("video");
    }
  });

  $("#togetherjs-rtc-button").click(function () {
    windowing.toggle("#togetherjs-rtc-info");
  });
  $("#togetherjs-rtc-hangup").click(rtc.hangup);

  var dismiss = $("#togetherjs-rtc-info-dismiss");
  storage.settings.get("dontShowRtcInfo").then(function (value) {
    dismiss.prop("checked", value);
  });
  dismiss.change(function () {
    storage.settings.set("dontShowRtcInfo", this.checked);
  });

  // New tiles and device labels can change the panel height after it opens.
  var panel = $("#togetherjs-rtc-info");
  if (window.ResizeObserver) {
    var observer = new ResizeObserver(function () {
      if (panel.is(":visible")) session.emit("resize");
    });
    observer.observe(panel[0]);
    session.once("close", function () {
      observer.disconnect();
    });
  }
});

session.on("display-window hide-window", function () {
  $("#togetherjs-rtc-button").attr("aria-expanded", $("#togetherjs-rtc-info").is(":visible"));
});

function stopCamera() {
  pending.delete("video");
  need("webrtc").stopVideo();
  refreshButtons();
}

function showCallPanel() {
  if (!$("#togetherjs-rtc-info").is(":visible") && !$("#togetherjs-rtc-full").is(":visible")) {
    windowing.show("#togetherjs-rtc-info");
  }
}

async function start(kind) {
  if (pending.has(kind)) return;
  var rtc = need("webrtc");
  var video = kind === "video";
  var request = video ? rtc.startVideo() : rtc.startAudio();
  pending.set(kind, request);
  refreshButtons();
  try {
    var started = await request;
    if (!started || pending.get(kind) !== request) return;
    // Adding a device mid-call. Initial joins are handled by active-change.
    if (video) showCallPanel();
    populateDevicePickers();
  } catch (err) {
    if (pending.get(kind) !== request) return;
    console.warn("TogetherJS RTC: could not start " + kind, err);
    if (!mesh.isActive() && err.name !== "NotAllowedError" && err.name !== "SecurityError") {
      audioButton("error");
      $("#togetherjs-audio-error").attr("title", err.message || String(err));
    }
  } finally {
    if (pending.get(kind) === request) {
      pending.delete(kind);
      $("#togetherjs-rtc-hangup").toggleClass(
        "togetherjs-hidden",
        !mesh.isActive() && !pending.size,
      );
    }
  }
}

async function populateDevicePickers() {
  if (!mediaSupported() || !mesh.isActive()) return;
  var devices;
  try {
    devices = await media.devices();
  } catch (err) {
    console.warn("TogetherJS RTC: could not list input devices", err);
    return;
  }
  if (!mesh.isActive()) return;
  ["audio", "video"].forEach(function (kind) {
    var select = $("#togetherjs-rtc-" + kind + "-device");
    var list = devices[kind];
    if (!list.length || !list[0].label) {
      select.closest(".togetherjs-rtc-device-row").hide();
      return;
    }
    select.closest(".togetherjs-rtc-device-row").show();
    select.empty();
    list.forEach(function (device) {
      var option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label;
      option.selected = device.deviceId === media.deviceId(kind);
      select[0].appendChild(option);
    });
    var previous = select.val();
    select.off("change").on("change", async function () {
      var value = select.val();
      var error = $("#togetherjs-rtc-device-error").addClass("togetherjs-hidden");
      try {
        await media.useDevice(kind, value);
        if (select.val() === value) previous = value;
      } catch (err) {
        select.val(previous);
        error.removeClass("togetherjs-hidden");
        console.warn("TogetherJS RTC: could not switch " + kind, err);
      }
    });
  });
}

/****************************************
 * Mesh events
 */

mesh.on("track", function (event) {
  if (event.track.kind === "audio") {
    attach(audioElementFor(event.peerId), event.stream);
    speaking.watch(event.peerId, event.stream);
  } else {
    videoStreams.set(event.peerId, event.stream);
    renderPeerVideo(event.peerId);
  }
});

/* Relayed rather than emitted directly from speaking.js, so that module
   stays a plain measurement with no opinion about the rest of the client. */
speaking.on("change", function (event) {
  // On session close the cursors and their templates are already gone when
  // the last audio watcher stops. Do not recreate a cursor during teardown.
  if (TogetherJS.running) session.emit("peer-speaking", event);
});

mesh.on("peer-state", function (event) {
  if (event.all && event.gone) {
    pending.clear();
    removeAllPeerMedia();
    if ($("#togetherjs-rtc-info").is(":visible")) windowing.hide("#togetherjs-rtc-info");
    $("#togetherjs-rtc-device-error").addClass("togetherjs-hidden");
    refreshButtons();
    return;
  }
  if (event.gone) {
    removePeerMedia(event.peerId);
    return;
  }
  if (event.calling && !mesh.isActive()) {
    // Someone started a call and we have not joined; pulse the button.
    audioButton("incoming");
    return;
  }
  renderPeerVideo(event.peerId);
});

mesh.on("capacity", function () {
  windowing.show("#togetherjs-rtc-full");
});

mesh.on("active-change", function (active) {
  refreshButtons();
  if (!active) return;
  // Joining can still be waiting for ICE servers. Show the preview now and
  // never reopen a dismissed panel when negotiation eventually completes.
  var cameraStarted = media.hasVideo() && pending.delete("video");
  var micStarted = media.hasAudio() && pending.delete("audio");
  if (cameraStarted || (micStarted && !$("#togetherjs-rtc-info-dismiss").prop("checked"))) {
    showCallPanel();
  }
  populateDevicePickers();
});
media.on("change", refreshButtons);

export default rtcUi;
