const http = require("http");
const { Bot, InlineKeyboard } = require("grammy");

// ===================== БАПТАУЛАР (ENV) =====================
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("❌ BOT_TOKEN орнатылмаған! Render Environment Variables-қа қосыңыз.");
  process.exit(1);
}

const MC_HOST = process.env.MC_HOST || "DupersMC.aternos.me";
const MC_BEDROCK_PORT = process.env.MC_BEDROCK_PORT || "19132";
const MC_JAVA_PORT = process.env.MC_JAVA_PORT || "56264";
const ADD_LINK = process.env.ADD_LINK || "https://add.aternos.org/DupersMC";

// Telegram ID-лар (міндетті емес, бірақ канал/чат/админ үшін керек)
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map(Number);

const CHANNEL_ID = process.env.CHANNEL_ID || ""; // мысалы: @dupersmc немесе -1001234567890
const GROUP_ID = process.env.GROUP_ID || "";     // мысалы: -1009876543210
const CHANNEL_URL = process.env.CHANNEL_URL || ""; // мысалы: https://t.me/dupersmc
const GROUP_URL = process.env.GROUP_URL || "";     // мысалы: https://t.me/dupersmc_chat

const LIVE_MSG_ID = process.env.LIVE_MSG_ID ? Number(process.env.LIVE_MSG_ID) : null;
const LINK_FILTER = (process.env.LINK_FILTER || "true").toLowerCase() === "true";
const MONITOR_INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS || 180000); // 3 минут
const TZ_OFFSET_MIN = 5 * 60; // Asia/Almaty (GMT+5)
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

// ===================== ЖАД =====================
const bot = new Bot(BOT_TOKEN);
const reportWaiting = new Set();     // /report күтіп тұрған ойыншылар
const chatCooldowns = new Map();     // Чаттағы триггер кулдауны
const aiCooldowns = new Map();       // ЖИ сұрақтар кулдауны (5 сек)
const scheduledEvents = [];          // Авто-ивенттер тізімі
let eventIdSeq = 1;
let lastOnlineState = null;          // Канал авто-пост үшін соңғы статус
let liveMessageId = LIVE_MSG_ID;

function isAdmin(userId) {
  return ADMIN_IDS.includes(Number(userId));
}

function escapeHtml(text = "") {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function nowAlmatyTime() {
  return new Date().toLocaleTimeString("kk-KZ", {
    timeZone: "Asia/Almaty",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// HH:MM (GMT+5) -> UTC timestamp (егер бүгінгі уақыт өтіп кетсе, ертеңге қояды)
function parseEventTime(hhmm) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);

  const now = Date.now();
  const localNow = new Date(now + TZ_OFFSET_MIN * 60 * 1000);
  let targetLocal = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate(),
    hh,
    mm,
    0,
    0
  );
  let targetUtc = targetLocal - TZ_OFFSET_MIN * 60 * 1000;
  let tomorrow = false;
  if (targetUtc <= now + 30 * 1000) {
    targetUtc += 24 * 60 * 60 * 1000;
    tomorrow = true;
  }
  const pad = (n) => String(n).padStart(2, "0");
  return {
    targetUtc,
    label: `${pad(hh)}:${pad(mm)}${tomorrow ? " (ертең)" : " (бүгін)"}`,
  };
}

function formatRemaining(ms) {
  const totalMin = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m > 0) return `${h} сағ ${m} мин қалды`;
  if (h > 0) return `${h} сағ қалды`;
  return `${m} мин қалды`;
}

function formatEventsText() {
  const active = scheduledEvents.filter((e) => e.targetUtc > Date.now());
  if (active.length === 0) {
    return (
      `🎉 <b>Алдағы ивенттер</b>\n\n` +
      `Қазір жоспарланған ивент жоқ.\n` +
      `<i>Админ /event 20:00 Атауы командасымен қоса алады!</i>`
    );
  }
  const lines = active.map(
    (e) =>
      `• <b>#${e.id} ${escapeHtml(e.title)}</b>\n` +
      `  🕒 ${e.label} — <i>${formatRemaining(e.targetUtc - Date.now())}</i>`
  );
  return `🎉 <b>Алдағы ивенттер</b>\n\n${lines.join("\n\n")}`;
}

