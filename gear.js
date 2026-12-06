'use strict'

// Очередь за экипировкой: по команде владельца "Подойдите за бронёй"
// боты подходят ПО ОЧЕРЕДИ, получают комплект (броня/меч/тотемы/гэплы) и отходят.
// После смерти (respawn) бот сам становится в очередь заново.

const { goals } = require('mineflayer-pathfinder')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// goto с таймаутом: очередь НИКОГДА не зависнет, если pathfinder не дошёл до цели
async function safeGoto (bot, goal, timeoutMs = 20000) {
  try {
    await Promise.race([
      bot.pathfinder.goto(goal),
      sleep(timeoutMs)
    ])
  } catch (e) { /* не дошёл - продолжаем */ }
  try { bot.pathfinder.setGoal(null) } catch (e) {}
}

// ---- Проверка комплекта ------
// Названия предметов могут отличаться на сервере, поэтому:
//  * броня определяется по ТИПУ предмета (шлем/нагрудник/поножи/ботинки) + надетые слоты
//  * меч/тотем/яблоки - по гибкому совпадению id предмета
function countItems (bot, matcher) {
  let total = 0
  for (const item of bot.inventory.slots) {
    if (item && matcher(item)) total += item.count
  }
  return total
}

// тип брони по названию предмета: 'head' | 'torso' | 'legs' | 'feet' | null
function armorKind (name) {
  const n = (name || '').toLowerCase()
  if (n.includes('helmet') || n.endsWith('_cap') || n.includes('head')) return 'head'
  if (n.includes('chestplate') || n.includes('tunic') || n.includes('chest')) return 'torso'
  if (n.includes('leggings') || n.includes('pants')) return 'legs'
  if (n.includes('boots') || n.includes('shoes')) return 'feet'
  return null
}

function inCombat (ctx) {
  // бой/угроза: есть живая цель или свежие агрессоры
  const t = ctx.target
  if (t && t.health > 0 && t.isValid !== false && t.position) return true
  const ra = ctx.recentAttackers
  if (ra && ra.size) {
    for (const until of ra.values()) if (until > Date.now()) return true
  }
  return false
}

function gearStatus (bot, gearCfg) {
  const all = bot.inventory.slots.filter(Boolean)
  const kinds = new Set()
  for (const i of all) {
    const k = armorKind(i.name)
    if (k) kinds.add(k)
  }
  const armor = kinds.size
  const swords = countItems(bot, (i) => i.name.includes('sword'))
  const totems = countItems(bot, (i) => i.name.includes('totem'))
  const gapples = countItems(bot, (i) => i.name.includes('apple') && (i.name.includes('enchanted') || i.name.includes('golden')))
  return {
    armor,
    swords,
    totems,
    gapples,
    ok: armor >= gearCfg.armorPieces &&
        swords >= gearCfg.swords &&
        totems >= gearCfg.totems &&
        gapples >= gearCfg.gapples
  }
}

function describeStatus (s) {
  return `броня ${s.armor}/4, меч ${s.swords}, тотемы ${s.totems}, гэплы ${s.gapples}`
}

// Позиция на кольце вокруг владельца: каждый бот на своём углу (slotAngle)
function ringAwayPosition (ctx, ownerPos, radius) {
  const a = ctx.slotAngle || 0
  return { x: ownerPos.x + radius * Math.cos(a), y: ownerPos.y, z: ownerPos.z + radius * Math.sin(a) }
}

class GearService {
  constructor (ownerName, ctxs, cfg) {
    this.ownerName = ownerName
    this.ctxs = ctxs // контексты ботов этой группы
    this.cfg = cfg
    this.queue = []
    this.processing = false
  }

