import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { useFunLink } from '../src/composables/useFunLink.ts'
import { normalizeUrl } from '../src/lib/core.ts'
import { cachedIcon, iconRefFor, resetIconStore } from '../src/lib/iconStore.ts'
import { STORAGE_KEY } from '../src/lib/state.ts'

// 每次都给一份干净的空白备份当「已保存数据」，避免 useFunLink() 在没有存档时
// 回退去种示例数据（firstData.json），那样各用例之间的书签数量会互相干扰。
function emptyBackup() {
  return {
    version: 1,
    theme: 'system',
    currentView: 'inbox',
    lastCategoryId: '',
    settings: { browser: { isOpenIn: false, width: 1000, height: 680 }, search: ['title', 'description', 'url'], importSplit: '-,_,|,:,/,||', navbar: { rounded: 36 } },
    categories: [],
    bookmarks: [],
  }
}

// vitest 默认 node 环境没有 DOMParser（那是浏览器 API），parseBookmarkHtml 依赖它解析
// 浏览器书签 HTML。这里用一个只认识 <a href="...">text</a> 的最小实现代替，
// 够用来测试 processDataFile 的导入编排逻辑（去重、分类、标题拆分），
// 不重复验证真实 DOM 解析本身——那部分由运行时的浏览器/uTools 环境提供。
class FakeDomParser {
  parseFromString(html) {
    const anchors = [...html.matchAll(/<a\s+href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(match => ({
      getAttribute: name => (name === 'href' ? match[1] : null),
      textContent: match[2],
    }))
    return { querySelectorAll: selector => (selector === 'a[href]' ? anchors : []) }
  }
}

const TEXT_ICON = 'data:image/png;base64,TEXTICON'

function withEnv({ confirm = () => true, utools = {}, funlink, seeded = emptyBackup() } = {}, run) {
  const store = new Map(seeded ? [[STORAGE_KEY, seeded]] : [])
  globalThis.DOMParser = FakeDomParser
  globalThis.window = {
    confirm,
    open: () => {},
    utools: {
      dbStorage: {
        getItem: key => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => store.set(key, value),
      },
      ...utools,
    },
    funlink,
  }
  // 用到 document 的有两处：导出备份点的那个 <a download>，以及把文字图标画成
  // 小图的 <canvas>（主搜索结果的图标只能是图片）。画得对不对由 image.test.mjs 验。
  globalThis.document = {
    documentElement: { dataset: {} },
    createElement: tag => tag === 'canvas'
      ? { width: 0, height: 0, getContext: () => ({ beginPath() {}, arc() {}, fill() {}, fillText() {} }), toDataURL: () => TEXT_ICON }
      : { click() {} },
  }
  const cleanup = () => {
    delete globalThis.window
    delete globalThis.document
    delete globalThis.DOMParser
  }
  try {
    const result = run()
    // run 可能是异步的。同步清掉 window 的话，await 之后的代码就找不到宿主了，
    // 报出来的是 ReferenceError 而不是被测逻辑真正的问题。
    if (result instanceof Promise) return result.finally(cleanup)
    cleanup()
    return result
  } catch (error) {
    cleanup()
    throw error
  }
}

test('processDataFile(restore) 恢复合法备份，并丢弃协议不安全的网址', () => {
  withEnv({}, () => {
    const api = useFunLink()
    const backup = {
      ...emptyBackup(),
      categories: [{ id: 'cat1', name: '工作', parentId: '' }],
      bookmarks: [
        { id: 'w1', title: '安全', url: 'https://example.com/', categoryId: 'cat1' },
        { id: 'w2', title: '危险', url: 'javascript:alert(1)', categoryId: 'cat1' },
      ],
    }
    const ok = api.processDataFile('restore', JSON.stringify(backup))
    assert.equal(ok, true)
    assert.deepEqual(api.state.value.bookmarks.map(bookmark => bookmark.id), ['w1'])
    assert.ok(api.toast.message.includes('跳过'), '应该提示用户有网址因为不安全被跳过')
  })
})

test('processDataFile(restore) 自动识别并转换「网址精灵」旧格式', () => {
  withEnv({}, () => {
    const api = useFunLink()
    const legacyDocs = [
      { _id: 'web_1', title: '旧书签', url: 'https://old.example.com', catIds: [] },
    ]
    const ok = api.processDataFile('restore', JSON.stringify(legacyDocs))
    assert.equal(ok, true)
    assert.equal(api.state.value.bookmarks.length, 1)
    assert.equal(api.state.value.bookmarks[0].title, '旧书签')
  })
})

// 带图片图标的备份很容易撞上 1MB 上限。这时内存里是恢复好的、存储里还是旧数据，
// 如果还报「备份已恢复」，用户关掉插件才会发现恢复没生效。
test('processDataFile(restore) 恢复后写不进存储时按失败返回并提示', () => {
  withEnv({ utools: { dbStorage: {
    getItem: key => (key === STORAGE_KEY ? emptyBackup() : null),
    setItem: () => { throw new Error('db is locked') },
  } } }, () => {
    const api = useFunLink()
    const backup = { ...emptyBackup(), bookmarks: [{ id: 'w1', title: '安全', url: 'https://example.com/' }] }
    const ok = api.processDataFile('restore', JSON.stringify(backup))
    assert.equal(ok, false)
    assert.deepEqual(api.state.value.bookmarks, [], '恢复失败不能把未落盘的新整库留在界面里')
    assert.equal(api.toast.error, true)
    assert.ok(!api.toast.message.includes('备份已恢复'))
  })
})

test('processDataFile(restore) 遇到非法 JSON 时返回 false 并提示错误，不抛异常', () => {
  withEnv({}, () => {
    const api = useFunLink()
    const ok = api.processDataFile('restore', '{not json')
    assert.equal(ok, false)
    assert.equal(api.toast.error, true)
  })
})

test('processDataFile(import) 合并模式按网址去重，替换模式清空原有数据', () => {
  withEnv({}, () => {
    const api = useFunLink()
    api.saveBookmark({ title: '已存在', url: 'https://dup.example.com/' })
    const html = '<a href="https://dup.example.com">重复</a><a href="https://new.example.com">新增</a>'

    const merged = api.processDataFile('import', html, { mode: 'merge' })
    assert.equal(merged, true)
    const urls = api.state.value.bookmarks.map(bookmark => bookmark.url)
    assert.equal(urls.filter(url => url === 'https://dup.example.com/').length, 1, '已存在的网址不应该重复导入')
    assert.ok(urls.includes('https://new.example.com/'))

    const replaced = api.processDataFile('import', '<a href="https://only.example.com">唯一</a>', { mode: 'replace' })
    assert.equal(replaced, true)
    assert.deepEqual(api.state.value.bookmarks.map(bookmark => bookmark.url), ['https://only.example.com/'])
  })
})

test('exportBackup 用户取消确认框时不会真正导出', async () => {
  let saved = false
  await withEnv({ confirm: () => false, funlink: { saveBackup: () => { saved = true; return true } } }, async () => {
    const api = useFunLink()
    await api.exportBackup()
    assert.equal(saved, false)
  })
})

test('exportBackup 导出的内容是未加密的明文 JSON', async () => {
  let savedContent = null
  await withEnv({ confirm: () => true, funlink: { saveBackup: content => { savedContent = content; return true } } }, async () => {
    const api = useFunLink()
    api.saveBookmark({ title: '测试', url: 'https://example.com/' })
    await api.exportBackup()
    assert.ok(savedContent, 'saveBackup 应该被调用')
    const parsed = JSON.parse(savedContent)
    assert.equal(parsed.bookmarks[0].title, '测试')
    assert.equal(api.toast.message, '备份已导出')
  })
})

test('取消 uTools 原生保存对话框时不触发浏览器下载', async () => {
  await withEnv({ confirm: () => true, funlink: { saveBackup: () => false } }, async () => {
    const api = useFunLink()
    await api.exportBackup()
    assert.notEqual(api.toast.message, '备份已导出')
  })
})

// saveState 是所有改动落盘的唯一出口。写失败如果不提示，用户会以为已经保存了，
// 关掉插件才发现改动没了。
test('saveState 写入失败时弹出错误提示，不把失败咽下去', () => {
  withEnv({ utools: { dbStorage: {
    getItem: key => (key === STORAGE_KEY ? emptyBackup() : null),
    setItem: () => { throw new Error('db is locked') },
  } } }, () => {
    const api = useFunLink()
    api.saveBookmark({ title: '新卡片', url: 'https://example.com/' })
    assert.equal(api.toast.error, true)
    assert.ok(api.toast.message.includes('db is locked'), '提示里要带上底层原因')
    assert.ok(!api.toast.message.includes('已添加'), '成功提示不能盖掉错误提示，否则就是一次假成功')
  })
})

test('保存失败不会让未落盘的卡片混入下一次成功写入', () => {
  const disk = emptyBackup()
  let fail = true
  withEnv({ utools: { dbStorage: {
    getItem: () => disk,
    setItem: (_key, value) => { if (fail) throw new Error('db is locked'); Object.assign(disk, value) },
  } } }, () => {
    const api = useFunLink()
    assert.equal(api.saveBookmark({ id: 'w1', title: '未保存', url: 'https://example.com/' }), false)
    assert.equal(api.state.value.bookmarks.length, 0)
    fail = false
    api.setView('favorites')
    assert.equal(disk.bookmarks.length, 0)
  })
})

test('落盘失败时快开入口仍与历史数据一致', () => {
  const seeded = { ...emptyBackup(), bookmarks: [
    { id: 'old', title: '历史快开', url: 'https://old.example.com/', quick: true },
    { id: 'plain', title: '普通卡片', url: 'https://plain.example.com/', quick: false },
  ] }
  const features = new Map([['open-link@old', { code: 'open-link@old' }]])
  withEnv({ utools: {
    dbStorage: {
      getItem: key => (key === STORAGE_KEY ? seeded : null),
      setItem: () => { throw new Error('db is locked') },
    },
    getFeatures: () => [...features.values()],
    setFeature: feature => features.set(feature.code, feature),
    removeFeature: code => features.delete(code),
  } }, () => {
    const api = useFunLink()
    const unchanged = () => {
      assert.deepEqual([...features.keys()], ['open-link@old'])
      assert.deepEqual(api.state.value.bookmarks.map(item => [item.id, Boolean(item.quick), item.deletedAt || null]), [
        ['old', true, null], ['plain', false, null],
      ])
    }

    assert.equal(api.saveBookmark({ id: 'new', title: '未保存', url: 'https://new.example.com/', quick: true }), false)
    unchanged()
    api.toggleQuick(api.state.value.bookmarks[0])
    unchanged()
    api.toggleQuick(api.state.value.bookmarks[1])
    unchanged()
    api.moveToTrash(api.state.value.bookmarks[0])
    unchanged()
    api.deleteBookmark(api.state.value.bookmarks[0])
    unchanged()
    assert.equal(api.processDataFile('import', '<a href="https://new.example.com">新书签</a>', { mode: 'replace' }), false)
    unchanged()
    assert.deepEqual(seeded.bookmarks.map(item => item.id), ['old', 'plain'])
  })
})

test('saveState 遇到超过单文档上限的数据时提示体积超限', () => {
  withEnv({ utools: { dbStorage: {
    getItem: key => (key === STORAGE_KEY ? emptyBackup() : null),
    setItem: () => {},
  } } }, () => {
    const api = useFunLink()
    // 一张没压缩的大图标就能占掉文档的四分之一，这里直接塞到超限。
    api.saveBookmark({ title: '大图标', url: 'https://example.com/', iconType: 'image', iconData: `data:image/png;base64,${'A'.repeat(1024 * 1024)}` })
    assert.equal(api.toast.error, true)
    assert.ok(api.toast.message.includes('1MB'))
  })
})

// 内置浏览器的 Cookie 在 ubrowser 会话里，不在插件数据库里。老实现删 db 里
// cookie@ 开头的文档（那是「网址精灵」的遗留文档），点了等于没点还报「已清空」。
test('clearCookies 通过 ubrowser 按源清理，不去动数据库文档', async () => {
  const cleared = []
  const removed = []
  let runOptions = null
  const chain = {
    goto: () => chain,
    clearCookies: url => { cleared.push(url); return chain },
    run: async options => { runOptions = options; return [null] },
  }
  let api
  await withEnv({ utools: { ubrowser: chain, db: { allDocs: () => [{ _id: 'cookie@legacy' }], remove: id => removed.push(id) } } }, () => {
    api = useFunLink()
    api.saveBookmark({ title: 'A', url: 'https://a.example.com/path' })
    api.saveBookmark({ title: 'A2', url: 'https://a.example.com/other' })
    api.saveBookmark({ title: 'B', url: 'http://b.example.com:8080/' })
    return api.clearCookies()
  })

  // 同一个源只清一次，端口不同算两个源。
  assert.deepEqual(cleared, ['https://a.example.com', 'http://b.example.com:8080'])
  assert.equal(runOptions.show, false, '只是借窗口执行清理队列，不该弹出来')
  assert.deepEqual(removed, [], '不该再去删 dbStorage 里的 cookie@ 文档')
  assert.equal(api.toast.error, false)
})

test('clearCookies 在没有内置浏览器时直接报错，不假装成功', async () => {
  let api
  await withEnv({ utools: {} }, () => {
    api = useFunLink()
    return api.clearCookies()
  })

  assert.equal(api.toast.error, true)
  assert.match(api.toast.message, /内置浏览器/)
})

// 一次保存就是整库全量落盘加一次云同步，空操作与切换视图都不该触发它。
test('saveState 内容没变时不再重复落盘，setView 只写 localStorage 不触发云同步', () => {
  let writes = 0
  const local = new Map()
  const prevLocalStorage = globalThis.localStorage
  globalThis.localStorage = {
    getItem: key => (local.has(key) ? local.get(key) : null),
    setItem: (key, value) => local.set(key, String(value)),
    removeItem: key => local.delete(key),
  }
  try {
    withEnv({ utools: { dbStorage: {
      getItem: key => (key === STORAGE_KEY ? emptyBackup() : null),
      setItem: () => { writes++ },
    } } }, () => {
      const api = useFunLink()
      api.setView('all')
      api.setView('favorites')
      assert.equal(writes, 0, '切换视图只写本机 localStorage，不应触发云端 dbStorage 重写')
      assert.ok(local.size > 0, '当前视图应当持久化到 localStorage')

      api.setTheme('dark')
      const afterFirst = writes
      assert.equal(afterFirst, 1, '真实改动要落盘')

      api.setTheme('dark')
      assert.equal(writes, afterFirst, '内容没变时不该重复写盘')

      api.setTheme('light')
      assert.equal(writes, afterFirst + 1, '内容真的变了还是要写')
    })
  } finally {
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevLocalStorage
  }
})

test('onDbPull 拉取云端更新后会重载书签数据并保留本机当前视图', () => {
  let pullHandler = null
  const cloud = { ...emptyBackup(), bookmarks: [{ id: 'w1', title: '旧书签', url: 'https://old.example.com/' }] }
  withEnv({
    utools: {
      setExpandHeight: () => {},
      onDbPull: handler => { pullHandler = handler },
      dbStorage: {
        getItem: key => (key === STORAGE_KEY ? cloud : null),
        setItem: () => {},
      },
    },
  }, () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: () => {} })
    api.setView('favorites')
    assert.equal(typeof pullHandler, 'function')

    cloud.bookmarks = [
      { id: 'w1', title: '旧书签', url: 'https://old.example.com/' },
      { id: 'w2', title: '另一台设备新增', url: 'https://sync.example.com/' },
    ]
    pullHandler([{ _id: STORAGE_KEY }])

    assert.deepEqual(api.state.value.bookmarks.map(b => b.id), ['w1', 'w2'])
    assert.equal(api.state.value.currentView, 'favorites', '同步重载后应保留本机当前视图')
  })
})

