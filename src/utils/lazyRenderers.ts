import { invoke } from '@tauri-apps/api/core';
import { ResolvedTheme } from '../types/markdown';

type KatexModule = typeof import('katex');
type MermaidModule = typeof import('mermaid');

let katexLoader: Promise<KatexModule> | null = null;
let mermaidLoader: Promise<MermaidModule> | null = null;
let lastMermaidTheme: string | null = null;
let mermaidRenderCounter = 0;

/**
 * KaTeX 本体とスタイルシートを必要時のみ動的インポート
 */
async function loadKatex(): Promise<KatexModule> {
  if (!katexLoader) {
    katexLoader = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => mod);
  }
  return katexLoader;
}

/**
 * Mermaid 本体のみを必要時に動的インポート
 */
async function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid');
  }
  return mermaidLoader;
}

/**
 * 危険なタグ・属性の除去および生HTML内ローカル画像のカスタムプロトコル解決を行う軽量ポスト処理
 */
export function sanitizeAndEnhanceDom(container: HTMLElement, parentDir: string): void {
  // 1. 危険な埋め込みタグを除去（XSS対策）
  const forbidden = container.querySelectorAll('script, iframe, object, embed, base, meta');
  for (let i = 0; i < forbidden.length; i++) {
    forbidden[i].remove();
  }

  // 2. イベントハンドラ属性 (on*) および危険スキーム (javascript:) を除去
  const allElements = container.querySelectorAll('*');
  for (let i = 0; i < allElements.length; i++) {
    const el = allElements[i];
    const attrs = el.attributes;
    for (let j = attrs.length - 1; j >= 0; j--) {
      const attr = attrs[j];
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'src' || name === 'xlink:href') {
        const val = attr.value.trim().toLowerCase();
        if (val.startsWith('javascript:') || val.startsWith('vbscript:')) {
          el.removeAttribute(attr.name);
        }
      }
    }

    // チェックボックスを読み取り専用に保証
    if (el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox') {
      el.setAttribute('disabled', '');
    }
  }

  // 3. 生HTMLで記述されたローカル相対パス画像をカスタムプロトコルURLへ解決
  const images = container.querySelectorAll<HTMLImageElement>('img');
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img.hasAttribute('loading')) {
      img.setAttribute('loading', 'lazy');
    }
    if (!img.hasAttribute('decoding')) {
      img.setAttribute('decoding', 'async');
    }

    const rawSrc = img.getAttribute('src')?.trim() || '';
    if (
      !rawSrc ||
      rawSrc.startsWith('http://') ||
      rawSrc.startsWith('https://') ||
      rawSrc.startsWith('data:') ||
      rawSrc.startsWith('blob:') ||
      rawSrc.startsWith('mdasset://')
    ) {
      continue;
    }

    invoke<string>('resolve_local_asset_url', {
      assetPath: rawSrc,
      baseDir: parentDir || null,
    })
      .then((resolvedUrl) => {
        if (resolvedUrl && resolvedUrl !== rawSrc && img.isConnected) {
          img.setAttribute('src', resolvedUrl);
        }
      })
      .catch(() => {});
  }
}

/**
 * コンテナ内の数式要素 (.math) を KaTeX で非同期レンダリング（チャンク分割でUIブロック防止）
 */
export async function renderMathInContainer(
  container: HTMLElement,
  isCancelled: () => boolean
): Promise<void> {
  const mathElements = container.querySelectorAll<HTMLElement>(
    'span.math, span.math-inline, span.math-display'
  );
  if (mathElements.length === 0) return;

  const katexMod = await loadKatex();
  if (isCancelled()) return;
  const katex = katexMod.default;

  const CHUNK_SIZE = 40;
  for (let i = 0; i < mathElements.length; i++) {
    if (isCancelled()) return;

    const el = mathElements[i];
    if (el.dataset.katexRendered === '1') continue;

    const isDisplay = el.classList.contains('math-display');
    const mathText = el.textContent || '';

    try {
      el.innerHTML = katex.renderToString(mathText, {
        displayMode: isDisplay,
        throwOnError: false,
      });
      el.dataset.katexRendered = '1';
    } catch {
      el.classList.add('katex-error');
      el.dataset.katexRendered = '1';
    }

    if ((i + 1) % CHUNK_SIZE === 0 && i + 1 < mathElements.length) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  }
}

/**
 * コンテナ内の Mermaid ブロックを非同期でSVG描画（テーマ変更時の再描画にも対応）
 */
export async function renderMermaidInContainer(
  container: HTMLElement,
  resolvedTheme: ResolvedTheme,
  isCancelled: () => boolean
): Promise<void> {
  const wrappers = container.querySelectorAll<HTMLElement>('.mermaid-wrapper[data-mermaid]');
  if (wrappers.length === 0) return;

  const mermaidMod = await loadMermaid();
  if (isCancelled()) return;
  const mermaid = mermaidMod.default;

  const targetTheme = resolvedTheme === 'light' ? 'default' : 'dark';
  if (lastMermaidTheme !== targetTheme) {
    mermaid.initialize({
      startOnLoad: false,
      theme: targetTheme,
      securityLevel: 'strict',
      fontFamily: 'inherit',
    });
    lastMermaidTheme = targetTheme;
  }

  for (let i = 0; i < wrappers.length; i++) {
    if (isCancelled()) return;

    const wrapper = wrappers[i];
    if (wrapper.dataset.mermaidTheme === targetTheme && wrapper.dataset.mermaid === 'rendered') {
      continue;
    }

    // 初回描画時に元の Mermaid 記法を data-mermaid-source へ退避
    let source = wrapper.dataset.mermaidSource;
    if (source === undefined) {
      const codeEl = wrapper.querySelector('code');
      source = (codeEl?.textContent || '').trim();
      wrapper.dataset.mermaidSource = source;
    }

    if (!source) continue;

    try {
      const uniqueId = `mermaid-svg-${++mermaidRenderCounter}`;
      const { svg } = await mermaid.render(uniqueId, source);
      if (isCancelled()) return;

      wrapper.innerHTML = svg;
      wrapper.dataset.mermaid = 'rendered';
      wrapper.dataset.mermaidTheme = targetTheme;
    } catch (err: unknown) {
      if (isCancelled()) return;
      const message =
        err instanceof Error ? err.message : 'ダイアグラムの描画に失敗しました';
      console.error('Mermaid レンダリングエラー:', message);

      wrapper.dataset.mermaid = 'error';
      wrapper.dataset.mermaidTheme = targetTheme;

      const fallbackWrapper = document.createElement('div');
      fallbackWrapper.className = 'code-block-wrapper';
      fallbackWrapper.style.width = '100%';
      fallbackWrapper.style.marginBottom = '0';

      const header = document.createElement('div');
      header.className = 'code-block-header';
      const errSpan = document.createElement('span');
      errSpan.style.color = 'var(--alert-caution-border)';
      errSpan.textContent = 'Mermaid 構文エラー';
      header.appendChild(errSpan);

      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = source;
      pre.appendChild(code);

      fallbackWrapper.appendChild(header);
      fallbackWrapper.appendChild(pre);

      wrapper.innerHTML = '';
      wrapper.appendChild(fallbackWrapper);
    }
  }
}
