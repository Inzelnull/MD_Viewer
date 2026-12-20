use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};
use syntect::html::{ClassStyle, ClassedHTMLGenerator};
use syntect::parsing::SyntaxSet;
use syntect::util::LinesWithEndings;
use tauri::{AppHandle, Emitter, Manager, State};

/// Sublime Text / TextMate 互換の構文定義セット（起動直後にバックグラウンドで事前初期化）
static SYNTAX_SET: LazyLock<SyntaxSet> = LazyLock::new(|| SyntaxSet::load_defaults_newlines());

/// 目次（Table of Contents）の見出し項目
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TocItem {
    /// 見出し要素の DOM ID
    pub id: String,
    /// 見出しのプレーンテキスト
    pub text: String,
    /// 見出しレベル (1..=6)
    pub level: u8,
}

/// ドキュメントの統計情報（Rust側で1パス集計）
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentStats {
    /// UTF-8 バイトサイズ
    pub size_bytes: usize,
    /// 単語数
    pub word_count: usize,
    /// 文字数（Unicodeスカラ値数）
    pub char_count: usize,
    /// 行数
    pub line_count: usize,
}

/// パース・構文ハイライト・TOC・統計を統合したレンダリング結果
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RenderedDocument {
    /// レンダリング済みHTML（Alerts / コードブロック枠 / 見出しID / ローカル画像URL解決済み）
    pub html: String,
    /// 抽出された見出し一覧
    pub toc: Vec<TocItem>,
    /// 文書統計情報
    pub stats: DocumentStats,
    /// KaTeX数式要素を含むかどうか（遅延ロード判定用）
    pub has_math: bool,
    /// Mermaid図ブロックを含むかどうか（遅延ロード判定用）
    pub has_mermaid: bool,
}

/// 1ショット読み込み＆レンダリング結果ペイロード
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedDocumentPayload {
    /// ファイルの絶対パス
    pub path: String,
    /// ファイル名（例: README.md）
    pub file_name: String,
    /// 親ディレクトリのパス（相対画像パスの解決に使用）
    pub parent_dir: String,
    /// 最終更新日時（エポックミリ秒）
    pub last_modified: u64,
    /// レンダリング済みドキュメントデータ
    pub rendered: RenderedDocument,
}

/// 互換用: フロントエンドに返却するMarkdownファイルの情報構造体
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePayload {
    /// ファイルのテキスト全文
    pub content: String,
    /// ファイルの絶対パス
    pub path: String,
    /// ファイル名（例: README.md）
    pub file_name: String,
    /// 親ディレクトリのパス（相対画像パスの解決に使用）
    pub parent_dir: String,
    /// 最終更新日時（エポックミリ秒）
    pub last_modified: u64,
}

/// ファイル変更監視（標準スレッドポーリング方式：サードパーティ依存ゼロ・高信頼性）
pub struct WatcherState {
    /// バックグラウンド監視ループの稼働フラグ
    pub is_running: Arc<AtomicBool>,
    /// 現在監視しているファイルパスの集合
    pub watching_paths: Arc<Mutex<HashSet<String>>>,
}

impl Default for WatcherState {
    fn default() -> Self {
        Self {
            is_running: Arc::new(AtomicBool::new(false)),
            watching_paths: Arc::new(Mutex::new(HashSet::new())),
        }
    }
}

/// アプリ起動時または実行中に渡されたファイルパスキュー（macOS double-click や Windows 関連付け対応）
pub struct PendingFilesState(pub Arc<Mutex<Vec<String>>>);

impl Default for PendingFilesState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Vec::new())))
    }
}

#[cfg(target_os = "windows")]
mod win_dialog {
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;

    #[repr(C)]
    struct OPENFILENAMEW {
        l_struct_size: u32,
        hwnd_owner: *mut c_void,
        h_instance: *mut c_void,
        lpstr_filter: *const u16,
        lpstr_custom_filter: *mut u16,
        n_max_cust_filter: u32,
        n_filter_index: u32,
        lpstr_file: *mut u16,
        n_max_file: u32,
        lpstr_file_title: *mut u16,
        n_max_file_title: u32,
        lpstr_initial_dir: *const u16,
        lpstr_title: *const u16,
        flags: u32,
        n_file_offset: u16,
        n_file_extension: u16,
        lpstr_def_ext: *const u16,
        l_cust_data: isize,
        lpfn_hook: *const c_void,
        lp_template_name: *const u16,
        pv_reserved: *mut c_void,
        dw_reserved: u32,
        flags_ex: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetOpenFileNameW(lpofn: *mut OPENFILENAMEW) -> i32;
    }

    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;
    const OFN_EXPLORER: u32 = 0x0008_0000;

