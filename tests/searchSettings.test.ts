import { expect, spyOn, test } from 'bun:test'
import { nextTick } from 'vue'

test('内置转 Bing 可持久化，默认搜索与旧供应商原样保留', async () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  })
  try {
    const { settingsManager } = await import('../src/services/app/settings')
    const defaults = { ...settingsManager.get('search') }
    expect(defaults).toMatchObject({ provider: 'bing', mode: 'auto' })

    for (const provider of ['native', 'bing', 'tavily', 'searxng']) {
      settingsManager.import(JSON.stringify({ search: { provider } }))
      expect(settingsManager.get('search')).toEqual({ ...defaults, provider })
    }

    const selected = { ...defaults, provider: 'native-bing' as const, mode: 'always' as const, maxSearches: 4 }
    settingsManager.set('search', selected)
    await nextTick()
    const saved = storage.get('app_settings')!
    expect(JSON.parse(saved).search).toEqual(selected)

    settingsManager.resetKey('search')
    expect(settingsManager.get('search')).toEqual(defaults)
    settingsManager.import(saved)
    expect(settingsManager.get('search')).toEqual(selected)
    settingsManager.resetKey('search')
  } finally {
    await nextTick()
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('手动保存等待磁盘写入，失败后后续保存仍可成功', async () => {
  const { settingsManager } = await import('../src/services/app/settings')
  const { environmentDetector } = await import('../src/services/app/environmentDetector')
  const tauri = spyOn(environmentDetector, 'isTauriEnvironment').mockReturnValue(true)
  const originals = Object.getOwnPropertyDescriptors(globalThis)
  let attempts = 0
  let failFirst: () => void = () => { throw new Error('first write not started') }
  let started: () => void = () => {}
  const firstStarted = new Promise<void>(resolve => { started = resolve })
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { setItem() {} } })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: { invoke: async (cmd: string) => {
      expect(cmd).toBe('write_config')
      if (++attempts === 1) await new Promise<void>((_, reject) => { failFirst = () => reject(new Error('disk full')); started() })
    } } } })
    const first = settingsManager.save()
    const second = settingsManager.save()
    await firstStarted
    expect(attempts).toBe(1)
    failFirst()
    await expect(first).rejects.toThrow('disk full')
    await second
    expect(attempts).toBe(2)
  } finally {
    tauri.mockRestore()
    for (const key of ['window', 'localStorage'] as const) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