  // команда владельца - в очередь встают ВСЕ боты группы по порядку
  // (debounce: все боты группы слышат одну команду - обрабатываем один раз)
  triggerAll (reason) {
    const now = Date.now()
    if (now - (this.lastTrigger || 0) < 5000) return
    this.lastTrigger = now
    for (const ctx of this.ctxs) {
      if (ctx.inGearTurn || this.queue.includes(ctx)) continue
      if (ctx.lastGearAt && now - ctx.lastGearAt < 20000) continue // только что был у владельца
      ctx.gearReason = reason
      this.queue.push(ctx)
    }
    console.log(`[gear:${this.ownerName}] очередь (${reason}): ${this.queue.map((c) => c.name).join(', ') || 'пусто'}`)
    this._process()
  }

  // один бот (например, после смерти)
  triggerOne (ctx, reason) {
    if (ctx.inGearTurn || this.queue.includes(ctx)) return
    const now = Date.now()
    if (ctx.lastGearAt && now - ctx.lastGearAt < 20000) return
    // бой важнее брони: пока сражаемся - за бронёй не идём, вернёмся позже
    if (inCombat(ctx)) {
      console.log(`[gear:${this.ownerName}] ${ctx.name}: идёт бой - за бронёй позже (${reason})`)
      setTimeout(() => this.triggerOne(ctx, reason), 25000)
      return
    }
    ctx.gearReason = reason
    this.queue.push(ctx)
    console.log(`[gear:${this.ownerName}] ${ctx.name} в очередь (${reason})`)
    this._process()
  }

  async _process () {
    if (this.processing) return
    this.processing = true
    // помечаем группе, что идёт выдача - все лишние отходят далеко
    const grp = this.ctxs[0] && this.ctxs[0].group
    if (grp) grp.gearBusy = true
    try {
      while (this.queue.length > 0) {
        const ctx = this.queue.shift()
        try {
          await this._turn(ctx)
        } catch (e) {
          console.log(`[gear:${this.ownerName}] ошибка у ${ctx.name}: ${e.message}`)
        }
        await sleep(1500) // пауза между ботами
      }
    } finally {
      if (grp) { grp.gearBusy = false; grp.gearActive = null }
      this.processing = false
    }
  }

