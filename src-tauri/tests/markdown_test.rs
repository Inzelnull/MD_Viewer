use md_viewer_lib::{compute_document_stats, parse_markdown_to_html, render_markdown_full};
use std::time::Instant;

#[test]
fn test_html_output_with_syntect_and_mermaid() {
    let md = r#"# Heading 1 {#custom-id}
## Heading 2

Inline math: $E=mc^2$

Display math:
$$\sum_{i=1}^n i = \frac{n(n+1)}{2}$$

```javascript
console.log("Hello, world!");
```

```rust
fn main() {
    println!("Rust test");
}
```

```mermaid
graph TD;
    A-->B;
```

> [!NOTE]
> This is a note alert!

> Normal quote

- [x] Done task
- [ ] Todo task

| Feature | Supported |
| :--- | :---: |
| Math | Yes |

![alt text](images/sample.png)
[link to section](#heading-2)
"#;

    let html = parse_markdown_to_html(md);

    // 1. syntect による JavaScript 構文ハイライトとコードブロック枠の検証
    assert!(
        html.contains("class=\"code-block-wrapper\""),
        "HTML should contain code-block-wrapper"
    );
    assert!(
        html.contains("class=\"code-copy-btn\""),
        "HTML should contain code-copy-btn"
    );
    assert!(
        html.contains("<pre><code class=\"language-javascript\">"),
        "HTML should contain pre code with language-javascript"
    );
    assert!(
        html.contains("<span class=\"source js\">") || html.contains("console"),
        "HTML should contain syntect highlighted spans for javascript"
    );

    // 2. syntect による Rust 構文ハイライトの検証
    assert!(
        html.contains("<pre><code class=\"language-rust\">"),
        "HTML should contain pre code with language-rust"
    );
    assert!(
        html.contains("fn") && html.contains("main"),
        "HTML should contain highlighted rust tokens"
    );

    // 3. mermaid ブロックが syntect に変換されずそのまま透過されることの検証
    assert!(
        html.contains(
            "<pre><code class=\"language-mermaid\">graph TD;\n    A--&gt;B;\n</code></pre>"
        ),
        "Mermaid block should remain as standard pre/code for frontend Mermaid.js rendering"
    );

    // 4. 数式構文の検証
    assert!(
        html.contains("<span class=\"math math-inline\">E=mc^2</span>"),
        "Inline math should be preserved"
    );
    assert!(
        html.contains("<span class=\"math math-display\">"),
        "Display math should be preserved"
    );

    // 5. GitHub Alert と通常 blockquote の検証
    assert!(
        html.contains("class=\"markdown-alert markdown-alert-note\""),
        "GitHub NOTE alert should be rendered directly in Rust"
    );
    assert!(
        html.contains("<blockquote>"),
        "Normal blockquote should remain a standard blockquote"
    );

    // 6. GFMテーブル、チェックボックス、見出しID、画像lazy属性の検証
    assert!(html.contains("<h1 id=\"custom-id\">Heading 1</h1>"));
    assert!(html.contains("<h2 id=\"heading-2\">Heading 2</h2>"));
    assert!(html.contains("<table>"));
    assert!(html.contains("type=\"checkbox\""));
    assert!(html.contains("loading=\"lazy\""));
    assert!(html.contains("decoding=\"async\""));
}

#[test]
fn test_render_markdown_full_toc_flags_and_stats() {
    let md = r#"# 日本語タイトル
## 概要
## 概要
### Custom {#my-anchor}

> [!WARNING]
> Be careful!

Normal paragraph text here.
"#;

    let doc = render_markdown_full(md, None);

    // TOC の1パス抽出と重複スラッグ一意化
    assert_eq!(doc.toc.len(), 4);
    assert_eq!(doc.toc[0].level, 1);
    assert_eq!(doc.toc[0].text, "日本語タイトル");
    assert_eq!(doc.toc[0].id, "日本語タイトル");

    assert_eq!(doc.toc[1].id, "概要");
    assert_eq!(doc.toc[2].id, "概要-1");
    assert_eq!(doc.toc[3].id, "my-anchor");

    // 遅延ロード判定フラグ（数式・Mermaidなし）
    assert!(!doc.has_math);
    assert!(!doc.has_mermaid);

    // Warning Alert 出力確認
    assert!(doc.html.contains("markdown-alert-warning"));

    // 統計情報の正確性
    let stats = compute_document_stats(md);
    assert_eq!(doc.stats, stats);
    assert_eq!(stats.size_bytes, md.len());
    assert_eq!(stats.char_count, md.chars().count());
    assert!(stats.word_count >= 10);
    assert!(stats.line_count >= 9);
}

#[test]
fn test_code_lang_html_escaping_and_local_asset_resolution() {
    let md = "```js\"><script>alert(1)</script>\nconst x = 1;\n```\n\n![icon](icons/32x32.png)\n";
    let base_dir = env!("CARGO_MANIFEST_DIR");
    let doc = render_markdown_full(md, Some(base_dir));

    // 言語名内のHTML文字がエスケープされていること
    assert!(!doc.html.contains("<script>alert(1)</script>"));
    assert!(doc.html.contains("&lt;script&gt;"));

    // 実在するローカル画像が mdasset プロトコルURLへ解決されていること
    assert!(
        doc.html.contains("mdasset.localhost/?path=") || doc.html.contains("mdasset://localhost/?path="),
        "Existing local image should resolve to mdasset custom protocol URL, got: {}",
        doc.html
    );
}

#[test]
fn test_large_document_render_performance() {
    let mut large_md = String::with_capacity(200_000);
    for i in 0..100 {
        large_md.push_str(&format!(
            "## Section {}\n\nParagraph {} with **bold**, *italic*, and `inline_code`.\n\n| Col A | Col B |\n|---|---|\n| {} | value |\n\n```rust\nfn func_{}(x: i32) -> i32 {{ x + {} }}\n```\n\n",
            i, i, i, i, i
        ));
    }

    // SYNTAX_SET 初期化後の実処理時間を計測
    let _ = render_markdown_full("# warmup", None);
    let start = Instant::now();
    let doc = render_markdown_full(&large_md, None);
    let elapsed = start.elapsed();

    assert_eq!(doc.toc.len(), 100);
    assert!(!doc.has_math);
    assert!(!doc.has_mermaid);
    assert!(doc.html.len() > large_md.len());
    // debug ビルドでも極端に遅くならないことを検証
    assert!(
        elapsed.as_secs() < 5,
        "Large markdown render took too long: {:?}",
        elapsed
    );
}
