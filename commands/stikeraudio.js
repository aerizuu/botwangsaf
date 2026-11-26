const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const {
  downloadMediaWithRetry,
  getQuotedMediaWithRetry,
  getErrorMessage,
  convertToWebp,
} = require("./stiker");
const { log } = require("../services/logger");

const execFileAsync = promisify(execFile);
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";

function extensionOf(media) {
  return String(media?.mimetype || "")
    .toLowerCase()
    .split("/")[1]
    ?.split(";")[0] || "bin";
}

function waveformFromPcm(pcm) {
  const total = Math.floor(pcm.length / 2);
  if (!total) return Buffer.alloc(0);
  const count = 64;
  const block = Math.max(1, Math.floor(total / count));
  const values = [];
  for (let i = 0; i < count; i++) {
    let sum = 0;
    for (let j = 0; j < block; j++) {
      const index = i * block + j;
      sum += index < total ? Math.abs(pcm.readInt16LE(index * 2)) / 32768 : 0;
    }
    values.push(sum / block);
  }
  const max = Math.max(...values) || 1;
  return Buffer.from(values.map((value) => Math.max(0, Math.min(100, Math.floor((100 * value) / max)))));
}

async function toOpus(media) {
  const id = randomUUID();
  const inputPath = path.join(os.tmpdir(), `wa-ss-${id}.${extensionOf(media)}`);
  const outputPath = path.join(os.tmpdir(), `wa-ss-${id}.ogg`);

  try {
    await fs.writeFile(inputPath, Buffer.from(media.data, "base64"));
    // Opus only, no cover-art stream, capped to the sticker's 5 seconds.
    await execFileAsync(FFMPEG_PATH, [
      "-y",
      "-i",
      inputPath,
      "-t",
      "5",
      "-vn",
      "-map",
      "0:a:0",
      "-c:a",
      "libopus",
      "-b:a",
      "64k",
      "-application",
      "audio",
      outputPath,
    ]);
    const buffer = await fs.readFile(outputPath);
    if (buffer.length > 1_000_000) throw new Error("audio sticker terlalu besar");
    const { stdout: pcm } = await execFileAsync(
      FFMPEG_PATH,
      ["-v", "error", "-i", outputPath, "-f", "s16le", "-ac", "1", "-ar", "8000", "pipe:1"],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    return {
      data: buffer.toString("base64"),
      waveform: waveformFromPcm(pcm).toString("base64"),
      seconds: Math.max(1, Math.round(pcm.length / 2 / 8000)),
    };
  } finally {
    await Promise.allSettled([fs.unlink(inputPath), fs.unlink(outputPath)]);
  }
}

async function findVideoSource(message, state) {
  if (message.hasMedia) return message;
  if (message.hasQuotedMsg) {
    try {
      const quoted = await getQuotedMediaWithRetry(message);
      if (quoted?.hasMedia) return quoted;
    } catch (error) {
      log("WARN", "Reply .ss tidak bisa dibaca", getErrorMessage(error));
    }
  }
  return state.lastMedia?.get(message.from) || null;
}

module.exports = {
  waveformFromPcm,
  name: "stikeraudio",
  aliases: ["ss"],
  description: "Membuat stiker bergerak bersuara dari video MP4 yang dikirim atau direply.",
  usage: "ss",
  async execute({ message, state }) {
    const source = await findVideoSource(message, state);
    if (!source) {
      await message.reply("Kirim video MP4 dengan caption `.ss`, reply video dengan `.ss`, atau kirim `.ss` setelah video.");
      return;
    }

    let media;
    try {
      media = await downloadMediaWithRetry(source);
    } catch (error) {
      log("WARN", "Video .ss gagal diunduh", getErrorMessage(error));
      await message.reply("Video gagal diunduh. Coba kirim ulang lalu ketik `.ss`.");
      return;
    }

    if (!media || !String(media.mimetype || "").toLowerCase().startsWith("video/")) {
      await message.reply("`.ss` butuh video MP4 bersuara. Untuk gambar/video biasa pakai `.s`.");
      return;
    }

    try {
      const [sticker, audio] = await Promise.all([
        convertToWebp(media),
        toOpus(media),
      ]);
      await message.reply(
        { mimetype: "image/webp", data: sticker.data, filename: "sound-sticker.webp" },
        undefined,
        {
          sendMediaAsSticker: true,
          soundStickerAudio: audio.data,
          soundStickerWaveform: audio.waveform,
          soundStickerSeconds: audio.seconds,
          stickerName: state.config.stickerPackname,
          stickerAuthor: state.config.stickerAuthor,
        },
      );
    } catch (error) {
      log("ERROR", "Pembuatan stiker bersuara gagal", getErrorMessage(error));
      await message.reply("Gagal membuat stiker bersuara. Pastikan video MP4 punya audio.");
    }
  },
};