async function broadcastEvent(text, includeJoinButton = true, photoId = null) {
  const targets = [CHANNEL_ID, GROUP_ID].filter(Boolean);
  const markup = includeJoinButton
    ? new InlineKeyboard().url("🎮 Серверге кіру (Bedrock)", ADD_LINK)
    : undefined;

  for (const chatId of targets) {
    if (photoId) {
      await bot.api
        .sendPhoto(chatId, photoId, { caption: text, parse_mode: "HTML", reply_markup: markup })
        .catch((err) => console.error(`Event photo broadcast error (${chatId}):`, err.message));
    } else {
      await bot.api
        .sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: markup })
        .catch((err) => console.error(`Event broadcast error (${chatId}):`, err.message));
    }
  }
}

// Әр 20 секунд сайын ивент таймерлерін тексереді
async function checkEventReminders() {
  const now = Date.now();
  const thresholds = [
    { key: "60m", ms: 60 * 60 * 1000, windowMs: 2 * 60 * 1000, text: "1 сағаттан кейін" },
    { key: "15m", ms: 15 * 60 * 1000, windowMs: 2 * 60 * 1000, text: "15 минуттан кейін" },
    { key: "5m", ms: 5 * 60 * 1000, windowMs: 90 * 1000, text: "5 минуттан кейін" },
  ];

  for (let i = scheduledEvents.length - 1; i >= 0; i--) {
    const ev = scheduledEvents[i];
    const diff = ev.targetUtc - now;

    // 1 сағ, 15 мин, 5 мин ескертулері
    for (const t of thresholds) {
      if (!ev.sent.has(t.key) && diff <= t.ms && diff > t.ms - t.windowMs) {
        ev.sent.add(t.key);
        await broadcastEvent(
          `⏳ <b>Ивент еске салу!</b>\n\n` +
            `🎯 <b>${escapeHtml(ev.title)}</b>\n` +
            `🕒 <b>${t.text}</b> басталады (${ev.label})!\n` +
            `🌐 IP: <code>${MC_HOST}</code>`
        );
      }
    }

    // Басталған сәт
    if (!ev.sent.has("start") && diff <= 0) {
      ev.sent.add("start");
      await broadcastEvent(
        `🔥 <b>ИВЕНТ БАСТАЛДЫ!</b>\n\n` +
          `🎯 <b>${escapeHtml(ev.title)}</b>\n` +
          `Дәл қазір кіріп, спавнға жиналыңдар!\n` +
          `🌐 IP: <code>${MC_HOST}</code> | Порт: <code>${MC_BEDROCK_PORT}</code>`
      );
      scheduledEvents.splice(i, 1);
    }
  }
}

