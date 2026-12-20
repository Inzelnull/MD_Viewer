import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { TabBar } from './components/TabBar';
import { MarkdownView } from './components/MarkdownView';
import { SearchBar } from './components/SearchBar';
import { WelcomeView } from './components/WelcomeView';

import { sampleMarkdown } from './utils/sampleMarkdown';
import {
  collectSearchRanges,
  applySearchHighlights,
  clearSearchHighlights,
} from './utils/documentSearch';
import {
  MarkdownFileInfo,
  FileMetadata,
  ThemeSetting,
  ResolvedTheme,
  TabItem,
  LoadedDocumentPayload,
  RenderedDocument,
} from './types/markdown';

import './styles/theme.css';
import './styles/markdown.css';
import './styles/components.css';

/** テーマ設定をローカルストレージに保存する際のキー名 */
const THEME_STORAGE_KEY = 'md_viewer_theme_setting';
/** 複数タブモード設定をローカルストレージに保存する際のキー名 */
const MULTI_TAB_STORAGE_KEY = 'md_viewer_multi_tab_enabled';
/** DOMツリーをメモリ上に保持する最大タブ数（LRU管理） */
const MAX_MOUNTED_TABS = 10;

/**
 * ファイルパスからファイル名を確実に抽出するヘルパー関数
 */
function extractFileNameFromPath(filePath: string, fallback?: string): string {
  if (fallback && fallback !== 'Untitled.md' && fallback !== 'Untitled') {
    return fallback;
  }
  if (!filePath || filePath === 'Demo Document') {
    return fallback || 'Demo_Markdown_Preview.md';
  }
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : fallback || 'Untitled.md';
}

/**
 * テキストを安全にHTMLエスケープするフォールバック用関数（非Tauriブラウザ環境向け）
 */
