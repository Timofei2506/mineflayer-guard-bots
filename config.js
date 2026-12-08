'use strict'

// ================= НАСТРОЙКИ =================

const owners = [
  {
    name: 'EHOT_EHOTbI4', // владелец (тот, кто заказал)
    // новобранцы (19) - остальные имена выше в recruits
    bots: ['Glitch_tkk', 'TommyXpro11', 'Ozixen', 'x3zK', 'dxrklul', 'noluos', 'aruarin', 'gerslovely', 'ohdeeen', 'SW4RTXXX', 'Lastress', 'gshocker', 'HOBEKC', 'javontex8', 'Real_Stick', 'overfeed', 'pvow', 'Cept', 'Mazielx', 'Mentiste', 'nood_ing', 'zypern', 'Syqk_', 'Wreeperr', 'kanthall']
  },
  {
    name: 'EHOTbI4_03rus', // друг
    bots: ['KO4ST', 'Vov0o']
  }
]

// Новобранцы: им первый бот выдаёт бог-комплект, опку и тп к основным
// (Lastress был в обоих списках - учтён один раз; "nood ing" с пробелом = nood_ing)
const recruits = ['aruarin', 'gerslovely', 'ohdeeen', 'SW4RTXXX', 'Lastress', 'gshocker', 'HOBEKC', 'javontex8', 'Real_Stick', 'overfeed', 'pvow', 'Cept', 'Mazielx', 'Mentiste', 'nood_ing', 'zypern', 'Syqk_', 'Wreeperr', 'kanthall']

// Все дружественные ники (владельцы + все боты) - их НЕ атаковать и не защищать друг от друга
const FRIENDLY = new Set()
for (const o of owners) {
  FRIENDLY.add(o.name.toLowerCase())
  for (const b of o.bots) FRIENDLY.add(b.toLowerCase())
}
FRIENDLY.add('dianka') // AFK-бот - не трогать
FRIENDLY.add('xbb') // бот-добытчик - не трогать

const cfg = {
  // ---- Сервер ----
  host: process.env.MC_HOST || 'russiarus.aternos.me',
  port: parseInt(process.env.MC_PORT || '42731', 10),
  // 'auto' = попробовать 1.21.11, если её нет в поддержке - взять 1.20.1
  version: process.env.MC_VERSION || 'auto',

  // ---- Кто за кем ходит ----
  owners,
  recruits,
  FRIENDLY,

  // ---- ИИ (Groq) для ответов на вопросы ----
  groqKey: process.env.GROQ_API_KEY || '',

  // ИИ отвечает ТОЛЬКО этим игрокам (иначе чужие сожрут токены): хозяин + Рэгзэн
  // ники нормализуются: кириллические двойники (ЕНОТ=EHOT) схлопываются в латиницу
  aiChatWhitelist: ['glitch_tkk', 'tommyxpro11', 'ozixen', 'x3zk', 'dxrklul', 'noluos', 'ehot_ehotbi4', 'ehotbi4_03rus'],

  // ---- Поведение ----
  guardRadius: 10,           // радиус охраны: враждебные мобы в радиусе от владельца/бота атакуются
  retaliateSeconds: 45,      // сколько помнить игрока/моба, который ударил

  // ---- Формация (каждый бот на своём месте вокруг владельца, а не в куче) ----
  formation: {
    radiusWalk: 5.5,     // плотное окружение: в ~5.5 блоках от владельца (их много - тесно в 2 блоках)
    radiusGearWait: 8,   // где стоять, пока очередь за бронёй идёт не к тебе (далеко!)
    rowDistance: 5,      // "Стройся" -> шеренги в 5 блоках перед владельцем
    rowSpacing: 1.6,     // шаг между ботами в ряду (ровно 1 блок между ботами)
    maxPerRow: 9,        // больше 9 в шеренге не ставим - иначе ряд уходит за горизонт
    leash: 15,           // поводок: уплыл дальше - срочно возвращаемся
    teleportRadius: 1.4  // "тп рабы" -> вплотную к владельцу
  },

  // ---- Комплект экипировки ("Подойдите за бронёй") ----
  gear: {
    armorPieces: 4,      // фулл броня (слоты шлем/нагрудник/поножи/ботинки заняты - название не важно)
    swords: 1,           // хотя бы один меч
    totems: 4,           // тотемы
    gapples: 56,         // зачаренные золотые яблоки (стак 64 минус возможные съеденные в бою)
    timeoutSeconds: 150, // максимум ждать у владельца, потом уступить очередь
    commandRegex: /подойдите\s+за\s+брон[её]й/i
  },

  // ---- Выживание ----
  eatBelowHealth: 14,    // есть гэпл, если хп <= 14
  eatCooldownMs: 10000,
  outfitSetup: true,      // при заходе бот сам очистит инвентарь и выдаст бог-комплект (нужен op)

  // ---- GitHub Actions ----
  // Джоба на GHA живёт максимум 6 часов - выходим чуть раньше, чтобы cron перезапустил
  runMinutes: parseInt(process.env.RUN_MINUTES || '290', 10),
  reconnectDelayMs: 20000,   // + случайность 0-15 сек (чтобы не толпиться при реконнекте)
  loginStaggerMs: 8000       // Paper троттлит подключения с одного IP (1 логин / ~4 сек)
}

module.exports = cfg