test('processDataFile(restore) 恢复网址精灵旧备份时保留被跳过的无效网址计数', () => {
  withEnv({}, () => {
    const api = useFunLink()
    const legacyDocs = [
      { _id: 'web_1', title: '安全', url: 'https://safe.example.com', catIds: [] },
      { _id: 'web_2', title: '危险', url: 'javascript:alert(1)', catIds: [] },
    ]
    const ok = api.processDataFile('restore', JSON.stringify(legacyDocs))
    assert.equal(ok, true)
    assert.match(api.toast.message, /已跳过 1 条无效网址/)
  })
})

test('AI 工具拒绝添加或打开 file: 协议卡片，且能安全处理 null 参数', async () => {
  const opened = []
  await withTools({ funlink: { openExternal: url => opened.push(url) } }, async (api, tools) => {
    api.saveBookmark({ id: 'local', title: '本地文件', url: 'file:///etc/passwd' })
    await assert.rejects(() => tools.get('add_bookmark')({ url: 'file:///etc/passwd' }), /仅支持 http 和 https/)
    await assert.rejects(() => tools.get('open_bookmark')({ id: 'local' }), /仅支持打开 http 和 https/)
    await assert.rejects(() => tools.get('open_bookmark')(null), /id 或 keyword/)
    assert.equal(tools.get('search_bookmarks')(null).total, 1)
    assert.deepEqual(opened, [])
  })
})

