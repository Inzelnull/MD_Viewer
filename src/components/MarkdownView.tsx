import React, { useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ResolvedTheme } from '../types/markdown';
import {
  sanitizeAndEnhanceDom,
  renderMathInContainer,
  renderMermaidInContainer,
} from '../utils/lazyRenderers';

import '../styles/syntax.css';

interface MarkdownViewProps {
  /** Rustバックエンドが生成したレンダリング済みHTML文字列 */
  html: string;
  /** Markdownファイルの親ディレクトリ（生HTML画像の相対解決フォールバック用） */
  parentDir: string;
  /** KaTeX数式要素を含むかどうか */
  hasMath: boolean;
  /** Mermaidダイアグラムを含むかどうか */
  hasMermaid: boolean;
  /** 現在適用されているカラーテーマ（Mermaidテーマ連動用） */
  resolvedTheme: ResolvedTheme;
  /** 拡大率（ズームスケール） */
  zoomLevel: number;
  /** このタブパネルが現在表示中かどうか */
  isActive: boolean;
  /** ファイル再読み込み時などにDOMを再構築するためのバージョン番号 */
  renderVersion: number;
  /** DOMの注入完了時に親へコンテナ参照を通知（見出しキャッシュ・検索更新用） */
  onContainerReady?: (container: HTMLDivElement) => void;
}

const CHECK_ICON_SVG =
  '<svg width="13" height="13" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

const COPY_ICON_SVG =
  '<svg width="13" height="13" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

const copyTimers = new WeakMap<HTMLButtonElement, number>();

/**
 * Markdown 本文の高速直接DOMレンダリングコンポーネント
 * - Rust (pulldown-cmark + syntect) が生成した完結HTMLを直接マウント（domToReactの3重変換を撤廃）
 * - KaTeX / Mermaid は該当要素を含む文書でのみ動的インポート
 * - コピーボタンやリンクはコンテナ1箇所のイベント委譲で処理
 */
export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(
  ({
    html,
    parentDir,
    hasMath,
    hasMermaid,
    resolvedTheme,
    zoomLevel,
    isActive,
    renderVersion,
    onContainerReady,
  }) => {
    const containerRef = useRef<HTMLDivElement>(null);

    /**
     * HTMLの直接注入と軽量サニタイズ（同期実行でレイアウトちらつきを防止）
     */
    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      container.innerHTML = html;
      sanitizeAndEnhanceDom(container, parentDir);

      if (onContainerReady) {
        onContainerReady(container);
      }
    }, [html, parentDir, renderVersion, onContainerReady]);

    /**
     * 数式 (KaTeX) の遅延ロード＆チャンク描画
     */
    useEffect(() => {
      if (!hasMath) return;
      const container = containerRef.current;
      if (!container) return;

      let cancelled = false;
      renderMathInContainer(container, () => cancelled).catch((err) => {
        console.error('KaTeX レンダリングエラー:', err);
      });

      return () => {
        cancelled = true;
      };
    }, [html, hasMath, renderVersion]);

    /**
     * Mermaid ダイアグラムの遅延ロード＆テーマ連動SVG描画
     */
    useEffect(() => {
      if (!hasMermaid || !isActive) return;
      const container = containerRef.current;
      if (!container) return;

      let cancelled = false;
      renderMermaidInContainer(container, resolvedTheme, () => cancelled).catch((err) => {
        console.error('Mermaid レンダリングエラー:', err);
      });

      return () => {
        cancelled = true;
      };
    }, [html, hasMermaid, resolvedTheme, isActive, renderVersion]);

    /**
     * イベント委譲によるコードコピーボタン＆リンククリックの高速処理
     */
    const handleDelegatedClick = useCallback(async (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      // 1. コードブロックのコピーボタン処理
      const copyBtn = target.closest<HTMLButtonElement>('.code-copy-btn');
      if (copyBtn) {
        e.preventDefault();
        const codeEl = copyBtn.closest('.code-block-wrapper')?.querySelector('pre code');
        const codeText = (codeEl?.textContent || '').replace(/\n$/, '');

        try {
          await navigator.clipboard.writeText(codeText);
          copyBtn.classList.add('copied');
          copyBtn.innerHTML = `${CHECK_ICON_SVG}<span>コピー完了!</span>`;

          const prevTimer = copyTimers.get(copyBtn);
          if (prevTimer !== undefined) {
            window.clearTimeout(prevTimer);
          }
          const nextTimer = window.setTimeout(() => {
            if (copyBtn.isConnected) {
              copyBtn.classList.remove('copied');
              copyBtn.innerHTML = `${COPY_ICON_SVG}<span>コピー</span>`;
            }
            copyTimers.delete(copyBtn);
          }, 2000);
          copyTimers.set(copyBtn, nextTimer);
        } catch (err) {
          console.error('クリップボードへのコピーに失敗しました: ', err);
        }
        return;
      }

      // 2. リンククリック処理（ページ内アンカー / 外部ブラウザ）
      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;

      const href = anchor.getAttribute('href') || '';
      if (!href) return;

      if (href.startsWith('#')) {
        e.preventDefault();
        const rawId = href.substring(1);
        let targetId = rawId;
        try {
          targetId = decodeURIComponent(rawId);
        } catch {
          targetId = rawId;
        }

        const container = containerRef.current;
        let targetElement: HTMLElement | null = null;
        if (container && targetId) {
          try {
            targetElement = container.querySelector<HTMLElement>(`#${CSS.escape(targetId)}`);
          } catch {
            targetElement = null;
          }
        }
        if (!targetElement && targetId) {
          targetElement = document.getElementById(targetId);
        }

        if (targetElement) {
          const scrollContainer = container?.closest<HTMLElement>('.preview-container');
          if (scrollContainer) {
            const containerRect = scrollContainer.getBoundingClientRect();
            const targetRect = targetElement.getBoundingClientRect();
            const scrollOffset = targetRect.top - containerRect.top + scrollContainer.scrollTop - 24;
            scrollContainer.scrollTo({
              top: Math.max(0, scrollOffset),
              behavior: 'smooth',
            });
          } else {
            targetElement.scrollIntoView({ behavior: 'smooth' });
          }
        }
        return;
      }

      if (
        href.startsWith('http://') ||
        href.startsWith('https://') ||
        href.startsWith('mailto:')
      ) {
        e.preventDefault();
        try {
          await openUrl(href);
        } catch {
          window.open(href, '_blank', 'noopener,noreferrer');
        }
      }
    }, []);

    return (
      <div
        className={isActive ? 'tab-panel tab-panel-active' : 'tab-panel tab-panel-hidden'}
        aria-hidden={!isActive}
      >
        <div
          ref={containerRef}
          className="markdown-body"
          onClick={handleDelegatedClick}
          style={{
            transform: `scale(${zoomLevel})`,
            transformOrigin: 'top center',
          }}
        />
      </div>
    );
  }
);

MarkdownView.displayName = 'MarkdownView';
