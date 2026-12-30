/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

import TogetherJS from "./togetherjs.js";
import { provide, need } from "./registry.js";
import util from "./util.js";
import channels from "./channels.js";
import $ from "../dom/dom.js";
import storage from "./storage.js";
import { mixinEvents } from "./events.js";


var DEBUG = true;

// This is the amount of time in which a hello-back must be received after a hello
// for us to respect a URL change:
var HELLO_BACK_CUTOFF = 1500;

var session = mixinEvents(util.Module("session"));
var assert = util.assert;

// We will load this module later (there's a circular import):
var peers;

// This is the hub we connect to:
session.shareId = null;
// This is the ID that identifies this client:
session.clientId = null;
// Indicates if TogetherJS has just started (not continuing from a saved session):
session.firstRun = false;

// This is the channel to the hub:
var channel = null;

// Setting, essentially global:
session.AVATAR_SIZE = 90;

/****************************************
 * URLs
 */
/* Config is read lazily throughout this module: it is evaluated as soon as the
   bundle loads, which is before the host page's configuration is applied. */
function includeHashInUrl() {
  return TogetherJS.config.close("includeHashInUrl");
}

session.hubUrl = function (id) {
  id = id || session.shareId;
  assert(id, "URL cannot be resolved before TogetherJS.shareId has been initialized");
  TogetherJS.config.close("hubBase");
  var hubBase = TogetherJS.config.get("hubBase");
  return hubBase.replace(/\/*$/, "") + "/hub/" + id;
};

session.shareUrl = function () {
  assert(session.shareId, "Attempted to access shareUrl() before shareId is set");
  var hash = location.hash;
  var m = /\?[^#]*/.exec(location.href);
  var query = "";
  if (m) {
    query = m[0];
  }
  hash = hash.replace(/&?togetherjs-[a-zA-Z0-9]+/, "");
  hash = hash || "#";
  return location.protocol + "//" + location.host + location.pathname + query +
         hash + "&togetherjs=" + session.shareId;
};

session.recordUrl = function () {
  assert(session.shareId);
  var url = TogetherJS.baseUrl.replace(/\/*$/, "") + "/recorder.html";
  url += "#&togetherjs=" + session.shareId + "&hubBase=" + TogetherJS.config.get("hubBase");
  return url;
};

/* location.href without the hash */
session.currentUrl = function () {
  if (includeHashInUrl()) {
    return location.href;
  } else {
    return location.href.replace(/#.*/, "");
  }
};

/****************************************
 * Message handling/dispatching
 */

session.hub = mixinEvents({});

var _ignoreMessages = null;
function ignoreMessage(type) {
  if (_ignoreMessages === null) {
    var configured = TogetherJS.config.get("ignoreMessages");
    if (configured === true) {
      DEBUG = false;
      _ignoreMessages = [];
      return true;
    }
    _ignoreMessages = configured || [];
  }
  return _ignoreMessages.indexOf(type) != -1;
}
// These are messages sent by clients who aren't "part" of the TogetherJS session:
var MESSAGES_WITHOUT_CLIENTID = ["who", "invite", "init-connection"];

// We ignore incoming messages from the channel until this is true:
var readyForMessages = false;

function openChannel() {
  assert(! channel, "Attempt to re-open channel");
  console.info("Connecting to", session.hubUrl(), location.href);
  var c = new channels.WebSocketChannel(session.hubUrl());
  c.onmessage = function (msg) {
    if (! readyForMessages) {
      if (DEBUG) {
        console.info("In (but ignored for being early):", msg);
      }
      return;
    }
    if (DEBUG && ! ignoreMessage(msg.type)) {
      console.info("In:", msg);
    }
    if (! peers) {
      // We're getting messages before everything is fully initialized
      console.warn("Message received before all modules loaded (ignoring):", msg);
      return;
    }
    if ((! msg.clientId) && MESSAGES_WITHOUT_CLIENTID.indexOf(msg.type) == -1) {
      console.warn("Got message without clientId, where clientId is required", msg);
      return;
    }
    // The hub is a blind relay: it broadcasts every message to everyone in the
    // room and understands none of them. Peer-to-peer messages (the WebRTC
    // signaling) therefore carry an explicit recipient that we filter on here.
    // Note this is addressing, not privacy — every client still receives the
    // frame, exactly as before.
    if (msg.to && msg.to !== session.clientId) {
      return;
    }
    if (msg.clientId) {
      msg.peer = peers.getPeer(msg.clientId, msg);
    }
    if (msg.type == "hello" || msg.type == "hello-back" || msg.type == "peer-update") {
      // We do this here to make sure this is run before any other
      // hello handlers:
      msg.peer.updateFromHello(msg);
    }
    if (msg.peer) {
      msg.sameUrl = msg.peer.url == session.currentUrl();
      if (!msg.peer.isSelf) {
        msg.peer.updateMessageDate(msg);
      }
    }
    session.hub.emit(msg.type, msg);
    TogetherJS._onmessage(msg);
  };
  channel = c;
}

session.send = function (msg) {
  if (DEBUG && ! ignoreMessage(msg.type)) {
    console.info("Send:", msg);
  }
  msg.clientId = session.clientId;
  channel.send(msg);
};

session.appSend = function (msg) {
  var type = msg.type;
  if (type.search(/^togetherjs\./) === 0) {
    type = type.substr("togetherjs.".length);
  } else if (type.search(/^app\./) === -1) {
    type = "app." + type;
  }
  msg.type = type;
  session.send(msg);
};

/****************************************
 * Standard message responses
 */

/* Always say hello back, and keep track of peers: */
session.hub.on("hello hello-back", function (msg) {
  if (msg.type == "hello") {
    sendHello(true);
  }
  if (! msg.hashChange && session.isClient && (! msg.isClient) &&
      session.firstRun && session.timeHelloSent &&
      Date.now() - session.timeHelloSent < HELLO_BACK_CUTOFF) {
    processFirstHello(msg);
  }
});

session.hub.on("who", function (msg) {
  sendHello(true);
});

function processFirstHello(msg) {
  if (! msg.sameUrl) {
    var url = msg.url;
    if (msg.urlHash) {
      url += msg.urlHash;
    }
    need("ui").showUrlChangeMessage(msg.peer, url);
    location.href = url;
  }
}

session.timeHelloSent = null;

function sendHello(helloBack, options) {
  var msg = session.makeHelloMessage(helloBack);
  if (options && options.hashChange) {
    msg.hashChange = true;
  }
  if (! helloBack) {
    // A reply to a hash update must not redirect an existing participant
    // back to the creator's URL and potentially reload the page.
    session.timeHelloSent = msg.hashChange ? null : Date.now();
    peers.Self.url = msg.url;
  }
  session.send(msg);
}

session.makeHelloMessage = function (helloBack) {
  var msg = {
    name: peers.Self.name || peers.Self.defaultName,
    avatar: peers.Self.avatar,
    color: peers.Self.color,
    url: session.currentUrl(),
    urlHash: location.hash,
    // FIXME: titles update, we should track those changes:
    title: document.title,
    rtcSupported: session.RTCSupported,
    isClient: session.isClient
  };
  if (helloBack) {
    msg.type = "hello-back";
  } else {
    msg.type = "hello";
    msg.clientVersion = TogetherJS.version;
  }
  if (! TogetherJS.startup.continued) {
    msg.starting = true;
  }
  // This is a chance for other modules to effect the hello message:
  session.emit("prepare-hello", msg);
  return msg;
};
/****************************************
 * Lifecycle (start and end)
 */

/* Feature modules used to be injected at runtime by RequireJS. They are all
   part of the bundle now (see ../index.js), so by the time start() runs they
   have registered their session handlers already. */

function getRoomName(prefix, maxSize) {
  var findRoom = TogetherJS.config.get("hubBase").replace(/\/*$/, "") + "/findroom";
  var url = new URL(findRoom);
  url.searchParams.set("prefix", prefix);
  url.searchParams.set("max", maxSize);
  return fetch(url, {headers: {Accept: "application/json"}}).then(function (resp) {
    if (! resp.ok) {
      throw new Error("findroom failed: " + resp.status + " " + resp.statusText);
    }
    return resp.json();
  }).then(function (body) {
    return body.name;
  });
}

function initIdentityId() {
  return util.Deferred(function (def) {
    if (session.identityId) {
      def.resolve();
      return;
    }
    storage.get("identityId").then(function (identityId) {
      if (! identityId) {
        identityId = util.generateId();
        storage.set("identityId", identityId);
      }
      session.identityId = identityId;
      // We don't actually have to wait for the set to succede, so
      // long as session.identityId is set
      def.resolve();
    });
  });
}

function initShareId() {
  return util.Deferred(function (def) {
    var hash = location.hash;
    var shareId = session.shareId;
    var isClient = true;
    var set = true;
    var sessionId;
    session.firstRun = ! TogetherJS.startup.continued;
    if (! shareId) {
      if (TogetherJS.startup._joinShareId) {
        // Like, below, this *also* means we got the shareId from the hash
        // (in togetherjs.js):
        shareId = TogetherJS.startup._joinShareId;
      }
    }
    if (! shareId) {
      // FIXME: I'm not sure if this will ever happen, because togetherjs.js should
      // handle it
      var m = /&?togetherjs=([^&]*)/.exec(hash);
      if (m) {
        isClient = ! m[1];
        shareId = m[2];
        var newHash = hash.substr(0, m.index) + hash.substr(m.index + m[0].length);
        location.hash = newHash;
      }
    }
    return storage.tab.get("status").then(function (saved) {
      var findRoom = TogetherJS.config.get("findRoom");
      TogetherJS.config.close("findRoom");
      if (findRoom && saved && findRoom != saved.shareId) {
        console.info("Ignoring findRoom in lieu of continued session");
      } else if (findRoom && TogetherJS.startup._joinShareId) {
        console.info("Ignoring findRoom in lieu of explicit invite to session");
      }
      if (findRoom && typeof findRoom == "string" && (! saved) && (! TogetherJS.startup._joinShareId)) {
        isClient = true;
        shareId = findRoom;
        sessionId = util.generateId();
      } else if (findRoom && (! saved) && (! TogetherJS.startup._joinShareId)) {
        assert(findRoom.prefix && typeof findRoom.prefix == "string", "Bad findRoom.prefix", findRoom);
        assert(findRoom.max && typeof findRoom.max == "number" && findRoom.max > 0,
               "Bad findRoom.max", findRoom);
        sessionId = util.generateId();
        if (findRoom.prefix.search(/[^a-zA-Z0-9]/) != -1) {
          console.warn("Bad value for findRoom.prefix:", JSON.stringify(findRoom.prefix));
        }
        getRoomName(findRoom.prefix, findRoom.max).then(function (shareId) {
          // FIXME: duplicates code below:
          session.clientId = session.identityId + "." + sessionId;
          storage.tab.set("status", {reason: "joined", shareId: shareId, running: true, date: Date.now(), sessionId: sessionId});
          session.isClient = true;
          session.shareId = shareId;
          session.emit("shareId");
          def.resolve(session.shareId);
        });
        return;
      } else if (TogetherJS.startup._launch) {
        if (saved) {
          isClient = saved.reason == "joined";
          if (! shareId) {
            shareId = saved.shareId;
          }
          sessionId = saved.sessionId;
        } else {
          isClient = TogetherJS.startup.reason == "joined";
          assert(! sessionId);
          sessionId = util.generateId();
        }
        if (! shareId) {
          shareId = util.generateId();
        }
      } else if (saved) {
        isClient = saved.reason == "joined";
        TogetherJS.startup.reason = saved.reason;
        TogetherJS.startup.continued = true;
        shareId = saved.shareId;
        sessionId = saved.sessionId;
        // The only case when we don't need to set the storage status again is when
        // we're already set to be running
        set = ! saved.running;
      } else {
        throw new util.AssertionError("No saved status, and no startup._launch request; why did TogetherJS start?");
      }
      assert(session.identityId);
      session.clientId = session.identityId + "." + sessionId;
      if (set) {
        storage.tab.set("status", {reason: TogetherJS.startup.reason, shareId: shareId, running: true, date: Date.now(), sessionId: sessionId});
      }
      session.isClient = isClient;
      session.shareId = shareId;
      session.emit("shareId");
      def.resolve(session.shareId);
    });
  });
}

function initStartTarget() {
  var id;
  if (TogetherJS.startup.button) {
    id = TogetherJS.startup.button.id;
    if (id) {
      storage.set("startTarget", id);
    }
    return;
  }
  storage.get("startTarget").then(function (id) {
    var el = document.getElementById(id);
    if (el) {
      TogetherJS.startup.button = el;
    }
  });
}
session.start = function () {
  initStartTarget();
  // Deferreds swallow exceptions thrown inside .then() callbacks, so without
  // this an error anywhere in the start chain just leaves TogetherJS silently
  // half-started. Surface it instead.
  function startupFailed(error) {
    console.error("TogetherJS failed to start:", error);
    TogetherJS.running = false;
  }
  initIdentityId().then(function () {
    initShareId().then(function () {
      readyForMessages = false;
      openChannel();
      var ui = need("ui");
      TogetherJS.running = true;
      ui.prepareUI();
      $(function () {
        peers = need("peers");
        var startup = need("startup");
        session.emit("start");
        session.once("ui-ready", function () {
          readyForMessages = true;
          startup.start();
        });
        ui.activateUI();
        peers._SelfLoaded.then(function () {
          sendHello(false);
        });
        TogetherJS.emit("ready");
      });
    }, startupFailed);
  }, startupFailed);
};

session.close = function (reason) {
  TogetherJS.running = false;
  var msg = {type: "bye"};
  if (reason) {
    msg.reason = reason;
  }
  session.send(msg);
  session.emit("close");
  var name = window.name;
  storage.tab.get("status").then(function (saved) {
    if (! saved) {
      console.warn("No session information saved in", "status." + name);
    } else {
      saved.running = false;
      saved.date = Date.now();
      storage.tab.set("status", saved);
    }
    channel.close();
    channel = null;
    session.shareId = null;
    session.emit("shareId");
    TogetherJS.emit("close");
    TogetherJS._teardown();
  });
};

session.on("start", function () {
  $(window).on("resize", resizeEvent);
  if (includeHashInUrl()) {
    $(window).on("hashchange", hashchangeEvent);
  }
});

session.on("close", function () {
  $(window).off("resize", resizeEvent);
  if (includeHashInUrl()) {
    $(window).off("hashchange", hashchangeEvent);
  }
});

function hashchangeEvent() {
  // The URL changed, but the same document and its RTC connections are live.
  sendHello(false, {hashChange: true});
}

function resizeEvent() {
  session.emit("resize");
}

util.testExpose({
  getChannel: function () {
    return channel;
  }
});

provide("session", session);

export default session;