  async _turn (ctx) {
    const bot = ctx.bot
    if (!bot || !bot.entity) {
      console.log(`[gear:${this.ownerName}] ${ctx.name} не в игре, пропускаю`)
      return
    }
    ctx.inGearTurn = true
    ctx.gearMode = true
    ctx.gearPhase = 'goto'
    ctx.lastGearAt = Date.now()
    ctx.abortGear = false
    if (ctx.group) ctx.group.gearActive = ctx // только этот бот подходит, остальные отошли
    try {
      // уже боеготов (броня + меч есть) - не отвлекаемся, кроме прямой команды владельца
      if (ctx.gearReason !== 'команда владельца') {
        const st = gearStatus(bot, this.cfg.gear)
        if (st.armor >= this.cfg.gear.armorPieces && st.swords >= this.cfg.gear.swords) {
          console.log(`[gear:${this.ownerName}] ${ctx.name} уже экипирован - за бронёй не иду`)
          return
        }
      }
      if (ctx.abortGear || inCombat(ctx)) {
        bot.chat(`${ctx.name}: бой - за бронёй позже!`)
        return
      }
      bot.chat(`${ctx.name}: иду за бронёй`)

      // идём к владельцу (ждём, пока он станет виден, до 30 сек)
      let dest = null
      const waitOwnerUntil = Date.now() + 30000
      while (Date.now() < waitOwnerUntil && !dest) {
        if (ctx.abortGear || inCombat(ctx)) {
          bot.chat(`${ctx.name}: бой - прерываю очередь за бронёй!`)
          return
        }
        const oe = Object.values(bot.players || {}).find(
          (p) => p && p.username && p.username.toLowerCase() === this.ownerName.toLowerCase()
        )
        const oeEnt = oe && oe.entity ? oe.entity : null
        if (oeEnt && oeEnt.position) dest = oeEnt.position.clone()
        else if (ctx.lastOwnerPos) dest = ctx.lastOwnerPos.clone()
        else if (ctx.group && ctx.group.ownerPos) dest = ctx.group.ownerPos.clone()
        if (!dest) await sleep(1500)
      }
      if (!dest) {
        bot.chat(`${ctx.name}: не вижу владельца, пропускаю`)
        return
      }
      await safeGoto(bot, new goals.GoalNear(dest.x, dest.y, dest.z, 2.5), 25000)

      // стоим и ждём, пока владелец выдаст комплект; сами подбираем брошенное
      ctx.gearPhase = 'wait'
      const deadline = Date.now() + this.cfg.gear.timeoutSeconds * 1000
      let status = gearStatus(bot, this.cfg.gear)
      while (Date.now() < deadline && !status.ok) {
        // бой/угроза - СРАЗУ уходим драться, броня подождёт (finally почистит состояние)
        if (ctx.abortGear || inCombat(ctx)) {
          bot.chat(`${ctx.name}: бой - прерываю очередь за бронёй!`)
          return
        }
        // 1) подобрать брошенные рядом предметы
        try {
          let drop = null
          let bestD = 6
          for (const e of Object.values(bot.entities)) {
            if (!e || !e.position || e === bot.entity) continue
            const n = (e.name || '').toLowerCase()
            if (n !== 'item' && n !== 'item_stack') continue
            const d = e.position.distanceTo(bot.entity.position)
            if (d < bestD) { bestD = d; drop = e }
          }
          if (drop && drop.position) {
            const p = drop.position
            await safeGoto(bot, new goals.GoalNear(p.x, p.y, p.z, 0.5), 3000)
          }
        } catch (e) { /* не удалось подойти к предмету */ }

        // 2) если владелец отошёл - подтянуться к нему
        try {
          const oe = Object.values(bot.players || {}).find(
            (p) => p && p.username && p.username.toLowerCase() === this.ownerName.toLowerCase()
          )
          const oeEnt = oe && oe.entity ? oe.entity : null
          if (oeEnt && oeEnt.position && oeEnt.position.distanceTo(bot.entity.position) > 4) {
            const q = oeEnt.position
            await safeGoto(bot, new goals.GoalNear(q.x, q.y, q.z, 2.5), 6000)
          }
        } catch (e) { /* не удалось догнать владельца */ }

        await sleep(800)
        status = gearStatus(bot, this.cfg.gear)
      }

      if (status.ok) {
        bot.chat(`${ctx.name}: экипирован! (${describeStatus(status)})`)
      } else {
        bot.chat(`${ctx.name}: не получил полный комплект (${describeStatus(status)}), уступаю очередь`)
      }

      // отходим на ДАЛЬНЕЕ кольцо (как и все, кто ждёт очереди), чтобы подошёл следующий
      ctx.gearPhase = 'leave'
      if (ctx.abortGear || inCombat(ctx)) return // в бой - без отхода
      const oe2 = Object.values(bot.players || {}).find(
        (p) => p && p.username && p.username.toLowerCase() === this.ownerName.toLowerCase()
      )
      const oeEnt2 = oe2 && oe2.entity ? oe2.entity : null
      const from = (oeEnt2 && oeEnt2.position) || dest
      const away = ringAwayPosition(ctx, from, this.cfg.formation.radiusGearWait)
      await safeGoto(bot, new goals.GoalNear(away.x, away.y, away.z, 1), 20000)
    } finally {
      ctx.gearMode = false
      ctx.gearPhase = null
      ctx.inGearTurn = false
      if (ctx.group && ctx.group.gearActive === ctx) ctx.group.gearActive = null
      try {
        ctx.needsGear = !gearStatus(bot, this.cfg.gear).ok
      } catch (e) {
        ctx.needsGear = true // бот выпал из игры - пусть возьмёт комплект заново
      }
    }
  }
}

module.exports = { GearService, gearStatus }
