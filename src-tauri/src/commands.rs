use crate::window_size::{resolve_window_size, FILE_INFO_WINDOW_PRESET, URL_CONTENT_WINDOW_PRESET};
use tauri::{Manager, State};

use crate::database::{
    clear_persisted_request_logs as db_clear_request_logs,
    file_exists as db_file_exists,
    get_username as db_get_username,
    load_persisted_request_logs as db_load_request_logs,
};
use crate::logger::{RequestLog, RequestLogger};
use crate::types::ServerState;
use base64::{engine::general_purpose, Engine as _};
use jieba_rs::Jieba;
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::process::Command;
#[cfg(target_os = "windows")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use urlencoding;

static JIEBA: OnceLock<Jieba> = OnceLock::new();

/// macOS 原地更新只能替换 `.app` 包；`tauri:dev` 的 debug 二进制会误把 `target/debug` 整目录当目标。
#[tauri::command]
pub fn can_native_updater_install() -> bool {
    #[cfg(target_os = "macos")]
    {
        std::env::current_exe()
            .ok()
            .map(|p| p.to_string_lossy().contains(".app/Contents/MacOS"))
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// 清除 macOS 隔离属性。未公证的 adhoc 签名 App 带 quarantine 时，系统会误报「已损坏」。
/// 若 path 为 .dmg 且内容实际是 gzip（.app.tar.gz 误命名），则返回错误，避免打开时报「已损坏」。
#[tauri::command]
pub fn clear_macos_quarantine(path: String) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("path 为空".into());
    }

    if path.to_lowercase().ends_with(".dmg") {
        let mut file = File::open(&path).map_err(|e| format!("无法打开文件: {e}"))?;
        let mut magic = [0u8; 2];
        use std::io::Read;
        file.read_exact(&mut magic)
            .map_err(|e| format!("无法读取文件头: {e}"))?;
        if magic == [0x1f, 0x8b] {
            return Err(
                "下载到的不是 DMG（实际是 .tar.gz 更新包）。请使用应用内更新，或更换为真正的 .dmg 下载地址。"
                    .into(),
            );
        }
    }

    #[cfg(target_os = "macos")]
    {
        let status = Command::new("xattr")
            .args(["-cr", &path])
            .status()
            .map_err(|e| format!("xattr 执行失败: {e}"))?;
        if !status.success() {
            return Err(format!("xattr 退出码: {:?}", status.code()));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn segment_text(text: String) -> Vec<String> {
    let jieba = JIEBA.get_or_init(Jieba::new);
    // 使用搜索引擎模式分词，对应 python 的 jieba.cut_for_search
    let words = jieba.cut_for_search(&text, false);
    words.into_iter().map(|s| s.to_string()).collect()
}

#[cfg(target_os = "windows")]
static ELEVATION_FLAG: OnceLock<AtomicBool> = OnceLock::new();
#[cfg(target_os = "windows")]
fn elevation_requested() -> &'static AtomicBool {
    ELEVATION_FLAG.get_or_init(|| AtomicBool::new(false))
}

pub fn spawn_elevated_self() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let exe: PathBuf = std::env::current_exe().map_err(|e| format!("{}", e))?;
        let already = elevation_requested().swap(true, Ordering::SeqCst);
        if already {
            return Err("already_requested".to_string());
        }
        let status = runas::Command::new(exe)
            .arg("--elevated")
            .gui(true)
            .status()
            .map_err(|e| format!("{}", e))?;
        if !status.success() {
            return Err("elevation_failed".to_string());
        }
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    Err("unsupported_platform".to_string())
}

#[tauri::command]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
pub async fn fetch_image_as_base64(app: tauri::AppHandle, url: String) -> Result<String, String> {
    // --- 磁盘缓存 ---
    let cache_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())
        .map(|d| d.join("image_cache"))?;
    let _ = std::fs::create_dir_all(&cache_dir);

    // 用 URL 的哈希值作为文件名
    let mut hasher = DefaultHasher::new();
    url.hash(&mut hasher);
    let hash = hasher.finish();
    let cache_file = cache_dir.join(format!("{}.b64", hash));

    // 命中缓存直接返回
    if let Ok(cached) = std::fs::read_to_string(&cache_file) {
        if !cached.is_empty() {
            return Ok(cached);
        }
    }

    println!("🖼️ 开始获取图片: {}", url);

    // 尝试多种请求策略
    let strategies = vec![
        ("完整浏览器伪装", create_full_browser_request(&url)?),
        ("简化请求头", create_simple_request(&url)?),
        ("移动端伪装", create_mobile_request(&url)?),
    ];

    for (strategy_name, request) in strategies {
        println!("🔄 尝试策略: {}", strategy_name);

        match request.send().await {
            Ok(response) => {
                println!("📊 响应状态: {}", response.status());

                if response.status().is_success() {
                    match response.bytes().await {
                        Ok(bytes) => {
                            // 转换为base64
                            let base64_string = general_purpose::STANDARD.encode(&bytes);

                            // 检测图片类型
                            let content_type = detect_image_type(&bytes);
                            let data_url =
                                format!("data:{};base64,{}", content_type, base64_string);

                            println!(
                                "✅ 图片获取成功 ({}), 大小: {} bytes",
                                strategy_name,
                                bytes.len()
                            );
                            // 写入磁盘缓存
                            let _ = std::fs::write(&cache_file, &data_url);
                            return Ok(data_url);
                        }
                        Err(e) => {
                            println!("❌ 读取图片数据失败 ({}): {}", strategy_name, e);
                            continue;
                        }
                    }
                } else {
                    println!(
                        "❌ HTTP请求失败 ({}): {} {}",
                        strategy_name,
                        response.status(),
                        response.status().canonical_reason().unwrap_or("Unknown")
                    );
                    continue;
                }
            }
            Err(e) => {
                println!("❌ 网络请求失败 ({}): {}", strategy_name, e);
                continue;
            }
        }
    }

    Err("所有请求策略都失败了".to_string())
}

