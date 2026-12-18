const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseCommand, menuText } = require("../commands/parser");
const {
  getText,
  mediaInfo,
  extractQuotedMessage,
  resolveChatJid,
} = require("../messaging/messages");
const { handleCommand } = require("../commands/handler");
const { createBot } = require("../bot");
const {
  stickerVideoFilter,
  gifVideoFilter,
  commonStickerSegment,
} = require("../media/processor");
const { DisconnectReason, proto } = require("@whiskeysockets/baileys");
const {
  AUDIO_FIELD_TAG,
  attachAudio,
  detachAudio,
  installStickerAudioPatch,
} = require("../messaging/sticker-audio");

const options = { skip: process.env.TESTS_ENABLED === "false" };

test("parser reconhece comandos, argumentos e prefixo", options, () => {
  assert.deepEqual(parseCommand(".s texto de exemplo"), {
    command: "s",
    args: "texto de exemplo",
  });
  assert.equal(parseCommand("olá"), null);
  assert.deepEqual(parseCommand(".MENU"), { command: "menu", args: "" });
});

test("menu lista as funcionalidades disponíveis", options, () => {
  assert.match(menuText(), /\.menu/);
  assert.match(menuText(), /\.s/);
  assert.match(menuText(), /\.sa/);
  assert.match(menuText(), /\.g/);
});

test(
  "figurinha preenche o quadro quadrado cortando o excesso sem distorcer",
  options,
  () => {
    const filter = stickerVideoFilter();
    assert.match(filter, /scale=512:512:force_original_aspect_ratio=increase/);
    assert.match(filter, /crop=512:512/);
    assert.doesNotMatch(filter, /pad=/);
  },
);

test("vídeo em formato GIF preenche o quadro quadrado sem barras", options, () => {
  const filter = gifVideoFilter();
  assert.match(filter, /scale=480:480:force_original_aspect_ratio=increase/);
  assert.match(filter, /crop=480:480/);
  assert.doesNotMatch(filter, /pad=/);
});

test("segmento comum mantém áudio e animação sincronizados até 10 segundos", options, () => {
  const segment = commonStickerSegment([
    { codec_type: "video", start_time: "0", duration: "18.2" },
    { codec_type: "audio", start_time: "0", duration: "18.2" },
  ], "18.2");
  assert.deepEqual(segment, { start: 0, duration: 10 });
  assert.match(stickerVideoFilter(segment), /trim=duration=10/);
});

test("segmento comum usa a duração menor entre áudio e vídeo", options, () => {
  const segment = commonStickerSegment([
    { codec_type: "video", start_time: "0", duration: "8.4" },
    { codec_type: "audio", start_time: "0.2", duration: "7.1" },
  ], "8.4");
  assert.deepEqual(segment, { start: 0.2, duration: 7.1 });
});

test("figurinha com áudio exige faixas de áudio e vídeo", options, () => {
  assert.throws(
    () => commonStickerSegment([{ codec_type: "video", duration: "2" }], "2"),
    /não tem uma faixa de áudio/i,
  );
});

test("campo de áudio é embutido no protobuf apenas na figurinha registrada", options, () => {
  installStickerAudioPatch();
  const stickerHash = Buffer.from("sticker-hash");
  const audioBytes = proto.Message.AudioMessage.encode({
    mimetype: "audio/ogg; codecs=opus",
    ptt: true,
  }).finish();
  const marker = Buffer.from([0xd2, 0x01]);
  const sticker = proto.Message.StickerMessage.create({ fileSha256: stickerHash });
  const stickerPayload = (encodedMessage) => {
    const length = encodedMessage[2];
    return encodedMessage.subarray(3, 3 + length);
  };

  attachAudio(stickerHash, audioBytes);
  const encodedWithAudio = proto.Message.encode({ stickerMessage: sticker }).finish();
  assert.notEqual(stickerPayload(encodedWithAudio).indexOf(marker), -1);

  detachAudio(stickerHash);
  const encodedWithoutAudio = proto.Message.encode({ stickerMessage: sticker }).finish();
  assert.equal(stickerPayload(encodedWithoutAudio).indexOf(marker), -1);
});

test("mensagens extraem texto de conversa e legenda", options, () => {
  assert.equal(getText({ message: { conversation: ".menu" } }), ".menu");
  assert.equal(getText({ message: { imageMessage: { caption: ".s" } } }), ".s");
});

