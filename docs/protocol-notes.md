# OpenCode CLI 協定分析與 Zen 准入

本插件目前的實作依據來自維護者分析 OpenCode CLI 原始碼，並以官方 CLI
請求與本插件 provider 做差分驗證。本文區分原始碼依據、實測結果與未驗證推論；
它不是上游公布的第三方存取契約。

使用與設定見[使用指南](usage.zh-TW.md)；術語見 [CONTEXT.md](../CONTEXT.md)。

對外引用的整理版（含方法與可信度限制）見[免費層檢查什麼](free-tier-gate.zh-TW.md)；本文是維護者的工作筆記，兩者的量測數字要一起更新。

## 證據如何閱讀

| 證據 | 能證明什麼 | 不能證明什麼 |
|---|---|---|
| 官方原始碼 | 指定版本的 CLI 如何組出身份、工具與請求；仿照依據為 v2 線（[ADR-0008](adr/0008-opencode-v2-as-payload-reference.md)） | 未公開 inference 服務的完整准入規則 |
| 單項差分實測 | 指定時間、模型與客戶端下，某項變更是否改變結果 | 所有模型、平台與未來版本都會相同 |
| 本地 fixture | 插件改寫、串流還原與錯誤處理符合測試案例 | 真實 DSH 或匿名上游一定可用 |
| 真實 DSH 相容性驗證 | 報告所列環境與模型的實際結果 | 未列入或未完成的範圍也已通過 |

## 原始碼依據

