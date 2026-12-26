require("dotenv").config();
const fs = require("fs");
const http = require("http");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");
const qrcode = require("qrcode-terminal");
const P = require("pino");
const { Resvg } = require("@resvg/resvg-js");
const { log } = require("./services/logger");
const soundSticker = require("./services/sound-sticker");
soundSticker.install();
const {
  default: makeWASocket,
  Browsers,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  DisconnectReason,
  downloadContentFromMessage,
  jidDecode,
  normalizeMessageContent,
} = require("@whiskeysockets/baileys");

const PREFIXES = [".", "/", "!"];
// Keep local and Railway credentials completely separate.  A Railway volume can
// be mounted at /data; locally the credentials stay in the project directory.
const isRailway = Boolean(process.env.RAILWAY_ENVIRONMENT);
const runtime = isRailway ? "railway" : "server";
const defaultAuthPath = path.join(
  process.env.WA_DATA_DIR || (isRailway ? "/data" : __dirname),
  ".baileys_auth-server",
);
const AUTH_PATH = process.env.WA_AUTH_PATH || defaultAuthPath;
const state = {
  activeMenfess: new Map(),
  curhatSessions: new Map(),
  lastMedia: new Map(),
  config: {
    prefixes: PREFIXES,
    stickerPackname: process.env.STICKER_PACKNAME || "Made with ❤️ by DrxDvs",
    stickerAuthor: process.env.STICKER_AUTHOR || "ENGINE V6 | DrxDvs",
  },
};
const messages = new Map();
const rawMessages = new Map();
const MAX_CACHED_MESSAGES = 1000;
const processedMessages = new Set();
const activeMessageKeys = new Set();

function rememberMessage(map, key, value) {
  if (!key || !value) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHED_MESSAGES) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}
let latestQr = null;
const qrViewToken = crypto.randomBytes(24).toString("hex");
let commandCount = 0;
let captchaAnswer = null;
// Simpan gambar captcha terakhir supaya bisa dikirim ulang saat kode salah
// atau user memakai command lain sebelum verify.
let captchaImage = null;
// Verify berlaku global: begitu satu orang berhasil verify, semua orang ikut
// lolos sampai hitungan command kembali mencapai 5.
const VERIFY_EVERY = 5;

function publicBaseUrl(port) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `http://localhost:${port}`;
}

function htmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function qrAsText(qr) {
  let terminalQr = "";
  qrcode.generate(qr, { small: true }, (value) => { terminalQr = value; });
  return terminalQr
    .replace(/\x1b\[[0-9;]*m/g, "");
}

function startHealthServer() {
  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port <= 0) return;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (url.pathname === "/pairing-qr") {
      if (url.searchParams.get("token") !== qrViewToken) {
        response.writeHead(403, { "Content-Type": "text/plain" });
        response.end("QR link tidak valid.");
        return;
      }
      if (!latestQr) {
        response.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "3" });
        response.end("QR belum siap. Muat ulang halaman dalam beberapa detik.");
        return;
      }
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>WhatsApp QR</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111;color:#fff;font-family:system-ui}main{text-align:center;padding:20px}pre{display:inline-block;margin:16px 0;background:#fff;color:#000;padding:16px;font:8px/8px monospace;letter-spacing:0;white-space:pre}p{max-width:360px;margin:auto}</style></head><body><main><h1>Scan QR WhatsApp</h1><pre>${htmlEscape(qrAsText(latestQr))}</pre><p>Scan dengan WhatsApp &rarr; Perangkat tertaut. Halaman ini otomatis tidak berlaku setelah QR diganti atau bot berhasil terhubung.</p></main></body></html>`);
      return;
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ status: "ok", uptime: Math.floor(process.uptime()) }));
      return;
    }
    response.writeHead(404);
    response.end("Not found");
  });
  server.listen(port, "0.0.0.0", () => log("INFO", "Health server aktif", `port=${port}`));
}

