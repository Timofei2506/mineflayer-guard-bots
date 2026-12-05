'use strict'

// Точка входа: поднимает 6 ботов, держит их в игре, переподключает при обрыве.
// Запуск: node index.js  (окружение: MC_HOST, MC_PORT, MC_VERSION, RUN_MINUTES)

const cfg = require('./config')
const { pickVersion } = require('./version')
const { makeBot } = require('./bot')
const { GearService } = require('./gear')

const version = pickVersion(cfg.version)
console.log(`[*] Версия клиента: ${version}`)
console.log(`[*] Сервер: ${cfg.host}:${cfg.port}`)
if (version !== '1.21.11') {
  console.log('[!] 1.21.11 не поддерживается - используем ' + version + '. Если сервер на 1.21.11, поставьте на него ViaVersion+ViaBackwards или смените версию сервера.')
}

const shuttingDown = { value: false }

// ---------- контексты ботов ----------
const groups = []

for (const owner of cfg.owners) {
  const group = { ownerPos: null } // общая позиция владельца для всей группы
  const ctxs = owner.bots.map((name) => ({
    name,
    ownerName: owner.name,
    group,
    bot: null,
    restarting: false,
    needsGear: false,
    inGearTurn: false,
    gearMode: false,
    gearPhase: null
  }))
  const gearService = new GearService(owner.name, ctxs, cfg)

  for (const ctx of ctxs) {
    ctx.onGearCommand = () => {
      console.log(`[*] ${owner.name}: команда "Подойдите за бронёй"`)
      gearService.triggerAll('команда владельца')
    }
    ctx.onRespawn = () => {
      // "и так же у рэгзэна" - после смерти бот сам встаёт в очередь за новым комплектом
      setTimeout(() => gearService.triggerOne(ctx, 'после респавна'), 3000)
    }
    ctx.onAttacked = () => {
      // если бота ударили - он защищается сам, остальные подключаются через recentAttackers у себя
    }
  }

  groups.push({ owner: owner.name, ctxs, gearService })
}

// ---------- запуск с переподключением ----------
function startBot (ctx) {
  if (shuttingDown.value) return
  let bot
  try {
    bot = makeBot(ctx, cfg, version)
  } catch (e) {
    console.log(`[${ctx.name}] не смог создать бота: ${e.message}`)
    scheduleRestart(ctx)
    return
  }

  bot.on('end', (reason) => {
    console.log(`[${ctx.name}] отключился (${String(reason)})`)
    scheduleRestart(ctx)
  })
  bot.on('error', () => {
    // 'end' придёт сам; на всякий случай страхуемся
  })
}

function scheduleRestart (ctx) {
  if (shuttingDown.value || ctx.restarting) return
  ctx.restarting = true
  console.log(`[${ctx.name}] переподключение через ${cfg.reconnectDelayMs / 1000} сек...`)
  setTimeout(() => {
    ctx.restarting = false
    startBot(ctx)
  }, cfg.reconnectDelayMs)
}

// Стартуем ботов с небольшой задержкой между логинами (анти-флуд)
let delay = 0
for (const g of groups) {
  for (const ctx of g.ctxs) {
    setTimeout(() => startBot(ctx), delay)
    delay += cfg.loginStaggerMs
  }
}

// ---------- ограничение времени работы (GitHub Actions: джоба <= 6 часов) ----------
if (cfg.runMinutes > 0) {
  console.log(`[*] Работаю ${cfg.runMinutes} мин., затем завершусь (cron на GitHub Actions запустит заново)`)
  setTimeout(() => {
    console.log('[*] Время запуска вышло - завершаюсь')
    shuttingDown.value = true
    process.exit(0)
  }, cfg.runMinutes * 60 * 1000)
}

process.on('SIGINT', () => { shuttingDown.value = true; process.exit(0) })
process.on('SIGTERM', () => { shuttingDown.value = true; process.exit(0) })