test("mídias suportadas são identificadas pelo tipo e MIME", options, () => {
  assert.deepEqual(mediaInfo({ message: { imageMessage: {} } }), {
    type: "image",
    mime: "image/jpeg",
  });
  assert.deepEqual(
    mediaInfo({ message: { videoMessage: { mimetype: "video/webm" } } }),
    { type: "video", mime: "video/webm" },
  );
  assert.equal(mediaInfo({ message: { conversation: "oi" } }), null);
});

test(
  "mídia citada é recuperada com o identificador da mensagem",
  options,
  () => {
    const raw = {
      key: { remoteJid: "chat" },
      message: {
        extendedTextMessage: {
          contextInfo: {
            stanzaId: "id-1",
            quotedMessage: { imageMessage: {} },
          },
        },
      },
    };
    assert.deepEqual(extractQuotedMessage(raw), {
      key: {
        remoteJid: "chat",
        id: "id-1",
        participant: undefined,
        fromMe: false,
      },
      message: { imageMessage: {} },
    });
  },
);

test("roteamento responde ao menu sem processar mídia", options, async () => {
  const sent = [];
  await handleCommand(
    { sendMessage: async (...args) => sent.push(args) },
    { key: { remoteJid: "chat" }, message: { conversation: ".menu" } },
  );
  assert.match(sent[0][1].text, /\.s/);
  assert.match(sent[0][1].text, /\.g/);
});

test("roteamento reconhece .g como comando para vídeo GIF", options, async () => {
  const sent = [];
  await handleCommand(
    { sendMessage: async (...args) => sent.push(args) },
    { key: { remoteJid: "chat" }, message: { conversation: ".g" } },
  );
  assert.match(sent[0][1].text, /Envie um vídeo com \*\.g\*/);
});

test("roteamento informa comandos desconhecidos", options, async () => {
  const sent = [];
  await handleCommand(
    { sendMessage: async (...args) => sent.push(args) },
    { key: { remoteJid: "chat" }, message: { conversation: ".xyz" } },
  );
  assert.match(sent[0][1].text, /não reconhecido/i);
});

test("roteamento ignora mensagens sem comando", options, async () => {
  let calls = 0;
  await handleCommand(
    {
      sendMessage: async () => {
        calls += 1;
      },
    },
    { key: { remoteJid: "chat" }, message: { conversation: "olá" } },
  );
  assert.equal(calls, 0);
});

test("bot usa a versão mais recente do WhatsApp Web ao conectar", options, async () => {
  const receivedConfigs = [];
  const bot = createBot({
    authState: async () => ({ state: { creds: {} }, saveCreds: () => {} }),
    fetchVersion: async () => ({ version: [2, 3000, 999999999], isLatest: true }),
    socketFactory: (config) => {
      receivedConfigs.push(config);
      return { ev: { on: () => {} } };
    },
  });

  await bot.connect();
  bot.stop();

  assert.deepEqual(receivedConfigs[0].version, [2, 3000, 999999999]);
});

test("parser ignora reticências e pontos isolados", options, () => {
  assert.equal(parseCommand("..."), null);
  assert.equal(parseCommand(".."), null);
  assert.equal(parseCommand("."), null);
  assert.equal(parseCommand(". menu"), null);
});

test("resolveChatJid prefere senderPn quando remoteJid está em @lid", options, () => {
  assert.equal(
    resolveChatJid({
      key: {
        remoteJid: "1234567890@lid",
        senderPn: "5511999999999:1@s.whatsapp.net",
      },
    }),
    "5511999999999@s.whatsapp.net",
  );
  assert.equal(
    resolveChatJid({ key: { remoteJid: "120363000000@g.us" } }),
    "120363000000@g.us",
  );
});

test("extractQuotedMessage identifica fromMe com base nos JIDs do bot", options, () => {
  const raw = {
    key: { remoteJid: "chat@g.us" },
    message: {
      extendedTextMessage: {
        contextInfo: {
          stanzaId: "id-2",
          participant: "5511999999999@s.whatsapp.net",
          quotedMessage: { imageMessage: {} },
        },
      },
    },
  };
  assert.equal(
    extractQuotedMessage(raw, ["5511999999999:2@s.whatsapp.net"]).key.fromMe,
    true,
  );
});

test("filtros preservam proporção quadrada e segmento não gera seek negativo", options, () => {
  assert.match(stickerVideoFilter(), /setsar=1/);
  assert.match(gifVideoFilter(), /setsar=1/);
  const segment = commonStickerSegment(
    [
      { codec_type: "video", start_time: "-0.05", duration: "3" },
      { codec_type: "audio", start_time: "-0.02", duration: "3" },
    ],
    "3",
  );
  assert.equal(segment.start, 0);
});