// ===================== MINECRAFT СТАТУС API =====================
async function fetchServerStatus() {
  const url = `https://api.mcsrvstat.us/3/${encodeURIComponent(MC_HOST)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "DupersMC-TelegramBot/1.0" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const online = Boolean(data.online);
    const playersOnline = data.players?.online ?? 0;
    const playersMax = data.players?.max ?? 0;
    const playerList = (data.players?.list || [])
      .map((p) => (typeof p === "string" ? p : p.name))
      .filter(Boolean)
      .slice(0, 15);
    const version = data.version || "26.3 (Java + Bedrock)";

    return {
      online,
      playersOnline,
      playersMax,
      playerList,
      version,
      checkedAt: nowAlmatyTime(),
    };
  } catch (err) {
    return {
      online: false,
      error: err.message,
      playersOnline: 0,
      playersMax: 0,
      playerList: [],
      version: "—",
      checkedAt: nowAlmatyTime(),
    };
  } finally {
    clearTimeout(timer);
  }
}

function formatStatusText(st) {
  if (st.online) {
    const listText =
      st.playerList.length > 0
        ? `\n👥 <b>Қазір ойында:</b> ${st.playerList.map(escapeHtml).join(", ")}`
        : "";
    return (
      `🟢 <b>DupersMC — ОНЛАЙН</b>\n\n` +
      `👤 <b>Ойыншылар:</b> ${st.playersOnline} / ${st.playersMax}${listText}\n` +
      `🧩 <b>Нұсқа:</b> ${escapeHtml(st.version)}\n` +
      `🌐 <b>IP:</b> <code>${MC_HOST}</code>\n` +
      `📱 <b>Bedrock порт:</b> <code>${MC_BEDROCK_PORT}</code>\n\n` +
      `🕒 <i>Жаңартылды: ${st.checkedAt}</i>`
    );
  }

  return (
    `🔴 <b>DupersMC — ОФФЛАЙН</b>\n\n` +
    `Сервер қазір өшірулі немесе қайта қосылып жатыр.\n` +
    `🌐 <b>IP:</b> <code>${MC_HOST}</code>\n` +
    `📱 <b>Bedrock порт:</b> <code>${MC_BEDROCK_PORT}</code>\n\n` +
    `🕒 <i>Жаңартылды: ${st.checkedAt}</i>`
  );
}

// ===================== БАТЫРМАЛАР =====================
function mainMenuKeyboard() {
  const kb = new InlineKeyboard()
    .text("🟢 Сервер статусы", "status")
    .text("📋 IP / Порт", "ip")
    .row()
    .url("🎮 1-басқанда кіру (Bedrock)", ADD_LINK)
    .row()
    .text("🎉 Ивенттер", "events")
    .text("🎁 Киттер / NPC", "kits")
    .row()
    .text("📜 Ережелер", "rules")
    .text("🐞 Баг / Шағым", "report");

  if (CHANNEL_URL || GROUP_URL) {
    kb.row();
    if (CHANNEL_URL) kb.url("📢 Канал", CHANNEL_URL);
    if (GROUP_URL) kb.url("💬 Чат", GROUP_URL);
  }
  return kb;
}

function statusKeyboard() {
  return new InlineKeyboard()
    .text("🔄 Жаңарту", "status")
    .row()
    .url("🎮 Серверге кіру (Bedrock)", ADD_LINK)
    .row()
    .text("⬅️ Мәзір", "menu");
}

function backKeyboard() {
  return new InlineKeyboard()
    .url("🎮 Серверге кіру (Bedrock)", ADD_LINK)
    .row()
    .text("⬅️ Мәзір", "menu");
}

function ipText() {
  return (
    `📋 <b>DupersMC-ге кіру деректері</b>\n\n` +
    `📱 <b>Телефон (Bedrock / Geyser):</b>\n` +
    `• IP: <code>${MC_HOST}</code>\n` +
    `• Порт: <code>${MC_BEDROCK_PORT}</code>\n\n` +
    `💻 <b>Компьютер (Java Edition):</b>\n` +
    `• IP: <code>${MC_HOST}</code>\n` +
    `• Порт (керек болса): <code>${MC_JAVA_PORT}</code>\n\n` +
    `👇 Телефоннан тікелей қосу үшін төмендегі батырманы басыңыз!`
  );
}

const RULES_TEXT =
  `📜 <b>DupersMC серверінің ережелері</b>\n\n` +
  `1. Чит, X-Ray, бөгде бағдарлама — <b>БАН</b>.\n` +
  `2. Спавнда және біреудің приватында гриф жасауға болмайды.\n` +
  `3. Чатта балағаттау, спам, жарнама — <b>МУТ</b>.\n` +
  `4. Баг/дюп тапсаң — боттағы <b>«Баг / Шағым»</b> батырмасына жаз.\n` +
  `5. Админдерді сыйла, әділ ойна!`;

const KITS_TEXT =
  `🎁 <b>Спавндағы NPC мен сыйлықтар</b>\n\n` +
  `• <b>СТАРТ КИТ NPC</b> — спавнда үстінен бір рет басқанда бастапқы кит береді.\n` +
  `• <b>ТОП ОЙЫНШЫЛАР NPC</b> — сервердегі ең бай ойыншылар рейтингін (<code>/baltop</code>) көрсетеді.\n` +
  `• <b>ЖАҢА ЖЫЛ СЫЙЛЫҒЫ NPC</b> — ивент күндері арнайы сыйлық береді!\n\n` +
  `<i>Ешқандай команда жазудың қажеті жоқ — жай NPC-ді бас!</i>`;

// ===================== КОМАНДАЛАР (DM + GROUP) =====================
// ===================== ЖИ (GOOGLE GEMINI) =====================
async function askGemini(prompt) {
  if (!GEMINI_API_KEY) {
    return "⚠️ ЖИ әлі қосылмаған. Render → Environment ішіне GEMINI_API_KEY қосыңыз.";
  }
  const systemInstruction =
    `Сен DupersMC Minecraft серверінің арнайы ЖИ-көмекшісісің (@dupersmc_bot). ` +
    `Егер "кімсің?", "кто ты?", "сені кім жасады?" деп сұраса, ешқашан "мен Gemini-мін" немесе "Google жасаған" деме — ` +
    `әрдайым "Мен DupersMC серверінің арнайы ЖИ-көмекшісімін! Сервер және Minecraft бойынша кез келген сұраққа көмектесемін" деп жауап бер. ` +
    `Пайдаланушы қай тілде жазса (қазақша немесе орысша), сол тілде қысқа, нақты әрі көңілді жауап бер. ` +
    `Сервер деректері: IP ${MC_HOST}, Java порт ${MC_JAVA_PORT}, Bedrock порт ${MC_BEDROCK_PORT}, ` +
    `1-басқанда кіру: ${ADD_LINK}, канал: @SultanModsKZ, чат: @chatsultanmdz. ` +
    `Жауапты қарапайым мәтінмен бер (Markdown/HTML кодсыз), тым ұзын жазба.`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: prompt.slice(0, 1500) }] }],
      generationConfig: { maxOutputTokens: 500, temperature: 0.7 },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error("Gemini API error:", res.status, errText.slice(0, 200));
    return "⚠️ ЖИ қазір жауап бере алмады. Біраз уақыттан кейін қайта көріңіз.";
  }
  const data = await res.json();
  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  return reply || "⚠️ ЖИ жауап қайтара алмады.";
}

bot.command("ai", async (ctx) => {
  const question = (ctx.match || "").trim();
  if (!question) {
    return ctx.reply("Қолданылуы: <code>/ai Minecraft-та незер порталын қалай жасаймын?</code>", {
      parse_mode: "HTML",
    });
  }
  const last = aiCooldowns.get(ctx.from?.id) || 0;
  if (Date.now() - last < 5000) {
    return ctx.reply("⏳ 5 секунд күтіп, қайта сұраңыз.");
  }
  aiCooldowns.set(ctx.from?.id, Date.now());
  await ctx.replyWithChatAction("typing").catch(() => {});
  const answer = await askGemini(question);
  await ctx.reply(answer, { reply_to_message_id: ctx.message?.message_id });
});

bot.command("start", async (ctx) => {
  if (ctx.chat.type === "private") {
    await ctx.reply(
      `❄️ <b>DupersMC ресми ботына қош келдің!</b>\n\n` +
        `Мұнда сервердің статусын қарап, 1 рет басқанда кіріп, ереже мен авто-ивенттерді бақылай аласың.`,
      { parse_mode: "HTML", reply_markup: mainMenuKeyboard() }
    );
  } else {
    await ctx.reply(
      `❄️ <b>DupersMC</b> — IP: <code>${MC_HOST}</code> | Порт: <code>${MC_BEDROCK_PORT}</code>`,
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 1-басқанда кіру", ADD_LINK),
      }
    );
  }
});

bot.command("status", async (ctx) => {
  const st = await fetchServerStatus();
  await ctx.reply(formatStatusText(st), {
    parse_mode: "HTML",
    reply_markup: statusKeyboard(),
  });
});

bot.command("ip", async (ctx) => {
  await ctx.reply(ipText(), {
    parse_mode: "HTML",
    reply_markup: backKeyboard(),
  });
});

bot.command("rules", async (ctx) => {
  await ctx.reply(RULES_TEXT, {
    parse_mode: "HTML",
    reply_markup: backKeyboard(),
  });
});

bot.command("kits", async (ctx) => {
  await ctx.reply(KITS_TEXT, {
    parse_mode: "HTML",
    reply_markup: backKeyboard(),
  });
});

bot.command("events", async (ctx) => {
  await ctx.reply(formatEventsText(), {
    parse_mode: "HTML",
    reply_markup: backKeyboard(),
  });
});

bot.command("id", async (ctx) => {
  await ctx.reply(
    `🆔 <b>Chat ID:</b> <code>${ctx.chat.id}</code>\n` +
      `👤 <b>Сенің User ID:</b> <code>${ctx.from?.id}</code>`,
    { parse_mode: "HTML" }
  );
});

bot.command("report", async (ctx) => {
  if (ctx.chat.type !== "private") {
    return ctx.reply("🐞 Баг немесе шағымды боттың <b>личкасына</b> жазыңыз!", {
      parse_mode: "HTML",
    });
  }
  reportWaiting.add(ctx.from.id);
  await ctx.reply(
    "🐞 <b>Баг немесе шағымды бір хабарламамен жазып жіберіңіз:</b>\n" +
      "<i>(Бас тарту үшін /cancel жазыңыз)</i>",
    { parse_mode: "HTML" }
  );
});

bot.command("cancel", async (ctx) => {
  reportWaiting.delete(ctx.from.id);
  await ctx.reply("Тоқтатылды.", { reply_markup: mainMenuKeyboard() });
});

// ===================== АДМИН: АВТО-ИВЕНТ ТАЙМЕР =====================
bot.command("event", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  const raw = (ctx.match || "").trim();
  const spaceIdx = raw.indexOf(" ");
  if (spaceIdx === -1) {
    return ctx.reply(
      `Қолданылуы:\n<code>/event 20:00 Жаңа жылдық PvP</code>`,
      { parse_mode: "HTML" }
    );
  }
  const timeStr = raw.slice(0, spaceIdx);
  const title = raw.slice(spaceIdx + 1).trim();
  const parsed = parseEventTime(timeStr);
  if (!parsed || !title) {
    return ctx.reply(
      `⚠️ Уақыт форматы қате! Мысал:\n<code>/event 20:00 Жаңа жылдық PvP</code>`,
      { parse_mode: "HTML" }
    );
  }

  const ev = {
    id: eventIdSeq++,
    title,
    targetUtc: parsed.targetUtc,
    label: parsed.label,
    sent: new Set(),
  };
  scheduledEvents.push(ev);

  const announce =
    `🎉 <b>ЖАҢА ИВЕНТ ЖОСПАРЛАНДЫ!</b>\n\n` +
    `🎯 <b>${escapeHtml(ev.title)}</b>\n` +
    `🕒 <b>Уақыты:</b> ${ev.label} (<i>${formatRemaining(ev.targetUtc - Date.now())}</i>)\n` +
    `🔔 1 сағат, 15 мин және 5 мин қалғанда өзім ескертемін!\n\n` +
    `🌐 IP: <code>${MC_HOST}</code>`;

  await broadcastEvent(announce);
  await ctx.reply(
    `✅ Ивент <b>#${ev.id}</b> қосылды (${ev.label}) және канал/чатқа анонс жіберілді!`,
    { parse_mode: "HTML" }
  );
});