test('toggleQuick 会向 uTools 注册/移除快开入口', () => {
  const setCalls = []
  const removeCalls = []
  withEnv({ utools: { setFeature: feature => setCalls.push(feature), removeFeature: code => removeCalls.push(code) } }, () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '快开', url: 'https://example.com/' })
    const bookmark = api.state.value.bookmarks[0]

    api.toggleQuick(bookmark)
    assert.equal(setCalls.length, 1)
    assert.equal(setCalls[0].code, 'open-link@w1')

    api.toggleQuick(bookmark)
    assert.ok(removeCalls.includes('open-link@w1'))
  })
})

test('openLink 对 {q} 占位符做 encodeURIComponent，正确处理中文和 & 符号', async () => {
  const opened = []
  await withEnv({ funlink: { openExternal: url => { opened.push(url); return true } } }, async () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '搜索', url: 'https://example.com/search?q={q}' })
    const bookmark = api.state.value.bookmarks[0]
    await api.openLink(bookmark, '中文 & 符号')
    assert.equal(opened.length, 1)
    assert.ok(opened[0].includes(encodeURIComponent('中文 & 符号')), '关键词必须被正确编码')
    assert.ok(!opened[0].includes('{q}'), '占位符必须被替换掉')
  })
})

test('名称快开打开 {q} 模板时询问关键词，不把卡片名称当关键词', async () => {
  let enterHandler = null
  const opened = []
  await withEnv({
    funlink: { onEnter: handler => { enterHandler = handler }, openExternal: url => opened.push(url) },
  }, async () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '站内搜索', url: 'https://example.com/?q={q}', quick: true })
    api.setupUtools({ addBookmark: () => {} })
    const opening = enterHandler({ code: 'open-link@w1', type: 'text', payload: '站内搜索' })
    assert.equal(api.keywordPrompt.visible, true)
    api.resolveKeyword('实际关键词')
    await opening
    assert.deepEqual(opened, [`https://example.com/?q=${encodeURIComponent('实际关键词')}`])
  })
})

