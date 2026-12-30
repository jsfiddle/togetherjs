/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/* Local microphone and camera.
 *
 * Audio and video are acquired independently so that turning the camera on
 * mid-call does not re-prompt for the microphone, and so a user can grant one
 * without the other.
 */

import util from "../core/util.js";
import { mixinEvents } from "../core/events.js";

var media = mixinEvents(util.Module("rtcMedia"));
media._knownEvents = ["change", "error"];

var inputs = {
  audio: { track: null, preferred: null, pending: null },
  video: { track: null, preferred: null, pending: null },
};
var audioMuted = false;

/** True when the page can use getUserMedia at all. */
export function mediaSupported() {
  // navigator.mediaDevices is undefined on insecure origins, so a plain http://
  // page fails here rather than throwing later inside getUserMedia.
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

/** True when the failure is "this page isn't secure", which is worth its own
    message: nothing the user does in the permission prompt will fix it. */
export function requiresSecureContext() {
  return !window.isSecureContext;
}

media.get = function (kind) {
  return inputs[kind].track;
};

/** The active device, or the user's selection while capture is off. */
media.deviceId = function (kind) {
  var input = inputs[kind];
  return input.track?.getSettings?.().deviceId || input.preferred;
};

media.hasAudio = function () {
  return !!inputs.audio.track;
};

media.hasVideo = function () {
  return !!inputs.video.track;
};

media.isMuted = function () {
  return audioMuted;
};

/** The state peers need to render badges, broadcast on every change. */
media.state = function () {
  return {
    audio: media.hasAudio() && !audioMuted,
    video: media.hasVideo(),
  };
};

/* getUserMedia can outlive the call or a newer device selection. Share each
   pending request across repeated clicks. Only the current request can
   publish a track, and a superseded request must release its device. */
function start(kind) {
  var input = inputs[kind];
  if (input.track) {
    return Promise.resolve(input.track);
  }
  return input.pending ? input.pending.promise : requestDevice(kind, input.preferred);
}

function requestDevice(kind, deviceId) {
  var input = inputs[kind];
  if (input.pending && input.pending.deviceId === deviceId) {
    return input.pending.promise;
  }
  var request = { deviceId: deviceId };
  input.pending = request;
  request.promise = acquire(kind, request);
  return request.promise;
}

async function acquire(kind, request) {
  var input = inputs[kind];
  var constraints = kind === "audio" ? true : { width: { ideal: 320 }, height: { ideal: 240 } };
  if (request.deviceId) {
    constraints = { deviceId: { exact: request.deviceId } };
  }
  var stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ [kind]: constraints });
  } catch (error) {
    if (input.pending !== request) {
      return null;
    }
    input.pending = null;
    throw error;
  }
  var track = kind === "audio" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
  if (input.pending !== request) {
    track.stop();
    return null;
  }
  input.pending = null;
  if (kind === "audio") {
    track.enabled = !audioMuted;
  }
  // Commit the switch only after capture succeeds. A delayed "ended" from
  // the previous track must not clear the replacement.
  var previous = input.track;
  input.track = track;
  input.preferred = request.deviceId;
  track.addEventListener("ended", function () {
    if (input.track !== track) {
      return;
    }
    input.track = null;
    media.emit("change");
  });
  if (previous) {
    previous.stop();
  }
  media.emit("change");
  return track;
}

media.startAudio = function () {
  return start("audio");
};

media.startVideo = function () {
  return start("video");
};

/* Muting flips the track's enabled flag rather than removing it: instant, no
   renegotiation, and the connection stays warm. A disabled audio track still
   sends silence, so peers cannot tell without being told — hence the rtc-state
   broadcast that accompanies this. */
media.setMuted = function (muted) {
  audioMuted = !!muted;
  if (inputs.audio.track) {
    inputs.audio.track.enabled = !audioMuted;
  }
  media.emit("change");
  return audioMuted;
};

media.toggleMute = function () {
  return media.setMuted(!audioMuted);
};

/* Stopping the camera track rather than merely disabling it is deliberate:
   `enabled = false` leaves the hardware capture light on, which users
   reasonably read as still being watched. */
function stop(input) {
  input.pending = null;
  var track = input.track;
  if (track) {
    input.track = null;
    track.stop();
    media.emit("change");
  }
}

media.stopVideo = function () {
  stop(inputs.video);
};

media.stopAudio = function () {
  stop(inputs.audio);
};

media.stopAll = function () {
  media.stopAudio();
  media.stopVideo();
  audioMuted = false;
};

/** Available microphones and cameras, once permission has been granted.
    Labels are empty until then, which is why the picker only appears after
    the user has joined the call. */
media.devices = async function () {
  if (!mediaSupported()) {
    return { audio: [], video: [] };
  }
  var all = await navigator.mediaDevices.enumerateDevices();
  return {
    audio: all.filter(function (d) {
      return d.kind === "audioinput";
    }),
    video: all.filter(function (d) {
      return d.kind === "videoinput";
    }),
  };
};

/** Switch input device. Returns the new track so callers can replaceTrack it
    onto every peer connection. */
media.useDevice = async function (kind, deviceId) {
  var input = inputs[kind];
  if (!input.track && !input.pending) {
    input.preferred = deviceId;
    return null;
  }
  if (input.track && media.deviceId(kind) === deviceId) {
    input.pending = null;
    input.preferred = deviceId;
    return input.track;
  }
  return requestDevice(kind, deviceId);
};

export default media;