bot.command("event_clear", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  const count = scheduledEvents.length;
  scheduledEvents.length = 0;
  await ctx.reply(`🗑 ${count} ивент өшірілді.`);
});

// ===================== АДМИН: КАНАЛ / ЧАТ =====================
bot.command("post", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  if (!CHANNEL_ID) return ctx.reply("⚠️ CHANNEL_ID орнатылмаған.");
  const text = ctx.match?.trim();
  if (!text) return ctx.reply("Қолданылуы: <code>/post Хабарлама мәтіні</code>", { parse_mode: "HTML" });

  try {
    await bot.api.sendMessage(CHANNEL_ID, `📢 <b>DupersMC Жаңалығы</b>\n\n${text}`, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().url("🎮 Серверге кіру (Bedrock)", ADD_LINK),
    });
    await ctx.reply("✅ Пост каналға жарияланды!");
  } catch (err) {
    await ctx.reply(`❌ Каналға жібере алмадым: ${escapeHtml(err.message)}`);
  }
});

bot.command("announce", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  if (!GROUP_ID) return ctx.reply("⚠️ GROUP_ID орнатылмаған.");
  const text = ctx.match?.trim();
  if (!text) return ctx.reply("Қолданылуы: <code>/announce Ивент туралы мәтін</code>", { parse_mode: "HTML" });

  try {
    await bot.api.sendMessage(GROUP_ID, `🎉 <b>ХАБАРЛАНДЫРУ</b>\n\n${text}`, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().url("🎮 Қазір кіру", ADD_LINK),
    });
    await ctx.reply("✅ Хабарландыру чатқа жіберілді!");
  } catch (err) {
    await ctx.reply(`❌ Чатқа жібере алмадым: ${escapeHtml(err.message)}`);
  }
});