// 创建完整浏览器伪装请求
fn create_full_browser_request(url: &str) -> Result<reqwest::RequestBuilder, String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .cookie_store(true)
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| format!("创建HTTP客户端失败: {}", e))?;

    let parsed_url = url::Url::parse(url).map_err(|e| format!("URL解析失败: {}", e))?;
    let domain = parsed_url.host_str().unwrap_or("www.google.com");
    let referer = if domain.contains("chaoxing.com") {
        "https://mooc1-1.chaoxing.com/"
    } else if domain.contains("zhihuishu.com") {
        "https://www.zhihuishu.com/"
    } else {
        "https://www.google.com/"
    };

    Ok(client
        .get(url)
        .header(
            "Accept",
            "image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        )
        .header(
            "Accept-Language",
            "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6",
        )
        .header("Accept-Encoding", "gzip, deflate, br")
        .header("Cache-Control", "no-cache")
        .header("Pragma", "no-cache")
        .header(
            "Sec-Ch-Ua",
            "\"Not_A Brand\";v=\"8\", \"Chromium\";v=\"120\", \"Google Chrome\";v=\"120\"",
        )
        .header("Sec-Ch-Ua-Mobile", "?0")
        .header("Sec-Ch-Ua-Platform", "\"Windows\"")
        .header("Sec-Fetch-Dest", "image")
        .header("Sec-Fetch-Mode", "no-cors")
        .header("Sec-Fetch-Site", "cross-site")
        .header("Upgrade-Insecure-Requests", "1")
        .header("DNT", "1")
        .header("Connection", "keep-alive")
        .header("Referer", referer)
        .timeout(std::time::Duration::from_secs(30)))
}

// 创建简化请求
fn create_simple_request(url: &str) -> Result<reqwest::RequestBuilder, String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .build()
        .map_err(|e| format!("创建HTTP客户端失败: {}", e))?;

    Ok(client
        .get(url)
        .header("Accept", "image/*,*/*;q=0.8")
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .timeout(std::time::Duration::from_secs(30)))
}

// 创建移动端伪装请求
fn create_mobile_request(url: &str) -> Result<reqwest::RequestBuilder, String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
        .build()
        .map_err(|e| format!("创建HTTP客户端失败: {}", e))?;

    Ok(client
        .get(url)
        .header("Accept", "image/webp,image/apng,image/*,*/*;q=0.8")
        .header("Accept-Language", "zh-CN,zh-Hans;q=0.9")
        .header("Accept-Encoding", "gzip, deflate, br")
        .timeout(std::time::Duration::from_secs(30)))
}