    /// Win32 ネイティブファイル選択ダイアログを直接呼び出します（PowerShell起動不要・数ミリ秒起動）
    pub fn show_open_file_dialog() -> Option<String> {
        let filter: Vec<u16> =
            "Markdown & Text Files (*.md;*.markdown;*.mdown;*.mkd;*.txt)\0*.md;*.markdown;*.mdown;*.mkd;*.txt\0All Files (*.*)\0*.*\0\0"
                .encode_utf16()
                .collect();
        let title: Vec<u16> = "Markdownファイルを開く\0".encode_utf16().collect();
        let mut file_buf: Vec<u16> = vec![0u16; 32_768];

        let mut ofn = OPENFILENAMEW {
            l_struct_size: std::mem::size_of::<OPENFILENAMEW>() as u32,
            hwnd_owner: ptr::null_mut(),
            h_instance: ptr::null_mut(),
            lpstr_filter: filter.as_ptr(),
            lpstr_custom_filter: ptr::null_mut(),
            n_max_cust_filter: 0,
            n_filter_index: 1,
            lpstr_file: file_buf.as_mut_ptr(),
            n_max_file: file_buf.len() as u32,
            lpstr_file_title: ptr::null_mut(),
            n_max_file_title: 0,
            lpstr_initial_dir: ptr::null(),
            lpstr_title: title.as_ptr(),
            flags: OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER,
            n_file_offset: 0,
            n_file_extension: 0,
            lpstr_def_ext: ptr::null(),
            l_cust_data: 0,
            lpfn_hook: ptr::null(),
            lp_template_name: ptr::null(),
            pv_reserved: ptr::null_mut(),
            dw_reserved: 0,
            flags_ex: 0,
        };

        let ok = unsafe { GetOpenFileNameW(&mut ofn) };
        if ok != 0 {
            let end = file_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(file_buf.len());
            if end > 0 {
                let path = OsString::from_wide(&file_buf[..end])
                    .to_string_lossy()
                    .to_string();
                if !path.is_empty() && std::path::Path::new(&path).exists() {
                    return Some(path);
                }
            }
        }
        None
    }
}

/// OSネイティブのファイル選択ダイアログを非同期スレッドで開き、選択されたファイルパスを返します。
#[tauri::command]
async fn open_file_dialog() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            win_dialog::show_open_file_dialog()
        }
        #[cfg(target_os = "macos")]
        {
            use std::process::Command;
            let script = r#"POSIX path of (choose file with prompt "Markdownファイルを開く" of type {"md", "markdown", "mdown", "mkd", "txt", "public.plain-text"})"#;
            let output = Command::new("osascript")
                .args(["-e", script])
                .output()
                .ok()?;
            if output.status.success() {
                let path_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !path_str.is_empty() && Path::new(&path_str).exists() {
                    return Some(path_str);
                }
            }
            None
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            None
        }
    })
    .await
    .ok()
    .flatten()
}

/// アプリ起動時に渡された未処理のファイルパス一覧を取得してキューを空にします。
#[tauri::command]
fn get_pending_files(state: State<'_, PendingFilesState>) -> Vec<String> {
    if let Ok(mut guard) = state.0.lock() {
        std::mem::take(&mut *guard)
    } else {
        Vec::new()
    }
}

/// 互換用: アプリ起動時の初期ファイルパスを1件取得します。
#[tauri::command]
fn get_initial_file(state: State<'_, PendingFilesState>) -> Option<String> {
    if let Ok(mut guard) = state.0.lock() {
        if !guard.is_empty() {
            Some(guard.remove(0))
        } else {
            None
        }
    } else {
        None
    }
}

/// 指定パスのMarkdownファイルを非同期スレッドで読み込み、
/// パース・構文ハイライト・TOC抽出・統計計算までを1ショットで完了して返却します。
#[tauri::command]
async fn open_and_render_markdown(path: String) -> Result<LoadedDocumentPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if !p.exists() {
            return Err(format!("File not found: {}", path));
        }

        let content = fs::read_to_string(p)
            .map_err(|e| format!("Failed to read file {}: {}", path, e))?;

        let file_name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "Untitled.md".to_string());

        let parent_dir = p
            .parent()
            .map(|d| d.to_string_lossy().to_string())
            .unwrap_or_default();

        let last_modified = fs::metadata(p)
            .and_then(|m| m.modified())
            .map(|t| t.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64)
            .unwrap_or(0);

        let rendered = render_markdown_full(
            &content,
            if parent_dir.is_empty() {
                None
            } else {
                Some(parent_dir.as_str())
            },
        );

        Ok(LoadedDocumentPayload {
            path,
            file_name,
            parent_dir,
            last_modified,
            rendered,
        })
    })
    .await
    .map_err(|e| format!("Failed to join background render task: {}", e))?
}