bot.command("panel", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  if (!CHANNEL_ID) return ctx.reply("⚠️ CHANNEL_ID орнатылмаған.");
  const st = await fetchServerStatus();
  try {
    const sent = await bot.api.sendMessage(CHANNEL_ID, formatStatusText(st), {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().url("🎮 Серверге кіру (Bedrock)", ADD_LINK),
    });
    liveMessageId = sent.message_id;
    await ctx.reply(
      `✅ Live-панель каналға жіберілді!\n` +
        `Тұрақты жаңаруы үшін Render Environment-ке мынаны қосыңыз:\n` +
        `<code>LIVE_MSG_ID=${sent.message_id}</code>`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    await ctx.reply(`❌ Қате: ${escapeHtml(err.message)}`);
  }
});

// Чатта админ модерациясы: хабарламаға reply жасап /mute 10 немесе /ban
bot.command("mute", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  if (ctx.chat.type === "private") return;
  const target = ctx.message.reply_to_message?.from;
  if (!target) return ctx.reply("Мут беру үшін хабарламаға жауап (reply) қылып жазыңыз: <code>/mute 10</code>", { parse_mode: "HTML" });
  const mins = Math.max(1, parseInt(ctx.match, 10) || 10);
  const until = Math.floor(Date.now() / 1000) + mins * 60;
  try {
    await ctx.restrictChatMember(target.id, { can_send_messages: false }, { until_date: until });
    await ctx.reply(`🔇 <b>${escapeHtml(target.first_name)}</b> ${mins} минутқа мут алды.`, { parse_mode: "HTML" });
  } catch (err) {
    await ctx.reply(`❌ Мут бере алмадым (ботқа админ құқық керек): ${escapeHtml(err.message)}`);
  }
});