// 检测图片类型
fn detect_image_type(bytes: &[u8]) -> &'static str {
    if bytes.len() < 4 {
        return "image/png"; // 默认类型
    }

    // PNG: 89 50 4E 47
    if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 {
        return "image/png";
    }

    // JPEG: FF D8 FF
    if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return "image/jpeg";
    }

    // GIF: 47 49 46 38
    if bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x38 {
        return "image/gif";
    }

    // WebP: 52 49 46 46 (RIFF) + WebP signature
    if bytes.len() >= 12
        && bytes[0] == 0x52
        && bytes[1] == 0x49
        && bytes[2] == 0x46
        && bytes[3] == 0x46
        && bytes[8] == 0x57
        && bytes[9] == 0x45
        && bytes[10] == 0x42
        && bytes[11] == 0x50
    {
        return "image/webp";
    }

    // BMP: 42 4D
    if bytes[0] == 0x42 && bytes[1] == 0x4D {
        return "image/bmp";
    }

    // 默认返回PNG
    "image/png"
}

#[tauri::command]
pub async fn open_url_content_window(
    app: tauri::AppHandle,
    questions: String,
    window_id: Option<String>,
) -> Result<String, String> {
    println!("🪟 创建URL内容处理窗口");

    // 使用传入的 windowId，或生成一个新的
    let window_id = window_id.unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .to_string()
    });

    // 先尝试关闭已存在的窗口
    if let Some(existing_window) = app.get_webview_window("url-content") {
        println!("🔄 发现已存在的窗口，尝试关闭");
        if let Err(e) = existing_window.close() {
            println!("⚠️ 关闭已存在窗口失败: {}", e);
        } else {
            println!("✅ 已关闭已存在的窗口");
            // 等待一小段时间确保窗口完全关闭
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        }
    }

    // 检测是否为开发环境
    let is_dev = cfg!(debug_assertions);

    // 根据环境选择不同的URL策略
    let window_url = if is_dev {
        // 开发环境：使用localhost
        format!(
            "http://localhost:51420/#/url-content?windowId={}&questions={}",
            window_id,
            urlencoding::encode(&questions)
        )
    } else {
        // 生产环境：使用tauri://localhost
        format!(
            "tauri://localhost/#/url-content?windowId={}&questions={}",
            window_id,
            urlencoding::encode(&questions)
        )
    };

    println!("🌐 窗口URL: {}", window_url);
    let window_size = resolve_window_size(&app, URL_CONTENT_WINDOW_PRESET);

    // 创建新窗口
    let window_builder = tauri::WebviewWindowBuilder::new(
        &app,
        "url-content", // 修改为与启动时一致的标签
        if is_dev {
            tauri::WebviewUrl::External(window_url.parse().unwrap())
        } else {
            tauri::WebviewUrl::App(
                format!(
                    "/#/url-content?windowId={}&questions={}",
                    window_id,
                    urlencoding::encode(&questions)
                )
                .into(),
            )
        },
    )
    .title("URL内容处理")
    .inner_size(window_size.width, window_size.height)
    .min_inner_size(window_size.min_width, window_size.min_height)
    .center()
    .resizable(true)
    .decorations(false) // 隐藏Windows自带的标题栏
    .always_on_top(false);

    let window = window_builder.build();

    match window {
        Ok(_) => {
            println!("✅ URL内容处理窗口创建成功");
            Ok("窗口创建成功".to_string())
        }
        Err(e) => {
            let error_msg = format!("创建窗口失败: {}", e);
            println!("❌ {}", error_msg);
            Err(error_msg)
        }
    }
}