test('正则快开把主搜索框命中的完整文本填入网址路径', async () => {
  let enterHandler = null
  const features = []
  const opened = []
  await withEnv({
    utools: { setFeature: feature => features.push(feature), setExpandHeight: () => {}, outPlugin: () => {} },
    funlink: { onEnter: handler => { enterHandler = handler }, openExternal: url => opened.push(url) },
  }, async () => {
    const api = useFunLink()
    api.saveBookmark({
      id: 'w1', title: '表格', url: normalizeUrl('https://map.intime.com/table/{q}'),
      quick: true, quickRegex: '^v_algo_.*$',
    })
    assert.deepEqual(features[0].cmds, [
      '表格', { type: 'over', label: '表格' },
      { type: 'regex', label: '表格', match: '/^v_algo_.*$/' },
    ])

    api.setupUtools({ addBookmark: () => {} })
    await enterHandler({ code: 'open-link@w1', type: 'regex', payload: 'v_algo_nlp_base_data' })
    assert.deepEqual(opened, ['https://map.intime.com/table/v_algo_nlp_base_data'])
  })
})

test('openLink 不会打开 javascript: 协议的网址（纵深防御）', async () => {
  const opened = []
  await withEnv({ funlink: { openExternal: url => opened.push(url) } }, async () => {
    const api = useFunLink()
    // 直接往 state 里塞一条协议不安全的脏数据，模拟绕过了 UI 层 normalizeUrl 校验的情况。
    api.state.value.bookmarks.push({
      id: 'w2', title: '恶意', url: 'javascript:alert(1)',
      categoryId: 'cat@default', categoryIds: ['cat@default'], deletedAt: null,
    })
    await api.openLink(api.state.value.bookmarks[0])
    assert.deepEqual(opened, [], 'javascript: 协议必须被拦截，不能触发打开')
  })
})

// 插件退到后台时 uTools 会收走子输入框，但插件进程还活着。搜索词不清掉的话，
// 下次进来界面停在上次的筛选结果上，而子输入框是空的，用户只会以为卡片丢了。
test('setupUtools 退出到后台时清掉搜索词和挂着的关键词对话框', async () => {
  let outHandler = null
  let subInput = null
  await withEnv({ utools: {
    setExpandHeight: () => {},
    setSubInput: onChange => { subInput = onChange },
    onPluginOut: handler => { outHandler = handler },
  } }, () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'tpl', title: '站内搜索', url: 'https://example.com/s?q={q}' })
    api.setupUtools({ addBookmark: () => {} })

    // 带 {q} 的卡片没有关键词时会弹对话框，然后一直等着用户输入。
    const opening = api.openLink(api.state.value.bookmarks[0])
    assert.equal(api.keywordPrompt.visible, true)
    subInput({ text: '关键字' })
    assert.equal(api.search.value, '关键字')

    outHandler(false)
    assert.equal(api.search.value, '')
    assert.equal(api.keywordPrompt.visible, false, '对话框必须关掉，否则下次进来它还在')
    return opening
  })
})

test('setupUtools 注册的主搜索结果会排除 {q} 模板书签并限制在 6 条以内', () => {
  let searchHandler = null
  withEnv({ utools: {
    setExpandHeight: () => {},
    onMainPush: (search) => { searchHandler = search },
  } }, () => {
    const api = useFunLink()
    for (let i = 0; i < 8; i += 1) {
      api.saveBookmark({ id: `w${i}`, title: `书签${i}`, url: `https://example.com/${i}` })
    }
    api.saveBookmark({ id: 'tpl', title: '搜索模板', url: 'https://example.com/search?q={q}' })
    api.setupUtools({ addBookmark: () => {} })

    assert.equal(typeof searchHandler, 'function', 'onMainPush 应该被注册')
    const results = searchHandler({ payload: '书签' })
    assert.ok(results.length <= 6, '主搜索结果必须限制在 6 条以内')
    assert.ok(!results.some(result => result.text === '搜索模板'), '带 {q} 占位符的书签不应该出现在主搜索结果里')
  })
})

