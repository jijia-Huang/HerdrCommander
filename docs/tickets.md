# 工作單（規格草稿）

> 狀態：第 0～9 節是 2026-12-11 與使用者討論定案的設計；第 10 節是還沒談的。實作進度見第 11 節（第 1 步在 `feat/tickets` 分支）。

## 0. 為什麼要做

- **跟 session 脫鉤**：session 掉了、context 壓縮、worker 掛了，事情做到哪不能跟著不見。
- **職位會變強**：職位＝SkillPool 的 profile。做事的經驗要能回流成職位的記憶，這條回流的管道就是「工作單 → 排程整理 → 記憶」。
- **記憶不再膨脹**：現在 profile 記憶裡大約一半是「某件事的決定、狀態」（例如「某批問題回報的處理決定」「某天測試伺服器沒開」），這些屬於工作單，不屬於記憶。

## 1. 原則

1. **不靠 AI 記得。** 系統看得到的事（派工、回報、完成、等背景工作）由系統自動寫；只有需要判斷的部分（進度、決定、經驗）交給 AI，而且由 hook 在對的時間點要求它寫。
2. **commander 的用法不變。** 開 worker、SendMessage、TaskStop 都照舊，工作單由插件在背後處理。
3. **Commander 與 SkillPool 解耦。** 兩邊不互相呼叫、不讀對方內部的檔案：
   - Commander 負責工作單的儲存、工具、CLI。
   - SkillPool 負責職位與記憶，程式裡不知道有工作單。
   - 「去哪裡查工作單」寫在 profile CLAUDE.md 的規則區（使用者的設定文字，不是 SkillPool 的程式）。
   - 排程整理的指示寫在排程任務的 prompt 裡。
4. **要查才查。** 工作單不整包載入 context；worker 只拿到單號，需要細節自己查。

## 2. 派工

- 開新 worker 時，插件**自動開一張新單**，commander 不用做任何事。
- 派工可以**選擇性**帶 `ticket: T-xxx`，接續同一張單（例如前一個 worker 掛了，重開一個接著做）。Agent 工具不能加參數，所以寫在任務的**第一行** `ticket: T-12`（插件會拿掉這行再交給 worker）；`herdr_worker_spawn` 用 `ticket` 欄位。規則：
  - 同一張單**同時只能有一個 worker**。指定的單已經有活著的 worker → 拒絕，提示改用 SendMessage。
  - 指定**已結束**的單 → 重新開啟（狀態回到「進行中」，紀錄寫一筆「重新開啟」），跟現在 `keepResult` 重開 job 的做法一致。
  - 單號**不存在** → 報錯，不自動開新單。
- 開 worker 的結果、worker 的回報通知都附上單號，commander 不用另外查。
- 一張單可以對應多個 job（每次派工、每次 SendMessage 都是一個 job）；單活得比 job、session、herdr space 都久。

## 3. 單號怎麼傳到 worker

- 單號格式 `T-123`，全域流水號，由系統發號。
- worker 的**第一則訊息**開頭附上單號，例如 `[T-123] …`，並提示可以用 `ticket_get` 查內容。
- 之後 commander 傳給 worker 的**每一則訊息**，插件都自動在開頭加上單號。commander 寫訊息時不用自己加；worker 就算經過壓縮，下一則訊息也會再看到。
- `ticket_update` **預設更新 worker 自己綁的那張**，就算 worker 忘了單號也不會改錯。
- 不使用 `SessionStart` 或 `prompt.compose` 送工作單內容（`prompt.compose` 在使用者的環境會被 cc-plugin-sec-default 跳過）。

## 4. 內容

一張單一個 markdown 檔 `tickets/T-123.md`，人可以直接打開看。完整回覆另存在 `tickets/T-123.log.jsonl`。

```markdown
---
id: T-123
title: 結帳流程改版                    # 取自派工的 description
folder: D:\proj\shop                    # worker 的工作資料夾
role: skillpool/web                     # 用什麼開的 worker；一般 claude-worker 為空
status: 進行中                          # 工作狀態（第 5 節）
worker: t2w                             # 目前綁定的 worker，沒有就空
related: [T-120]
created: 2026-12-11 14:02
updated: 2026-12-11 16:40
consolidated: 2026-12-10 23:00          # 排程最後一次整理它的時間
---
## 任務
（派工時的任務原文；重新開啟時附上新的指示）

## 進度
（worker 寫，每次覆蓋：做完什麼、現在卡在哪、下一步）

## 決定
- 2026-12-11 15:10 結帳按鈕固定在畫面底部（使用者定案）

## 經驗
- 2026-12-11 15:30 e2e 測試前要先跑 migrate，不然測試資料庫是舊的

## 紀錄
- 12-11 14:02 派工（job-…）
- 12-11 15:10 回報：「按鈕已改…」（前一兩百字）
- 12-11 15:12 等背景工作：Monitor
- 12-11 16:40 進度更新
```

