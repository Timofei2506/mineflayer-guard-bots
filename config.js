'use strict'

// ================= НАСТРОЙКИ =================

const owners = [
  {
    name: 'EHOT_EHOTbI4', // владелец (тот, кто заказал)
    bots: ['Glitch_tkk', 'TommyXpro11', 'Ozixen', 'x3zK']
  },
  {
    name: 'EHOTbI4_03rus', // друг
    bots: ['KO4ST', 'Vov0o']
  }
]

// Все дружественные ники (владельцы + все боты) - их НЕ атаковать и не защищать друг от друга
const FRIENDLY = new Set()
for (const o of owners) {
  FRIENDLY.add(o.name.toLowerCase())
  for (const b of o.bots) FRIENDLY.add(b.toLowerCase())
}

const cfg = {
  // ---- Сервер ----
  host: process.env.MC_HOST || 'russiarus.aternos.me',
  port: parseInt(process.env.MC_PORT || '42731', 10),
  // 'auto' = попробовать 1.21.11, если её нет в поддержке - взять 1.20.1
  version: process.env.MC_VERSION || 'auto',

  // ---- Кто за кем ходит ----
  owners,
  FRIENDLY,

  // ---- Поведение ----
  guardRadius: 10,           // радиус охраны: враждебные мобы в радиусе от владельца/бота атакуются
  retaliateSeconds: 45,      // сколько помнить игрока/моба, который ударил

  // ---- Формация (каждый бот на своём месте вокруг владельца, а не в куче) ----
  formation: {
    radiusWalk: 3.4,      // кольцо при следовании за владельцем
    radiusForm: 2.6,      // кольцо по команде "Стройся"
    radiusGearWait: 8     // где стоять, пока очередь за бронёй идёт не к тебе (далеко!)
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

  // ---- GitHub Actions ----
  // Джоба на GHA живёт максимум 6 часов - выходим чуть раньше, чтобы cron перезапустил
  runMinutes: parseInt(process.env.RUN_MINUTES || '290', 10),
  reconnectDelayMs: 20000,   // + случайность 0-15 сек (чтобы не толпиться при реконнекте)
  loginStaggerMs: 6000       // Paper троттлит подключения с одного IP (1 логин / ~4 сек)
}

module.exports = cfg