// uTools 回传的 option 只有 text（PluginEnterAction.option），挂在推送结果上的
// 自定义字段不会带回来。这条用例锁住「按回传文本找回书签」这条链路。
test('setupUtools 主搜索结果被选中后，按回传的文本找回书签并打开', () => {
  let pushHandler = null
  let selectHandler = null
  const opened = []
  withEnv({
    utools: {
      setExpandHeight: () => {},
      onMainPush: (push, select) => { pushHandler = push; selectHandler = select },
    },
    funlink: { openExternal: url => opened.push(url) },
  }, () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '目标', url: 'https://target.example.com/' })
    api.saveBookmark({ id: 'w2', title: '别的', url: 'https://other.example.com/' })
    api.setupUtools({ addBookmark: () => {} })

    const results = pushHandler({ payload: '目标' })
    assert.deepEqual(results.map(result => result.text), ['目标'])
    assert.ok(!('bookmarkId' in results[0]), '推送结果只能带 icon/text/title，自定义字段不会被回传')

    const entered = selectHandler({ payload: '目标', option: { text: '目标' } })
    assert.notEqual(entered, true, '直接打开网址即可，不应进入插件界面')
    assert.deepEqual(opened, ['https://target.example.com/'])
  })
})

test('setupUtools 对同名卡片取最靠前的一条，选中时不会落空', () => {
  let pushHandler = null
  let selectHandler = null
  const opened = []
  withEnv({
    utools: {
      setExpandHeight: () => {},
      onMainPush: (push, select) => { pushHandler = push; selectHandler = select },
    },
    funlink: { openExternal: url => opened.push(url) },
  }, () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '同名', url: 'https://first.example.com/' })
    api.saveBookmark({ id: 'w2', title: '同名', url: 'https://second.example.com/' })
    api.setupUtools({ addBookmark: () => {} })

    pushHandler({ payload: '同名' })
    selectHandler({ payload: '同名', option: { text: '同名' } })
    assert.deepEqual(opened, ['https://first.example.com/'])
  })
})

// 推送结果的图标原先写死成 logo.png，主搜索里所有收藏都长着同一个插件图标，
// 根本分不出谁是谁。
test('主搜索推送结果带的是卡片自己的图标', () => {
  let pushHandler = null
  withEnv({ utools: { setExpandHeight: () => {}, onMainPush: push => { pushHandler = push } } }, () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '图片图标', url: 'https://a.example.com/', iconType: 'image', iconData: 'data:image/webp;base64,SAVED' })
    api.saveBookmark({ id: 'w2', title: '文字图标', url: 'https://b.example.com/' })
    api.setupUtools({ addBookmark: () => {} })

    const icons = new Map(pushHandler({ payload: '图标' }).map(result => [result.text, result.icon]))
    assert.equal(icons.get('图片图标'), 'data:image/webp;base64,SAVED')
    assert.equal(icons.get('文字图标'), TEXT_ICON, '文字图标要画成一张小图，不能回落成插件 logo')
  })
})

const FETCHED_ICON = 'data:image/webp;base64,FETCHED'

// 存量回填一次要写几十上百张图标，既要真的落盘，也要让快开入口跟着变。
test('applyIcons 把抓来的图标写进卡片并落盘，快开入口的图标跟着换', async () => {
  const features = []
  let saved = null
  await withEnv({ utools: {
    dbStorage: {
      getItem: key => (key === STORAGE_KEY ? emptyBackup() : null),
      setItem: (key, value) => { saved = value },
    },
    // uTools 的 setFeature 按 code 覆盖同名入口，替身也得这样，否则重新注册
    // 会看成新增一条，看不出图标到底换没换。
    setFeature: feature => {
      const index = features.findIndex(item => item.code === feature.code)
      if (index >= 0) features.splice(index, 1, feature)
      else features.push(feature)
    },
    removeFeature: code => {
      const index = features.findIndex(feature => feature.code === code)
      if (index >= 0) features.splice(index, 1)
      return index >= 0
    },
    getFeatures: () => features.slice(),
  } }, async () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '文档', url: 'https://doc.example.com/', quick: true })
    api.saveBookmark({ id: 'w2', title: '面板', url: 'https://panel.example.com/' })

    // 没有 utools.db（这里的替身只有 dbStorage）时图标仍然内联在卡片上。
    const ok = await api.applyIcons([{ id: 'w1', iconData: FETCHED_ICON }, { id: 'w2', iconData: FETCHED_ICON }])

    assert.equal(ok, true)
    assert.deepEqual(api.state.value.bookmarks.map(bookmark => [bookmark.iconType, bookmark.iconData]), [['image', FETCHED_ICON], ['image', FETCHED_ICON]])
    assert.deepEqual(saved.bookmarks.map(bookmark => bookmark.iconData), [FETCHED_ICON, FETCHED_ICON], '要真的写进存储，不能只改内存')
    assert.deepEqual(features.map(feature => feature.icon), [FETCHED_ICON], '快开入口的图标取自卡片，换了图标得重新注册一遍')

    saved = null
    assert.equal(await api.applyIcons([{ id: 'gone', iconData: FETCHED_ICON }]), true, '卡片已经被删掉的更新直接跳过')
    assert.equal(saved, null, '没有实际改动就不落盘')
  })
})