#[tauri::command]
pub async fn open_text_window(
    app: tauri::AppHandle,
    title: String,
    text: String,
) -> Result<String, String> {
    if let Some(existing) = app.get_webview_window("file-info") {
        let _ = existing.close();
        tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;
    }

    let is_dev = cfg!(debug_assertions);
    let encoded_name = urlencoding::encode(&text);
    let window_url = if is_dev {
        format!("http://localhost:51420/#/file-info?name={}", encoded_name)
    } else {
        format!("tauri://localhost/#/file-info?name={}", encoded_name)
    };
    let window_size = resolve_window_size(&app, FILE_INFO_WINDOW_PRESET);

    let builder = tauri::WebviewWindowBuilder::new(
        &app,
        "file-info",
        if is_dev {
            let external: url::Url = window_url.parse::<url::Url>().map_err(|e| e.to_string())?;
            tauri::WebviewUrl::External(external)
        } else {
            tauri::WebviewUrl::App(format!("/#/file-info?name={}", encoded_name).into())
        },
    )
    .title(title)
    .inner_size(window_size.width, window_size.height)
    .min_inner_size(window_size.min_width, window_size.min_height)
    .center()
    .resizable(true)
    .decorations(false)
    .always_on_top(false);

    match builder.build() {
        Ok(_) => Ok("ok".to_string()),
        Err(e) => Err(format!("创建窗口失败: {}", e)),
    }
}

#[tauri::command]
pub async fn read_file_text(path: String) -> Result<String, String> {
    match fs::read_to_string(&path) {
        Ok(s) => Ok(s),
        Err(e) => Err(format!("读取文件失败: {}", e)),
    }
}

#[tauri::command]
pub async fn read_file_bytes(path: String) -> Result<String, String> {
    match fs::read(&path) {
        Ok(bytes) => Ok(general_purpose::STANDARD.encode(&bytes)),
        Err(e) => Err(format!("读取二进制失败: {}", e)),
    }
}

#[tauri::command]
pub fn create_directory(path: String) -> Result<String, String> {
    match fs::create_dir_all(&path) {
        Ok(_) => Ok(format!("Directory created: {}", path)),
        Err(e) => Err(format!("Failed to create directory: {}", e)),
    }
}

#[tauri::command]
pub fn get_username() -> Result<String, String> {
    db_get_username()
}

#[tauri::command]
pub fn file_exists(path: String) -> bool {
    db_file_exists(&path)
}

#[tauri::command]
pub async fn get_request_logs(state: State<'_, ServerState>) -> Result<Vec<RequestLog>, String> {
    collect_request_logs(&state.logger, db_load_request_logs)
}

fn collect_request_logs(
    logger: &RequestLogger,
    load_legacy_logs: impl FnOnce(Option<usize>) -> Result<Vec<RequestLog>, String>,
) -> Result<Vec<RequestLog>, String> {
    let mut logs = logger.get_logs();
    logs.reverse();

    let remaining = logger.max_logs().saturating_sub(logs.len());
    if remaining > 0 {
        match load_legacy_logs(Some(remaining)) {
            Ok(legacy_logs) => logs.extend(legacy_logs),
            Err(error) if logs.is_empty() => return Err(error),
            Err(error) => eprintln!("⚠️ 从 SQLite 读取旧版请求日志失败: {}", error),
        }
    }
    Ok(logs)
}

#[cfg(test)]
mod request_log_tests {
    use super::*;

    fn complete_request(logger: &RequestLogger, id: &str) {
        logger.log_request_complete(
            id.into(),
            "GET".into(),
            "/query".into(),
            200,
            10,
            Some("recorded response".into()),
        );
    }

    #[test]
    fn empty_legacy_table_keeps_current_request_details() {
        let logger = RequestLogger::new(3);
        complete_request(&logger, "first");
        complete_request(&logger, "second");

        let logs = collect_request_logs(&logger, |limit| {
            assert_eq!(limit, Some(1));
            Ok(vec![])
        })
        .unwrap();

        assert_eq!(logs[0].id, "second");
        assert_eq!(logs[0].response_body.as_deref(), Some("recorded response"));
        assert_eq!(logs[1].id, "first");
    }

    #[test]
    fn legacy_logs_supplement_current_requests() {
        let current = RequestLogger::new(2);
        let legacy = RequestLogger::new(1);
        complete_request(&legacy, "legacy");
        complete_request(&current, "current");

        let logs = collect_request_logs(&current, |_| Ok(legacy.get_logs())).unwrap();

        assert_eq!(logs[0].id, "current");
        assert_eq!(logs[1].id, "legacy");
    }
}

#[tauri::command]
pub async fn get_daily_request_counts() -> Result<Vec<(String, i64)>, String> {
    crate::database::get_daily_request_counts()
}


