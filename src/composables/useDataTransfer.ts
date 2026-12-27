// 整库进出的几条路：备份到电脑、从备份恢复、导入浏览器书签、恢复示例数据。
//
// 从 useFunLink 里分出来。这几条路有个共同的要求：写不进存储就必须按失败报出来。
// 备份体积可能超过单文档上限，这时界面上是恢复好的、存储里还是旧数据，
// 悄悄算成功的话，用户要到下次打开插件才发现恢复没生效。

import { type Ref } from 'vue'
import { IMPORT_COLORS, createId, displayHost, initials, normalizeUrl, parseBookmarkHtml, splitTitle } from '../lib/core'
import { removeQuickFeature, resetQuickFeatures } from '../lib/features'
import { withInlineIcons } from '../lib/iconStore'
import { convertLegacyExport, isLegacyExport } from '../lib/legacy'
import { prepareState } from '../lib/state'
import { writeLocalView } from '../lib/storage'
import type { AppState, Bookmark, Category } from '../lib/types'

/** 导入书签 / 恢复备份时可带的选项。 */
interface TransferOptions {
  mode?: string
  tabPosition?: Category['tabPosition']
}

// 示例数据本身就是「网址精灵」的文档格式，直接复用导入用的转换器，
// 免得示例数据和真实导入走两套映射、行为不一致。
//
// 用动态 import 而不是顶部静态 import：这份 JSON 有 84KB，压进主包要占四分之一的
// 体积，但只有首次启动和「恢复示例数据」才读得到，老用户每次启动都白解析一遍。
export async function seedState(): Promise<AppState> {
  const { default: firstData } = await import('../data/firstData.json')
  return convertLegacyExport(firstData).state
}

export interface DataTransferDeps {
  state: Ref<AppState>
  /** 存档异常时整库是只读的。恢复和重置拿到了可用数据，可以解除这个保护。 */
  storageError: Ref<string>
  /** 落盘，返回是否写成功。写失败时它自己会弹错误提示。 */
  saveState: () => boolean
  showToast: (message: string, error?: boolean) => void
  /** 整库换掉之后主题也跟着变了，要重新应用到根节点上。 */
  applyTheme: () => void
  /** 整库换掉之后跑一遍图标附件的迁移和清理（见 useIconAttachments）。 */
  syncIcons: () => void
}