function normalizeNumber(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits ? (digits.startsWith("0") ? `62${digits.slice(1)}` : digits) : null;
}
function toUserJid(value) { const n = normalizeNumber(value); return n ? `${n}@s.whatsapp.net` : null; }
function isPrivateUserChat(message) { return !String(message.from).endsWith("@g.us"); }
function parseCommand(body) {
  const text = String(body || "").trim();
  if (/^\/verify(?:\s|$)/i.test(text)) {
    const [, ...args] = text.slice(1).trim().split(/\s+/);
    return { prefix: "/", name: "verify", args, text: args.join(" ") };
  }
  const prefix = PREFIXES.find((item) => text.startsWith(item));
  if (!prefix) return null;
  const match = text.slice(prefix.length).trim().match(/^([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i);
  if (!match || (match[1].toLowerCase() !== "verify" && !commands.has(match[1].toLowerCase()))) return null;
  const args = match[2] ? match[2].trim().split(/\s+/) : [];
  return { prefix, name: match[1].toLowerCase(), args, text: args.join(" ") };
}
function loadCommands() {
  const map = new Map();
  for (const file of fs.readdirSync(path.join(__dirname, "commands"))) {
    if (!file.endsWith(".js") || file.startsWith("_")) continue;
    try {
      const command = require(path.join(__dirname, "commands", file));
      if (!command?.name || typeof command.execute !== "function") continue;
      map.set(command.name, command);
      for (const alias of command.aliases || []) map.set(alias, command);
    } catch (error) { log("WARN", "Command dilewati", `${file}: ${error.message}`); }
  }
  return map;
}
const commands = loadCommands();

function unwrapContent(message) {
  return normalizeMessageContent(message?.message) || {};
}
function bodyOf(message) {
  const c = unwrapContent(message);
  return c.conversation || c.extendedTextMessage?.text || c.imageMessage?.caption || c.videoMessage?.caption || c.audioMessage?.caption || "";
}
function mediaNode(message) {
  const c = unwrapContent(message);
  return c.imageMessage || c.videoMessage || c.audioMessage || c.stickerMessage || c.documentMessage || null;
}
function makeMessage(sock, raw) {
  const key = raw.key;
  const from = key.remoteJid;
  const content = unwrapContent(raw);
  const quotedContext = content.extendedTextMessage?.contextInfo;
  const wrapped = {
    _raw: raw, _data: { from, chatId: from, author: key.participant },
    id: { _serialized: key.id, id: key.id, remote: from, participant: key.participant, fromMe: Boolean(key.fromMe) },
    from, to: from, author: key.participant, body: bodyOf(raw), fromMe: Boolean(key.fromMe),
    type: mediaNode(raw) ? (content.audioMessage ? "audio" : content.imageMessage ? "image" : content.stickerMessage ? "sticker" : "video") : "chat",
    hasMedia: Boolean(mediaNode(raw)), hasQuotedMsg: Boolean(quotedContext?.stanzaId),
    async reply(value, _unused, options = {}) {
      return sendContent(sock, from, value, { ...options, quoted: raw });
    },
    async downloadMedia() { return downloadMedia(raw); },
    async getQuotedMessage() {
      const context = unwrapContent(raw).extendedTextMessage?.contextInfo;
      const id = context?.stanzaId;
      if (!id) return null;
      const cached = messages.get(`${from}:${id}`);
      if (cached) return cached;
      if (context?.quotedMessage) {
        return makeMessage(sock, {
          key: {
            remoteJid: context.remoteJid || from,
            id,
            participant: context.participant,
            fromMe: false,
          },
          message: context.quotedMessage,
        });
      }
      return null;
    },
    async getChat() { return { id: { _serialized: from }, name: from, participants: [] }; },
    async getContact() { return { id: { _serialized: from }, number: from.split("@")[0] }; },
  };
  return wrapped;
}
async function sendContent(sock, jid, content, options = {}) {
  let sent;
  if (typeof content === "string") {
    sent = await sock.sendMessage(jid, { text: content }, options);
  } else if (content?.data && content?.mimetype) {
    const buffer = Buffer.from(content.data, "base64");
    if (options.soundStickerAudio) {
      sent = await soundSticker.sendSoundSticker(
        sock,
        jid,
        buffer,
        Buffer.from(options.soundStickerAudio, "base64"),
        options,
      );
    } else if (content.mimetype === "image/webp" || options.sendMediaAsSticker) {
      const { sendMediaAsSticker, stickerName, stickerAuthor, ...sendOptions } = options;
      sent = await sock.sendMessage(jid, { sticker: buffer }, sendOptions);
    } else {
      const type = content.mimetype.startsWith("video/") ? "video" : content.mimetype.startsWith("audio/") ? "audio" : "image";
      sent = await sock.sendMessage(jid, { [type]: buffer, caption: options.caption || "", ...(type === "video" && Number.isFinite(content.seconds) ? { seconds: content.seconds } : {}) }, options);
    }
  } else if (content?.id?._serialized) {
    sent = await sock.sendMessage(jid, { text: content.id._serialized }, options);
  } else {
    sent = await sock.sendMessage(jid, { text: String(content ?? "") }, options);
  }
  if (sent?.key?.remoteJid && sent?.key?.id && sent?.message) {
    rememberMessage(rawMessages, `${sent.key.remoteJid}:${sent.key.id}`, sent);
  }
  return sent;
}
async function downloadMedia(raw) {
  const node = mediaNode(raw);
  if (!node || (!node.url && !node.directPath)) return null;
  const c = unwrapContent(raw);
  const kind = c.imageMessage ? "image" : c.videoMessage ? "video" : c.audioMessage ? "audio" : c.stickerMessage ? "sticker" : "document";
  const stream = await downloadContentFromMessage(node, kind);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { mimetype: node.mimetype || `${kind}/*`, data: Buffer.concat(chunks).toString("base64"), filename: node.fileName };
}
function makeClient(sock) {
  return { sendMessage: (jid, content, options) => sendContent(sock, jid, content, options),
    getNumberId: async (number) => ({ _serialized: toUserJid(number) }), getContactById: async (jid) => ({ id: { _serialized: jid } }) };
}
async function handleMessage(sock, raw) {
  if (!raw.message || raw.key.fromMe || raw.key.remoteJid === "status@broadcast") return;
  const messageKey = `${raw.key.remoteJid}:${raw.key.id}`;
  if (processedMessages.has(messageKey) || activeMessageKeys.has(messageKey)) return;
  processedMessages.add(messageKey);
  activeMessageKeys.add(messageKey);
  const message = makeMessage(sock, raw);
  rememberMessage(messages, messageKey, message);
  rememberMessage(rawMessages, messageKey, raw);
  if (process.env.DEBUG_SOUND_STICKER === "1") {
    const summary = soundSticker.inspectIncomingSoundSticker(raw.message);
    if (summary) log("INFO", "SOUND_STICKER_INCOMING", JSON.stringify(summary));
  }
  if (message.hasMedia) state.lastMedia.set(message.from, message);
  const input = parseCommand(message.body);
  if (!message.fromMe && input) log("INFO", "Command diterima", `command=${input.name} chat=${message.from}`);
  const client = makeClient(sock);
  try {
    if (captchaAnswer !== null) {
      // Helper mengirim ulang gambar captcha yang sama.
      const resendCaptcha = () => message.reply(
        { mimetype: "image/png", data: captchaImage, filename: "verify.png" },
        undefined,
        { caption: "Kirim /verify KODE untuk lanjut." },
      );
      // Verify global: siapa pun yang mengirim kode benar akan membuka akses
      // untuk semua orang sampai commandCount kembali mencapai VERIFY_EVERY.
      if (input?.name === "verify" && input.args.join("").toUpperCase() === captchaAnswer.code) {
        captchaAnswer = null;
        captchaImage = null;
        commandCount = 0;
        await message.reply("Oke, lanjut Coy.");
      } else if (input?.name === "verify") {
        await message.reply("Kode salah Coy. Coba lagi.");
        await resendCaptcha();
      } else {
        await message.reply("Kirim /verify KODE sesuai gambar dulu.");
        await resendCaptcha();
      }
      return;
    }
    const sessionKey = `${message.from}:${message.author || ""}`;
    if (state.curhatSessions.has(sessionKey)) {
      if (input?.name === "endcurhat") {
        const command = commands.get("endcurhat");
        if (command) await command.execute({ message, state, sessionKey });
        return;
      }
      if (input?.name === "curhat") {
        const command = commands.get("curhat");
        if (command) await command.execute({ client, message, text: input.text, state, sessionKey, commandName: "curhat" });
        return;
      }
      if (!input) {
        const command = commands.get("curhat");
        if (command) await command.execute({ client, message, text: message.body, state, sessionKey });
        return;
      }
      if (input.name === "curhat") {
        const command = commands.get("curhat");
        if (command) await command.execute({ client, message, text: input.text, state, sessionKey, commandName: input.name });
        return;
      }
    }
    if (input) {
      commandCount++;
      if (commandCount === VERIFY_EVERY) {
        const code = crypto.randomBytes(3).toString("hex").toUpperCase();
        captchaAnswer = { code };
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="160"><rect width="100%" height="100%" fill="#f3f0e8"/><path d="M20 40L400 120M35 145L380 20M70 15L300 145" stroke="#777" stroke-width="3"/><text x="210" y="102" text-anchor="middle" font-family="sans-serif" font-size="58" font-weight="700" letter-spacing="8" fill="#202020">${code}</text></svg>`;
        const png = new Resvg(svg).render().asPng();
        captchaImage = png.toString("base64");
        await message.reply({ mimetype: "image/png", data: captchaImage, filename: "verify.png" }, undefined, { caption: "Kirim /verify KODE untuk lanjut." });
        return;
      }
      const command = commands.get(input.name);
      if (!command) return message.reply(`Command tidak dikenal. Ketik ${PREFIXES[0]}menu.`);
      return command.execute({ client, message, args: input.args, text: input.text, commandName: input.name, state, commands,
        sessionKey, helpers: { normalizeNumber, toUserJid, isPrivateUserChat } });
    }
    for (const name of ["menfess"]) {
      const command = commands.get(name);
      if (command?.handleSessionMessage && await command.handleSessionMessage({ client, message, state, helpers: { isPrivateUserChat } })) return;
    }
  } catch (error) { log("ERROR", "Command gagal", error.stack || error.message); await message.reply("Terjadi error saat memproses pesan."); }
  finally { activeMessageKeys.delete(messageKey); }
}
async function start(selectedMode) {
  const mode = selectedMode || await chooseLoginMode();
  if (mode === "reset") {
    resetAuthSession();
    log("INFO", "Sesi dihapus", "jalankan ulang bot untuk login kembali");
    return;
  }
  fs.mkdirSync(AUTH_PATH, { recursive: true });
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_PATH);
  let version;
  try {
    const latest = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
    ]);
    version = latest.version;
    log("INFO", "Versi WhatsApp Web", version.join("."));
  } catch { log("WARN", "Versi terbaru tidak tersedia", "memakai versi bawaan Baileys"); }
  let sock;
  sock = makeWASocket({
    auth,
    logger: P({ level: "silent" }),
    printQRInTerminal: false,
    ...(version ? { version } : {}),
    browser: Browsers.windows("Choco Source"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => rawMessages.get(`${key.remoteJid}:${key.id}`)?.message,
    // Pairing may take longer on a cloud host. Do not abort the request while
    // WhatsApp is waiting for the code entered on the phone.
    defaultQueryTimeoutMs: undefined,
  });
  sock.ev.on("creds.update", saveCreds);
  let pairingRequested = false;
  const requestPairingCode = async () => {
    if (pairingRequested || auth.creds.registered || mode !== "pairing") return;
    const phone = normalizeNumber(process.env.PAIRING_PHONE || "");
    if (!phone || !/^\d{10,15}$/.test(phone)) {
      pairingRequested = true;
      log("ERROR", "Nomor pairing tidak valid", "gunakan kode negara, contoh 628xxxxxxxxxx");
      return;
    }
    pairingRequested = true;
    try {
      const code = await sock.requestPairingCode(phone);
      log("INFO", "Kode pairing", code);
      log("INFO", "Petunjuk pairing", "WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon");
    } catch (error) {
      pairingRequested = false;
      log("ERROR", "Gagal meminta kode pairing", error.message);
    }
  };
  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    // Baileys emits `qr` only after the registration handshake is ready. A
    // pairing code requested earlier can be displayed but rejected by WhatsApp.
    if (qr && mode === "pairing") setTimeout(() => void requestPairingCode(), 1500);
    if (qr && mode === "qr") {
      latestQr = qr;
      const port = Number(process.env.PORT) || 3000;
      const qrUrl = `${publicBaseUrl(port)}/pairing-qr?token=${qrViewToken}`;
      log("INFO", "QR WhatsApp siap", qrUrl);
    }
    if (connection === "open") {
      latestQr = null;
      log("INFO", "WhatsApp terhubung", `nomor=${jidDecode(sock.user?.id)?.user || sock.user?.id || "-"}`);
      log("INFO", "Sesi aktif", AUTH_PATH);
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || "alasan tidak diketahui";
      if (code !== DisconnectReason.loggedOut) {
        log("WARN", "Koneksi terputus", `kode=${code || "-"} alasan=${reason} aksi=sambung-ulang mode=${mode}`);
        setTimeout(() => start(mode), 2000);
      }
      else {
        log("WARN", "Sesi logout", "menghapus kredensial lama dan membuat sesi baru");
        try {
          resetAuthSession();
          setTimeout(() => start(mode), 1000);
        } catch (error) {
          log("ERROR", "Gagal menghapus sesi", error.message);
        }
      }
    }
  });
  sock.ev.on("messages.upsert", ({ messages: incoming, type }) => {
    if (type !== "notify") return;
    incoming.forEach((raw) => handleMessage(sock, raw));
  });
}

function resetAuthSession() {
  if (!fs.existsSync(AUTH_PATH)) return;
  fs.rmSync(AUTH_PATH, { recursive: true, force: true });
}

async function chooseLoginMode() {
  // Pairing is the zero-interaction login flow. Set LOGIN_METHOD=qr only when
  // a QR login is explicitly preferred.
  const configured = String(process.env.LOGIN_METHOD || "qr").toLowerCase();
  const hasSession = fs.existsSync(AUTH_PATH) && fs.readdirSync(AUTH_PATH).length > 0;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (configured === "pairing") return "pairing";
    if (hasSession) return "continue";
    return "qr";
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve));
  console.log("\nChoco Source | Pilih metode login");
  console.log("1  Login QR");
  console.log("2  Login Pairing");
  console.log("3  Reset sesi");
  console.log(`4  Lanjutkan sesi${hasSession ? " (tersedia)" : " (belum ada sesi)"}`);
  const choice = (await ask("Pilih [1-4]: ")).trim();
  if (choice === "2") {
    process.env.PAIRING_PHONE = (await ask("Masukkan nomor WhatsApp (contoh 628xxxxxxxxxx): ")).trim();
  }
  rl.close();
  if (choice === "2") return "pairing";
  if (choice === "3") return "reset";
  if (choice === "4" && hasSession) return "continue";
  return "qr";
}
startHealthServer();
start().catch((error) => { log("ERROR", "Bot gagal dijalankan", error.stack || error.message); process.exit(1); });

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  log("INFO", "Bot dihentikan", `signal=${signal} sesi=tersimpan`);
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
