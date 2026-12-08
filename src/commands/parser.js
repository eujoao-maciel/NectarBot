const { PREFIX } = require("../config");

function parseCommand(text) {
  if (!text.startsWith(PREFIX)) return null;
  const body = text.slice(PREFIX.length);
  if (!body || !/^[a-z0-9]/i.test(body)) return null;
  const [command = "", ...args] = body.trim().split(/\s+/);
  return { command: command.toLowerCase(), args: args.join(" ") };
}

function menuText() {
  const { BOT_NAME } = require("../config");
  return [
    `[ 🦇 ] *${BOT_NAME}*`,
    "",
    `[ ${PREFIX}menu ]   -  ver este menu`,
    `[ ${PREFIX}s ]          -  criar figurinha`,
    `[ ${PREFIX}sa ]        -   criar figurinha com o áudio`,
    `[ ${PREFIX}g ]          -  criar GIF`,
    "",
    "Anexe a mídia ao comando ou responda à mensagem com a mídia.",
  ].join("\n");
}

module.exports = { parseCommand, menuText };
