/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/* Audio and video calling.
 *
 * This replaces the old webrtc.js, which held a single RTCPeerConnection for
 * the whole room and broadcast its offers to everyone, so any third
 * participant broke the call. See ./mesh.js for the per-peer connections and
 * ./connection.js for the negotiation.
 *
 * The module is split as:
 *   media.js       the local microphone and camera
 *   connection.js  one peer connection, with perfect negotiation
 *   mesh.js        the set of connections, and the signaling
 *   ui.js          the dock buttons and video tiles
 */

import TogetherJS from "../core/togetherjs.js";
import util from "../core/util.js";
import session from "../core/session.js";
import { provide } from "../core/registry.js";
import media, { mediaSupported } from "./media.js";
import mesh from "./mesh.js";
import "./ui.js";

var webrtc = util.Module("webrtc");

/* Announced to peers in the hello message and stored on each Peer, so we never
   offer to a client that cannot answer. Requires both the API and a secure
   context: navigator.mediaDevices is undefined on http:// pages, where the old
   check (`!!window.RTCPeerConnection`) passed and then failed inside
   getUserMedia. */
session.RTCSupported = !!window.RTCPeerConnection && mediaSupported();

session.on("prepare-hello", function (msg) {
  msg.rtcSupported = session.RTCSupported && !TogetherJS.config.get("disableWebRTC");
});

webrtc.media = media;
webrtc.mesh = mesh;

function canJoin() {
  return TogetherJS.running && session.RTCSupported && !TogetherJS.config.get("disableWebRTC");
}

/* The dock and the host page use the same join path. A permission prompt
   may finish after hangup, or even during another call. Only the owner of
   the current track can start the mesh or open the call panel. */
webrtc.startAudio = async function () {
  if (!canJoin()) return false;
  var audio = await media.startAudio();
  if (!audio || media.get("audio") !== audio) return false;
  await mesh.start();
  return mesh.isActive() && media.get("audio") === audio;
};

/** Turn the camera on, joining the call if not already in it. */
webrtc.startVideo = async function () {
  if (!canJoin() || !TogetherJS.config.get("enableVideo")) return false;
  var video = await media.startVideo();
  if (!video || media.get("video") !== video) return false;
  if (!mesh.isActive()) {
    // A declined or unavailable microphone still permits a video-only call.
    var audio = await media.startAudio().catch(() => null);
    if (media.get("video") !== video) {
      if (!mesh.isActive() && audio && media.get("audio") === audio) media.stopAudio();
      return false;
    }
    await mesh.start();
  }
  return mesh.isActive() && media.get("video") === video;
};

webrtc.stopVideo = function () {
  // A camera-first join can still be waiting for the microphone.
  if (!mesh.isActive() && media.hasVideo()) media.stopAudio();
  media.stopVideo();
};

webrtc.toggleMute = function () {
  return media.toggleMute();
};

webrtc.hangup = function () {
  mesh.stop();
};

/* Exposed for the end-to-end tests, which drive the mesh directly and assert
   on connection state and RTP statistics. */
util.testExpose({ rtc: webrtc });

provide("webrtc", webrtc);

export default webrtc;
