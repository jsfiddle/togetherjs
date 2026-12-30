/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

import session from "../core/session.js";
import elementFinder from "../dom/elementFinder.js";

const events = ["play", "pause", "timeupdate"];
const seekThreshold = 3; // Seconds. Ignore ordinary playback progress.
const videos = new Map();

function unsetListeners() {
  for (const video of videos.keys()) {
    for (const type of events) video.removeEventListener(type, onPlayback);
  }
  videos.clear();
}

session.on("close", unsetListeners);
session.on("ui-ready reinitialize", function () {
  unsetListeners();
  for (const video of document.querySelectorAll("video")) {
    // The self-preview and remote tiles belong to the call. Synchronizing
    // their playback would send commands for another participant's camera.
    if (elementFinder.ignoreElement(video)) continue;
    videos.set(video, { paused: video.paused, position: video.currentTime });
    for (const type of events) video.addEventListener(type, onPlayback);
  }
});

function onPlayback(event) {
  const video = event.currentTarget;
  const state = videos.get(video);
  const position = video.currentTime;
  const delta = Math.abs(position - state.position);
  state.position = position;

  if (event.type === "timeupdate") {
    if (delta <= seekThreshold) return;
  } else {
    // A play and pause can both be queued before either event fires.
    if (state.paused === video.paused || video.paused !== (event.type === "pause")) return;
    state.paused = video.paused;
  }
  if (!video.isConnected || elementFinder.ignoreElement(video)) return;
  session.send({
    type: "video-" + event.type,
    location: elementFinder.elementLocation(video),
    position,
  });
}

for (const type of events) {
  session.hub.on("video-" + type, function (msg) {
    if (!msg.sameUrl || typeof msg.location !== "string" || !Number.isFinite(msg.position)) return;
    let video;
    try {
      video = elementFinder.findElement(msg.location);
    } catch (err) {
      // The other page may have added or removed a video independently.
      if (err instanceof elementFinder.CannotFind) return;
      throw err;
    }
    const state = videos.get(video);
    if (!state || elementFinder.ignoreElement(video)) return;

    if (type === "timeupdate" && Math.abs(video.currentTime - msg.position) <= seekThreshold) {
      return;
    }

    // Native playback events are queued asynchronously. Record the applied
    // state now so those events don't echo the command back to the room.
    video.currentTime = msg.position;
    state.position = video.currentTime;
    if (type === "timeupdate") return;
    if (type === "pause") {
      video.pause();
    } else if (video.paused) {
      video.play()?.catch((err) => {
        // Autoplay can be blocked, or a subsequent pause can interrupt play.
        if (err.name !== "AbortError") console.warn("TogetherJS could not play video", err);
      });
    }
    state.paused = video.paused;
  });
}
