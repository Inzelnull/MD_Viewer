/**
 * CSS Custom Highlight API を活用したゼロリフロー文書内検索ユーティリティ
 * 非対応環境では Selection API に自動フォールバックします。
 */

const MAX_SEARCH_MATCHES = 5000;
const HIGHLIGHT_ALL_KEY = 'search-results';
const HIGHLIGHT_ACTIVE_KEY = 'search-active';

interface CSSHighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}

function getHighlightRegistry(): CSSHighlightRegistryLike | null {
  if (
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight ===
      'function'
  ) {
    return (CSS as unknown as { highlights: CSSHighlightRegistryLike }).highlights;
  }
  return null;
}

/**
 * コンテナ内の可視テキストノードから検索クエリに一致する Range 一覧を収集
 * innerText を使わず TreeWalker で走査するため強制リフローが発生しません。
 */
export function collectSearchRanges(container: HTMLElement, query: string): Range[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const lowerQuery = trimmed.toLowerCase();
  const queryLen = lowerQuery.length;
  const ranges: Range[] = [];

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') {
        return NodeFilter.FILTER_REJECT;
      }
      // コードコピーボタンのUIラベルを検索ノイズから除外
      if (parent.closest('.code-copy-btn')) {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });

  let currentNode = walker.nextNode() as Text | null;
  while (currentNode && ranges.length < MAX_SEARCH_MATCHES) {
    const text = currentNode.nodeValue || '';
    const lowerText = text.toLowerCase();
    let startIdx = 0;

    while (ranges.length < MAX_SEARCH_MATCHES) {
      const foundIdx = lowerText.indexOf(lowerQuery, startIdx);
      if (foundIdx === -1) break;

      const range = document.createRange();
      range.setStart(currentNode, foundIdx);
      range.setEnd(currentNode, foundIdx + queryLen);
      ranges.push(range);

      startIdx = foundIdx + queryLen;
    }

    currentNode = walker.nextNode() as Text | null;
  }

  return ranges;
}

/**
 * 検索ハイライトをクリア
 */
export function clearSearchHighlights(): void {
  const registry = getHighlightRegistry();
  if (registry) {
    registry.delete(HIGHLIGHT_ALL_KEY);
    registry.delete(HIGHLIGHT_ACTIVE_KEY);
  }
}

/**
 * 検索一致箇所をハイライトし、アクティブ箇所へスクロール
 */
export function applySearchHighlights(
  ranges: Range[],
  activeIndex: number,
  scrollContainer: HTMLElement | null,
  shouldScroll: boolean
): void {
  const registry = getHighlightRegistry();

  if (ranges.length === 0) {
    clearSearchHighlights();
    return;
  }

  const safeIndex = ((activeIndex % ranges.length) + ranges.length) % ranges.length;
  const activeRange = ranges[safeIndex];

  if (registry) {
    const HighlightCtor = (
      window as unknown as { Highlight: new (...r: Range[]) => unknown }
    ).Highlight;
    registry.set(HIGHLIGHT_ALL_KEY, new HighlightCtor(...ranges));
    registry.set(HIGHLIGHT_ACTIVE_KEY, new HighlightCtor(activeRange));
  } else {
    // CSS Custom Highlight API 非対応環境向けフォールバック
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(activeRange);
    }
  }

  if (shouldScroll && scrollContainer) {
    const targetRect = activeRange.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();

    // 表示領域外または画面端に近い場合のみスクロール
    if (
      targetRect.width > 0 ||
      targetRect.height > 0
    ) {
      const relativeTop = targetRect.top - containerRect.top + scrollContainer.scrollTop;
      const desiredTop = relativeTop - scrollContainer.clientHeight * 0.35;
      scrollContainer.scrollTo({
        top: Math.max(0, desiredTop),
        behavior: 'smooth',
      });
    }
  }
}