- **端點遷移：** 官方 [PR #54767](https://github.com/anomalyco/opencode/pull/54767)
  記錄 `/zen/v1` 改為 `/inference/v1`；[公開 proxy 實作](https://github.com/anomalyco/opencode/blob/fe1717b3090d181624338e41457da49a4250135e/packages/console/app/src/lib/inference-proxy.ts)
  將驗證與免費層存取交給 inference 服務。公開 proxy 不等於完整准入原始碼。
- **Session ID：** 固定到 OpenCode v1.19.0 對應 commit 的
  [identifier 實作](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/schema/src/identifier.ts)
  使用時間與計數組成前綴，descending 取反後抽出 6 bytes，再加隨機尾段。
  僅符合 `ses_` 字元格式，不代表符合時間編碼。
- **本插件對應：** [zen-identity.ts](../src/zen-identity.ts) 的 `BASE_URL` 與 `sessionHeader()`、
  [zen-admission.ts](../src/zen-admission.ts) 的 `applyAnonymousToolGate()` 與
  [zen-compaction.ts](../src/zen-compaction.ts) 的 `swapCompactionPrompt()` 分別負責端點、行程內 session 身份、匿名工具調整與摘要提示。
  [index.ts](../src/index.ts) 負責 DSH adapter 註冊；工具仍由 DSH 執行。

## 已觀察到的上游行為

2026-10-14、Windows、Node 原生 fetch、匿名 `public`、Responses 通道的差分診斷：

| 對照 | 當輪結果 |
|---|---|
| 同一官方請求，`/zen/v1` → `/inference/v1` | `403` → `200` 並收到回覆 |
| hash session 時間區段 → 官方演算法生成的時間區段，同步親和欄位 | 拒絕 → provider 收到非空文字 |
| 完整 `read`／`bash` → 只將描述改成 `stub` | `200` → `403` |
| 完整 `read`／`bash` → 只將 parameters 改成空 object schema | `200` → `403` |

結論：工具必須以官方描述與 schema 宣告，session 時間區段必須符合官方演算法。
那一輪 Node 成功，不代表 Node 一律被接受；TLS 密碼套件清單也是准入訊號，見下節。

## 官方 CLI 對照：免費層看什麼

以下兩節是以 v1 線（1.19.5）量測的歷史依據。v1 已不再支援免費模型，量得的三項准入訊號仍是現行實作的根據。

2026-10-30、OpenCode CLI 1.19.5、台灣兩個不同出口 IP、模型 `deepseek-v4.1-flash-free`、
乾淨的資料目錄。每格一次請求，結果可能隨時間與額度改變。

| 官方 CLI 的請求內容 | 結果 |
|---|---|
| 預設 `build` agent | 通過 |
| 自訂系統提示，工具全開 | 通過 |
| 預設提示，工具全關 | 被擋：`429 free_tier_limit`，CLI 持續重試 |
| 只宣告 `read` | 通過 |
| 只宣告 `bash` | 被擋 |
| 宣告 `read` 與 `bash` | 通過 |
| 只宣告 MCP 工具（`host_read`、`host_bash`） | 被擋 |
| 以自訂工具覆寫 `read`，描述與 schema 取自官方 | 通過，且使用覆寫的結果 |

- 同一個 IP 上，官方 CLI 正常的請求與被擋的請求只差工具宣告；系統提示不影響結果。
  這與上表「工具描述或 schema 換成空殼即 `403`」一致：准入看的是 `read` 是否以官方形式宣告。
- `free_tier_limit` 回應的重試時間是 UTC 日界線，但它也出現在額度未用盡的請求上，
  不能單憑這個欄位判斷是額度問題。
- 插件自己的匿名請求在同一個 IP 被 `429`，而官方 CLI 通過；差異已定位，見下節。

### 同一個 IP：官方請求通過、插件請求被擋的差異

2026-10-30、同一個出口 IP、`deepseek-v4.1-flash-free`，每格一次請求。底稿是從官方 CLI 1.19.5
擷取的主請求，一次只改一項，再以 Bun 1.3.14 或 Node 送出；通過的請求每項至少重複過一次。

| 改動 | 結果 |
|---|---|
| 位元組相同的請求，Bun（`fetch`、`node:https`） | 通過 |
| 位元組相同的請求，Node `https`、`curl` | 被擋 |
| Node，只把 TLS 密碼套件清單換成 Bun 的 17 項 | 通過 |
| Node，ALPN 只留 `http/1.1`、或密碼套件清單少於那 17 項（含去掉 CBC-SHA 套件） | 被擋 |
| 系統提示換成一句話，或只留 OpenCode 基底提示 | 被擋 |
| 系統提示只有 `You are a helper.` 加官方 `<env>` 區塊 | 通過 |
| `<env>` 內只有 `Working directory:` 一行（值任意） | 通過 |
| `<env>` 內沒有 `Working directory:`，或沒有 `<env>` 標籤 | 被擋 |
| 不宣告工具（其餘不變） | 被擋 |
| 只宣告 `read`＋`bash`、`max_tokens` 改小、端點改 `/inference/v1`、改 User-Agent、加 `x-stainless-*` 標頭、去掉 `x-opencode-session-id` | 不影響 |

- 准入至少看三件事：系統提示含 `<env>` 區塊且其中有 `Working directory:` 行、宣告了官方形式的 `read`、
  TLS 密碼套件清單與官方 CLI（Bun／BoringSSL）相同。三項缺一不可，值與其他標頭不影響。
- Node 預設送出 52 項密碼套件、ALPN 為 `http/1.1` 與 `h2`；Bun 送出 17 項、ALPN 只有 `http/1.1`。
  只換密碼套件清單即可通過，說明上游不要求完整的 TLS 指紋（擴充順序仍不同）。
- 插件的探測請求原本沒有系統提示，也沒有 `<env>` 區塊，且在 Node 上用預設密碼套件；
  在 Bun 上也被擋，因為缺少 `<env>`。這兩個缺口各自獨立，現已由上節「目前插件採取的調整」補上。
- 真實 DSH 的第一輪請求（25 個工具）在對齊上述三項後仍被擋，原因是**工具名稱**：
  - 官方 CLI 的完整 10 個工具（`bash edit glob grep read skill task todowrite webfetch write`）通過。
  - DSH 工具集中，`subagent_fork` 與 `working_directory` 兩個名稱各自讓整組請求被擋；
    只把這兩個名稱改成 `agent_fork`、`cwd_tool`，25 個工具原樣（含 DSH 自己的描述與 schema）即通過，
    只改其中一個仍被擋。改名與工具描述、session、系統提示無關；以 `dsh_` 加前綴的整批改名也被擋。
  - 規則的完整形式未查明（同樣的名稱在較小的組合中有時通過），所以這是對 DSH 0.2.1-rc.5 工具集的實測結果，
    不是上游公布的名單。DSH 新增工具時需重新驗證。
- 差分實驗本身會耗盡該 IP 的額度：約八十次非官方請求後，官方 CLI 與 Bun 在同一個 IP 也被擋。
  重跑差分需換 IP，也不能把被擋歸因於單一訊號。
- OpenCode CLI 預設會把全域 `~/.claude/CLAUDE.md` 與技能清單放進系統提示，轉發或重放它的請求前要先確認內容。

### 官方 CLI v2 線的請求內容（仿照依據）

2026-10-31、OpenCode CLI 2.2.5（GitHub 發行的 macOS arm64 二進位檔，SHA-256 已核對）、
`opencode run --standalone`，請求導向本機擷取伺服器，沒有送到 Zen。v2 線（v2.2.0 起）在
GitHub 發行，npm 套件為 `@opencode/cli`；`opencode-ai` 最新仍是 1.19.5（v1 線）。
當時插件仍以 v1 線為仿照依據，本節記錄 v2 的差異與放行結果；仿照依據已改為 v2 線（[ADR-0008](adr/0008-opencode-v2-as-payload-reference.md)）。

| 項目 | 1.19.5 | 2.2.5 |
|---|---|---|
| 主請求的工具 | `bash edit glob grep read skill task todowrite webfetch write`（10 個） | `edit glob grep question read shell skill subagent webfetch websearch write execute`（12 個） |
| TLS 密碼套件 | 17 項 | 相同 17 項、相同順序 |
| 系統提示的 `<env>` | `Working directory:` 一行起 | 仍有 `<env>`，且有 `Working directory:` |
| 識別標頭 | `x-opencode-*` | 仍有，另有 `x-session-id`、`x-session-affinity`、`b3`、`traceparent`；User-Agent 為 `opencode/latest/2.2.5/cli` |

同一個出口 IP 上，把 2.2.5 的 12 個工具原樣以插件的傳輸層送到 `/inference/v1`，閘門放行（`200`）。
插件自己的 User-Agent 仍是 1.18.31 的形式，也被放行，所以這個欄位不是准入訊號。
v2 把 `bash` 改名為 `shell`、`task` 改名為 `subagent`，並移除 `todowrite`；
當時閘門接受新舊兩種形狀。

#### 2.4.2 擷取（2026-11-27）

官方發行的 macOS arm64 二進位檔（SHA-256 已核對）、`opencode run --standalone`、
模型 `deepseek-v4.1-flash-free`。設定把 `opencode` provider 的 `baseURL` 改指本機擷取伺服器，
請求沒有送到 Zen。

| 項目 | 2.4.2 | 插件現行做法 |
|---|---|---|
| 端點 | 官方模型清單的 `base_url`：`https://opencode.ai/inference/openai/v1`；二進位檔內沒有 `/inference/v1` | `BASE_URL` 相同 |
| 主請求的工具 | 與 2.2.5 相同的 12 個；`read` 參數為 `path`、`offset`、`limit`；`shell` 參數為 `command`、`workdir`、`timeout`、`background` | 補位與改名為 `read`、`shell`，DSH 的 `file_path` 以 `path` 宣告 |
| TLS 密碼套件 | 相同 17 項、相同順序 | 不變 |
| `<env>` | `Working directory:`、`Workspace root folder:`、`Is directory a git repo:`、`Platform:`、暫存目錄說明 | 前兩項用通用值，加上 `Platform:`；不送路徑與 git 狀態 |
| User-Agent | `opencode/latest/2.4.2/cli` | 同一形式，結尾加 `dsh-opencode-free/<版本>` |
| session 標頭 | `x-opencode-session`、`x-opencode-session-id`、`x-session-id`、`x-session-affinity` 同值；格式同 v1 | 相同 |
| 追蹤標頭 | `traceparent` 與 `b3`；同一 session 共用 trace id，每個請求新的 span | 相同 |
| 其他識別 | `x-opencode-client: cli`、40 位十六進位的 `x-opencode-project`；沒有 `x-opencode-request` | 固定的 40 位十六進位值；不送 `x-opencode-request` |

插件另有 pi-ai 加上的 `x-client-request-id` 與 OpenAI SDK 的 `x-stainless-*`，2.4.2 不送。
後者在 v1 時期的差分中不影響准入；前者在 v1 時期是壓縮請求的必要親和欄位，所以保留。

#### 2.4.2 准入差分（2026-11-27）

同一 IP、同一段時間：官方 CLI 4 次都有回覆，插件的單模型 L0 連續回 429 `FreeUsageLimitError`。
所以這個 429 不代表 IP 額度用完。以 MITM 擷取官方送往真實 `opencode.ai` 的請求，
內容與改指本機時相同（另有一個對 `models.opencode.ai` 的 GET 與標題請求，不影響准入）。
以官方請求為底，每次換一項：

| 送出內容 | 結果 |
|---|---|
| 官方請求，session ID 用隨機 12 位十六進位 | 429 |
| 官方請求，session ID 用時間編碼（Node、只對齊密碼套件，或 Bun） | 通過 |
| 官方請求，只留 `read`、`shell`；或換成插件的短系統提示；或改 `max_tokens`＋`reasoning_effort` | 通過 |
| 插件 probe 的請求 | 429 |
| 插件 probe，`read`／`shell` 換成官方定義 | 通過 |
| 插件的描述＋官方參數 | 429 |
| 官方描述後接一行插件文字 `Unavailable in this request. Do not call.` | 通過 |
| 官方描述後接與插件說明同長的中性文字 | 通過 |
| 官方描述後接 DSH 讀檔描述的第一句 `Read a UTF-8 text file …` | 429 |
| 官方描述後接改寫過、意思相同的插件說明 | 通過 |

結論：閘門讀 `read`／`shell` 的描述，帶 DSH 原文會被擋，與長度、參數、TLS 擴充順序、標頭順序無關。
`FreeUsageLimitError` 的 429 也可能是這種拒絕。

#### 2.4.2 L1 差分（2026-11-27）

L0 補上述修正後通過，但 L1（DSH agent 的真實請求：23 個工具、DSH 系統提示、兩則 `<system-reminder>`
使用者訊息）仍回 429。請求以離線 replay 擷取，再從同一 IP 逐項送出：

| 送出內容 | 結果 |
|---|---|
| 只留 `read`、`shell`、短系統提示、無提醒訊息 | 429 |
| 同上，`shell` 改官方參數 schema | 通過 |
| 同上，`shell` 只拿掉 DSH 的必填 `description` 參數，或改名為 `summary` | 通過 |
| 同上，`shell` 只拿掉 `sandbox_permissions`、`justification`（或改名），或只拿掉 `run_in_background` | 429 |
| `shell` 修正後，加回 DSH 系統提示，或加回兩則提醒訊息 | 通過 |
| `shell` 修正後，加回其餘 21 個工具 | 429；前後兩半各自都 429 |
| 前半去掉 `edit` | 通過 |
| 只加 `edit`：拿掉 `UTF-8`、只改參數名為 OpenCode 形式、只改寫參數描述，任一單項 | 429 |
| 只加 `edit`：參數名、參數描述與工具描述全部改寫 | 通過 |
| 後半把 `subagent`、`agent_fork` 的 `description` 參數改名 | 429 |

| `shell` 修正後，`edit`、`write`、`glob`、`grep`、`skill`、`web_fetch`（改名 `webfetch`）換成官方定義，其餘 DSH 工具不變 | 通過 |
| 同上，官方定義後接一段插件說明，`edit`／`write` 另保留 `sandbox_permissions`、`justification` | 通過 |
| 同上，但只換 `edit`、`write`；或只換 `edit`、`write`、`glob`、`grep` | 429 |
| 同上，六個都換，只有 `subagent` 保留 DSH 定義 | 通過 |

結論：閘門看的不是少數字句，單項修改不足以通過；有官方對應的工具改用官方定義即可，
DSH 獨有的工具（`goal`、`job_*`、`agent_fork`、`workflow` 等）不用改。系統提示與提醒訊息不是原因。
插件依此修改後，`pnpm compat --dsh 0.2.2-rc.5 --model deepseek-v4.1-flash-free` 的 L0 與 L1 通過（exit `0`）。

#### 各 DSH 工具實際呼叫（2026-11-27）

以 compat 建好的 headless 環境、`deepseek-v4.1-flash-free`、匿名路徑，每個工具一個任務，
看 headless JSON 的呼叫名稱、主機參數與 `status`，並檢查檔案或回覆內容：

| 工具 | 結果 |
| --- | --- |
| `read`、`shell`（compat L2） | 通過 |
| `edit`、`write`、`glob`、`grep`、`skill`、`web_fetch` | 通過；回傳呼叫還原為 DSH 名稱與參數 |
| `read_image`、`todo_write`、`create_goal`、`get_goal`、`job_list`、`job_output`（`shell` 背景執行）、`cwd_tool`（呼叫名 `working_directory`）、`subagent`、`wait_agent` | 通過 |
| `update_goal`、`job_kill`、`agent_fork`（呼叫名 `subagent_fork`）、`list_agents`、`send_message`、`workflow` | 通過（換 IP 後；原 IP 連官方 CLI 也回 `Free usage limit reached`） |
| MCP 工具（stdio 測試伺服器的 `mcp__codes__lookup_code`，含 `list_mcp_resources`、`list_mcp_resource_templates`） | 通過 |

`create_goal` 任務的第一輪正常完成；目標仍在進行，DSH 自行開始下一輪並中止，headless 因此回 exit `1`。
這是 DSH 目標驅動的行為，與工具轉換無關。

#### 2.6.0 擷取與實測（2026-12-17）

主請求指紋取自每日追蹤（linux-x64），和 2.5.1 比較。工具名稱與數量、標頭、`<env>` 欄位、
User-Agent 形式與端點都相同；差異只在工具文字：

| 官方改動 | 插件 |
|---|---|
| `grep` 的 `literal` 參數描述 | 跟進；現有的 pattern 轉換符合新描述 |
| `shell` 的 `timeout` 參數描述 | 跟進；只用在宿主沒有 shell 時的補位宣告 |
| `question`、`subagent`、`execute` 的工具描述 | 插件不採用這三個官方定義，不改 |

TLS 密碼套件以官方 macOS arm64 二進位檔（SHA-256 已核對）連到本機監聽器擷取，17 項與順序不變。

匿名實測，macOS、單一出口 IP、`deepseek-v4.1-flash-free`：

| 送出內容 | 結果 |
|---|---|
| 2.6.0 的 12 個官方工具，經插件的傳輸層送一次 | `200`，收到文字回覆 |
| 跟進後的插件，`pnpm compat --dsh 0.3.0-rc.2 --model deepseek-v4.1-flash-free --tools` | L0、L1、L2（read、shell）通過（exit `0`） |

沒有對照送出舊描述，所以不能說舊描述會被擋。其他模型、`grep` 的實際呼叫與補位 `shell` 未測。

#### 2.6.6 擷取與實測（2026-12-20）

主請求指紋取自每日追蹤（linux-x64），和 2.6.0 比較。工具名稱與數量、參數 schema、標頭、`<env>` 欄位、
User-Agent 形式與端點都相同；唯一差異是 `question` 的工具描述改回較短的措辭。插件不採用 `question`
的官方定義，不改。2.6.1–2.6.6 的 release notes 沒有提到標頭、端點、認證或 system prompt 的改動。

匿名實測，macOS、單一出口 IP、`deepseek-v4.1-flash-free`：

| 送出內容 | 結果 |
|---|---|
| 2.6.6 的 12 個官方工具，經插件的傳輸層送一次 | `200`，收到文字回覆 |
| 跟進後的插件，`pnpm compat --dsh 0.3.0-rc.2 --model deepseek-v4.1-flash-free --tools` | L0、L1、L2（read、shell）通過（exit `0`） |

TLS 密碼套件這次沒有擷取。其他模型、`grep` 的實際呼叫與補位 `shell` 未測。

#### 2.6.7 擷取與實測（2026-12-23）

主請求指紋取自每日追蹤（linux-x64），和 2.6.6 比較。工具名稱與數量、標頭、請求欄位、`<env>` 欄位、
User-Agent 形式與端點都相同；差異只在兩個工具：

| 官方改動 | 插件 |
|---|---|
| `read` 的 `limit` 由 `minimum: 0` 改為 `exclusiveMinimum: 0` | 跟進；只用在宿主沒有 `read` 時的補位宣告 |
| `execute` 的工具描述 | 插件不採用這個官方定義，不改 |

匿名實測，macOS、單一出口 IP、`deepseek-v4.1-flash-free`：

| 送出內容 | 結果 |
|---|---|
| 2.6.7 的 12 個官方工具，經插件的傳輸層送一次 | `200`，收到文字回覆 |
| 跟進後的插件，`pnpm compat --dsh 0.3.0-rc.2 --model deepseek-v4.1-flash-free --tools` | L0、L1、L2（read、shell）通過（exit `0`） |

L0 探測不帶宿主工具，送出的是補位 `read` 與 `shell`，所以包含新的 `limit`。沒有對照送出舊 schema，
所以不能說舊 schema 會被擋。TLS 密碼套件這次沒有擷取。其他模型與 `grep` 的實際呼叫未測。

### 經官方 CLI 中繼（原型，未採用）

用 `opencode serve` 承載 DSH 的工具往返，對真實 Zen 免費模型完成過一次，沒有被擋：

- 以自訂工具檔覆寫 `read`、`bash`，描述與參數 schema 與官方逐字相同；`execute` 改為呼叫本機橋接，
  橋接把呼叫交給宿主執行，結果回來後再交還 OpenCode。
- agent 只開 `read` 與 `bash`。一個回合同時呼叫兩者，結果正確；共兩次上游請求。
- 工具結果延遲 90 秒仍正常完成。改用 MCP 橋接時，預設 60 秒會逾時
  （`MCP error -32001`），需調高 `mcp.<name>.timeout`；自訂工具沒有這個限制。
- 只有 MCP 工具過不了准入；MCP 工具還會以 `<server>_<tool>` 之名呈現給模型。

限制：只測單一模型、單一 IP、兩個工具；`opencode run` 載入自訂工具時卡在啟動，
只有 `serve` 可用，原因未查；未涵蓋 Windows `pwsh`、壓縮與長對話。OpenCode 另外注入的系統提示約
1k token，且工具實際由 OpenCode 行程呼叫橋接，DSH 的工具名稱需要轉換。

## 目前插件採取的調整

- 以 OpenCode CLI 2.6.7 的端點、身份與追蹤標頭、時間編碼 session ID 與串流發出匿名請求；
  同一 DSH session 在行程內保留身份，沒有持久登入。
- 匿名請求將宿主的 `bash` 或 `pwsh` 呈現為 `shell`，並成對轉換 schema、歷史與回傳呼叫的
  工具名稱及 `file_path`／`path`、`timeoutMs`／`timeout` 參數。
- 缺少 `read` 或 `shell` 時補上實質宣告與不可呼叫說明；這些補位工具沒有宿主執行能力。
  呼叫不存在的工具時，在交給 DSH 前拒絕；保留呼叫端明確指定的工具選擇。
- 匿名請求的 `read`／`shell` 描述以 2.6.7 官方描述開頭，後接插件自己措辭的環境說明
  （純文字讀檔、shell 由宿主執行）；不送 DSH 的原始描述。補位工具使用官方參數 schema。
- 匿名請求把 DSH 的 `edit`、`write`、`glob`、`grep`、`skill`、`web_fetch` 以 2.6.7 官方定義宣告
  （`web_fetch` 名為 `webfetch`），保留宿主的 `sandbox_permissions`、`justification`；
  歷史與回傳呼叫的參數成對轉換。宿主做不到的官方參數：`grep` 的 `literal`、`caseSensitive`
  改寫進 pattern，其餘（`hidden`、`limit`、`format`、`timeout`）不交給宿主。
  宿主 grep 逐行搜尋，ripgrep 拒絕含換行的 pattern，所以跨行的 literal 改為各行的
  「或」：每個出現處都找得到，也會多出只含其中一行的結果。只有 `caseSensitive: false`
  才不分大小寫。
  宿主 shell 的 `description` 參數以 `summary` 宣告。
- 匿名請求在系統提示加入通用的 `<env>` 區塊（`Working directory:` 值不含宿主路徑），
  已有此區塊的提示不重複加入。
- 匿名請求把 DSH 的 `subagent_fork`、`working_directory` 以 `agent_fork`、`cwd_tool` 之名宣告，
  歷史與回傳的呼叫成對轉回原名；帶 key 的請求不改名。
- 在 Node 下，送往 Zen 的請求（`fetch` 與 `node:https`）提供官方 CLI 的 17 項 TLS 密碼套件；
  Bun 不處理。`DSH_OPENCODE_FREE_TLS_CIPHERS=default` 可關閉。
- 符合條件的匿名上下文壓縮請求替換系統提示，承載對話的使用者訊息不變。
  這是現有行為，尚不能證明提示替換是目前准入的必要條件。
- 帶 key 的請求不套用匿名工具與提示改寫。傳輸攔截範圍與隱私風險見
  [README](../README.zh-TW.md#安全與限制)。

## 未驗證事項

- 最小必要描述、schema 欄位、session 可接受的時間範圍與長 session 行為。
- 完整官方免費對話模型範圍的相容性驗收。
- 上述實測未涵蓋的 Web、Desktop、上下文壓縮與其他平台。
- `403 FreeTierError` 的完整判斷式；不能單憑此錯誤歸因為 IP、key 或模型下架。
- 免費層限額的計算單位（IP、機器、身份欄位皆未證實）；下節兩項訊號的完整判斷式與其他模型。
- 經官方 CLI 中繼的其他模型、平台與長對話行為。
- 各工具實測只涵蓋 `deepseek-v4.1-flash-free` 與 macOS；機房或 VPN 出口 IP 常已無免費額度，官方 CLI 同樣失敗。

## 再次診斷時

1. 先固定 DSH、插件、官方 CLI、Node 版本與模型，確認對照組真的收到非空回覆。
2. 使用隔離的設定與匿名身份；擷取時只保留必要的去敏訊號，不保存憑證或對話。
3. 每次只改一個條件；若改 session，維持 session 標頭與 cache key 一致。
4. 分開記錄 HTTP 狀態、文字回覆、工具往返與完整目標範圍，不能以 `200` 代替成功。
5. 新結果加上日期與驗證限制；真實上游請求須先取得明確授權。

完整宿主驗證依[相容性驗證指南](compat-run.md)。