test('applyIcons 写不进存储时把这一批改回原样', async () => {
  const seeded = { ...emptyBackup(), bookmarks: [{ id: 'w1', title: '文档', url: 'https://doc.example.com/', iconType: 'text', icon: 'WD' }] }
  await withEnv({ utools: { dbStorage: {
    getItem: key => (key === STORAGE_KEY ? seeded : null),
    setItem: () => { throw new Error('db is locked') },
  } } }, async () => {
    const api = useFunLink()

    const ok = await api.applyIcons([{ id: 'w1', iconData: FETCHED_ICON }])

    assert.equal(ok, false)
    const bookmark = api.state.value.bookmarks[0]
    // 内存和存储不一致的话，后面每次保存都会带着这批图标再撞一次同样的上限。
    assert.equal(bookmark.iconType, 'text')
    assert.ok(!bookmark.iconData)
    assert.equal(api.toast.error, true)
  })
})

// 要存进附件就得先解成字节，所以这两串必须是合法 base64（长度不能是 4n+1）。
const SHARED_ICON = 'data:image/webp;base64,SHARED'
const OTHER_ICON = 'data:image/png;base64,OTHERPNG'

/**
 * uTools 附件接口的替身，细节见 iconStore.test.mjs。
 * 这里只关心整库文档和附件之间的分工，所以实现得更短。
 */
function fakeIconDb() {
  const attachments = new Map()
  const posted = []
  const removed = []
  return {
    attachments, posted, removed,
    db: { promises: {
      postAttachment: async (id, bytes, type) => {
        posted.push(id)
        if (attachments.has(id)) return { id, error: true, name: 'conflict' }
        attachments.set(id, { bytes: Uint8Array.from(bytes), type })
        return { id, ok: true }
      },
      getAttachment: async id => attachments.get(id)?.bytes ?? null,
      getAttachmentType: async id => attachments.get(id)?.type ?? null,
      allDocs: async prefix => [...attachments.keys()].filter(id => id.startsWith(prefix)).map(id => ({ _id: id })),
      remove: async id => { removed.push(id); attachments.delete(id); return { id, ok: true } },
      replicateStateFromCloud: async () => 0,
    } },
  }
}

// 迁移、预读、清理都是 setupUtools 里 void 掉的后台任务，没有句柄可等。
// 这三步之间只有 await，没有定时器，所以一个宏任务之后必然都跑完了。
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

test('读取书签失败时保留数据库中的图标附件', async () => {
  const host = fakeIconDb()
  const ref = iconRefFor(SHARED_ICON)
  host.attachments.set(ref, { bytes: Uint8Array.of(1), type: 'image/webp' })
  await withEnv({ utools: host, seeded: { version: 99 } }, async () => {
    const api = useFunLink()
    assert.ok(api.storageError.value)
    api.setupUtools({ addBookmark: () => {} })
    await settle()
    assert.ok(host.attachments.has(ref))
  })
})

// 图标原先整串 data URL 存在整库文档里，几十张图片图标就能把 1MB 的单文档顶满。
test('启动时把内联图标挪进附件，同一张图只存一份', async () => {
  resetIconStore()
  const host = fakeIconDb()
  const seeded = { ...emptyBackup(), bookmarks: [
    { id: 'w1', title: '文档', url: 'https://doc.example.com/', iconType: 'image', iconData: SHARED_ICON },
    { id: 'w2', title: '面板', url: 'https://panel.example.com/', iconType: 'image', iconData: SHARED_ICON },
    { id: 'w3', title: '博客', url: 'https://blog.example.com/', iconType: 'image', iconData: OTHER_ICON },
    { id: 'w4', title: '文字', url: 'https://text.example.com/', iconType: 'text', icon: 'WZ' },
  ] }
  let saved = null
  await withEnv({ utools: {
    dbStorage: { getItem: key => (key === STORAGE_KEY ? seeded : null), setItem: (key, value) => { saved = value } },
    setExpandHeight: () => {},
    ...host,
  } }, async () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: () => {} })
    await settle()

    const bookmarks = api.state.value.bookmarks
    // 同一个站点的 favicon、同一张上传的图：附件 ID 按内容算，两张卡片指向同一份。
    assert.equal(bookmarks[0].iconRef, bookmarks[1].iconRef)
    assert.equal(bookmarks[0].iconRef, iconRefFor(SHARED_ICON))
    assert.deepEqual(host.posted, [iconRefFor(SHARED_ICON), iconRefFor(OTHER_ICON)], '第二张命中缓存，不会重复写一遍')
    assert.equal(host.attachments.size, 2)
    assert.deepEqual(host.removed, [], '刚挪进去的附件正被引用着，不能当成孤儿清掉')

    assert.ok(bookmarks.every(bookmark => !bookmark.iconData), '挪进附件之后卡片上不再留 data URL')
    assert.deepEqual(saved.bookmarks.map(bookmark => bookmark.iconRef), [iconRefFor(SHARED_ICON), iconRefFor(SHARED_ICON), iconRefFor(OTHER_ICON), undefined])
    assert.ok(!JSON.stringify(saved).includes('SHARED'), '整库文档里只剩附件 ID，图标本身不再占那 1MB')
    // 迁移完还得立刻能显示：预读已经把附件读回内存了。
    assert.equal(cachedIcon(bookmarks[0].iconRef), SHARED_ICON)
  })
  resetIconStore()
})