export function useDataTransfer({ state, storageError, saveState, showToast, applyTheme, syncIcons }: DataTransferDeps) {
  async function exportBackup() {
    if (!window.confirm('导出内容为明文，可能包含网址、笔记和设置。确认备份到电脑？')) return
    // 图标要还原成内联的 data URL：卡片上存的是本机数据库里的附件 ID，
    // 只带 ID 的备份换一台设备恢复出来就是一堆空图标。
    const content = JSON.stringify(await withInlineIcons(state.value), null, 2)
    if (window.funlink?.saveBackup) {
      try {
        if (window.funlink.saveBackup(content)) showToast('备份已导出')
      } catch (error) {
        showToast(`导出失败：${error instanceof Error ? error.message : String(error)}`, true)
      }
      return
    }
    const link = document.createElement('a')
    const href = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
    link.href = href
    link.download = `funlink-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(href), 1000)
    showToast('备份已导出')
  }

  function restoreBackup(content: string): boolean {
    const parsed = JSON.parse(content)
    // 既接受 FunLink 自己的备份，也接受「网址精灵」导出的 { db, flyDb } / 裸数组。
    const legacy = isLegacyExport(parsed) ? convertLegacyExport(parsed) : null
    const { state: restored, dropped: preparedDropped } = prepareState(legacy ? legacy.state : parsed)
    const dropped = (legacy?.dropped || 0) + preparedDropped
    if (state.value.bookmarks.length && !restored.bookmarks.length) {
      showToast('备份不含有效网址，已保留原收藏', true)
      return false
    }
    if (!window.confirm(`将恢复 ${restored.bookmarks.length} 个网址，跳过 ${dropped} 条无效记录。当前 ${state.value.bookmarks.length} 个网址、分类和设置都会被替换，确认恢复？`)) return false
    const previousQuickIds = state.value.bookmarks.filter(bookmark => bookmark.quick).map(bookmark => bookmark.id)
    state.value = restored
    // 恢复成功即说明拿到了可用数据，可以解除只读保护。
    const previousError = storageError.value
    storageError.value = ''
    const saved = saveState()
    if (!saved) {
      storageError.value = previousError
      return false
    }
    applyTheme()
    previousQuickIds.forEach(removeQuickFeature)
    resetQuickFeatures(state.value.bookmarks)
    // 备份里的图标是内联的，恢复完挪进附件；上一份数据的附件这时也没人引用了。
    syncIcons()
    showToast(dropped ? `备份已恢复，已跳过 ${dropped} 条无效网址` : '备份已恢复')
    return true
  }

  function importBookmarks(content: string, options: TransferOptions): boolean {
    const { entries, invalid, duplicates } = parseBookmarkHtml(content)
    const replace = options.mode === 'replace'
    const current = state.value
    const existing = new Set(current.bookmarks.map(bookmark => normalizeUrl(bookmark.url)))
    const pending = replace ? entries : entries.filter(entry => !existing.has(entry.url))
    if (!pending.length) {
      showToast(entries.length ? '网址已全部收藏，未新增分类' : '未找到有效网址，已保留原收藏', true)
      return false
    }
    const folders = new Set(pending.flatMap(entry => [...entry.folders]))
    const grouped = folders.size > 1 || !folders.has('')
    const names = [...folders].map(name => name || '未分类')
    const summary = [
      replace ? '替换导入' : '追加导入',
      `将导入 ${pending.length} 个网址，跳过重复 ${duplicates + entries.length - pending.length} 个、无效 ${invalid} 个。`,
      grouped ? `导入书签下新增 ${folders.size} 个分类（${names.slice(0, 4).map(n => n.slice(0, 40)).join('、')}${names.length > 4 ? '…' : ''}）` : '将新建“导入书签”分类。',
      replace ? `将清除原有 ${current.bookmarks.length} 个网址和 ${current.categories.length} 个分类，包括笔记和废纸篓。确认替换？` : '原书签和笔记会保留。确认追加？',
    ]
    if (!window.confirm(summary.join('\n'))) return false

    const previousQuickIds = replace ? current.bookmarks.filter(b => b.quick).map(b => b.id) : []
    const rootId = createId('category-import')
    const categories: Category[] = [{ id: rootId, name: '导入书签', parentId: '', tabPosition: options.tabPosition || 'left' }]
    const folderIds = new Map<string, string>()
    if (grouped) {
      for (const path of folders) {
        const id = createId('category')
        categories.push({ id, name: path || '未分类', parentId: rootId })
        folderIds.set(path, id)
      }
    }
    const bookmarks: Bookmark[] = pending.map((entry, index) => {
      const { title, description } = splitTitle(entry.title, current.settings.importSplit)
      const categoryIds = [...entry.folders].map(folder => folderIds.get(folder) || rootId)
      return {
        url: entry.url,
        id: createId('bookmark-import'),
        title: title || entry.title,
        description: description || displayHost(entry.url),
        categoryId: categoryIds[0], categoryIds,
        color: IMPORT_COLORS[index % IMPORT_COLORS.length],
        iconType: 'text', icon: initials(title || entry.title), urls: [],
        browser: '', favorite: false, quick: false, note: '', deletedAt: null,
      }
    })
    state.value = {
      ...current,
      categories: replace ? categories : current.categories.concat(categories),
      bookmarks: replace ? bookmarks : current.bookmarks.concat(bookmarks),
      currentView: `category:${rootId}`, lastCategoryId: rootId,
    }
    const saved = saveState()
    if (!saved) state.value = current
    if (saved) {
      writeLocalView({ currentView: state.value.currentView, lastCategoryId: state.value.lastCategoryId })
      previousQuickIds.forEach(removeQuickFeature)
      // 整库替换模式下原来那批卡片连图标一起没了，它们的附件要清掉。
      if (options.mode === 'replace') syncIcons()
      showToast(`已导入 ${bookmarks.length} 个网址`)
    }
    return saved
  }

  /** 恢复备份或导入浏览器书签。两条路都可能拿到脏数据，异常统一在这里转成提示。 */
  function processDataFile(type: 'restore' | 'import', content: string, options: TransferOptions = {}): boolean {
    try {
      return type === 'restore' ? restoreBackup(content) : importBookmarks(content, options)
    } catch (error) {
      showToast((error as Error).message, true)
      return false
    }
  }

  async function resetData() {
    if (!window.confirm('恢复示例数据？当前数据会被覆盖。')) return false
    const previousQuickIds = state.value.bookmarks.filter(bookmark => bookmark.quick).map(bookmark => bookmark.id)
    state.value = await seedState()
    // 用户明确选择了覆盖，此时解除只读保护。
    const previousError = storageError.value
    storageError.value = ''
    const saved = saveState()
    if (!saved) {
      storageError.value = previousError
      return false
    }
    applyTheme()
    previousQuickIds.forEach(removeQuickFeature)
    resetQuickFeatures(state.value.bookmarks)
    // 示例数据自带图标，同样挪进附件；被覆盖掉的那份数据的附件顺手清掉。
    syncIcons()
    showToast('已恢复示例数据')
    return true
  }

  return { exportBackup, processDataFile, resetData }
}