/// メモリ上のMarkdown文字列（サンプル文書やファイルドロップ等）を非同期でレンダリングします。
#[tauri::command]
async fn render_markdown_document(
    content: String,
    base_dir: Option<String>,
) -> Result<RenderedDocument, String> {
    tauri::async_runtime::spawn_blocking(move || {
        render_markdown_full(&content, base_dir.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to join background render task: {}", e))
}

/// 互換用: 指定されたパスのMarkdownファイルを読み込み、内容・ファイル名・親ディレクトリ・更新日時を返します。
#[tauri::command]
async fn read_markdown_file(path: String) -> Result<FilePayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if !p.exists() {
            return Err(format!("File not found: {}", path));
        }

        let content = fs::read_to_string(p)
            .map_err(|e| format!("Failed to read file {}: {}", path, e))?;

        let file_name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "Untitled.md".to_string());

        let parent_dir = p
            .parent()
            .map(|d| d.to_string_lossy().to_string())
            .unwrap_or_default();

        let last_modified = fs::metadata(p)
            .and_then(|m| m.modified())
            .map(|t| t.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64)
            .unwrap_or(0);

        Ok(FilePayload {
            content,
            path,
            file_name,
            parent_dir,
            last_modified,
        })
    })
    .await
    .map_err(|e| format!("Failed to join background read task: {}", e))?
}

/// ファイルパスからMIMEタイプを判定（サードパーティクレート不使用・標準Rust実装）
fn guess_mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("pdf") => "application/pdf",
        Some("txt") | Some("md") | Some("markdown") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// カスタムプロトコル `mdasset://` で配信を許可する安全な画像・メディア拡張子判定
fn is_allowed_asset_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "svg" | "webp" | "bmp" | "ico" | "avif")
    )
}

/// パーセントエンコード（RFC 3986 unreserved 以外を %XX 化）
fn percent_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len() + 16);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

/// パーセントデコード（%XX をUTF-8バイト列に復元）
fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// OSに応じた `mdasset` カスタムプロトコルURLを構築
fn build_mdasset_url(abs_path: &str) -> String {
    let encoded = percent_encode(abs_path);
    #[cfg(target_os = "windows")]
    {
        format!("http://mdasset.localhost/?path={}", encoded)
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("mdasset://localhost/?path={}", encoded)
    }
}

/// Windows の UNC プレフィックス (`\\?\`) を除去した正規化パス文字列を返す
fn normalize_canonical_path(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(target_os = "windows")]
    {
        s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        s
    }
}

/// 画像パスがローカル参照であれば `mdasset` カスタムプロトコルURLへ解決します
fn resolve_image_src(src: &str, base_dir: Option<&str>) -> String {
    let trimmed = src.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("data:")
        || trimmed.starts_with("blob:")
        || trimmed.starts_with("mdasset://")
        || trimmed.starts_with('#')
    {
        return trimmed.to_string();
    }

    // URLエンコードされたローカルパス（例: `my%20image.png`）にも対応
    let decoded_src = percent_decode(trimmed).unwrap_or_else(|| trimmed.to_string());
    let mut path = PathBuf::from(&decoded_src);
    if !path.is_absolute() {
        if let Some(base) = base_dir {
            if !base.is_empty() {
                path = Path::new(base).join(path);
            }
        }
    }

    if let Ok(canon) = path.canonicalize() {
        if canon.is_file() && is_allowed_asset_extension(&canon) {
            return build_mdasset_url(&normalize_canonical_path(&canon));
        }
    }

    trimmed.to_string()
}

/// フロントエンドの `<img src="...">` 生HTMLフォールバック向けURL解決コマンド
#[tauri::command]
fn resolve_local_asset_url(asset_path: String, base_dir: Option<String>) -> String {
    resolve_image_src(&asset_path, base_dir.as_deref())
}