bot.command("ban", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  if (ctx.chat.type === "private") return;
  const target = ctx.message.reply_to_message?.from;
  if (!target) return ctx.reply("Бан беру үшін хабарламаға жауап (reply) қылып <code>/ban</code> жазыңыз.", { parse_mode: "HTML" });
  try {
    await ctx.banChatMember(target.id);
    await ctx.reply(`🚫 <b>${escapeHtml(target.first_name)}</b> чаттан бан алды.`, { parse_mode: "HTML" });
  } catch (err) {
    await ctx.reply(`❌ Бан бере алмадым: ${escapeHtml(err.message)}`);
  }
});

// ===================== INLINE БАТЫРМАЛАР =====================
bot.on("callback_query:data", async (ctx) => {
  const data = ctx.callbackQuery.data;
  await ctx.answerCallbackQuery().catch(() => {});

  if (data === "menu") {
    await ctx.editMessageText(
      `❄️ <b>DupersMC ресми боты</b>\nКерек бөлімді таңдаңыз:`,
      { parse_mode: "HTML", reply_markup: mainMenuKeyboard() }
    ).catch(() => {});
  } else if (data === "status") {
    const st = await fetchServerStatus();
    await ctx.editMessageText(formatStatusText(st), {
      parse_mode: "HTML",
      reply_markup: statusKeyboard(),
    }).catch(() => {});
  } else if (data === "ip") {
    await ctx.editMessageText(ipText(), {
      parse_mode: "HTML",
      reply_markup: backKeyboard(),
    }).catch(() => {});
  } else if (data === "events") {
    await ctx.editMessageText(formatEventsText(), {
      parse_mode: "HTML",
      reply_markup: backKeyboard(),
    }).catch(() => {});
  } else if (data === "rules") {
    await ctx.editMessageText(RULES_TEXT, {
      parse_mode: "HTML",
      reply_markup: backKeyboard(),
    }).catch(() => {});
  } else if (data === "kits") {
    await ctx.editMessageText(KITS_TEXT, {
      parse_mode: "HTML",
      reply_markup: backKeyboard(),
    }).catch(() => {});
  } else if (data === "report") {
    reportWaiting.add(ctx.from.id);
    await ctx.reply(
      "🐞 <b>Баг немесе шағымды жазып жіберіңіз:</b>\n<i>(Бас тарту: /cancel)</i>",
      { parse_mode: "HTML" }
    );
  }
});

// ===================== ЧАТ: ЖАҢА ОЙЫНШЫ + МОДЕРАЦИЯ + ТРИГГЕР =====================
bot.on("message:new_chat_members", async (ctx) => {
  const members = ctx.message.new_chat_members.filter((m) => !m.is_bot);
  if (members.length === 0) return;
  const names = members.map((m) => `<b>${escapeHtml(m.first_name)}</b>`).join(", ");
  await ctx.reply(
    `❄️ Қош келдің, ${names}!\n` +
      `IP: <code>${MC_HOST}</code> | Bedrock порт: <code>${MC_BEDROCK_PORT}</code>`,
    {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().url("🎮 1-басқанда кіру", ADD_LINK),
    }
  );
});