test('编辑卡片时没换图标就沿用原来的附件，换了图才重新存一份', async () => {
  resetIconStore()
  const host = fakeIconDb()
  const seeded = { ...emptyBackup(), bookmarks: [{ id: 'w1', title: '文档', url: 'https://doc.example.com/', iconType: 'image', iconData: SHARED_ICON }] }
  await withEnv({ utools: {
    dbStorage: { getItem: key => (key === STORAGE_KEY ? seeded : null), setItem: () => {} },
    setExpandHeight: () => {},
    ...host,
  } }, async () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: () => {} })
    await settle()
    const bookmark = () => api.state.value.bookmarks[0]

    // 对话框回传的始终是 data URL（预览、上传都要它），改标题时也会原样带回来。
    api.saveBookmark({ id: 'w1', title: '文档中心', url: 'https://doc.example.com/', iconType: 'image', iconData: SHARED_ICON })
    await settle()

    assert.equal(bookmark().title, '文档中心')
    assert.equal(bookmark().iconRef, iconRefFor(SHARED_ICON), '同一张图就继续用原来的附件 ID')
    assert.ok(!bookmark().iconData)
    assert.deepEqual(host.posted, [iconRefFor(SHARED_ICON)], '改个标题不该再写一遍图标')

    api.saveBookmark({ id: 'w1', title: '文档中心', url: 'https://doc.example.com/', iconType: 'image', iconData: OTHER_ICON })
    assert.equal(bookmark().iconData, OTHER_ICON, '保存是同步的，新图标先内联落盘')
    assert.ok(!bookmark().iconRef, '旧 ID 指的是旧图，必须立刻丢掉')
    await settle()

    assert.equal(bookmark().iconRef, iconRefFor(OTHER_ICON), '随后由后台挪进附件')
    assert.ok(!bookmark().iconData)

    api.saveBookmark({ id: 'w1', title: '文档中心', url: 'https://doc.example.com/', iconType: 'text', icon: 'WD' })
    assert.ok(!bookmark().iconRef, '改回文字图标就不该再挂着附件 ID')
  })
  resetIconStore()
})

test('applyIcons 在 uTools 里把图标存进附件，文档里只留 ID', async () => {
  resetIconStore()
  const host = fakeIconDb()
  const features = []
  let saved = null
  await withEnv({ utools: {
    dbStorage: { getItem: key => (key === STORAGE_KEY ? emptyBackup() : null), setItem: (key, value) => { saved = value } },
    setFeature: feature => features.push(feature),
    removeFeature: () => false,
    getFeatures: () => features.slice(),
    ...host,
  } }, async () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'w1', title: '文档', url: 'https://doc.example.com/', quick: true })
    api.saveBookmark({ id: 'w2', title: '面板', url: 'https://panel.example.com/' })

    const ok = await api.applyIcons([{ id: 'w1', iconData: FETCHED_ICON }, { id: 'w2', iconData: FETCHED_ICON }])

    assert.equal(ok, true)
    // 存量回填一次能抓几百张，内联进文档必撞上限，所以要先存附件再落盘。
    assert.deepEqual(api.state.value.bookmarks.map(bookmark => bookmark.iconRef), [iconRefFor(FETCHED_ICON), iconRefFor(FETCHED_ICON)])
    assert.ok(api.state.value.bookmarks.every(bookmark => !bookmark.iconData))
    assert.ok(!JSON.stringify(saved).includes('FETCHED'))
    assert.equal(host.attachments.size, 1)
    assert.equal(features.at(-1).icon, FETCHED_ICON, '快开入口要的是真图，从刚存过的缓存里取')
  })
  resetIconStore()
})

// 备份文件要能单独换一台设备恢复，只带附件 ID 的话恢复出来是一堆空图标。
test('导出备份时把附件里的图标还原成内联 data URL', async () => {
  resetIconStore()
  const host = fakeIconDb()
  const seeded = { ...emptyBackup(), bookmarks: [{ id: 'w1', title: '文档', url: 'https://doc.example.com/', iconType: 'image', iconData: SHARED_ICON }] }
  let savedContent = null
  await withEnv({
    confirm: () => true,
    funlink: { saveBackup: content => { savedContent = content; return true } },
    utools: {
      dbStorage: { getItem: key => (key === STORAGE_KEY ? seeded : null), setItem: () => {} },
      setExpandHeight: () => {},
      ...host,
    },
  }, async () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: () => {} })
    await settle()
    assert.equal(api.state.value.bookmarks[0].iconRef, iconRefFor(SHARED_ICON), '先确认图标真的挪进了附件')

    await api.exportBackup()

    const parsed = JSON.parse(savedContent)
    assert.equal(parsed.bookmarks[0].iconData, SHARED_ICON)
    assert.ok(!parsed.bookmarks[0].iconRef, '附件 ID 是这台设备数据库里的东西，带进备份没有意义')
    assert.equal(api.state.value.bookmarks[0].iconRef, iconRefFor(SHARED_ICON), '导出不该把内存里的卡片改回内联')
  })
  resetIconStore()
})

// AI / MCP 调用走的是另一条路，不触发进入插件事件，所以工具必须在页面初始化时注册。
function withTools(options, run) {
  const tools = new Map()
  return withEnv({
    ...options,
    utools: { setExpandHeight: () => {}, registerTool: (name, handler) => tools.set(name, handler), ...options?.utools },
  }, () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: () => {} })
    return run(api, tools)
  })
}

// 工具名和 plugin.json 的键名不一致时 uTools 找不到实现，而这种错在运行期是静默的：
// 插件照常加载，Agent 调用时才发现工具不存在。
test('注册的工具名和 plugin.json 里声明的逐字一致', () => {
  withTools({}, (api, tools) => {
    const declared = JSON.parse(readFileSync(new URL('../utools/plugin.json', import.meta.url), 'utf8')).tools
    assert.deepEqual([...tools.keys()].sort(), Object.keys(declared).sort())
    // 工具名要求小写 snake_case，而且每个都得有描述和输入结构，否则 AI 不知道怎么调。
    Object.entries(declared).forEach(([name, tool]) => {
      assert.match(name, /^[a-z][a-z\d_]*$/)
      assert.ok(tool.description, `${name} 缺少 description`)
      assert.equal(typeof tool.inputSchema, 'object')
      assert.equal(tool.inputSchema.type, 'object')
    })
  })
})