| 區塊 | 誰寫 | 怎麼寫 |
|---|---|---|
| 檔頭、任務、紀錄 | 系統 | 派工、回報、等背景工作、完成、重新開啟時自動寫 |
| 進度 | worker | **覆蓋**：永遠只有當下的狀態，不會越寫越長 |
| 決定、經驗 | worker | **追加**：每條由工具自動加上時間 |

- worker 只能透過 `ticket_update` 改這三塊；直接 Edit／Write 工作單檔案會被 mod 擋下（跟 SkillPool 擋 profile 規則區同一種做法），確保格式不壞。
- 「經驗」保留：worker 當下最清楚哪裡踩了雷。

## 5. 狀態

分兩種，不混在一起。

**活動狀態**：系統從 job 推算，沒有人維護。
- 工作中、等背景工作、等指示、沒有 worker

**工作狀態**：

| 狀態 | 誰改 | 說明 |
|---|---|---|
| 進行中 | 系統 | 開單、重新開啟時的預設 |
| 卡住 | worker | 必須附原因（等使用者、等別人、等外部） |
| 待確認 | worker | worker 認為做完了 |
| 完成 | 系統 | worker 被關掉（TaskStop）時是「待確認」→ 自動改成完成 |
| 放棄 | commander 或使用者 | 明確說不做了 |

- worker **不能**自己改成「完成」，最多到「待確認」。
- worker 被關掉時是「進行中」或「卡住」→ 單保持原狀，之後用單號指定就能接著做。
- 改成「卡住」或「待確認」時，`ticket_update` **必須同時寫進度**，否則拒絕。所以單結束或卡住的那一刻，進度一定是最新的。

## 6. 提醒更新：Stop hook

- 規則只有一條：**這一輪做了 5 分鐘以上，而且這一輪沒有更新過進度 → 擋一次**，提示「先更新 T-123 的進度再結束」。
- 同一輪只擋一次，不會卡死。
- 快問快答（例如 commander 問「你現在在幹嘛」）不會被擋。
- 5 分鐘是起始值，用過再調。
- ⚠ 要先實測：Stop 事件傳不到 mod（2026-12-10 實測），所以要用傳統的 hooks.json Stop 指令 hook；要確認它能跟 mod 放在同一個插件、`decision: block` 在使用者的環境有效。

## 7. 查詢與權限

- 工具：`ticket_list`（依資料夾、職位、狀態、關鍵字查）、`ticket_get(單號)`、`ticket_update`。
- 同樣的功能也提供 CLI（`node …/bridge/cli.mjs ticket …`），讓不在 herdr 裡的 session 和排程整理也能用。
- 權限：

| | 讀 | 改 |
|---|---|---|
| worker | 全部 | 只有自己綁的那張（進度、決定、經驗、卡住／待確認） |
| commander、使用者 | 全部 | 全部（包括放棄、改標題、關聯） |

- 記憶裡可以引用單號，例如「大獎預兆倍數一律用 GetNowTotalBet（見 T-123）」。記憶只寫結論，細節留在單裡。

## 8. 排程整理

- **觸發**：HerdrScheduler，**每個職位一個排程，每天一次**，`command: ["skillpool", "<職位>"]`、`reuse: "fresh"`（每次關掉上一次的 pane、開全新的 session）。沒有新東西就直接結束。
- **沒有職位的單跳過**（一般 `claude-worker` 開的單）；它們的經驗留在單裡，要用時可以查。
- **處理範圍**：

| 內容 | 什麼時候處理 |
|---|---|
| 經驗 | 上次整理之後新加的都處理，不管單有沒有結束 |
| 決定 | 只在單結束（完成／放棄）時處理 |
| 進度、紀錄 | 只當判斷的參考 |