// ===================== АДМИН: ФОТОМЕН /post, /announce, /event =====================
bot.on("message:photo", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return;
  const caption = (ctx.message.caption || "").trim();
  if (!caption.startsWith("/")) return;

  const photo = ctx.message.photo[ctx.message.photo.length - 1];
  const photoId = photo.file_id;
  const firstSpace = caption.indexOf(" ");
  const cmdRaw = (firstSpace === -1 ? caption : caption.slice(0, firstSpace)).toLowerCase();
  const cmd = cmdRaw.split("@")[0];
  const body = firstSpace === -1 ? "" : caption.slice(firstSpace + 1).trim();

  if (cmd === "/post") {
    if (!CHANNEL_ID) return ctx.reply("⚠️ CHANNEL_ID орнатылмаған.");
    if (!body) return ctx.reply("Қолданылуы: фото астына <code>/post Хабарлама мәтіні</code>", { parse_mode: "HTML" });
    try {
      await bot.api.sendPhoto(CHANNEL_ID, photoId, {
        caption: `📢 <b>DupersMC Жаңалығы</b>\n\n${body}`,
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 Серверге кіру (Bedrock)", ADD_LINK),
      });
      await ctx.reply("✅ Фото-пост каналға жарияланды!");
    } catch (err) {
      await ctx.reply(`❌ Каналға жібере алмадым: ${escapeHtml(err.message)}`);
    }
  } else if (cmd === "/announce") {
    if (!GROUP_ID) return ctx.reply("⚠️ GROUP_ID орнатылмаған.");
    if (!body) return ctx.reply("Қолданылуы: фото астына <code>/announce Хабарлама мәтіні</code>", { parse_mode: "HTML" });
    try {
      await bot.api.sendPhoto(GROUP_ID, photoId, {
        caption: `🎉 <b>ХАБАРЛАНДЫРУ</b>\n\n${body}`,
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 Қазір кіру", ADD_LINK),
      });
      await ctx.reply("✅ Фото-хабарландыру чатқа жіберілді!");
    } catch (err) {
      await ctx.reply(`❌ Чатқа жібере алмадым: ${escapeHtml(err.message)}`);
    }
  } else if (cmd === "/event") {
    const spaceIdx = body.indexOf(" ");
    if (spaceIdx === -1) {
      return ctx.reply("Қолданылуы: фото астына <code>/event 20:00 Жаңа жылдық PvP</code>", { parse_mode: "HTML" });
    }
    const timeStr = body.slice(0, spaceIdx);
    const title = body.slice(spaceIdx + 1).trim();
    const parsed = parseEventTime(timeStr);
    if (!parsed || !title) {
      return ctx.reply("⚠️ Уақыт форматы қате! Мысал:\n<code>/event 20:00 Жаңа жылдық PvP</code>", { parse_mode: "HTML" });
    }
    const ev = {
      id: eventIdSeq++,
      title,
      targetUtc: parsed.targetUtc,
      label: parsed.label,
      sent: new Set(),
    };
    scheduledEvents.push(ev);
    const announce =
      `🎉 <b>ЖАҢА ИВЕНТ ЖОСПАРЛАНДЫ!</b>\n\n` +
      `🎯 <b>${escapeHtml(ev.title)}</b>\n` +
      `🕒 <b>Уақыты:</b> ${ev.label} (<i>${formatRemaining(ev.targetUtc - Date.now())}</i>)\n` +
      `🔔 1 сағат, 15 мин және 5 мин қалғанда өзім ескертемін!\n\n` +
      `🌐 IP: <code>${MC_HOST}</code>`;
    await broadcastEvent(announce, true, photoId);
    await ctx.reply(
      `✅ Фото-ивент <b>#${ev.id}</b> қосылды (${ev.label}) және канал/чатқа жіберілді!`,
      { parse_mode: "HTML" }
    );
  }
});