/// バイト列をBase64文字列にエンコード（サードパーティクレート不使用・標準Rust実装）
fn encode_base64(bytes: &[u8]) -> String {
    const CHARSET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        out.push(CHARSET[(b0 >> 2) as usize] as char);
        out.push(CHARSET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(CHARSET[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(CHARSET[(b2 & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// 互換用: ローカル画像やアセットファイルを読み込み Data URL (Base64) に変換して返します。
#[tauri::command]
async fn read_local_asset(asset_path: String, base_dir: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut path = PathBuf::from(&asset_path);

        if !path.is_absolute() {
            if let Some(base) = base_dir {
                path = Path::new(&base).join(path);
            }
        }

        let clean_path = path.canonicalize().unwrap_or(path.clone());

        if !clean_path.exists() {
            return Err(format!("Asset not found: {}", clean_path.display()));
        }

        let bytes = fs::read(&clean_path)
            .map_err(|e| format!("Failed to read asset {}: {}", clean_path.display(), e))?;

        let mime = guess_mime_type(&clean_path);
        let base64_data = encode_base64(&bytes);
        Ok(format!("data:{};base64,{}", mime, base64_data))
    })
    .await
    .map_err(|e| format!("Failed to join asset task: {}", e))?
}

/// 指定されたMarkdownファイルの変更監視（ホットリロード）を開始・追加します。
#[tauri::command]
fn start_watch_file(
    app: AppHandle,
    state: State<'_, WatcherState>,
    path: String,
) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("File does not exist to watch: {}", path));
    }

    let mut paths_guard = state.watching_paths.lock().map_err(|e| e.to_string())?;
    paths_guard.insert(path);

    if !state.is_running.swap(true, Ordering::SeqCst) {
        let is_running = Arc::clone(&state.is_running);
        let watching_paths = Arc::clone(&state.watching_paths);
        let app_handle = app.clone();

        thread::spawn(move || {
            let mut last_modified_map: HashMap<String, u64> = HashMap::new();
            let mut path_buffer: Vec<String> = Vec::new();

            while is_running.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(500));

                path_buffer.clear();
                if let Ok(guard) = watching_paths.lock() {
                    if guard.is_empty() {
                        continue;
                    }
                    path_buffer.extend(guard.iter().cloned());
                } else {
                    continue;
                }

                for file_path in &path_buffer {
                    let p = Path::new(file_path);
                    if let Ok(meta) = fs::metadata(p) {
                        if let Ok(mod_time) = meta.modified() {
                            let mod_millis = mod_time
                                .duration_since(UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_millis() as u64;

                            if let Some(&prev_mod) = last_modified_map.get(file_path) {
                                if mod_millis > prev_mod {
                                    last_modified_map.insert(file_path.clone(), mod_millis);
                                    let _ = app_handle.emit("file-changed", file_path);
                                }
                            } else {
                                last_modified_map.insert(file_path.clone(), mod_millis);
                            }
                        }
                    }
                }
            }
        });
    }

    Ok(())
}

/// 指定されたファイルの変更監視を解除します。
#[tauri::command]
fn unwatch_file(state: State<'_, WatcherState>, path: String) -> Result<(), String> {
    let mut paths_guard = state.watching_paths.lock().map_err(|e| e.to_string())?;
    paths_guard.remove(&path);

    if paths_guard.is_empty() {
        state.is_running.store(false, Ordering::SeqCst);
    }

    Ok(())
}

/// すべてのファイル監視を停止します。
#[tauri::command]
fn stop_watch_file(state: State<'_, WatcherState>) -> Result<(), String> {
    state.is_running.store(false, Ordering::SeqCst);
    let mut paths_guard = state.watching_paths.lock().map_err(|e| e.to_string())?;
    paths_guard.clear();

    Ok(())
}

/// コマンドライン引数からファイルパスを抽出するヘルパー関数
fn extract_target_file_from_args(args: &[String]) -> Option<String> {
    for arg in args.iter().skip(1) {
        let p = Path::new(arg);
        if p.is_file() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

#[cfg(target_os = "windows")]
mod win_cursor {
    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    pub struct POINT {
        pub x: i32,
        pub y: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        pub fn GetCursorPos(lpPoint: *mut POINT) -> i32;
    }

    /// 起動時のマウスカーソル座標を取得します
    pub fn get_cursor_pos() -> Option<(i32, i32)> {
        let mut pt = POINT { x: 0, y: 0 };
        unsafe {
            if GetCursorPos(&mut pt) != 0 {
                Some((pt.x, pt.y))
            } else {
                None
            }
        }
    }
}

/// ファイルオープン要求を処理し、保留キューへの追加とフロントエンドへのイベント送信を行います
fn notify_file_opened(app: &AppHandle, path: &str) {
    let p = Path::new(path);
    if !p.exists() {
        return;
    }
    let abs_path = match p.canonicalize() {
        Ok(canon) => normalize_canonical_path(&canon),
        Err(_) => path.to_string(),
    };

    if let Some(state) = app.try_state::<PendingFilesState>() {
        if let Ok(mut guard) = state.0.lock() {
            if !guard.contains(&abs_path) {
                guard.push(abs_path.clone());
            }
        }
    }
    let _ = app.emit("open-file-requested", &abs_path);

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Tauri アプリケーションの初期化と起動
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = env::args().collect();
    let initial_pending = match extract_target_file_from_args(&args) {
        Some(path) => vec![path],
        None => Vec::new(),
    };
    let pending_state = PendingFilesState(Arc::new(Mutex::new(initial_pending)));

    let app = tauri::Builder::default()
        .manage(WatcherState::default())
        .manage(pending_state)
        .register_uri_scheme_protocol("mdasset", |_ctx, request| {
            let query = request.uri().query().unwrap_or("");
            let encoded_path = query
                .split('&')
                .find_map(|pair| pair.strip_prefix("path="));

            let Some(encoded_path) = encoded_path else {
                return tauri::http::Response::builder()
                    .status(400)
                    .body(Vec::new())
                    .unwrap();
            };

            let Some(decoded_path) = percent_decode(encoded_path) else {
                return tauri::http::Response::builder()
                    .status(400)
                    .body(Vec::new())
                    .unwrap();
            };

            let candidate = PathBuf::from(&decoded_path);
            let Ok(canonical) = candidate.canonicalize() else {
                return tauri::http::Response::builder()
                    .status(404)
                    .body(Vec::new())
                    .unwrap();
            };

            if !canonical.is_file() || !is_allowed_asset_extension(&canonical) {
                return tauri::http::Response::builder()
                    .status(403)
                    .body(Vec::new())
                    .unwrap();
            }

            match fs::read(&canonical) {
                Ok(bytes) => {
                    let mime = guess_mime_type(&canonical);
                    tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Cache-Control", "private, max-age=300")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap()
                }
                Err(_) => tauri::http::Response::builder()
                    .status(404)
                    .body(Vec::new())
                    .unwrap(),
            }
        })
        .setup(|app| {
            // バックグラウンドで syntect 構文定義を事前展開し、初回ファイル表示時の遅延スパイクを解消
            thread::spawn(|| {
                let _ = &*SYNTAX_SET;
            });

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                {
                    if let Some((cx, cy)) = win_cursor::get_cursor_pos() {
                        if let Ok(monitors) = window.available_monitors() {
                            let target_monitor = monitors.into_iter().find(|m| {
                                let pos = m.position();
                                let size = m.size();
                                cx >= pos.x
                                    && cx < pos.x + size.width as i32
                                    && cy >= pos.y
                                    && cy < pos.y + size.height as i32
                            });

                            if let Some(monitor) = target_monitor {
                                let m_pos = monitor.position();
                                let m_size = monitor.size();
                                let win_size = window
                                    .outer_size()
                                    .unwrap_or(tauri::PhysicalSize::new(1100, 750));

                                let x = m_pos.x
                                    + ((m_size.width as i32 - win_size.width as i32) / 2).max(0);
                                let y = m_pos.y
                                    + ((m_size.height as i32 - win_size.height as i32) / 2).max(0);

                                let _ = window.set_position(tauri::Position::Physical(
                                    tauri::PhysicalPosition::new(x, y),
                                ));
                            } else {
                                let _ = window.center();
                            }
                        }
                    } else {
                        let _ = window.center();
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = window.center();
                }

                let _ = window.show();
                let _ = window.set_focus();
            }
            Ok(())
        })
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(file_path) = extract_target_file_from_args(&args) {
                notify_file_opened(app, &file_path);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            open_file_dialog,
            get_initial_file,
            get_pending_files,
            open_and_render_markdown,
            render_markdown_document,
            resolve_local_asset_url,
            read_markdown_file,
            read_local_asset,
            start_watch_file,
            unwatch_file,
            stop_watch_file,
            render_markdown
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app_handle, _event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = _event {
            for url in urls {
                if let Ok(file_path) = url.to_file_path() {
                    let path_str = file_path.to_string_lossy().to_string();
                    notify_file_opened(_app_handle, &path_str);
                }
            }
        }
    });
}

/// HTML特殊文字のエスケープ
fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 見出しテキストから一意なスラッグIDを生成（英数字・日本語対応）
fn generate_heading_slug(raw_text: &str, used_slugs: &mut HashMap<String, usize>, index: usize) -> String {
    let mut slug = String::with_capacity(raw_text.len());
    let mut prev_hyphen = false;

    for ch in raw_text.trim().chars() {
        for lower in ch.to_lowercase() {
            let is_cjk = matches!(lower as u32,
                0x3040..=0x309F | // ひらがな
                0x30A0..=0x30FF | // カタカナ
                0x4E00..=0x9FFF   // 漢字
            );
            if lower.is_alphanumeric() || lower == '_' || is_cjk {
                slug.push(lower);
                prev_hyphen = false;
            } else if lower.is_whitespace() || lower == '-' {
                if !slug.is_empty() && !prev_hyphen {
                    slug.push('-');
                    prev_hyphen = true;
                }
            }
        }
    }

    while slug.ends_with('-') {
        slug.pop();
    }

    let base = if slug.is_empty() {
        format!("heading-auto-{}", index + 1)
    } else {
        slug
    };

    let count = used_slugs.entry(base.clone()).or_insert(0);
    let final_slug = if *count == 0 {
        base
    } else {
        format!("{}-{}", base, *count)
    };
    *count += 1;
    final_slug
}

/// ドキュメントの文字数・単語数・行数・バイトサイズを1パスで集計（ゼロアロケーション）
pub fn compute_document_stats(content: &str) -> DocumentStats {
    let size_bytes = content.len();
    let mut line_count = if size_bytes > 0 { 1 } else { 0 };
    let mut word_count = 0usize;
    let mut char_count = 0usize;
    let mut in_word = false;

    for ch in content.chars() {
        char_count += 1;
        if ch == '\n' {
            line_count += 1;
        }
        if ch.is_whitespace() {
            if in_word {
                word_count += 1;
                in_word = false;
            }
        } else {
            in_word = true;
        }
    }
    if in_word {
        word_count += 1;
    }

    DocumentStats {
        size_bytes,
        word_count,
        char_count,
        line_count,
    }
}

/// GitHub Alert 種別ごとのヘッダーHTML（アイコンSVGは既存UIと同一）
fn build_alert_opening_html(kind: pulldown_cmark::BlockQuoteKind) -> &'static str {
    use pulldown_cmark::BlockQuoteKind;
    match kind {
        BlockQuoteKind::Note => {
            r#"<div class="markdown-alert markdown-alert-note"><div class="alert-title"><svg width="16" height="16" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg><span>Note</span></div><div>"#
        }
        BlockQuoteKind::Tip => {
            r#"<div class="markdown-alert markdown-alert-tip"><div class="alert-title"><svg width="16" height="16" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg><span>Tip</span></div><div>"#
        }
        BlockQuoteKind::Important => {
            r#"<div class="markdown-alert markdown-alert-important"><div class="alert-title"><svg width="16" height="16" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg><span>Important</span></div><div>"#
        }
        BlockQuoteKind::Warning => {
            r#"<div class="markdown-alert markdown-alert-warning"><div class="alert-title"><svg width="16" height="16" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/></svg><span>Warning</span></div><div>"#
        }
        BlockQuoteKind::Caution => {
            r#"<div class="markdown-alert markdown-alert-caution"><div class="alert-title"><svg width="16" height="16" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 3z"/></svg><span>Caution</span></div><div>"#
        }
    }
}

/// コピーアイコンSVG（既存 CodeBlock.tsx の icons.tsx と同一デザイン）
const COPY_ICON_SVG: &str = r#"<svg width="13" height="13" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>"#;

/// pulldown-cmark + syntect により、HTML・TOC・統計・遅延ロードフラグを1パスで生成するコア関数
pub fn render_markdown_full(content: &str, base_dir: Option<&str>) -> RenderedDocument {
    use pulldown_cmark::{
        html, CodeBlockKind, CowStr, Event, HeadingLevel, Options, Parser, Tag, TagEnd,
    };

    let stats = compute_document_stats(content);

    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_MATH);
    options.insert(Options::ENABLE_HEADING_ATTRIBUTES);
    options.insert(Options::ENABLE_GFM);

    let parser = Parser::new_ext(content, options);

    let mut in_code_block = false;
    let mut code_lang = String::new();
    let mut code_buffer = String::new();

    // 見出しバッファリング（スラッグID自動付与 & TOC抽出用）
    let mut in_heading = false;
    let mut heading_level: u8 = 1;
    let mut heading_explicit_id: Option<String> = None;
    let mut heading_classes: Vec<CowStr<'_>> = Vec::new();
    let mut heading_attrs: Vec<(CowStr<'_>, Option<CowStr<'_>>)> = Vec::new();
    let mut heading_text = String::new();
    let mut heading_events: Vec<Event<'_>> = Vec::new();

    // 画像バッファリング（loading="lazy" & ローカルプロトコルURL解決用）
    let mut in_image = false;
    let mut image_url = String::new();
    let mut image_title = String::new();
    let mut image_alt = String::new();

    // BlockQuote / Alert ネスト管理（true = GitHub Alert）
    let mut blockquote_stack: Vec<bool> = Vec::new();

    let mut toc: Vec<TocItem> = Vec::new();
    let mut used_slugs: HashMap<String, usize> = HashMap::new();
    let mut has_math = false;
    let mut has_mermaid = false;
    let mut events: Vec<Event<'_>> = Vec::with_capacity(content.len() / 16 + 64);

    for event in parser {
        // コードブロック収集中
        if in_code_block {
            match event {
                Event::End(TagEnd::CodeBlock) => {
                    in_code_block = false;
                    let trimmed_lang = code_lang
                        .split_whitespace()
                        .next()
                        .unwrap_or("")
                        .to_lowercase();

                    if trimmed_lang == "mermaid" {
                        has_mermaid = true;
                        let escaped_code = escape_html(&code_buffer);
                        let html = format!(
                            "<div class=\"mermaid-wrapper\" data-mermaid=\"pending\"><pre><code class=\"language-mermaid\">{}</code></pre></div>\n",
                            escaped_code
                        );
                        events.push(Event::Html(CowStr::Boxed(html.into_boxed_str())));
                    } else {
                        let syntax = if trimmed_lang.is_empty() {
                            SYNTAX_SET.find_syntax_plain_text()
                        } else {
                            SYNTAX_SET
                                .find_syntax_by_token(&trimmed_lang)
                                .unwrap_or_else(|| SYNTAX_SET.find_syntax_plain_text())
                        };

                        let mut generator = ClassedHTMLGenerator::new_with_class_style(
                            syntax,
                            &SYNTAX_SET,
                            ClassStyle::Spaced,
                        );

                        for line in LinesWithEndings::from(&code_buffer) {
                            let _ = generator.parse_html_for_line_which_includes_newline(line);
                        }

                        let highlighted_inner = generator.finalize();
                        let display_lang = if trimmed_lang.is_empty() {
                            "text".to_string()
                        } else {
                            escape_html(&trimmed_lang)
                        };
                        let lang_class = if trimmed_lang.is_empty() {
                            String::new()
                        } else {
                            format!(" class=\"language-{}\"", escape_html(&trimmed_lang))
                        };

                        let html = format!(
                            "<div class=\"code-block-wrapper\"><div class=\"code-block-header\"><span>{}</span><button type=\"button\" class=\"code-copy-btn\" title=\"コードをコピー\">{}<span>コピー</span></button></div><pre><code{}>{}</code></pre></div>\n",
                            display_lang, COPY_ICON_SVG, lang_class, highlighted_inner
                        );
                        events.push(Event::Html(CowStr::Boxed(html.into_boxed_str())));
                    }
                }
                Event::Text(text) => {
                    code_buffer.push_str(&text);
                }
                _ => {}
            }
            continue;
        }

        // 画像要素の alt テキスト収集中
        if in_image {
            match event {
                Event::End(TagEnd::Image) => {
                    in_image = false;
                    let resolved_url = resolve_image_src(&image_url, base_dir);
                    let title_attr = if image_title.is_empty() {
                        String::new()
                    } else {
                        format!(" title=\"{}\"", escape_html(&image_title))
                    };
                    let img_html = format!(
                        "<img src=\"{}\" alt=\"{}\"{} loading=\"lazy\" decoding=\"async\" />",
                        escape_html(&resolved_url),
                        escape_html(&image_alt),
                        title_attr
                    );
                    let target = if in_heading { &mut heading_events } else { &mut events };
                    target.push(Event::Html(CowStr::Boxed(img_html.into_boxed_str())));
                }
                Event::Text(text) | Event::Code(text) => {
                    image_alt.push_str(&text);
                    if in_heading {
                        heading_text.push_str(&text);
                    }
                }
                Event::SoftBreak | Event::HardBreak => {
                    image_alt.push(' ');
                }
                _ => {}
            }
            continue;
        }

        // 見出し内のインライン要素収集中
        if in_heading {
            match event {
                Event::End(TagEnd::Heading(level_enum)) => {
                    in_heading = false;
                    let final_id = match heading_explicit_id.take() {
                        Some(explicit) if !explicit.is_empty() => {
                            *used_slugs.entry(explicit.clone()).or_insert(0) += 1;
                            explicit
                        }
                        _ => generate_heading_slug(&heading_text, &mut used_slugs, toc.len()),
                    };

                    let clean_title = heading_text.trim().to_string();
                    let display_title = if clean_title.is_empty() {
                        format!("セクション {}", toc.len() + 1)
                    } else {
                        clean_title
                    };

                    toc.push(TocItem {
                        id: final_id.clone(),
                        text: display_title,
                        level: heading_level,
                    });

                    events.push(Event::Start(Tag::Heading {
                        level: level_enum,
                        id: Some(CowStr::Boxed(final_id.into_boxed_str())),
                        classes: std::mem::take(&mut heading_classes),
                        attrs: std::mem::take(&mut heading_attrs),
                    }));
                    events.append(&mut heading_events);
                    events.push(Event::End(TagEnd::Heading(level_enum)));
                }
                Event::Start(Tag::Image {
                    dest_url, title, ..
                }) => {
                    in_image = true;
                    image_url = dest_url.to_string();
                    image_title = title.to_string();
                    image_alt.clear();
                }
                Event::Text(ref text) | Event::Code(ref text) => {
                    heading_text.push_str(text);
                    heading_events.push(event);
                }
                Event::InlineMath(ref math) => {
                    has_math = true;
                    heading_text.push_str(math);
                    heading_events.push(event);
                }
                Event::DisplayMath(ref math) => {
                    has_math = true;
                    heading_text.push_str(math);
                    heading_events.push(event);
                }
                other => {
                    heading_events.push(other);
                }
            }
            continue;
        }

        match event {
            Event::Start(Tag::CodeBlock(kind)) => {
                in_code_block = true;
                code_buffer.clear();
                code_lang = match kind {
                    CodeBlockKind::Fenced(lang) => lang.to_string(),
                    CodeBlockKind::Indented => String::new(),
                };
            }
            Event::Start(Tag::Heading {
                level,
                id,
                classes,
                attrs,
            }) => {
                in_heading = true;
                heading_level = match level {
                    HeadingLevel::H1 => 1,
                    HeadingLevel::H2 => 2,
                    HeadingLevel::H3 => 3,
                    HeadingLevel::H4 => 4,
                    HeadingLevel::H5 => 5,
                    HeadingLevel::H6 => 6,
                };
                heading_explicit_id = id.map(|s| s.to_string());
                heading_classes = classes;
                heading_attrs = attrs;
                heading_text.clear();
                heading_events.clear();
            }
            Event::Start(Tag::Image {
                dest_url, title, ..
            }) => {
                in_image = true;
                image_url = dest_url.to_string();
                image_title = title.to_string();
                image_alt.clear();
            }
            Event::Start(Tag::BlockQuote(Some(kind))) => {
                blockquote_stack.push(true);
                events.push(Event::Html(CowStr::Borrowed(build_alert_opening_html(kind))));
            }
            Event::Start(Tag::BlockQuote(None)) => {
                blockquote_stack.push(false);
                events.push(Event::Start(Tag::BlockQuote(None)));
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                if blockquote_stack.pop() == Some(true) {
                    events.push(Event::Html(CowStr::Borrowed("</div></div>\n")));
                } else {
                    events.push(Event::End(TagEnd::BlockQuote(None)));
                }
            }
            Event::InlineMath(_) | Event::DisplayMath(_) => {
                has_math = true;
                events.push(event);
            }
            other => {
                events.push(other);
            }
        }
    }

    let mut html_output = String::with_capacity(content.len() * 2);
    html::push_html(&mut html_output, events.into_iter());

    RenderedDocument {
        html: html_output,
        toc,
        stats,
        has_math,
        has_mermaid,
    }
}

/// 互換用: Markdown を HTML 文字列に変換するコア関数
pub fn parse_markdown_to_html(content: &str) -> String {
    render_markdown_full(content, None).html
}

/// 互換用: フロントエンドから呼び出される非同期 Tauri コマンド
#[tauri::command]
async fn render_markdown(content: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || parse_markdown_to_html(&content))
        .await
        .map_err(|e| format!("Failed to join render task: {}", e))
}
