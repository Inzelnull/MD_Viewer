/**
 * 目次（Table of Contents）の各見出し項目
 */
export interface TocItem {
  /** 見出し要素のDOM ID（例: 'heading-1'） */
  id: string;
  /** 見出しのテキスト内容 */
  text: string;
  /** 見出しレベル (1 = H1, 2 = H2, ..., 6 = H6) */
  level: number;
}

/**
 * Rust バックエンドが1パスで集計するドキュメント統計
 */
export interface DocumentStats {
  /** UTF-8 バイトサイズ */
  sizeBytes: number;
  /** 単語数 */
  wordCount: number;
  /** 文字数 */
  charCount: number;
  /** 行数 */
  lineCount: number;
}

/**
 * Rust バックエンドのレンダリング結果
 */
export interface RenderedDocument {
  /** レンダリング済みHTML文字列 */
  html: string;
  /** 抽出された目次一覧 */
  toc: TocItem[];
  /** ドキュメント統計 */
  stats: DocumentStats;
  /** KaTeX数式を含むかどうか */
  hasMath: boolean;
  /** Mermaidダイアグラムを含むかどうか */
  hasMermaid: boolean;
}

/**
 * 1ショット読み込み＆レンダリングコマンドの返却ペイロード
 */
export interface LoadedDocumentPayload {
  /** ファイルの絶対パス */
  path: string;
  /** ファイル名 */
  fileName: string;
  /** 親ディレクトリの絶対パス */
  parentDir: string;
  /** 最終更新日時のタイムスタンプ（ミリ秒） */
  lastModified: number;
  /** レンダリング済みドキュメントデータ */
  rendered: RenderedDocument;
}

/**
 * Tauri バックエンドから取得するMarkdownファイルの情報（互換・表示用）
 */
export interface MarkdownFileInfo {
  /** ファイルの絶対パス */
  path: string;
  /** ファイル名（例: README.md） */
  fileName: string;
  /** 親ディレクトリの絶対パス（相対画像パスの解決に使用） */
  parentDir: string;
  /** ファイルのテキスト内容（任意） */
  content?: string;
  /** 最終更新日時のタイムスタンプ（ミリ秒） */
  lastModified: number;
}

/**
 * ファイルの統計・メタデータ情報
 */
export interface FileMetadata {
  /** ファイルサイズ（バイト） */
  sizeBytes: number;
  /** 単語数 */
  wordCount: number;
  /** 文字数 */
  charCount: number;
  /** 行数 */
  lineCount: number;
  /** フォーマット済み最終更新時刻 */
  lastModifiedFormatted: string;
}

/**
 * ユーザーが選択可能なテーマ設定値
 * - system: OSのダーク/ライト設定に自動連動
 * - light: ホワイトモード（固定）
 * - dark: ダークモード（固定）
 */
export type ThemeSetting = 'system' | 'light' | 'dark';

/**
 * 実際にDOMに適用されるテーマ（light または dark）
 */
export type ResolvedTheme = 'light' | 'dark';

/**
 * 複数タブ管理用のタブアイテム情報
 */
export interface TabItem {
  /** タブ固有の一意なID */
  id: string;
  /** ファイルの絶対パス（未保存/サンプルの場合は一意な識別名） */
  filePath: string;
  /** 表示用ファイル名 */
  fileName: string;
  /** 親ディレクトリの絶対パス */
  parentDir: string;
  /** レンダリング済みHTML文字列（タブ切替キャッシュ用） */
  renderedHtml: string;
  /** 抽出済み目次項目一覧 */
  toc: TocItem[];
  /** Rust側で集計済みの統計情報 */
  stats: DocumentStats;
  /** KaTeX数式を含むかどうか */
  hasMath: boolean;
  /** Mermaid図を含むかどうか */
  hasMermaid: boolean;
  /** 最終更新日時（ミリ秒） */
  lastModified: number;
  /** 再読み込み等でDOMを更新するためのバージョン番号 */
  renderVersion: number;
  /** 保存されたスクロール位置（px） */
  scrollTop?: number;
}