test("contagem de referência mantém áudio em figurinhas concorrentes iguais", options, () => {
  installStickerAudioPatch();
  const stickerHash = Buffer.from("same-sticker-hash");
  const audioBytes = proto.Message.AudioMessage.encode({
    mimetype: "audio/ogg; codecs=opus",
    ptt: true,
  }).finish();
  const marker = Buffer.from([0xd2, 0x01]);
  const sticker = proto.Message.StickerMessage.create({ fileSha256: stickerHash });
  const stickerPayload = (encodedMessage) => {
    const length = encodedMessage[2];
    return encodedMessage.subarray(3, 3 + length);
  };

  attachAudio(stickerHash, audioBytes);
  attachAudio(stickerHash, audioBytes);
  detachAudio(stickerHash);

  const stillAttached = proto.Message.encode({ stickerMessage: sticker }).finish();
  assert.notEqual(stickerPayload(stillAttached).indexOf(marker), -1);

  detachAudio(stickerHash);
  const detached = proto.Message.encode({ stickerMessage: sticker }).finish();
  assert.equal(stickerPayload(detached).indexOf(marker), -1);
});

test("bot ignora status e canais e reenvia após erro 500 transitório", options, async () => {
  const ev = new EventEmitter();
  const sent = [];
  let sendAttempts = 0;
  let receivedConfig;

  const bot = createBot({
    authState: async () => ({
      state: {
        creds: {},
        keys: { get: async () => ({}), set: async () => {} },
      },
      saveCreds: () => {},
    }),
    fetchVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    retryDelayMs: 0,
    socketFactory: (config) => {
      receivedConfig = config;
      return {
        ev,
        groupMetadata: async (jid) => ({ id: jid, participants: [{ id: "u@s.whatsapp.net" }] }),
        sendMessage: async (jid, content) => {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            const err = new Error("internal-server-error");
            err.data = 500;
            throw err;
          }
          sent.push({ jid, content });
          return { key: { remoteJid: jid, id: "sent-1" }, message: { conversation: content.text } };
        },
        end: () => {},
      };
    },
  });

  await bot.connect();

  // Verifica cache de grupo
  const meta1 = await receivedConfig.cachedGroupMetadata("123@g.us");
  const meta2 = await receivedConfig.cachedGroupMetadata("123@g.us");
  assert.equal(meta1.id, "123@g.us");
  assert.equal(meta2.id, "123@g.us");

  // Status e newsletter devem ser ignorados
  ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      { key: { remoteJid: "status@broadcast", id: "st-1" }, message: { conversation: ".menu" } },
      { key: { remoteJid: "123@newsletter", id: "nl-1" }, message: { conversation: ".menu" } },
      { key: { remoteJid: "5511888888888@s.whatsapp.net", id: "dm-1" }, message: { conversation: ".menu" } },
    ],
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  bot.stop();

  assert.equal(sendAttempts, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, "5511888888888@s.whatsapp.net");
  assert.match(sent[0].content.text, /\.menu/);
});

test("bot não reconecta quando a sessão é substituída", options, async () => {
  const ev = new EventEmitter();
  let connections = 0;

  const bot = createBot({
    authState: async () => ({ state: { creds: {} }, saveCreds: () => {} }),
    fetchVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    socketFactory: () => {
      connections += 1;
      return { ev, end: () => {} };
    },
  });

  await bot.connect();
  ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionReplaced } } },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  bot.stop();

  assert.equal(connections, 1);
});

test("bot contém rejeição não aguardada do retry do Baileys após erro do servidor", options, () => {
  const listenersBefore = new Set(process.listeners("unhandledRejection"));
  const bot = createBot();
  const handler = process
    .listeners("unhandledRejection")
    .find((listener) => !listenersBefore.has(listener));
  const retryError = new Error("bad-request");
  retryError.output = { statusCode: 500 };
  retryError.stack =
    "Error: bad-request\n    at sendRetryRequest (node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js:100:27)";
  const originalWarn = console.warn;
  let warning = "";

  try {
    console.warn = (message) => {
      warning = message;
    };
    handler(retryError, Promise.resolve());
  } finally {
    console.warn = originalWarn;
    bot.stop();
  }

  assert.match(warning, /O WhatsApp recusou temporariamente/);
});
