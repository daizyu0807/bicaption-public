# BiCaption

macOS 即時雙語字幕、會議逐字稿與按住說話的語音輸入工具。

Live bilingual captions, meeting transcripts, and hold-to-talk dictation for macOS.

[繁體中文](#繁體中文) · [English](#english) · [下載 / Download](https://github.com/daizyu0807/bicaption-public/releases/latest)

## 繁體中文

### 安裝與首次使用

安裝包支援 **Apple Silicon（arm64）**。Apple 原生翻譯需要 **macOS 15 或更新版本**；macOS 26 起使用持續翻譯元件。

1. 從 [最新 Release](https://github.com/daizyu0807/bicaption-public/releases/latest) 下載 DMG，將 BiCaption 拖到「應用程式」。
2. 開啟 `/Applications/BiCaption.app`，設定視窗會顯示到前景。
3. 從右上角「使用準備」完成需要的授權，完成後一次重新啟動。
4. 啟用雙語字幕前，在「使用準備」下載來源與目標語言的 Apple 翻譯語言包。
5. 選用 SenseVoice、Breeze 等本地模型時，先在 App 內下載模型。

#### 第一次開啟被 macOS 擋下時

BiCaption 目前沒有 Apple 開發者帳號，採自行簽章、未經 Apple 公證，所以 macOS 第一次會顯示「無法驗證」而不讓開啟。每台電腦只需放行一次：

1. 先照常雙擊開啟一次 BiCaption，出現警告後按「完成」或「取消」。
2. 打開「系統設定 → 隱私權與安全性」，往下捲到「安全性」，按 BiCaption 旁邊的 **「仍要打開」**，輸入登入密碼確認。
3. 再開啟一次 BiCaption，選「打開」。

macOS 14 以前也可以在 Finder 對 BiCaption 按右鍵選「打開」；macOS 15 起這個捷徑已被移除，請用上面的系統設定步驟。放行只影響 BiCaption 這個 App。

### 功能與模型

- **雙語字幕**：擷取麥克風或系統音訊，在浮動視窗顯示原文與翻譯。「預覽字幕視窗」位於浮動視窗外觀設定。
- **會議字幕**：會議進行時開啟浮動字幕視窗（可選原文＋譯文或只顯示譯文），設定視窗另有「即時」與可搜尋的「紀錄」檢視；保留原文與翻譯、區分音訊來源，可複製或匯出 txt／Markdown／SRT／VTT；選用的發言者辨識（需下載約 27 MB 模型）能把同一來源裡不同的人標成「遠端」「遠端 2」…，可點名牌為每位命名，也可選填預計人數；會議結束時會用整場資料重新分組，讓標籤更一致；會議中可「停止收音」而不結束會議，也能中途開啟翻譯；會議洞察可針對最近一段或整場，並連回逐字稿原文。
- **語音輸入**：按住快捷鍵說話，放開後辨識並複製或貼上文字；自動補標點與問號，可選擇個人詞庫與 Apple 智慧潤飾，輸出風格可選「忠實修正」（只修正辨識錯誤）或「潤飾整理」。貼上前會確認焦點與權限，選「貼到目前視窗」時貼完會還原原本的剪貼簿。
- **Menubar 常駐**：關閉設定視窗後 App 會繼續執行。設定自動儲存；進行中的會議需以畫面上的套用操作更新設定。

| 模型／功能 | 適用情境 | 準備方式 |
| --- | --- | --- |
| SFSpeechRecognizer | macOS 原生辨識、快速字幕與語音輸入 | 語音辨識權限 |
| SenseVoice | 本地串流字幕與會議辨識 | App 內下載模型 |
| Breeze ASR 25 | 台灣中文、中英混說的分段辨識（會議與語音輸入） | App 內下載模型；本版包含執行元件 |
| Breeze ASR 25 輕量版（GGUF） | 台灣中文語音輸入，新安裝的預設引擎；使用中約 1.4 GB 記憶體，閒置後釋放 | App 內下載模型（約 1 GB） |
| Qwen3-ASR 0.6B（實驗） | 語音輸入，會使用個人詞庫 | App 內下載模型（約 0.6 GB） |
| Groq Whisper | 選用線上辨識 | 使用者自行設定 API key 與網路 |
| Apple 原生翻譯 | 雙語字幕與會議翻譯 | 下載語言包；不需要翻譯 API key |

Apple 翻譯的 App 語言選項包含英文、繁體中文、日文與韓文。Breeze 的中英自動辨識會逐片段判斷來源語言；輸出速度受語句長度與硬體影響。原本的 Google 免費翻譯端點、實驗性 SpeechAnalyzer 與 Gemini Live 已移除。

新安裝的預設值：語音輸入使用 Breeze 輕量版＋Apple 智慧潤飾，雙語字幕使用 SFSpeechRecognizer＋Apple 翻譯，會議字幕使用 SenseVoice。若 Breeze 與 SenseVoice 都尚未安裝，語音輸入會自動改用 SFSpeechRecognizer。已有的設定不會被改動。

Apple 智慧潤飾需要支援 Apple 智慧功能的 macOS 26 以上環境，只負責補標點：「忠實修正」不改任何字，「潤飾整理」只刪除贅詞、重複與說錯後更正的部分；問號由規則補上，關閉潤飾時同樣適用。

部分筆記／潤稿功能需另外設定選用模型或服務。本版不包含選用本地 LLM 潤稿 runtime。

### 資料會去哪裡

下表依程式碼中的網路連線整理。BiCaption 沒有自己的伺服器，也沒有帳號或遙測。

| 項目 | 離開你的 Mac 的資料 | 對象 |
| --- | --- | --- |
| SenseVoice、Breeze、Qwen3-ASR | 無（模型下載完成後在本機辨識） | — |
| SFSpeechRecognizer | BiCaption 不強制本機辨識，是否使用 Apple 伺服器由 macOS 依語言與系統決定 | Apple |
| Apple 原生翻譯、Apple 智慧 | 無（本機執行） | — |
| Groq Whisper／Groq 文字處理（選用，需自備 API key） | 錄音片段或辨識後的文字 | Groq |
| 模型下載（含發言者辨識模型） | 只下載檔案，不上傳內容 | GitHub、Hugging Face |
| 檢查更新 | 讀取公開 Release 資訊，不上傳內容 | GitHub |
| 發言者辨識、匯出逐字稿、會議洞察 | 無（在本機執行；洞察使用 Apple 智慧） | — |

### 權限與語言包

「使用準備」依功能整理授權，完成後保留手動入口，不持續占用主畫面。

- 麥克風收音需要麥克風權限；系統音訊需要螢幕與系統音訊錄製權限。
- SFSpeechRecognizer 使用語音辨識權限。
- 選用聽寫快捷鍵／自動貼上時，才需要輸入監控／輔助使用權限。
- 翻譯語言包是下載項目，並非額外隱私權限。準備時需網路，下載完成後可供本機翻譯。

### 更新

點 menubar 的 **檢查更新**。0.1.13 起，若新版與目前安裝的版本使用同一張簽章憑證、安裝位置可寫入、且沒有進行中的字幕、會議或聽寫，會多出「立即更新」：按下後 App 才會下載、驗證雜湊與簽章、替換並重新開啟，不會在背景自行安裝。不符合條件時（例如從 0.1.12 或更早版本升級），只提供「前往下載」，開啟本公開 repo 的 Release，下載後退出舊版，再將新版覆蓋到「應用程式」。

ad-hoc 簽章更新後可能需要重新授權。若已勾選卻無法收音或使用快捷鍵，先退出 BiCaption，在系統設定中只移除 BiCaption 的相關舊授權，再開啟新版重新允許。保留其他 App 權限；不要全域重置，也不要授權 `release/` 裡的暫存 App。

更新保留使用者設定與模型；尚未保存的會議內容請先匯出。

## English

### Install and prepare

This release provides an **Apple Silicon (arm64)** build. Apple on-device translation requires **macOS 15+**; macOS 26+ uses the persistent translation helper.

1. Download the DMG from the [latest Release](https://github.com/daizyu0807/bicaption-public/releases/latest) and drag BiCaption into Applications.
2. Open the installed app. Settings come to the foreground on launch.
3. Open **使用準備** (Setup), grant the permissions needed for your workflow, and restart once afterward.
4. Download Apple translation language packs before enabling bilingual captions.
5. Download optional local recognition models from inside the app.

#### If macOS blocks the first launch

BiCaption is self-signed and not notarized (there is no Apple Developer account behind it), so macOS shows a “cannot verify” warning the first time. You only need to allow it once per Mac:

1. Open BiCaption once as usual and dismiss the warning.
2. Go to **System Settings → Privacy & Security**, scroll to **Security**, and click **Open Anyway** next to BiCaption; confirm with your login password.
3. Open BiCaption again and choose **Open**.

On macOS 14 and earlier you can also right-click the app in Finder and choose **Open**; that shortcut was removed in macOS 15, so use the System Settings steps. Allowing it affects only BiCaption.

### Features

- **Bilingual captions**: microphone or system audio, with source text and translation in a floating overlay. Preview is under floating-window appearance.
- **Meeting captions**: a floating caption window during the meeting (source + translation, or translation only), plus a live view and a searchable log in settings; bilingual transcripts with source labels, copy or export as txt/Markdown/SRT/VTT, optional speaker separation (a ~27 MB model download) that labels different voices inside one source as Remote / Remote 2 … (name each speaker, optionally give the expected head count, and the whole meeting is regrouped when it ends so labels stay consistent), pausing listening without ending the meeting, translation that can be turned on mid-meeting, and meeting insights for the recent stretch or the whole meeting that link back to the transcript.
- **Dictation**: hold a hotkey to record, release to transcribe, then copy or paste. Punctuation and question marks are added automatically; a personal vocabulary and Apple Intelligence polish are optional, and the output style can be "faithful" (fix recognition errors only) or "polished". Auto-paste checks focus and permissions first and, in paste-only mode, restores your previous clipboard.
- **Menu Bar mode**: closing settings keeps the app running in the menu bar. Settings save automatically.
- **Recognition**: SFSpeechRecognizer, SenseVoice, Breeze ASR 25 (including the lightweight GGUF build, the default dictation engine for new installs), experimental Qwen3-ASR for dictation, and optional Groq Whisper. Local models require an in-app download; Groq requires your own API key.
- **Translation**: Apple on-device translation, with English, Traditional Chinese, Japanese, and Korean app options. Download language packs first; no translation API key is needed.

Defaults for new installs: dictation uses the Breeze lightweight engine with Apple polish, bilingual captions use SFSpeechRecognizer with Apple translation, and meeting captions use SenseVoice. If neither Breeze nor SenseVoice is installed, dictation falls back to SFSpeechRecognizer. Existing settings are left untouched. Apple polish needs macOS 26+ with Apple Intelligence available and only adds punctuation: faithful mode never changes a word, and polished mode only removes fillers, repeats and retracted self-corrections. Question marks are added by rule, with or without polish.

Breeze supports Chinese/English code-switching through segmented recognition. Output timing depends on segment length and hardware. The free Google translation endpoint, experimental SpeechAnalyzer, and Gemini Live options have been removed. The default package does not include the optional local LLM polishing runtime.

### Where your data goes

Derived from the network calls in the code. BiCaption has no servers of its own, and no accounts or telemetry.

| Feature | Data that leaves your Mac | Recipient |
| --- | --- | --- |
| SenseVoice, Breeze, Qwen3-ASR | None (recognition runs locally once the model is downloaded) | — |
| SFSpeechRecognizer | BiCaption does not force on-device recognition; macOS decides whether Apple servers are used, by language and system | Apple |
| Apple on-device translation, Apple Intelligence | None (runs locally) | — |
| Groq Whisper / Groq text processing (optional, your own API key) | Audio clips or recognized text | Groq |
| Model downloads (including the speaker model) | Files are downloaded; no content is uploaded | GitHub, Hugging Face |
| Update check | Reads public Release info; nothing is uploaded | GitHub |
| Speaker separation, transcript export, meeting insights | None (run locally; insights use Apple Intelligence) | — |

### Permissions and updates

Microphone capture needs microphone access; system audio needs Screen & System Audio Recording access. SFSpeechRecognizer uses Speech Recognition permission. Global dictation hotkeys and auto-paste optionally need Input Monitoring and Accessibility. Translation language packs are downloads, not extra privacy permissions.

Use **Check for Updates** in the menu bar. Since 0.1.13, if the new build is signed with the same certificate as the installed one, the install location is writable, and no caption, meeting or dictation is running, an **Update Now** (立即更新) button appears: only after you press it does the app download the update, verify its checksum and signature, replace itself and relaunch. Nothing is installed in the background. When these conditions are not met (for example when upgrading from 0.1.12 or earlier), only **Go to Download** (前往下載) is offered; it opens the public Release page, and you quit the old app and replace it in Applications manually.

An ad-hoc signed update may require fresh permissions. If an existing checkmark does not work, quit BiCaption and remove only its affected entries in System Settings before granting them again. Keep other apps’ permissions intact. Grant access to the installed Applications copy, not a temporary build. Export unsaved meeting content before updating.

## Development

Source development requires Node.js 22.12+, Python 3.12 (recommended), and Apple’s command-line developer tools. Install the locked Node dependencies, create a project-local Python virtual environment, and install the requirements from `python/requirements.txt` inside it.

```bash
npm ci
npm run build:apple-stt
npm run build:global-hotkey
npm run dev
```

Download recognition models in the app, or use `bash scripts/download-models.sh`. Development and packaged builds use different model directories.

```bash
npm run type-check
npm test
npm run test:sidecar
npm run dist
```

The default package includes the Breeze runtime. Optional local LLM polishing requires a separate build with `npm run build:sidecar:full`.

## Public repository boundary

This repo contains BiCaption source and build assets. It excludes private workspace history, other projects, credentials, user settings, meeting transcripts, model caches, virtual environments, dependency directories, and local acceptance records. Release downloads contain the app and its required runtimes.

## License

MIT. Third-party components retain their respective licenses; see [LICENSE](LICENSE) and the component notices included in the app.