test('search_bookmarks 返回精简后的卡片，不含图标数据和笔记正文', async () => {
  await withTools({}, async (api, tools) => {
    api.saveBookmark({ title: '文档', url: 'https://doc.example.com/', description: '开发文档', iconType: 'image', iconData: 'data:image/png;base64,AAAA' })
    api.saveNote(api.state.value.bookmarks[0].id, '<p>几千字的笔记</p>')

    const result = await tools.get('search_bookmarks')({ keyword: '文档' })
    assert.equal(result.total, 1)
    assert.equal(result.bookmarks[0].title, '文档')
    assert.equal(result.bookmarks[0].hasNote, true)
    assert.ok(!('iconData' in result.bookmarks[0]), '图标数据不该挤进 AI 的上下文')
    assert.ok(!('note' in result.bookmarks[0]))
  })
})

test('add_bookmark 走界面那条保存链路，重复调用不会多出一张卡片', async () => {
  await withTools({}, async (api, tools) => {
    const created = await tools.get('add_bookmark')({ url: 'example.com', title: '示例' })
    assert.equal(created.created, true)
    assert.equal(created.bookmark.url, 'https://example.com/')
    assert.equal(api.state.value.bookmarks.length, 1)

    const again = await tools.get('add_bookmark')({ url: 'https://example.com/', title: '示例' })
    assert.equal(again.created, false, '同一个网址再调一次应该是幂等的')
    assert.equal(again.bookmark.id, created.bookmark.id)
    assert.equal(api.state.value.bookmarks.length, 1)
  })
})

// 写不进去就是没收藏成功，返回 { ok: false } 之类 Agent 多半会当成功。
test('add_bookmark 落盘失败时抛错给 Agent', async () => {
  await withTools({ utools: { dbStorage: {
    getItem: key => (key === STORAGE_KEY ? emptyBackup() : null),
    setItem: () => { throw new Error('db is locked') },
  } } }, async (api, tools) => {
    await assert.rejects(async () => tools.get('add_bookmark')({ url: 'https://example.com/' }), /没有保存成功/)
  })
})

test('open_bookmark 按 id 打开，{q} 卡片缺关键词时报错而不是挂住调用', async () => {
  const opened = []
  await withTools({ funlink: { openExternal: url => opened.push(url) } }, async (api, tools) => {
    api.saveBookmark({ id: 'w1', title: '目标', url: 'https://target.example.com/' })
    api.saveBookmark({ id: 'tpl', title: '站内搜索', url: 'https://s.example.com/?q={q}' })

    const result = await tools.get('open_bookmark')({ id: 'w1' })
    assert.deepEqual(opened, ['https://target.example.com/'])
    assert.equal(result.opened.id, 'w1')

    // 界面上这里会弹对话框等用户输入，Agent 这条路上没人回答，必须当场报错。
    await assert.rejects(() => tools.get('open_bookmark')({ id: 'tpl' }), /搜索关键词/)
    assert.equal(opened.length, 1, '报错时不该打开任何网址')

    await tools.get('open_bookmark')({ id: 'tpl', query: '关键字' })
    assert.ok(opened[1].includes(encodeURIComponent('关键字')))
  })
})

test('open_bookmark 识别旧版编码路径里的查询占位符', async () => {
  await withTools({}, async (api, tools) => {
    api.saveBookmark({ id: 'tpl', title: '旧模板', url: 'https://example.com/%7Bq%7D' })
    await assert.rejects(() => tools.get('open_bookmark')({ id: 'tpl' }), /query 参数/)
  })
})

test('没有 registerTool 的环境（旧版 uTools、浏览器预览）不会报错', () => {
  withEnv({ utools: { setExpandHeight: () => {} } }, () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: () => {} })
    assert.ok(true, '注册失败不该影响插件本身启动')
  })
})

test('setupUtools 收到 files/window 这类非文本载荷时不会把它当字符串用', () => {
  let enterHandler = null
  const added = []
  withEnv({
    utools: { setExpandHeight: () => {} },
    funlink: { onEnter: callback => { enterHandler = callback } },
  }, () => {
    const api = useFunLink()
    api.setupUtools({ addBookmark: input => added.push(input) })
    assert.equal(typeof enterHandler, 'function')

    enterHandler({ code: 'add-link', type: 'files', payload: [{ name: 'a.txt', path: '/tmp/a.txt' }] })
    assert.deepEqual(added, [{ url: '' }], '非文本载荷应该回落成空串，而不是被 String() 拼成 [object Object]')
  })
})

test('无效文件、空备份、全重复追加与取消替换均保留原库', () => {
  const prompts = []
  withEnv({ confirm: text => { prompts.push(text); return false } }, () => {
    const api = useFunLink()
    api.saveBookmark({ id: 'original', title: '旧网址', url: 'https://one.example' })
    api.saveNote('original', '保留')
    const before = JSON.stringify(api.state.value)
    const replace = { mode: 'replace' }
    assert.equal(api.processDataFile('import', '<html></html>', replace), false)
    assert.equal(api.processDataFile('import', '<a href="/a">路径</a>', replace), false)
    assert.equal(api.processDataFile('restore', JSON.stringify(emptyBackup())), false)
    assert.equal(api.processDataFile('import', '<a href="https://one.example">已有</a>'), false)
    assert.deepEqual(prompts, [])
    const html = '<a href="https://new.example">新</a><a href="https://new.example/">重复</a><a href="bad:link">无效</a>'
    assert.equal(api.processDataFile('import', html, replace), false)
    assert.match(prompts[0], /将导入 1 个网址，跳过重复 1 个、无效 1 个/)
    assert.match(prompts[0], /将清除原有 1 个网址/)
    assert.equal(JSON.stringify(api.state.value), before)
  })
})
