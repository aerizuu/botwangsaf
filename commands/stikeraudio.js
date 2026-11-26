const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { Sticker, StickerTypes } = require("wa-sticker-formatter");
const {
  downloadMediaWithRetry,
  getQuotedMediaWithRetry,
  getErrorMessage,
} = require("./stiker");
const { log } = require("../services/logger");

const execFileAsync = promisify(execFile);
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";
const SESSION_TTL = 5 * 60 * 1000;

function sessionKeyOf(message) {
  return `${message.from}:${message.author || ""}`;
}

function classifyMedia(media) {
  const mime = String(media?.mimetype || "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  return null;
}

function applyMediaToSession(session, kind, media) {
  if (kind !== "image" && kind !== "audio") return "invalid";
  if (session[kind]) return "duplicate";
  session[kind] = media;
  return session.image && session.audio ? "complete" : "waiting";
}

function extensionOf(media) {
  return String(media?.mimetype || "")
    .toLowerCase()
    .split("/")[1]
    ?.split(";")[0] || "bin";
}

// WhatsApp stickers cuma WebP: suara tidak bisa tertanam. Stiker yang dikirim
// adalah animasi waveform di atas foto yang dikasih user.
async function buildSticker(imageMedia, audioMedia, state) {
  const id = randomUUID();
  const imagePath = path.join(os.tmpdir(), `wa-ss-${id}.${extensionOf(imageMedia)}`);
  const audioPath = path.join(os.tmpdir(), `wa-ss-${id}.${extensionOf(audioMedia)}`);
  const outputPath = path.join(os.tmpdir(), `wa-ss-${id}.webp`);

  try {
    await fs.writeFile(imagePath, Buffer.from(imageMedia.data, "base64"));
    await fs.writeFile(audioPath, Buffer.from(audioMedia.data, "base64"));

    const filter = [
      "[0:v]scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p[bg]",
      "[1:a]showwaves=s=512x96:mode=line:colors=0x25D366:rate=24,format=yuva420p,colorkey=black:0.1:0.05[wave]",
      "[bg][wave]overlay=0:8:format=auto,format=yuv420p[v]",
    ].join(";");

    await execFileAsync(FFMPEG_PATH, [
      "-y",
      "-loop",
      "1",
      "-framerate",
      "24",
      "-t",
      "6",
      "-i",
      imagePath,
      "-i",
      audioPath,
      "-filter_complex",
      filter,
      "-map",
      "[v]",
      "-an",
      "-vcodec",
      "libwebp",
      "-loop",
      "0",
      "-lossless",
      "0",
      "-q:v",
      "75",
      outputPath,
    ]);

    const animation = await fs.readFile(outputPath);
    const buffer = await new Sticker(animation, {
      pack: state.config.stickerPackname,
      author: state.config.stickerAuthor,
      type: StickerTypes.FULL,
      categories: ["✨"],
    }).toBuffer();

    return {
      mimetype: "image/webp",
      data: buffer.toString("base64"),
      filename: "sticker-audio.webp",
    };
  } finally {
    await Promise.allSettled([
      fs.unlink(imagePath),
      fs.unlink(audioPath),
      fs.unlink(outputPath),
    ]);
  }
}

async function downloadSource(message) {
  try {
    return await downloadMediaWithRetry(message);
  } catch (error) {
    log("WARN", "Media .ss gagal diunduh", getErrorMessage(error));
    return null;
  }
}

async function collectMedia(message) {
  const sources = [];
  if (message.hasMedia) sources.push(message);
  if (message.hasQuotedMsg) {
    try {
      const quoted = await getQuotedMediaWithRetry(message);
      if (quoted?.hasMedia) sources.push(quoted);
    } catch (error) {
      log("WARN", "Reply .ss tidak bisa dibaca", getErrorMessage(error));
    }
  }

  const found = { image: null, audio: null };
  for (const source of sources) {
    const media = await downloadSource(source);
    const kind = classifyMedia(media);
    if (kind && !found[kind]) found[kind] = media;
  }
  return found;
}

async function finish({ message, state, session }) {
  state.stikeraudioSessions.delete(sessionKeyOf(message));
  try {
    const stickerMedia = await buildSticker(session.image, session.audio, state);
    await message.reply(stickerMedia, undefined, {
      sendMediaAsSticker: true,
      stickerName: state.config.stickerPackname,
      stickerAuthor: state.config.stickerAuthor,
    });
  } catch (error) {
    log("ERROR", "Pembuatan .ss gagal", getErrorMessage(error));
    await message.reply("Gagal membuat stiker. Coba kirim foto dan audio lagi dengan `.ss`.");
  }
}

async function promptFor(session, message) {
  if (session.image && !session.audio) return message.reply("Foto diterima. Kirim voice note/audio sekarang.");
  if (session.audio && !session.image) return message.reply("Audio diterima. Kirim fotonya sekarang.");
  return message.reply("Kirim foto dengan caption `.ss`, lalu kirim audio/voice note. Bisa juga dibalik.");
}

module.exports = {
  name: "stikeraudio",
  aliases: ["ss"],
  description: "Membuat stiker animasi waveform di atas foto dari foto + audio.",
  usage: "ss",
  classifyMedia,
  applyMediaToSession,
  async execute({ message, state }) {
    const key = sessionKeyOf(message);
    const found = await collectMedia(message);
    const session = { ...found, at: Date.now() };
    state.stikeraudioSessions.set(key, session);

    if (session.image && session.audio) {
      await finish({ message, state, session });
      return;
    }
    await promptFor(session, message);
  },
  async handleSessionMessage({ message, state }) {
    if (!state.stikeraudioSessions) return false;
    const key = sessionKeyOf(message);
    const session = state.stikeraudioSessions.get(key);
    if (!session) return false;

    if (Date.now() - session.at > SESSION_TTL) {
      state.stikeraudioSessions.delete(key);
      return false;
    }
    if (!message.hasMedia) {
      await message.reply("Kirim foto atau audio/voice note untuk melengkapi `.ss`.");
      return true;
    }

    const media = await downloadSource(message);
    const kind = classifyMedia(media);
    const result = applyMediaToSession(session, kind, media);
    if (result === "invalid" || result === "duplicate") {
      await message.reply(kind ? `${kind === "image" ? "Foto" : "Audio"} sudah diterima. Kirim ${kind === "image" ? "audio/voice note" : "fotonya"}.` : "Kirim foto atau audio/voice note.");
      return true;
    }
    if (result === "complete") {
      await finish({ message, state, session });
      return true;
    }
    await promptFor(session, message);
    return true;
  },
};
