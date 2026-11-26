const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const stikeraudio = require(path.join(__dirname, "..", "commands", "stikeraudio"));

test("alias .s dan .ss mengarah ke command yang benar", () => {
  const stiker = require(path.join(__dirname, "..", "commands", "stiker"));
  const map = new Map();
  for (const command of [stiker, stikeraudio]) {
    map.set(command.name, command);
    for (const alias of command.aliases || []) map.set(alias, command);
  }
  assert.equal(map.get("s"), stiker);
  assert.equal(map.get("ss"), stikeraudio);
});

test("sesi .ss menunggu pasangan foto + audio", () => {
  const session = { image: null, audio: null, at: Date.now() };
  const photo = { mimetype: "image/jpeg", data: "x" };
  const voice = { mimetype: "audio/ogg; codecs=opus", data: "y" };

  assert.equal(stikeraudio.classifyMedia(photo), "image");
  assert.equal(stikeraudio.classifyMedia(voice), "audio");
  assert.equal(stikeraudio.applyMediaToSession(session, "image", photo), "waiting");
  assert.equal(stikeraudio.applyMediaToSession(session, "image", photo), "duplicate");
  assert.equal(stikeraudio.applyMediaToSession(session, "audio", voice), "complete");
  assert.equal(session.image, photo);
  assert.equal(session.audio, voice);
});