bot.on("message:text", async (ctx) => {
  const text = ctx.message.text || "";
  const lower = text.toLowerCase();

  // 1) Личкада /report күтіп тұрған ойыншы
  if (ctx.chat.type === "private" && reportWaiting.has(ctx.from.id) && !text.startsWith("/")) {
    reportWaiting.delete(ctx.from.id);
    if (ADMIN_IDS.length === 0) {
      return ctx.reply("⚠️ Админ ID бапталмаған, хабарлама жіберілмеді.");
    }
    const sender = ctx.from.username
      ? `@${ctx.from.username}`
      : `${ctx.from.first_name} (ID: ${ctx.from.id})`;
    const adminMsg =
      `🐞 <b>ЖАҢА ШАҒЫМ / БАГ</b>\n` +
      `👤 <b>Кімнен:</b> ${escapeHtml(sender)}\n\n` +
      `${escapeHtml(text)}`;

    for (const adminId of ADMIN_IDS) {
      await bot.api.sendMessage(adminId, adminMsg, { parse_mode: "HTML" }).catch(() => {});
    }
    return ctx.reply("✅ Хабарламаң админге жіберілді! Рақмет.", {
      reply_markup: mainMenuKeyboard(),
    });
  }

  // 2) Чаттағы сілтеме сүзгісі (жарнама/спамнан қорғау)
  if (
    LINK_FILTER &&
    (ctx.chat.type === "group" || ctx.chat.type === "supergroup") &&
    !isAdmin(ctx.from?.id)
  ) {
    const hasForeignLink =
      /(https?:\/\/|t\.me\/)/i.test(text) && !lower.includes("add.aternos.org/dupersmc");
    if (hasForeignLink) {
      await ctx.deleteMessage().catch(() => {});
      return ctx.reply(
        `⚠️ <b>${escapeHtml(ctx.from.first_name)}</b>, чатта сілтеме жіберуге болмайды!`,
        { parse_mode: "HTML" }
      );
    }
  }

  // 3) Чаттағы ақылды триггерлер (30 сек кулдаунмен)
  if (ctx.chat.type === "group" || ctx.chat.type === "supergroup") {
    const last = chatCooldowns.get(ctx.chat.id) || 0;
    if (Date.now() - last < 30000) return;

    if (/\b(ip|айпи|порт|port)\b/i.test(lower)) {
      chatCooldowns.set(ctx.chat.id, Date.now());
      return ctx.reply(ipText(), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 1-басқанда кіру", ADD_LINK),
      });
    }
    if (/(онлайн|статус|status|сервер қосулы|сервер істеп)/i.test(lower)) {
      chatCooldowns.set(ctx.chat.id, Date.now());
      const st = await fetchServerStatus();
      return ctx.reply(formatStatusText(st), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 Серверге кіру", ADD_LINK),
      });
    }
    if (/(ивент қашан|ивент бар ма|ивент уақыты)/i.test(lower)) {
      chatCooldowns.set(ctx.chat.id, Date.now());
      return ctx.reply(formatEventsText(), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 Серверге кіру", ADD_LINK),
      });
    }

    // 4) Чатта @dupersmc_bot деп тегтесе немесе ботқа reply қылса — ЖИ жауап береді
    const botUsername = (ctx.me?.username || "").toLowerCase();
    const isMention = botUsername && lower.includes(`@${botUsername}`);
    const isReplyToBot = ctx.message.reply_to_message?.from?.id === ctx.me?.id;
    if ((isMention || isReplyToBot) && !text.startsWith("/")) {
      const cleaned = botUsername ? text.replace(new RegExp(`@${botUsername}`, "ig"), "").trim() : text.trim();
      if (!cleaned) return;
      const lastAi = aiCooldowns.get(ctx.from?.id) || 0;
      if (Date.now() - lastAi < 5000) return;
      aiCooldowns.set(ctx.from?.id, Date.now());
      await ctx.replyWithChatAction("typing").catch(() => {});
      const answer = await askGemini(cleaned);
      return ctx.reply(answer, { reply_to_message_id: ctx.message?.message_id });
    }
  }

  // 5) Личкада жай хабарлама жазса — ЖИ жауап береді
  if (ctx.chat.type === "private" && !text.startsWith("/") && GEMINI_API_KEY) {
    const lastAi = aiCooldowns.get(ctx.from?.id) || 0;
    if (Date.now() - lastAi < 5000) return ctx.reply("⏳ 5 секунд күтіп, қайта жазыңыз.");
    aiCooldowns.set(ctx.from?.id, Date.now());
    await ctx.replyWithChatAction("typing").catch(() => {});
    const answer = await askGemini(text);
    return ctx.reply(answer);
  }
});

// ===================== КАНАЛ АВТО-МОНИТОРИНГІ =====================
async function runChannelMonitor() {
  if (!CHANNEL_ID) return;
  const st = await fetchServerStatus();

  if (lastOnlineState !== null && lastOnlineState !== st.online) {
    const alertText = st.online
      ? `🟢 <b>Сервер ҚОСЫЛДЫ!</b>\nКіріңдер — IP: <code>${MC_HOST}</code>`
      : `🔴 <b>Сервер өшірілді.</b>\nҚайта қосылғанда осында хабарлаймын!`;
    await bot.api
      .sendMessage(CHANNEL_ID, alertText, {
        parse_mode: "HTML",
        reply_markup: st.online
          ? new InlineKeyboard().url("🎮 Серверге кіру (Bedrock)", ADD_LINK)
          : undefined,
      })
      .catch((err) => console.error("Channel alert error:", err.message));
  }
  lastOnlineState = st.online;

  if (liveMessageId) {
    await bot.api
      .editMessageText(CHANNEL_ID, liveMessageId, formatStatusText(st), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().url("🎮 Серверге кіру (Bedrock)", ADD_LINK),
      })
      .catch(() => {});
  }
}

// ===================== KEEP-ALIVE HTTP СЕРВЕР (Render) =====================
const PORT = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("DupersMC Telegram Bot is running!\n");
  })
  .listen(PORT, () => {
    console.log(`Keep-alive HTTP сервері ${PORT} портында қосылды.`);
  });

// ===================== БОТТЫ ІСКЕ ҚОСУ =====================
bot.catch((err) => {
  console.error("Bot error:", err.message);
});

bot.start({
  onStart: (info) => {
    console.log(`✅ Бот қосылды: @${info.username}`);
    setInterval(checkEventReminders, 20000); // 20 сек сайын ивент тексеру
    if (CHANNEL_ID) {
      runChannelMonitor();
      setInterval(runChannelMonitor, MONITOR_INTERVAL_MS);
    }
  },
});