- **分類**：兩個問題依序問（2026-12-11 用一個專案的 27 個記憶檔試過，幾乎沒有分不清的）：
  1. 「這件事做完之後，下次在這裡做別的事還需要知道嗎？」不需要 → 不收，留在單裡。
  2. 「換一個資料夾還成立嗎？」

| 判斷 | 寫到哪 |
|---|---|
| 換資料夾也成立 | 職位的跨專案記憶 `memory/_global/`（一個事實一個檔＋`MEMORY.md` 索引，SkillPool 0.4.3 起） |
| 換資料夾也成立，而且每次都要記著、一句話講得完的偏好或糾正 | profile CLAUDE.md 的「## 跨專案記憶」 |
| 只在這個專案成立 | 單的 `folder` 那個資料夾的專案記憶 |
| 只跟這件事有關、程式或 git 裡已經有、已經過時 | 不收，留在單裡 |

- **寫入原則**：每條附單號；先找同主題的條目，有就更新，矛盾以新的為準並記下原因；這次有動到的資料夾，`MEMORY.md` 太長就順手合併、刪掉過時的。
- **專案記憶的位置由 SkillPool 換算**（包括 worktree 對回主資料夾）。打算請 SkillPool 加一個公開指令，例如 `skillpool where <職位> <資料夾>`，回傳記憶資料夾。
- **標記**：
  1. `ticket consolidate-begin <職位>`：系統挑出這次要處理的內容，給一個批次編號。
  2. `ticket consolidate-done <批次>`：系統標成已整理（更新 `consolidated`），並在每張單的紀錄寫一行「已整理到某處」。

  忘了第二步，下次會再處理同一批；因為寫入前一定先找同主題的條目，結果是更新而不是重複新增。
- **全自動，留報告**：每次寫 `consolidation/<日期>-<職位>.md`，列出哪條寫進哪裡、哪條沒收和原因、哪些舊記憶被合併或刪除。

## 9. 存放位置與發號

### 位置

`%USERPROFILE%\.agent-work\`，可用環境變數 `AGENT_WORK_DIR` 改到別處。

- 名字中立：不帶 Commander 也不帶 SkillPool，profile CLAUDE.md 裡寫這個路徑不會造成耦合。
- 不放 `%LOCALAPPDATA%`：那裡一般放快取，不會被備份；工作單是要長期累積的歷史。
- 不放各專案資料夾：工作用的 repo 常跟同事共用，worktree 也會讓單散落各處。

```
.agent-work\
  .git\                 ← 本身是一個 git repo
  tickets\
    T-123.md            ← 工作單本體（人看的）
    T-123.log.jsonl     ← 完整回覆紀錄（系統寫，一行一筆）
  consolidation\
    2026-12-11-web.md           ← 排程整理報告
  index.json            ← 所有單的摘要快取（系統維護）
