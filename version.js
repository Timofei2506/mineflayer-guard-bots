'use strict'

// Выбор версии клиента: сначала просимая (MC_VERSION), затем 1.21.11, затем 1.20.1.
// Возвращает версию, которую точно понимают mineflayer + minecraft-protocol + minecraft-data.

function pickVersion (wanted) {
  const mcData = require('minecraft-data')
  let protocolVersions = []
  try {
    protocolVersions = require('minecraft-protocol').supportedVersions || []
  } catch (e) {
    protocolVersions = []
  }

  const candidates = []
  if (wanted && wanted !== 'auto') candidates.push(wanted)
  for (const v of ['1.21.11', '1.20.1']) {
    if (!candidates.includes(v)) candidates.push(v)
  }

  for (const v of candidates) {
    try {
      mcData(v) // бросит, если для версии нет данных
      if (protocolVersions.length && !protocolVersions.includes(v)) continue
      return v
    } catch (e) {
      // пробуем следующую
    }
  }
  throw new Error('Не найдено ни одной поддерживаемой версии Minecraft (' + candidates.join(', ') + ')')
}

module.exports = { pickVersion }