#[tauri::command]
pub async fn clear_request_logs(state: State<'_, ServerState>) -> Result<String, String> {
    db_clear_request_logs()?;
    state.logger.clear_logs();
    Ok("Request logs cleared successfully".to_string())
}

#[tauri::command]
pub async fn open_devtools(app: tauri::AppHandle) -> Result<String, String> {
    if let Some(window) = app.get_webview_window("main") {
        window.open_devtools();
        Ok("开发者工具已打开".to_string())
    } else {
        Err("无法找到主窗口".to_string())
    }
}

#[tauri::command]
pub fn request_admin_elevation(app: tauri::AppHandle) -> Result<String, String> {
    match spawn_elevated_self() {
        Ok(_) => {
            app.exit(0);
            Ok("ok".to_string())
        }
        Err(e) => Err(e),
    }
}

/// 获取 exe 同级目录
fn get_exe_dir() -> std::path::PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

/// 获取配置文件路径（exe 同级目录下的 config.json）
fn get_config_path() -> std::path::PathBuf {
    get_exe_dir().join("config.json")
}

/// 读取配置文件
#[tauri::command]
pub fn read_config() -> Result<String, String> {
    let path = get_config_path();
    if path.exists() {
        std::fs::read_to_string(&path).map_err(|e| e.to_string())
    } else {
        Ok(String::new())
    }
}

/// 写入配置文件
#[tauri::command]
pub fn write_config(content: String) -> Result<(), String> {
    let path = get_config_path();
    std::fs::write(&path, content).map_err(|e| e.to_string())
}

/// 读取模型配置文件
#[tauri::command]
pub fn read_model_config() -> Result<String, String> {
    let path = get_exe_dir().join("model_config.json");
    if path.exists() {
        std::fs::read_to_string(&path).map_err(|e| e.to_string())
    } else {
        Ok(String::new())
    }
}

