# BiCaption

macOS 即時雙語字幕、會議逐字稿與按住說話的語音輸入工具。

Live bilingual captions, meeting transcripts, and hold-to-talk dictation for macOS.

[繁體中文](#繁體中文) · [English](#english) · [產品頁 / Website](https://daizyu0807.github.io/bicaption-public/) · [下載 / Download](https://github.com/daizyu0807/bicaption-public/releases/latest)

## 繁體中文

### 安裝與首次使用

> 本頁描述的是目前原始碼（0.1.16）。Releases 上的安裝檔目前是 0.1.15，不含錄音中的暫定文字、潤飾 6 秒上限、本地標點與數字轉換、標點模型下載，需要的話請依下方 Development 自行建置。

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

- **雙語字幕**：擷取麥克風或系統音訊，在浮動視窗顯示原文與翻譯。停止字幕或會議時，系統聲音擷取會一起停止。「預覽字幕視窗」位於浮動視窗外觀設定。
- **會議字幕**：會議進行時開啟浮動字幕視窗（可選原文＋譯文或只顯示譯文），設定視窗另有「即時」與可搜尋的「紀錄」檢視；保留原文與翻譯、區分音訊來源，可複製或匯出 txt／Markdown／SRT／VTT；選用的發言者辨識（需下載約 27 MB 模型）能把同一來源裡不同的人標成「遠端」「遠端 2」…，可點名牌為每位命名，也可選填預計人數；會議結束時會用整場資料重新分組，讓標籤更一致；會議中可「停止收音」而不結束會議，也能中途開啟翻譯；會議洞察可針對最近一段或整場，並連回逐字稿原文。
- **會議紀錄**：可用 Apple 智慧產生整場的「完整會議記錄」（分段整理後合併，含下一步）；會議中可選擇在背景先摘要已結束的段落。也可改用 Apple 原生語音邊說邊出字（中英夾雜與語速很快時較不準，且會議中無法暫停收音）。
- **語音輸入**：按住快捷鍵說話，放開後辨識並複製或貼上文字；自動補標點與問號，可選擇個人詞庫與 Apple 智慧潤飾，輸出風格可選「忠實修正」（只修正辨識錯誤）或「潤飾整理」。貼上前會確認焦點與權限，選「貼到目前視窗」時貼完會還原原本的剪貼簿。啟用語音輸入時，開啟 App 後與改選引擎時會在背景預先載入所選的本地模型（已下載才會載入，並釋放其他引擎的閒置模型）；錄音中浮動視窗會顯示暫定文字（會隨後續語音改寫，放開後以整段定稿為準；定稿前不會貼到其他 App；限本機的 TEA-ASR 與 SenseVoice）；放開快捷鍵就停止收音，即使模型還在載入，已說的內容照常辨識；字幕或會議進行中按語音輸入快捷鍵，會先結束它再聽寫，在它結束前就放開或按叉叉則不會開始錄音；錄音或辨識中點動畫圖示不會收起浮動視窗；模型還在載入時就會提示麥克風已在收音。浮動視窗的叉叉在任何階段都能取消這一次，取消後不會貼上；停止麥克風卡住時會自動重新啟動辨識元件，並告知這一次沒有保留。
- **語音輸入的輔助功能**：「麥克風待命」（預設關閉）讓麥克風保持開啟，連同按下快捷鍵前約 0.45 秒一起辨識；開啟時麥克風指示會一直亮著，聲音只暫存在記憶體；關閉後麥克風隨即關閉，若當下正在用它聽寫，則在該次結束時關閉。選單可「複製最近的語音輸入」。改正聽寫結果後，同一修正累積多次會先請你確認，才寫入字典規則。
- **統一的來源與模型選擇**：雙語字幕、會議字幕、語音輸入三個頁面，使用同一組「聲音來源／語音辨識／翻譯」區塊與欄位順序，並在引擎下方顯示它的實測數字。會議開始收音後，這個區塊會自動收合成一行，需要時可展開。
- **Menubar 常駐**：關閉設定視窗後 App 會繼續執行。設定自動儲存；進行中的會議需以畫面上的套用操作更新設定。

| 模型／功能 | 可用於 | 語言 | 適用情境 | 準備方式 |
| --- | --- | --- | --- | --- |
| Apple 原生語音（SFSpeechRecognizer） | 字幕（預設）、會議、語音輸入 | 依所選語言（中、英、日、韓） | macOS 原生辨識 | 語音辨識權限 |
| SenseVoice | 字幕、會議（預設）、語音輸入 | 中、英、日、韓、粵 | 本地辨識；日、韓、粵語請用它 | App 內下載（約 1.0 GB） |
| TEA-ASR 1.1 | 語音輸入（預設）、會議 | 只支援中文、英文 | 台灣華語與中英混說，原生輸出繁體並使用個人詞庫 | App 內下載（約 1.7 GB） |
| Breeze（Breeze ASR 25） | 語音輸入 | 中文（可夾英文） | 比 TEA-ASR 省記憶體 | App 內下載（約 1.0 GB） |
| Groq Whisper（雲端） | 語音輸入 | 多語 | **會把錄音傳到 Groq** | 自行設定 API key 與網路 |
| Apple 原生翻譯 | 字幕與會議翻譯 | — | 本機翻譯 | 下載語言包；不需要翻譯 API key |

#### 實測數字

| 模型 | 字錯率（整體） | 純中文 | 中英夾雜 | 出字時間 | 記憶體峰值 |
| --- | --- | --- | --- | --- | --- |
| TEA-ASR 1.1 | 8.1% | 5.4% | 14.2% | 0.3 秒 | 約 3.0 GB |
| Breeze | 11.7% | 9.4% | 16.9% | 1.0 秒 | 約 1.5 GB |
| SenseVoice | 19.8% | 9.4% | 42.6% | 0.1 秒 | 約 1.0 GB |
| Apple 原生語音、Groq Whisper | 未測 | 未測 | 未測 | 未測 | 未測 |

這些是開發者在單一機器（Apple M2 Pro 16 GB，2026-12-25）量到的結果：114 段真人中文錄音，其中 14 段是開發者本人、100 段取自 Common Voice zh-TW；中英夾雜只有 12 段，樣本小。出字時間是整段錄音送入後，九成句子在這個時間內拿到文字。英文準確度沒有量過。換錄音或換機器結果會不同，不能當成一般性的結論。

Apple 翻譯的 App 語言選項包含英文、繁體中文、日文與韓文。Breeze 的中英自動辨識會逐片段判斷來源語言；輸出速度受語句長度與硬體影響。原本的 Google 免費翻譯端點、實驗性 SpeechAnalyzer 與 Gemini Live 已移除。

Breeze ASR 25 的 MLX 版與 Qwen3-ASR 0.6B 已移除。原本選用它們的設定會換成其他引擎並顯示一次說明；已下載的檔案不會自動刪除，可在「語音模型」頁按「清理已停用的模型」（Breeze 的 MLX 檔案放在 Hugging Face 快取，若其他工具也用到，刪除後需重新下載）。會議的「重轉最近一場錄音」使用 TEA-ASR，沒下載時使用 Breeze，只適用中文與英文。

新安裝的預設值：語音輸入使用 TEA-ASR＋Apple 智慧潤飾，雙語字幕使用 SFSpeechRecognizer＋Apple 翻譯，會議字幕使用 SenseVoice。TEA-ASR（約 1.7 GB）不會自動下載，請到「語音模型」頁下載；下載前語音輸入改用 SenseVoice，SenseVoice 也沒有時改用 SFSpeechRecognizer（來源語言為自動偵測時沒有可代用的引擎）。TEA-ASR 只支援中文與英文，日語、韓語請改選其他引擎。已有的設定不會被改動，要換成新預設請在語音輸入頁按「恢復預設」。

Apple 智慧潤飾需要支援 Apple 智慧功能的 macOS 26 以上環境，只負責補標點：「忠實修正」不改任何字，「潤飾整理」只刪除贅詞、重複與說錯後更正的部分；問號由規則補上，關閉潤飾時同樣適用。開啟潤飾時不論長短都送潤飾，超過 6 秒（視為卡住）才改貼未潤飾的文字，晚到的結果丟棄。個人詞庫的替換規則在潤飾前套用，關閉潤飾時也一樣。未潤飾時改用本地修正：有標點模型時由模型補標點（只插標點、不改字），並把百分比、日期、整點與帶單位的數量寫成數字。標點模型不會自動下載，在模型頁按「下載」取得（下載約 62 MB、解開約 76 MB）；沒有模型就沿用原本的規則。

模型授權與出處（模型由 App 依你的操作下載，BiCaption 的 repo 與安裝檔不含模型檔）：

| 模型 | 出處與授權 | App 下載的檔案 |
| --- | --- | --- |
| TEA-ASR 1.1 | [JacobLinCool/TEA-ASR-1.1](https://huggingface.co/JacobLinCool/TEA-ASR-1.1)（MIT）；底模 [Qwen3-ASR 1.7B](https://huggingface.co/Qwen/Qwen3-ASR-1.7B)（Apache-2.0） | 第三方轉檔 [mukiwu/TEA-ASR-1.1-transcribe-gguf](https://huggingface.co/mukiwu/TEA-ASR-1.1-transcribe-gguf)（Q6_K，版本與 SHA-256 固定） |
| Breeze ASR 25 | [MediaTek-Research/Breeze-ASR-25](https://huggingface.co/MediaTek-Research/Breeze-ASR-25)（Apache-2.0） | 第三方轉檔 [handy-computer/Breeze-ASR-25-gguf](https://huggingface.co/handy-computer/Breeze-ASR-25-gguf)（Q4_K_M） |
| SenseVoice | [FunAudioLLM/SenseVoiceSmall](https://huggingface.co/FunAudioLLM/SenseVoiceSmall)（FunASR Model License v1.1） | [sherpa-onnx](https://k2-fsa.github.io/sherpa/onnx/sense-voice/pretrained.html) 轉成 ONNX 的版本 |
| 標點 CT-Transformer | [FunASR punc_ct-transformer](https://modelscope.cn/models/iic/punc_ct-transformer_zh-cn-common-vocab272727-pytorch)（ModelScope 標示 Apache-2.0；FunASR Model License v1.1 要求標示出處並保留模型名稱） | [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/punctuation-models) 轉成 ONNX 的版本（SHA-256 固定） |
| Silero VAD | [snakers4/silero-vad](https://github.com/snakers4/silero-vad)（MIT） | sherpa-onnx 發佈的 ONNX 檔 |
| 發言者辨識 CAM++ | [ModelScope 原始模型](https://modelscope.cn/models/iic/speech_campplus_sv_zh_en_16k-common_advanced)（Apache-2.0） | [csukuangfj/speaker-embedding-models](https://huggingface.co/csukuangfj/speaker-embedding-models)（該轉檔頁未標授權；SHA-256 固定） |

部分筆記／潤稿功能需另外設定選用模型或服務。本版不包含選用本地 LLM 潤稿 runtime。

### 資料會去哪裡

下表依程式碼中的網路連線整理。BiCaption 沒有自己的伺服器，也沒有帳號或遙測。

| 項目 | 離開你的 Mac 的資料 | 對象 |
| --- | --- | --- |
| SenseVoice、Breeze、TEA-ASR | 無（模型下載完成後在本機辨識） | — |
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

用 `npm run dev` 開發時，系統聲音的權限算在啟動它的終端機身上：該終端機要列在「螢幕與系統錄音」的「僅系統錄音」清單，否則收到的全是靜音且不會報錯；有些終端機不會跳詢問，需手動加入。

### 更新

點 menubar 的 **檢查更新**。0.1.13 起，若新版與目前安裝的版本使用同一張簽章憑證、安裝位置可寫入、且沒有進行中的字幕、會議或聽寫，會多出「立即更新」：按下後 App 才會下載、驗證雜湊與簽章、替換並重新開啟，不會在背景自行安裝。不符合條件時（例如從 0.1.12 或更早版本升級），只提供「前往下載」，開啟本公開 repo 的 Release，下載後退出舊版，再將新版覆蓋到「應用程式」。

ad-hoc 簽章更新後可能需要重新授權。若已勾選卻無法收音或使用快捷鍵，先退出 BiCaption，在系統設定中只移除 BiCaption 的相關舊授權，再開啟新版重新允許。保留其他 App 權限；不要全域重置，也不要授權 `release/` 裡的暫存 App。

更新保留使用者設定與模型；尚未保存的會議內容請先匯出。

## English

### Install and prepare

> This page describes the current source (0.1.16). The installer on Releases is still 0.1.15, which lacks the live preview while recording, the six-second polish limit, the local punctuation and number fixes and the punctuation model download; build from source (see Development) to get them.

The releases provide an **Apple Silicon (arm64)** build. Apple on-device translation requires **macOS 15+**; macOS 26+ uses the persistent translation helper.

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

- **Bilingual captions**: microphone or system audio, with source text and translation in a floating overlay. Stopping captions or a meeting also stops the system-audio capture. Preview is under floating-window appearance.
- **Meeting captions**: a floating caption window during the meeting (source + translation, or translation only), plus a live view and a searchable log in settings; bilingual transcripts with source labels, copy or export as txt/Markdown/SRT/VTT, optional speaker separation (a ~27 MB model download) that labels different voices inside one source as Remote / Remote 2 … (name each speaker, optionally give the expected head count, and the whole meeting is regrouped when it ends so labels stay consistent), pausing listening without ending the meeting, translation that can be turned on mid-meeting, and meeting insights for the recent stretch or the whole meeting that link back to the transcript.
- **Meeting notes**: full notes of the whole meeting with next steps, written with Apple Intelligence (optionally summarising finished parts in the background), offline re-transcription of the last recording, and Apple speech as a real-time meeting engine (less accurate with mixed or fast speech; listening cannot be paused).
- **Dictation**: hold a hotkey to record, release to transcribe, then copy or paste. Punctuation and question marks are added automatically; a personal vocabulary and Apple Intelligence polish are optional, and the output style can be "faithful" (fix recognition errors only) or "polished". Auto-paste checks focus and permissions first and, in paste-only mode, restores your previous clipboard. While recording, the overlay shows provisional words that are rewritten as you speak; the whole take is finalised on release and nothing reaches other apps before that (local TEA-ASR and SenseVoice only). Letting go of the key stops listening, even while the model is still loading, and what you already said is recognised. Pressing the dictation hotkey during captions or a meeting ends that session first; if you let go or press X before it has ended, no recording starts. Clicking the animated icon while a take is being recorded or transcribed leaves the overlay up. When dictation is enabled, the selected local model is loaded in the background after launch and when you switch engines (only if already downloaded; idle models of other engines are released), and the overlay says the microphone is already listening while a model loads. The X on the overlay cancels the take at any stage without pasting. If stopping the microphone hangs, the recognition process is restarted automatically and you are told that take was lost.
- **Dictation extras**: an optional always-ready microphone (off by default; the microphone indicator stays on, audio is held in memory only, and turning it off closes the microphone right away, or when the current dictation ends if it is using it) that keeps about 0.45 s from before the key press, a menu item to copy recent dictations, and learned corrections that are written to your dictionary only after you confirm them.
- **One source and model block**: captions, meetings and dictation share the same source / recognition / translation fields in the same order, with the chosen engine's measured figures underneath. Once a meeting is running the block folds into one line.
- **Menu Bar mode**: closing settings keeps the app running in the menu bar. Settings save automatically.
- **Recognition**: Apple speech (default for captions), SenseVoice (default for meetings; use it for Japanese, Korean and Cantonese), TEA-ASR 1.1 (default for dictation, also offered for meetings; Chinese and English only), Breeze ASR 25 (dictation; uses less memory than TEA-ASR), and Groq Whisper (dictation; a cloud service that receives your audio, with your own API key). Local models require an in-app download; sources and licences are listed in the Chinese section above.
- **Translation**: Apple on-device translation, with English, Traditional Chinese, Japanese, and Korean app options. Download language packs first; no translation API key is needed.

Defaults for new installs: dictation uses TEA-ASR with Apple polish, bilingual captions use SFSpeechRecognizer with Apple translation, and meeting captions use SenseVoice. TEA-ASR is not downloaded automatically; until it is, dictation uses SenseVoice, or SFSpeechRecognizer when SenseVoice is missing too. Existing settings are left untouched. Apple polish needs macOS 26+ with Apple Intelligence available and only adds punctuation: faithful mode never changes a word, and polished mode only removes fillers, repeats and retracted self-corrections. Question marks are added by rule, with or without polish. With polish on, every take is polished; only one that takes more than six seconds is treated as stuck, and the unpolished text is used instead. Personal-vocabulary replacement rules apply before the polish, and also when it is off. Unpolished text gets local corrections: punctuation from a CT-Transformer model when it is present (marks only, no words change) and digits for percentages, dates, clock hours and quantities with units. The model is not downloaded automatically: press 下載 on the models page (about 62 MB to download, 76 MB unpacked). Without it the previous rules are used.

Breeze and TEA-ASR read only Chinese and English (including mixed speech). Engines you no longer have (Breeze MLX, Qwen3-ASR) are replaced once with a notice, and their files can be removed from the models page. Output timing depends on segment length and hardware. The free Google translation endpoint, experimental SpeechAnalyzer, and Gemini Live options have been removed. The default package does not include the optional local LLM polishing runtime.

### Measured figures

| Model | CER overall | Chinese only | Mixed Chinese/English | Time to text | Peak memory |
| --- | --- | --- | --- | --- | --- |
| TEA-ASR 1.1 | 8.1% | 5.4% | 14.2% | 0.3 s | ~3.0 GB |
| Breeze | 11.7% | 9.4% | 16.9% | 1.0 s | ~1.5 GB |
| SenseVoice | 19.8% | 9.4% | 42.6% | 0.1 s | ~1.0 GB |
| Apple speech, Groq Whisper | not measured | | | | |

Measured by the developer on one machine (Apple M2 Pro, 16 GB, 2026-12-25) with 114 recorded clips of Chinese speech: 14 of the developer's own and 100 from Common Voice zh-TW. Only 12 mix in English, so that column is a small sample. Time to text is the time within which 90% of clips returned after the whole clip was handed in. English accuracy was not measured. Other recordings or hardware will give different results; these are not general claims.

### Where your data goes

Derived from the network calls in the code. BiCaption has no servers of its own, and no accounts or telemetry.

| Feature | Data that leaves your Mac | Recipient |
| --- | --- | --- |
| SenseVoice, Breeze, TEA-ASR | None (recognition runs locally once the model is downloaded) | — |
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

Source development requires Node.js 22.12+, Python 3.12 (recommended), and Apple’s command-line developer tools. Install the locked Node dependencies, create a project-local Python virtual environment, and install the requirements from `python/requirements.txt` and `python/requirements-sidecar-transcribe-cpp.txt` (needed for Breeze and TEA-ASR) inside it.

```bash
npm ci
python3.12 -m venv .venv
.venv/bin/pip install -r python/requirements.txt -r python/requirements-sidecar-transcribe-cpp.txt
npm run build:apple-stt
npm run build:global-hotkey
npm run dev
```

System audio in `npm run dev` is permitted to the terminal that starts it, not to BiCaption: that terminal needs the **System Audio Recording Only** permission under Screen & System Audio Recording. Without it capture delivers silence with no error, and some terminals never show the prompt, so add them by hand.

Download recognition models in the app, or use `bash scripts/download-models.sh`. Development and packaged builds use different model directories.

```bash
npm run type-check
npm test
npm run test:sidecar
npm run dist
```

### Diagnostic log

`.debug/dictation-trace.log` (under `~/Library/Application Support/bicaption/` for the installed app, under the project folder in development) is rotated at 10 MB with three older files kept. It records events, timings, error messages, Python tracebacks and helper error output (each line cut at 500 characters), but not what was said, translated or pasted, window titles, or the body of a cloud API's error response. An error message raised by a library is kept as it is. To include the text while debugging, quit BiCaption and reopen it with `open --env BICAPTION_TRACE_CONTENT=1 -a BiCaption` (development: `BICAPTION_TRACE_CONTENT=1 npm run dev`); a normal restart turns it off again. An oversized log left by an earlier version is renamed to `dictation-trace.legacy-<date>.log` and is never deleted automatically.

Chinese output in Traditional Chinese: when the language settings ask for Traditional Chinese, Simplified text is converted with Taiwan variant forms and 臺 is written 台. Characters that are already correct Traditional are no longer rewritten one by one (干擾, 吃, 台 used to become 幹擾, 喫, 臺), but OpenCC's phrase table still rewrites the phrases it matches (公布 → 公佈, 選手表達 → 選手錶達), and Traditional text from SenseVoice or Groq can still have a name character converted (范 → 範). Words your dictionary writes are kept as you wrote them. To go back to the previous conversion (plain OpenCC `s2t`), quit BiCaption and reopen it with `open --env BICAPTION_ZH_CONVERSION=s2t -a BiCaption` (development: `BICAPTION_ZH_CONVERSION=s2t npm run dev`); dictionary entries still match either variant form.

Optional local LLM polishing requires a separate build with `npm run build:sidecar:full`.

## Public repository boundary

This repo contains BiCaption source and build assets. It excludes private workspace history, other projects, credentials, user settings, meeting transcripts, model caches, virtual environments, dependency directories, and local acceptance records. Release downloads contain the app and its required runtimes.

## License

MIT. Third-party components retain their respective licenses; see [LICENSE](LICENSE) and the component notices included in the app.