function escapeHtmlFallback(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 非Tauri環境でバックエンドコマンドが失敗した場合のフォールバックレンダリング
 */
function createFallbackRenderedDocument(content: string): RenderedDocument {
  const len = content.length;
  let lines = len > 0 ? 1 : 0;
  let words = 0;
  let inWord = false;
  for (let i = 0; i < len; i++) {
    const code = content.charCodeAt(i);
    if (code === 10) lines++;
    if (code <= 32) {
      if (inWord) {
        words++;
        inWord = false;
      }
    } else {
      inWord = true;
    }
  }
  if (inWord) words++;

  return {
    html: `<pre><code>${escapeHtmlFallback(content)}</code></pre>`,
    toc: [],
    stats: {
      sizeBytes: new TextEncoder().encode(content).length,
      wordCount: words,
      charCount: len,
      lineCount: lines,
    },
    hasMath: false,
    hasMermaid: false,
  };
}

/**
 * Markdown Viewer アプリケーションのルートメインコンポーネント
 * 状態管理、Tauriネイティブ機能連携、タブDOMキャッシュ、高速検索・スクロール追従を担当します。
 */
export function App() {
  // -------------------------------------------------------------
  // ステート管理 (State Management)
  // -------------------------------------------------------------

  const [multiTabEnabled, setMultiTabEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem(MULTI_TAB_STORAGE_KEY);
    return saved !== null ? saved === 'true' : true;
  });

  const [tabs, setTabs] = useState<TabItem[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  /** LRU順で管理するマウント済みタブID一覧（直近アクティブだった最大10タブのDOMを保持） */
  const [mountedTabIds, setMountedTabIds] = useState<string[]>([]);
  const [closedTabs, setClosedTabs] = useState<TabItem[]>([]);

  const activeTab = useMemo(() => {
    return tabs.find((t) => t.id === activeTabId) || null;
  }, [tabs, activeTabId]);

  const currentFile: MarkdownFileInfo | null = useMemo(() => {
    if (!activeTab) return null;
    return {
      path: activeTab.filePath,
      fileName: activeTab.fileName,
      parentDir: activeTab.parentDir,
      lastModified: activeTab.lastModified,
    };
  }, [activeTab]);

  const [themeSetting, setThemeSetting] = useState<ThemeSetting>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'system' || saved === 'light' || saved === 'dark') {
      return saved as ThemeSetting;
    }
    return 'system';
  });

  const [systemIsDark, setSystemIsDark] = useState<boolean>(() => {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [zoomLevel, setZoomLevel] = useState<number>(1.0);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [matchIndex, setMatchIndex] = useState<number>(0);
  const [totalMatches, setTotalMatches] = useState<number>(0);
  const [activeHeadingId, setActiveHeadingId] = useState<string>('');
  const [pendingUpdatePaths, setPendingUpdatePaths] = useState<string[]>([]);

  /** プレビュー領域のスクロールコンテナ参照 */
  const previewContainerRef = useRef<HTMLDivElement>(null);
  /** 各タブIDごとの .markdown-body DOM 参照マップ */
  const panelContainerMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  /** アクティブタブの見出し要素キャッシュ（スクロールスパイ二分探索用） */
  const cachedHeadingsRef = useRef<HTMLElement[]>([]);
  /** 現在の検索一致 Range キャッシュ */
  const searchRangesRef = useRef<Range[]>([]);
  /** DOM更新トリガ用カウンタ（検索や見出しキャッシュ再同期に使用） */
  const [domReadyTick, setDomReadyTick] = useState<number>(0);

  /** 目次項目一覧（Rust側1パス抽出結果を直接使用） */
  const tocItems = useMemo(() => activeTab?.toc ?? [], [activeTab]);

  /**
   * アクティブタブをLRUマウントリストの先頭に記録
   */
  const touchMountedTab = useCallback((tabId: string) => {
    setMountedTabIds((prev) => {
      if (prev[0] === tabId) return prev;
      const next = [tabId, ...prev.filter((id) => id !== tabId)];
      return next.slice(0, MAX_MOUNTED_TABS);
    });
  }, []);

  /**
   * 存在するタブ一覧とマウント済みタブリストを同期
   */
  useEffect(() => {
    const validIds = new Set(tabs.map((t) => t.id));
    setMountedTabIds((prev) => {
      const filtered = prev.filter((id) => validIds.has(id));
      if (activeTabId && validIds.has(activeTabId) && !filtered.includes(activeTabId)) {
        return [activeTabId, ...filtered].slice(0, MAX_MOUNTED_TABS);
      }
      return filtered.length === prev.length ? prev : filtered;
    });
    // 閉じられたタブのDOM参照をクリーンアップ
    for (const id of Array.from(panelContainerMapRef.current.keys())) {
      if (!validIds.has(id)) {
        panelContainerMapRef.current.delete(id);
      }
    }
  }, [tabs, activeTabId]);

  /**
   * スクロール位置を即座に復元するヘルパー（smoothアニメーションを挟まず瞬時復元）
   */
  const restoreScrollPosition = useCallback((targetScroll: number) => {
    requestAnimationFrame(() => {
      const container = previewContainerRef.current;
      if (!container) return;
      container.scrollTo({
        top: Math.max(0, targetScroll),
        behavior: 'instant' as ScrollBehavior,
      });
    });
  }, []);

  // -------------------------------------------------------------
  // テーマ連動・永続化処理 (Theme Handling)
  // -------------------------------------------------------------

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => {
      setSystemIsDark(e.matches);
    };

    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  const resolvedTheme: ResolvedTheme = useMemo(() => {
    if (themeSetting === 'system') {
      return systemIsDark ? 'dark' : 'light';
    }
    return themeSetting;
  }, [themeSetting, systemIsDark]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
  }, [resolvedTheme]);

  const handleThemeSettingChange = (newSetting: ThemeSetting) => {
    setThemeSetting(newSetting);
    localStorage.setItem(THEME_STORAGE_KEY, newSetting);
  };

  const handleToggleMultiTab = () => {
    const nextValue = !multiTabEnabled;
    setMultiTabEnabled(nextValue);
    localStorage.setItem(MULTI_TAB_STORAGE_KEY, String(nextValue));

    if (!nextValue && tabs.length > 1 && activeTabId) {
      handleCloseOtherTabs(activeTabId);
    }
  };

  // -------------------------------------------------------------
  // 全画面モード処理 (Fullscreen Handling)
  // -------------------------------------------------------------

  const handleToggleFullscreen = useCallback(async () => {
    try {
      const appWindow = getCurrentWindow();
      const currentStatus = await appWindow.isFullscreen();
      await appWindow.setFullscreen(!currentStatus);
      setIsFullscreen(!currentStatus);
    } catch {
      if (!document.fullscreenElement) {
        document.documentElement
          .requestFullscreen()
          .then(() => setIsFullscreen(true))
          .catch(() => {});
      } else {
        document
          .exitFullscreen()
          .then(() => setIsFullscreen(false))
          .catch(() => {});
      }
    }
  }, []);

  // -------------------------------------------------------------
  // タブ操作 & 1ショットファイル読み込み (Tab & File Management)
  // -------------------------------------------------------------

  const loadFileByPath = useCallback(
    async (filePath: string) => {
      try {
        // 1ショット非同期コマンドで読込・パース・構文着色・TOC・統計を一括取得
        const payload = await invoke<LoadedDocumentPayload>('open_and_render_markdown', {
          path: filePath,
        });
        const resolvedFileName =
          payload.fileName || extractFileNameFromPath(filePath);
        const resolvedParentDir = payload.parentDir || '';
        const resolvedLastModified = payload.lastModified || Date.now();
        const { rendered } = payload;

        const currentScroll = previewContainerRef.current
          ? previewContainerRef.current.scrollTop
          : 0;

        let targetTabIdToActivate = '';

        setTabs((prevTabs) => {
          const existingTab = prevTabs.find((t) => t.filePath === filePath);
          if (existingTab) {
            targetTabIdToActivate = existingTab.id;
            return prevTabs.map((t) =>
              t.id === existingTab.id
                ? {
                    ...t,
                    fileName: resolvedFileName,
                    parentDir: resolvedParentDir,
                    renderedHtml: rendered.html,
                    toc: rendered.toc,
                    stats: rendered.stats,
                    hasMath: rendered.hasMath,
                    hasMermaid: rendered.hasMermaid,
                    lastModified: resolvedLastModified,
                    renderVersion: t.renderVersion + 1,
                  }
                : t.id === activeTabId
                ? { ...t, scrollTop: currentScroll }
                : t
            );
          }

          const newTabId =
            typeof crypto !== 'undefined' && crypto.randomUUID
              ? crypto.randomUUID()
              : `tab_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

          targetTabIdToActivate = newTabId;

          const newTab: TabItem = {
            id: newTabId,
            filePath,
            fileName: resolvedFileName,
            parentDir: resolvedParentDir,
            renderedHtml: rendered.html,
            toc: rendered.toc,
            stats: rendered.stats,
            hasMath: rendered.hasMath,
            hasMermaid: rendered.hasMermaid,
            lastModified: resolvedLastModified,
            renderVersion: 1,
            scrollTop: 0,
          };

          if (multiTabEnabled) {
            const updated = prevTabs.map((t) =>
              t.id === activeTabId ? { ...t, scrollTop: currentScroll } : t
            );
            return [...updated, newTab];
          } else {
            prevTabs.forEach((t) => {
              if (t.filePath && t.filePath !== 'Demo Document') {
                invoke('unwatch_file', { path: t.filePath }).catch(() => {});
              }
            });
            return [newTab];
          }
        });

        if (targetTabIdToActivate) {
          setActiveTabId(targetTabIdToActivate);
          touchMountedTab(targetTabIdToActivate);
          restoreScrollPosition(0);
        }

        setPendingUpdatePaths((prev) => prev.filter((p) => p !== filePath));

        try {
          await invoke('start_watch_file', { path: filePath });
        } catch (watchErr) {
          console.warn('ファイル監視の開始に失敗しました:', watchErr);
        }
      } catch (err) {
        console.error('Markdownファイルの読み込みエラー:', err);
        alert(`ファイルを開けませんでした: ${err}`);
      }
    },
    [multiTabEnabled, activeTabId, touchMountedTab, restoreScrollPosition]
  );

  const handleOpenFile = useCallback(async () => {
    try {
      const selectedPath = await invoke<string | null>('open_file_dialog');
      if (selectedPath) {
        await loadFileByPath(selectedPath);
      }
    } catch (err) {
      console.error('ファイルダイアログ表示エラー:', err);
    }
  }, [loadFileByPath]);

  /**
   * タブ切り替え処理（キャッシュ済みDOMの瞬時切替＋スクロール位置復元）
   */
  const handleSelectTab = useCallback(
    (targetTabId: string) => {
      if (targetTabId === activeTabId) return;

      const currentScroll = previewContainerRef.current
        ? previewContainerRef.current.scrollTop
        : 0;

      setTabs((prev) =>
        prev.map((t) => (t.id === activeTabId ? { ...t, scrollTop: currentScroll } : t))
      );

      setActiveTabId(targetTabId);
      touchMountedTab(targetTabId);

      const targetTab = tabs.find((t) => t.id === targetTabId);
      restoreScrollPosition(targetTab?.scrollTop || 0);
    },
    [activeTabId, tabs, touchMountedTab, restoreScrollPosition]
  );

  const handleCloseTab = useCallback(
    (tabId: string, e?: React.MouseEvent) => {
      if (e) {
        e.stopPropagation();
      }

      setTabs((prevTabs) => {
        const tabToClose = prevTabs.find((t) => t.id === tabId);
        if (tabToClose) {
          setClosedTabs((prevClosed) => [...prevClosed.slice(-19), tabToClose]);
          setPendingUpdatePaths((prev) => prev.filter((p) => p !== tabToClose.filePath));
          if (tabToClose.filePath && tabToClose.filePath !== 'Demo Document') {
            invoke('unwatch_file', { path: tabToClose.filePath }).catch(() => {});
          }
        }

        const nextTabs = prevTabs.filter((t) => t.id !== tabId);

        if (activeTabId === tabId) {
          if (nextTabs.length > 0) {
            const closedIndex = prevTabs.findIndex((t) => t.id === tabId);
            const newIndex = Math.min(closedIndex, nextTabs.length - 1);
            const nextActiveTab = nextTabs[newIndex];
            setActiveTabId(nextActiveTab.id);
            touchMountedTab(nextActiveTab.id);
            restoreScrollPosition(nextActiveTab.scrollTop || 0);
          } else {
            setActiveTabId(null);
            clearSearchHighlights();
          }
        }
        return nextTabs;
      });
    },
    [activeTabId, touchMountedTab, restoreScrollPosition]
  );

  const handleCloseOtherTabs = useCallback((keepTabId: string) => {
    setTabs((prevTabs) => {
      const tabsToClose = prevTabs.filter((t) => t.id !== keepTabId);
      if (tabsToClose.length > 0) {
        setClosedTabs((prevClosed) => [
          ...prevClosed.slice(-20 + tabsToClose.length),
          ...tabsToClose,
        ]);
      }
      tabsToClose.forEach((t) => {
        if (t.filePath && t.filePath !== 'Demo Document') {
          invoke('unwatch_file', { path: t.filePath }).catch(() => {});
        }
      });
      const kept = prevTabs.filter((t) => t.id === keepTabId);
      setActiveTabId(keepTabId);
      return kept;
    });
  }, []);

  const handleCloseAllTabs = useCallback(() => {
    if (tabs.length > 0) {
      setClosedTabs((prevClosed) => [...prevClosed.slice(-20 + tabs.length), ...tabs]);
    }
    setPendingUpdatePaths([]);
    tabs.forEach((t) => {
      if (t.filePath && t.filePath !== 'Demo Document') {
        invoke('unwatch_file', { path: t.filePath }).catch(() => {});
      }
    });
    setTabs([]);
    setActiveTabId(null);
    clearSearchHighlights();
  }, [tabs]);

  const handleReorderTabs = useCallback(
    (sourceTabId: string, targetTabId: string, position: 'left' | 'right' = 'left') => {
      if (sourceTabId === targetTabId) return;

      setTabs((prevTabs) => {
        const sourceIndex = prevTabs.findIndex((t) => t.id === sourceTabId);
        if (sourceIndex === -1) return prevTabs;

        const newTabs = [...prevTabs];
        const [movedTab] = newTabs.splice(sourceIndex, 1);

        let targetIndex = newTabs.findIndex((t) => t.id === targetTabId);
        if (targetIndex === -1) return prevTabs;

        if (position === 'right') {
          targetIndex += 1;
        }

        newTabs.splice(targetIndex, 0, movedTab);
        return newTabs;
      });
    },
    []
  );

  const handleRestoreClosedTab = useCallback(async () => {
    if (closedTabs.length === 0) return;

    const tabToRestore = closedTabs[closedTabs.length - 1];
    setClosedTabs((prev) => prev.slice(0, -1));
    if (!tabToRestore) return;

    const existing = tabs.find((t) => t.filePath === tabToRestore.filePath);
    if (existing) {
      setActiveTabId(existing.id);
      touchMountedTab(existing.id);
      restoreScrollPosition(existing.scrollTop || 0);
      return;
    }

    if (tabToRestore.filePath && tabToRestore.filePath !== 'Demo Document') {
      try {
        const payload = await invoke<LoadedDocumentPayload>('open_and_render_markdown', {
          path: tabToRestore.filePath,
        });
        const restoredTab: TabItem = {
          id: tabToRestore.id,
          filePath: tabToRestore.filePath,
          fileName:
            payload.fileName ||
            tabToRestore.fileName ||
            extractFileNameFromPath(tabToRestore.filePath),
          parentDir: payload.parentDir || tabToRestore.parentDir,
          renderedHtml: payload.rendered.html,
          toc: payload.rendered.toc,
          stats: payload.rendered.stats,
          hasMath: payload.rendered.hasMath,
          hasMermaid: payload.rendered.hasMermaid,
          lastModified: payload.lastModified || Date.now(),
          renderVersion: tabToRestore.renderVersion + 1,
          scrollTop: tabToRestore.scrollTop || 0,
        };

        setTabs((prev) => [...prev, restoredTab]);
        setActiveTabId(restoredTab.id);
        touchMountedTab(restoredTab.id);

        try {
          await invoke('start_watch_file', { path: tabToRestore.filePath });
        } catch {}

        restoreScrollPosition(restoredTab.scrollTop || 0);
        return;
      } catch (err) {
        console.warn('復元対象ファイルの読み込みに失敗しました（保存データで復元します）:', err);
      }
    }

    setTabs((prev) => [...prev, tabToRestore]);
    setActiveTabId(tabToRestore.id);
    touchMountedTab(tabToRestore.id);
    restoreScrollPosition(tabToRestore.scrollTop || 0);
  }, [closedTabs, tabs, touchMountedTab, restoreScrollPosition]);

  /**
   * デモ用サンプルMarkdownの非同期レンダリング＆読み込み
   */
  const handleLoadSample = useCallback(async () => {
    const sampleTabId = 'demo-sample-tab';
    const existing = tabs.find((t) => t.id === sampleTabId);
    if (existing) {
      setActiveTabId(sampleTabId);
      touchMountedTab(sampleTabId);
      restoreScrollPosition(existing.scrollTop || 0);
      return;
    }

    let rendered: RenderedDocument;
    try {
      rendered = await invoke<RenderedDocument>('render_markdown_document', {
        content: sampleMarkdown,
        baseDir: null,
      });
    } catch {
      rendered = createFallbackRenderedDocument(sampleMarkdown);
    }

    const sampleTab: TabItem = {
      id: sampleTabId,
      filePath: 'Demo Document',
      fileName: 'Demo_Markdown_Preview.md',
      parentDir: '',
      renderedHtml: rendered.html,
      toc: rendered.toc,
      stats: rendered.stats,
      hasMath: rendered.hasMath,
      hasMermaid: rendered.hasMermaid,
      lastModified: Date.now(),
      renderVersion: 1,
      scrollTop: 0,
    };

    setTabs((prevTabs) => {
      if (prevTabs.some((t) => t.id === sampleTabId)) {
        return prevTabs;
      }
      if (multiTabEnabled) {
        return [...prevTabs, sampleTab];
      } else {
        prevTabs.forEach((t) => {
          if (t.filePath && t.filePath !== 'Demo Document') {
            invoke('unwatch_file', { path: t.filePath }).catch(() => {});
          }
        });
        return [sampleTab];
      }
    });
    setActiveTabId(sampleTabId);
    touchMountedTab(sampleTabId);
    restoreScrollPosition(0);
  }, [tabs, multiTabEnabled, touchMountedTab, restoreScrollPosition]);

  /**
   * ファイルオープン要求のリスナー設定および起動時保留ファイルの一括読み込み
   */
  useEffect(() => {
    let isMounted = true;

    const unlistenPromise = listen<string>('open-file-requested', async (event) => {
      if (event.payload && isMounted) {
        await loadFileByPath(event.payload);
      }
    });

    const fetchPendingFiles = async () => {
      try {
        const files = await invoke<string[]>('get_pending_files');
        if (!isMounted || !files || files.length === 0) return;
        for (const filePath of files) {
          await loadFileByPath(filePath);
        }
      } catch (err) {
        console.warn('保留中ファイルの取得に失敗しました:', err);
      }
    };

    fetchPendingFiles();

    const timer = setTimeout(() => {
      if (isMounted) {
        fetchPendingFiles();
      }
    }, 300);

    return () => {
      isMounted = false;
      clearTimeout(timer);
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, [loadFileByPath]);

  /**
   * 現在アクティブなファイルの最新内容を1ショットで再読み込み
   */
  const handleReloadCurrentFile = useCallback(async () => {
    if (!currentFile || !currentFile.path || currentFile.path === 'Demo Document') return;

    try {
      const payload = await invoke<LoadedDocumentPayload>('open_and_render_markdown', {
        path: currentFile.path,
      });
      const resolvedFileName =
        payload.fileName || extractFileNameFromPath(currentFile.path);
      const resolvedParentDir = payload.parentDir || '';
      const resolvedLastModified = payload.lastModified || Date.now();
      const { rendered } = payload;

      setTabs((prevTabs) =>
        prevTabs.map((tab) =>
          tab.filePath === currentFile.path
            ? {
                ...tab,
                fileName: resolvedFileName,
                parentDir: resolvedParentDir,
                renderedHtml: rendered.html,
                toc: rendered.toc,
                stats: rendered.stats,
                hasMath: rendered.hasMath,
                hasMermaid: rendered.hasMermaid,
                lastModified: resolvedLastModified,
                renderVersion: tab.renderVersion + 1,
              }
            : tab
        )
      );

      setPendingUpdatePaths((prev) => prev.filter((p) => p !== currentFile.path));
    } catch (err) {
      console.error('ファイルの再読み込みに失敗しました:', err);
    }
  }, [currentFile]);

  /**
   * Tauriバックエンドからのファイル変更（file-changed）イベントを購読
   */
  useEffect(() => {
    const unlistenPromise = listen<string>('file-changed', (event) => {
      const changedPath = event.payload;
      if (!changedPath) return;

      setPendingUpdatePaths((prev) =>
        prev.includes(changedPath) ? prev : [...prev, changedPath]
      );
    });

    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  /**
   * ウィンドウへのドラッグ＆ドロップ（Tauri drag-drop イベント）のリスナー
   */
  useEffect(() => {
    const unlistenDrop = listen<{ paths: string[] }>('tauri://drag-drop', async (event) => {
      if (event.payload.paths && event.payload.paths.length > 0) {
        for (const filePath of event.payload.paths) {
          if (
            filePath.endsWith('.md') ||
            filePath.endsWith('.markdown') ||
            filePath.endsWith('.mdown') ||
            filePath.endsWith('.txt')
          ) {
            await loadFileByPath(filePath);
          }
        }
      }
    });

    return () => {
      unlistenDrop.then((unlisten) => unlisten());
    };
  }, [loadFileByPath]);

  // -------------------------------------------------------------
  // メタデータ統計（Rust 1パス集計結果をそのまま参照・ゼロ計算）
  // -------------------------------------------------------------

  const metadata: FileMetadata | null = useMemo(() => {
    if (!activeTab) return null;
    const date = new Date(activeTab.lastModified || Date.now());
    return {
      sizeBytes: activeTab.stats.sizeBytes,
      wordCount: activeTab.stats.wordCount,
      charCount: activeTab.stats.charCount,
      lineCount: activeTab.stats.lineCount,
      lastModifiedFormatted: date.toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    };
  }, [activeTab]);

  // -------------------------------------------------------------
  // 見出しキャッシュ更新 & 二分探索スクロール追従 (O(log N) Scroll Spy)
  // -------------------------------------------------------------

  /**
   * アクティブパネルの DOM 参照と見出し要素キャッシュを更新
   */
  const syncActiveHeadingsCache = useCallback(() => {
    if (!activeTabId) {
      cachedHeadingsRef.current = [];
      return;
    }
    const activePanel = panelContainerMapRef.current.get(activeTabId);
    if (!activePanel) {
      cachedHeadingsRef.current = [];
      return;
    }
    cachedHeadingsRef.current = Array.from(
      activePanel.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')
    );
  }, [activeTabId]);

  useEffect(() => {
    syncActiveHeadingsCache();
    setActiveHeadingId((prev) => {
      if (tocItems.length === 0) return '';
      if (tocItems.some((item) => item.id === prev)) return prev;
      return tocItems[0].id;
    });
  }, [activeTabId, domReadyTick, tocItems, syncActiveHeadingsCache]);

  /**
   * スクロール位置に応じた見出しのアクティブ化
   * キャッシュ済み見出し配列に対する二分探索 O(log N) + requestAnimationFrame スロットリング
   */
  useEffect(() => {
    const container = previewContainerRef.current;
    if (!container || !activeTabId) return;

    let rafId: number | null = null;

    const handleScroll = () => {
      if (rafId !== null) return;

      rafId = requestAnimationFrame(() => {
        rafId = null;
        const headings = cachedHeadingsRef.current;
        if (headings.length === 0) return;

        const scrollTop = container.scrollTop + 80;
        let low = 0;
        let high = headings.length - 1;
        let bestIdx = -1;

        while (low <= high) {
          const mid = (low + high) >>> 1;
          if (headings[mid].offsetTop <= scrollTop) {
            bestIdx = mid;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }

        const currentActive = bestIdx >= 0 ? headings[bestIdx].id : headings[0].id;
        if (currentActive) {
          setActiveHeadingId((prev) => (prev === currentActive ? prev : currentActive));
        }
      });
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', handleScroll);
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [activeTabId]);

  /**
   * 目次項目クリック時にアクティブパネル内の該当見出しへ正確にスムーズスクロール
   */
  const handleSelectHeading = useCallback(
    (id: string) => {
      const container = previewContainerRef.current;
      if (!container || !activeTabId) return;

      const activePanel = panelContainerMapRef.current.get(activeTabId);
      let target: HTMLElement | null = null;
      if (activePanel) {
        try {
          target = activePanel.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
        } catch {
          target = null;
        }
      }
      if (!target) {
        target = document.getElementById(id);
      }

      if (target) {
        const containerRect = container.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const scrollOffset = targetRect.top - containerRect.top + container.scrollTop - 24;

        container.scrollTo({
          top: Math.max(0, scrollOffset),
          behavior: 'smooth',
        });
        setActiveHeadingId(id);
      }
    },
    [activeTabId]
  );

  // -------------------------------------------------------------
  // 文書内高速検索 (TreeWalker + CSS Custom Highlight API)
  // -------------------------------------------------------------

  useEffect(() => {
    if (!searchOpen || !searchQuery.trim() || !activeTabId) {
      searchRangesRef.current = [];
      setTotalMatches(0);
      setMatchIndex(0);
      clearSearchHighlights();
      return;
    }

    const activePanel = panelContainerMapRef.current.get(activeTabId);
    if (!activePanel) {
      searchRangesRef.current = [];
      setTotalMatches(0);
      setMatchIndex(0);
      clearSearchHighlights();
      return;
    }

    const ranges = collectSearchRanges(activePanel, searchQuery);
    searchRangesRef.current = ranges;
    setTotalMatches(ranges.length);
    setMatchIndex(0);
    applySearchHighlights(ranges, 0, previewContainerRef.current, ranges.length > 0);
  }, [searchOpen, searchQuery, activeTabId, domReadyTick]);

  const handleSearchNext = useCallback(() => {
    const ranges = searchRangesRef.current;
    if (ranges.length === 0) return;

    setMatchIndex((prev) => {
      const next = (prev + 1) % ranges.length;
      applySearchHighlights(ranges, next, previewContainerRef.current, true);
      return next;
    });
  }, []);

  const handleSearchPrev = useCallback(() => {
    const ranges = searchRangesRef.current;
    if (ranges.length === 0) return;

    setMatchIndex((prev) => {
      const next = (prev - 1 + ranges.length) % ranges.length;
      applySearchHighlights(ranges, next, previewContainerRef.current, true);
      return next;
    });
  }, []);

  const handleCloseSearch = useCallback(() => {
    setSearchOpen(false);
    clearSearchHighlights();
  }, []);

  // -------------------------------------------------------------
  // ズーム & 印刷 (Zoom & Print)
  // -------------------------------------------------------------

  const handleZoomIn = () =>
    setZoomLevel((z) => Math.min(2.0, parseFloat((z + 0.1).toFixed(1))));
  const handleZoomOut = () =>
    setZoomLevel((z) => Math.max(0.6, parseFloat((z - 0.1).toFixed(1))));
  const handleZoomReset = () => setZoomLevel(1.0);
  const handlePrint = () => window.print();

  // -------------------------------------------------------------
  // キーボードショートカット (Keyboard Shortcuts)
  // -------------------------------------------------------------

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F11') {
        e.preventDefault();
        handleToggleFullscreen();
      } else if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) {
        e.preventDefault();
        handleReloadCurrentFile();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        handleRestoreClosedTab();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        (e.key.toLowerCase() === 'o' || e.key.toLowerCase() === 't')
      ) {
        e.preventDefault();
        handleOpenFile();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (activeTabId) {
          handleCloseTab(activeTabId);
        }
      } else if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault();
        if (tabs.length > 1 && activeTabId) {
          const currentIndex = tabs.findIndex((t) => t.id === activeTabId);
          if (currentIndex !== -1) {
            const nextIndex = e.shiftKey
              ? (currentIndex - 1 + tabs.length) % tabs.length
              : (currentIndex + 1) % tabs.length;
            handleSelectTab(tabs[nextIndex].id);
          }
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key >= '1' && e.key <= '9') {
        const index = parseInt(e.key, 10) - 1;
        if (index < tabs.length) {
          e.preventDefault();
          handleSelectTab(tabs[index].id);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen((prev) => {
          if (prev) clearSearchHighlights();
          return !prev;
        });
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((prev) => !prev);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        handlePrint();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        handleZoomIn();
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        handleZoomOut();
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        handleZoomReset();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    tabs,
    activeTabId,
    handleToggleFullscreen,
    handleReloadCurrentFile,
    handleRestoreClosedTab,
    handleOpenFile,
    handleCloseTab,
    handleSelectTab,
  ]);

  /**
   * マウント対象タブの一覧（LRU上限内のタブのみDOM保持）
   */
  const mountedTabs = useMemo(() => {
    const mountedSet = new Set(mountedTabIds);
    if (activeTabId) mountedSet.add(activeTabId);
    return tabs.filter((tab) => mountedSet.has(tab.id));
  }, [tabs, mountedTabIds, activeTabId]);

  /**
   * 各タブのDOM参照登録コールバック（タブIDごとに安定化）
   */
  const handleTabContainerReady = useCallback((tabId: string, container: HTMLDivElement) => {
    panelContainerMapRef.current.set(tabId, container);
    setDomReadyTick((tick) => tick + 1);
  }, []);

  // -------------------------------------------------------------
  // JSX レンダリング (Render)
  // -------------------------------------------------------------

  return (
    <div className="app-container">
      {/* 上部ツールバー */}
      <Header
        fileName={currentFile ? currentFile.fileName : null}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        onOpenFile={handleOpenFile}
        onOpenSearch={() =>
          setSearchOpen((prev) => {
            if (prev) clearSearchHighlights();
            return !prev;
          })
        }
        multiTabEnabled={multiTabEnabled}
        onToggleMultiTab={handleToggleMultiTab}
        themeSetting={themeSetting}
        onThemeSettingChange={handleThemeSettingChange}
        zoomLevel={zoomLevel}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onZoomReset={handleZoomReset}
        onPrint={handlePrint}
        fileUpdated={Boolean(currentFile?.path && pendingUpdatePaths.includes(currentFile.path))}
        onReloadFile={handleReloadCurrentFile}
        isFullscreen={isFullscreen}
        onToggleFullscreen={handleToggleFullscreen}
      />

      <div className="main-content">
        {/* 左側：目次 (TOC) & メタデータサイドバー */}
        <Sidebar
          isOpen={sidebarOpen}
          onToggle={() => setSidebarOpen(false)}
          tocItems={tocItems}
          activeHeadingId={activeHeadingId}
          metadata={metadata}
          onSelectHeading={handleSelectHeading}
        />

        {/* 右側：タブバー + Markdownプレビュー表示領域 */}
        <div className="content-area">
          {multiTabEnabled && tabs.length > 0 && (
            <TabBar
              tabs={tabs}
              activeTabId={activeTabId}
              onSelectTab={handleSelectTab}
              onCloseTab={handleCloseTab}
              onNewTab={handleOpenFile}
              onReorderTabs={handleReorderTabs}
              onRestoreClosedTab={handleRestoreClosedTab}
              canRestoreClosedTab={closedTabs.length > 0}
              pendingUpdatePaths={pendingUpdatePaths}
              onCloseOtherTabs={handleCloseOtherTabs}
              onCloseAllTabs={handleCloseAllTabs}
            />
          )}

          <div className="preview-container" ref={previewContainerRef}>
            {/* 文書内検索バー (Ctrl+F) */}
            <SearchBar
              isOpen={searchOpen}
              onClose={handleCloseSearch}
              query={searchQuery}
              onQueryChange={setSearchQuery}
              onNext={handleSearchNext}
              onPrev={handleSearchPrev}
              matchIndex={matchIndex}
              totalMatches={totalMatches}
            />

            {/* マウント済みタブパネル群（LRU DOM保持でタブ切替を瞬時化） */}
            {activeTab ? (
              mountedTabs.map((tab) => (
                <TabMarkdownPanel
                  key={tab.id}
                  tab={tab}
                  isActive={tab.id === activeTabId}
                  resolvedTheme={resolvedTheme}
                  zoomLevel={zoomLevel}
                  onReady={handleTabContainerReady}
                />
              ))
            ) : (
              <WelcomeView
                onOpenFile={handleOpenFile}
                onLoadSample={handleLoadSample}
                onDropFile={(file) => {
                  const reader = new FileReader();
                  reader.onload = async (event) => {
                    const text = (event.target?.result as string) || '';
                    let rendered: RenderedDocument;
                    try {
                      rendered = await invoke<RenderedDocument>('render_markdown_document', {
                        content: text,
                        baseDir: null,
                      });
                    } catch {
                      rendered = createFallbackRenderedDocument(text);
                    }
                    const manualTab: TabItem = {
                      id: `dropped_${Date.now()}`,
                      filePath: file.name,
                      fileName: file.name,
                      parentDir: '',
                      renderedHtml: rendered.html,
                      toc: rendered.toc,
                      stats: rendered.stats,
                      hasMath: rendered.hasMath,
                      hasMermaid: rendered.hasMermaid,
                      lastModified: file.lastModified,
                      renderVersion: 1,
                      scrollTop: 0,
                    };
                    setTabs((prev) =>
                      multiTabEnabled ? [...prev, manualTab] : [manualTab]
                    );
                    setActiveTabId(manualTab.id);
                    touchMountedTab(manualTab.id);
                    restoreScrollPosition(0);
                  };
                  reader.readAsText(file);
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

interface TabMarkdownPanelProps {
  tab: TabItem;
  isActive: boolean;
  resolvedTheme: ResolvedTheme;
  zoomLevel: number;
  onReady: (tabId: string, container: HTMLDivElement) => void;
}

/**
 * タブごとの onReady コールバック参照を安定化し、不要なDOM再注入を完全に防止するラッパー
 */
const TabMarkdownPanel = ({
  tab,
  isActive,
  resolvedTheme,
  zoomLevel,
  onReady,
}: TabMarkdownPanelProps) => {
  const handleReady = useCallback(
    (container: HTMLDivElement) => {
      onReady(tab.id, container);
    },
    [tab.id, onReady]
  );

  return (
    <MarkdownView
      html={tab.renderedHtml}
      parentDir={tab.parentDir}
      hasMath={tab.hasMath}
      hasMermaid={tab.hasMermaid}
      resolvedTheme={resolvedTheme}
      zoomLevel={zoomLevel}
      isActive={isActive}
      renderVersion={tab.renderVersion}
      onContainerReady={handleReady}
    />
  );
};

export default App;