```

- 單**平放在 `tickets\`**，不分年份或狀態：單號直接對到檔名。
- `index.json` 存每張單的 `id`、`title`、`folder`、`role`、`status`、`updated`，讓 `ticket_list` 不用每次打開所有檔案。每次寫入時順便更新；它只是快取，壞了或刪了可以從檔案重建，不是需要維護的狀態。
- `index.json`、`*.lock` 不進 git（`.gitignore`）。

### git

- `.agent-work` 第一次使用時由系統 `git init`。
- **排程整理每次跑完提交一次**（`consolidate-done` 時），提交訊息寫職位和處理的單號。這樣工作單、整理報告、單的每次變動都有歷史。
- 要備份就推到私人 repo，系統不自動推。
- 多個職位的整理排程可能同時跑：提交前先拿 `.agent-work\commit.lock`，避免兩個 `git commit` 撞在一起。

### 發號

- 單號 `T-<n>`，從 `T-1` 開始，不補零。只在這台電腦上不重複；以後要多台電腦或跟同事共用，再改成帶前綴（例如 `T-A123`）。
- **搶檔名發號，不用計數器檔**：
  1. 取目前最大的號碼 N（從 `index.json`，或掃檔名）。
  2. 用「只在檔案不存在時才建立」（`fs.open(path, 'wx')`）建立 `T-(N+1).md`。這是作業系統保證的原子操作，多個程序同時搶只有一個會成功。
  3. 搶輸（`EEXIST`）就試 N+2，以此類推。
- 沒有計數器檔會壞掉或不同步，也不需要鎖。

### 同時寫同一張單

系統事件（回報、等背景工作）和 worker 的 `ticket_update` 可能同時寫同一張單：

- **改 `T-123.md`**：先用搶檔名的方式拿 `T-123.lock` → 讀出、修改 → 寫到暫存檔再改名蓋掉原檔 → 刪鎖。鎖超過幾秒沒放視為殘留，直接清掉。沿用 Commander job store 的做法。
- **追加 `T-123.log.jsonl`**：一次附加一行，不需要鎖。

## 10. 還沒談的

1. **現有記憶的清理**：跨專案的部分已完成（2026-12-11：放錯在專案記憶裡的工具和平台手法，已搬進職位的 `memory/_global/`）。還剩：一些記憶檔裡的過程細節要不要轉成已結束的歷史單，等工作單系統有了再做。
2. **Codex worker**：要不要套用同一套；Codex 支援 hooks.json 的 Stop 事件，但要實測。
3. **實作順序**：Commander、SkillPool、排程各自要改什麼，先做哪個。
4. **commander 直接改 profile CLAUDE.md 的例外（`memoryBesideClaudeMd`）**：這是目前 Commander 與 SkillPool 唯一的緊耦合點。排程整理由 SkillPool 的 session 寫記憶之後，這個例外是否還需要。

## 11. 實作進度

### 第 1 步：發號、存單、工具（2026-12-11，`feat/tickets`，尚未合併）

- `bridge/lib/tickets.mjs`：存放、格式、發號、鎖、`index.json`。
- `ops.mjs` 改了以下幾處：
  - **派工**：自動開單，或接續指定的單。指定的單不存在、或上面還有活著的 worker，會在建立任何紀錄之前就拒絕。worker 沒經過 TaskStop 就死掉時，會用 `pane get` 確認 pane 真的不在了，才讓別人接手。
  - **加上單號**：送給 worker 的文字前面加 `[T-n]`。單號只在送出時加上，不存進 job 本身，所以重開的 job 不會出現兩次單號。
  - **系統紀錄**：派工、指示、回報、等背景工作、這一輪停了沒回報、啟動失敗、關閉時，都會寫一行紀錄。完整文字寫在 `T-n.log.jsonl`。
  - **TaskStop**：關掉 worker 時，「待確認」會變成「完成」，並解除綁定。
  - 工作單寫入失敗一律不影響 job 的流程。
- 新的 bridge 指令：`ticket-get`、`ticket-list`、`ticket-update`。mod 會把它們註冊成 `ticket_*` 工具，內容一律從 stdin 傳，沒有長度限制。
- `role` 由啟動器名稱和參數值組成（例如 `skillpool/web`），程式裡不認得 SkillPool。
- mod 會擋直接 Write／Edit 工作單資料夾，所有角色都擋，herdr 以外的 session 也擋。
- 修正：CLI `--args-stdin` 現在會去掉 PowerShell 管線多加的 BOM。
- 測試：bridge 93 項全過，其中新增 9 項，包括格式能完整保留各種文字、8 個程序同時發號、權限、接續、死掉的 worker。mod 73 項中過 72 項，新增 5 項；唯一失敗的「原生 TaskStop 被權限拒絕」在改動前就會失敗。型別檢查通過。

已知缺口與刻意不做的：

1. 使用者在 worker 的 pane 裡直接打字，或 commander 繞過 bridge、用原生 SendMessage 回覆通知（`peerMessage`）時，訊息不會加上 `[T-n]`：這兩種情況都不經過 bridge 的送出流程。
2. Codex worker 還沒有工作單、單號和工具，留待第 10 節第 2 項決定。
3. `.agent-work` 的 `git init` 和提交，跟排程整理一起放到第 3 步做。目前只會建 `.gitignore`。
4. Stop hook 提醒是第 2 步。
5. 還沒有實機跑過：目前用的是已安裝的 0.5.1，這一版只在測試裡跑過。
6. 第 5 節的「活動狀態」（工作中、等背景工作、等指示、沒有 worker）還沒推算，`ticket_get`／`ticket_list` 只顯示工作狀態。
7. worker 沒經過 TaskStop 就死掉時，單上的 `worker` 欄位會留著舊的 id，要等下一個 worker 接手（派工時會確認 pane 已不在）才會換掉。
8. 單在「待確認」時又收到新的指示，狀態不會自動改回「進行中」；這時關掉 worker，單會被標成「完成」。要不要在收到新指示時自動改回，待決定。