/// 写入模型配置文件
#[tauri::command]
pub fn write_model_config(content: String) -> Result<(), String> {
    let path = get_exe_dir().join("model_config.json");
    std::fs::write(&path, content).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn open_cache_dir(app: tauri::AppHandle) -> Result<(), String> {
    let cache_dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(cache_dir.to_str().unwrap_or(""))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(cache_dir.to_str().unwrap_or(""))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(cache_dir.to_str().unwrap_or(""))
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[derive(Clone, serde::Serialize)]
pub struct SystemCjkFont {
    pub family: String,
    pub data: String,
}

static CJK_SYSTEM_FONT: OnceLock<SystemCjkFont> = OnceLock::new();

fn read_u16(data: &[u8], offset: usize) -> Result<u16, String> {
    data.get(offset..offset + 2)
        .and_then(|bytes| bytes.try_into().ok())
        .map(u16::from_be_bytes)
        .ok_or_else(|| "字体数据不完整".into())
}

fn read_u32(data: &[u8], offset: usize) -> Result<u32, String> {
    data.get(offset..offset + 4)
        .and_then(|bytes| bytes.try_into().ok())
        .map(u32::from_be_bytes)
        .ok_or_else(|| "字体数据不完整".into())
}

fn is_truetype_sfnt(tag: &[u8]) -> bool {
    tag == [0x00, 0x01, 0x00, 0x00] || tag == b"true"
}

fn extract_ttf_face(data: &[u8], index: usize) -> Result<Vec<u8>, String> {
    if data.len() < 12 {
        return Err("字体文件过小".into());
    }

    if &data[0..4] != b"ttcf" {
        if is_truetype_sfnt(&data[0..4]) {
            return Ok(data.to_vec());
        }
        return Err("不是可用的 TrueType 字体".into());
    }

    let num_fonts = read_u32(data, 8)? as usize;
    if index >= num_fonts {
        return Err("字体索引超出范围".into());
    }

    let sfnt_offset = read_u32(data, 12 + index * 4)? as usize;
    if sfnt_offset + 12 > data.len() {
        return Err("无效的字体集合偏移".into());
    }
    if !is_truetype_sfnt(&data[sfnt_offset..sfnt_offset + 4]) {
        return Err("该字重不是 TrueType".into());
    }

    let num_tables = read_u16(data, sfnt_offset + 4)? as usize;
    let table_dir_start = sfnt_offset + 12;
    let header_size = 12 + num_tables * 16;
    if table_dir_start + num_tables * 16 > data.len() {
        return Err("无效的表目录".into());
    }

    let mut out = Vec::new();
    out.extend_from_slice(&data[sfnt_offset..sfnt_offset + header_size]);

    let mut has_glyf = false;
    for i in 0..num_tables {
        let rec = table_dir_start + i * 16;
        let tag = &data[rec..rec + 4];
        if tag == b"glyf" {
            has_glyf = true;
        }
        let table_offset = read_u32(data, rec + 8)? as usize;
        let table_length = read_u32(data, rec + 12)? as usize;
        if table_offset.checked_add(table_length).map(|end| end > data.len()).unwrap_or(true) {
            return Err(format!("字体表 {} 越界", String::from_utf8_lossy(tag)));
        }

        let out_rec = 12 + i * 16;
        let current = out.len() as u32;
        out[out_rec + 8..out_rec + 12].copy_from_slice(&current.to_be_bytes());
        out.extend_from_slice(&data[table_offset..table_offset + table_length]);
        let pad = (4 - (table_length % 4)) % 4;
        out.extend(std::iter::repeat(0u8).take(pad));
    }

    if !has_glyf {
        return Err("字体没有 glyf 表".into());
    }
    Ok(out)
}

fn first_usable_ttf(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 4 {
        return Err("字体文件过小".into());
    }
    if &data[0..4] != b"ttcf" {
        return extract_ttf_face(data, 0);
    }

    let num_fonts = read_u32(data, 8)? as usize;
    let mut last_err = "字体集合中没有可用的 TrueType 字重".to_string();
    for index in 0..num_fonts {
        match extract_ttf_face(data, index) {
            Ok(ttf) => return Ok(ttf),
            Err(err) => last_err = err,
        }
    }
    Err(last_err)
}

fn cjk_font_candidates() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        return vec![
            PathBuf::from("/System/Library/Fonts/Supplemental/Songti.ttc"),
            PathBuf::from("/System/Library/Fonts/Supplemental/Arial Unicode.ttf"),
            PathBuf::from("/Library/Fonts/Arial Unicode.ttf"),
            PathBuf::from("/System/Library/Fonts/STHeiti Light.ttc"),
        ];
    }

    #[cfg(target_os = "windows")]
    {
        let fonts = std::env::var_os("WINDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join("Fonts");
        return ["simhei.ttf", "simkai.ttf", "simfang.ttf", "simsun.ttc", "msyh.ttf", "msyh.ttc"]
            .into_iter()
            .map(|name| fonts.join(name))
            .collect();
    }

    #[cfg(target_os = "linux")]
    {
        return [
            "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
            "/usr/share/fonts/truetype/droid/DroidSansFallback.ttf",
            "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
            "/usr/share/fonts/truetype/arphic/uming.ttc",
            "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect();
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Vec::new()
    }
}

fn load_cjk_system_font_inner() -> Result<SystemCjkFont, String> {
    let mut last_err = "未找到系统中文字体".to_string();
    for path in cjk_font_candidates() {
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) => {
                last_err = format!("读取 {} 失败: {err}", path.display());
                continue;
            }
        };
        match first_usable_ttf(&bytes) {
            Ok(ttf) => {
                println!(
                    "[zerror] PDF 使用系统字体: {} ({} bytes)",
                    path.display(),
                    ttf.len()
                );
                return Ok(SystemCjkFont {
                    family: "SystemCJK".into(),
                    data: general_purpose::STANDARD.encode(ttf),
                });
            }
            Err(err) => {
                last_err = format!("{}: {err}", path.display());
            }
        }
    }
    Err(last_err)
}

/// 读取系统自带的中文 TrueType 字体，供 PDF 导出嵌入。集合字体（.ttc）会抽出第一个可用字重。
#[tauri::command]
pub fn load_cjk_system_font() -> Result<SystemCjkFont, String> {
    if let Some(font) = CJK_SYSTEM_FONT.get() {
        return Ok(font.clone());
    }
    let font = load_cjk_system_font_inner()?;
    Ok(CJK_SYSTEM_FONT.get_or_init(|| font.clone()).clone())
}
