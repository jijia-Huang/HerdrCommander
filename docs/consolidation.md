# 排程整理：工作單 → 職位記憶

工作單的經驗與決定，每天由排程整理進職位（SkillPool profile）的記憶。設計見 [tickets.md](tickets.md) 第 8 節。

程式只提供兩個指令，**怎麼判斷、寫到哪裡**都寫在排程的 prompt 裡：

| 指令 | 做什麼 |
|---|---|
| `ticket-consolidate-begin {"role":"<職位>"}` | 挑出這個職位要整理的內容：上次整理後新加的經驗（單有沒有結束都算）、已結束的單的決定。附上進度和任務供判斷。給一個批次編號和報告路徑；沒有新東西時 `batch` 是 `null`。 |
| `ticket-consolidate-done {"batch":"…","notes":{"T-3":"寫到哪"}}` | 把這批標成已整理（更新 `consolidated`），每張單的紀錄寫一行「已整理」，然後把 `.agent-work` 提交進 git（第一次會先 `git init`）。做兩次不會重複。 |

兩個指令都透過 `%USERPROFILE%\.agent-work\ticket.mjs` 執行。這個檔由插件維護，插件更新、安裝位置變了，它會跟著改，所以排程的 prompt 寫這個路徑就好。

## 排程設定（每個職位一個）

| 欄位 | 值 |
|---|---|
| `id` | `consolidate-<profile>` |
| `when` | 每天一次，例如 `0 23 * * *` |
| `command` | `["skillpool", "<profile>"]` |
| `reuse` | `fresh`（每次全新的 session） |
| `cwd` | 任何存在的資料夾，例如使用者家目錄。記憶的位置由 `skillpool where` 依單的資料夾換算，跟 cwd 無關 |
| `on_missed` | `run_once` |

## prompt 範本

把 `<profile>` 換成 profile 名稱。職位寫成 `skillpool/<profile>`，也就是啟動器名稱加參數值。

```text
你是 <profile> 職位的記憶整理排程，全程自動，不用問人。指令都用 Bash（Git Bash）執行。

1. 執行：node "$USERPROFILE/.agent-work/ticket.mjs" ticket-consolidate-begin '{"role":"skillpool/<profile>"}'
   結果的 batch 是 null 就直接結束，不用寫報告。
2. 逐張看結果裡的單。每一條「經驗」（lessons）和「決定」（decisions）依序問兩個問題：
   a. 這件事做完之後，下次在這裡做別的事，還需要知道嗎？不需要 → 不收，留在單裡。
   b. 換一個資料夾還成立嗎？
   依答案決定寫到哪：
   - 換資料夾也成立 → 跨專案記憶（下面的 global_memory）
   - 換資料夾也成立，而且是每次都要記著、一句話講得完的偏好或糾正 → claude_md 的「## 跨專案記憶」
   - 只在這個專案成立 → 那個專案的記憶（下面的 project_memory）
   - 只跟這件事有關、程式或 git 裡已經有、已經過時 → 不收
   記憶的位置：skillpool where <profile> "<單的 folder>"
   它會回傳 JSON，裡面有 project_memory、global_memory、claude_md。
3. 寫入原則：
   - 照 SessionStart 給你的記憶規則：一個事實一個檔，並更新該資料夾的 MEMORY.md 索引。
   - 每條附上單號，例如「（見 T-12）」。
   - 先找同主題的條目，有就更新，不要新增重複的；內容矛盾時以新的為準，並記下原因。
   - 這次動到的資料夾，MEMORY.md 太長就合併相近的條目，刪掉過時的。
   - 進度、任務只當判斷的參考，不寫進記憶。
4. 把報告寫到 begin 結果的 report 路徑。報告要列出：
   - 哪條寫進哪裡
   - 哪條沒收，以及原因
   - 哪些舊記憶被合併或刪除
5. 執行：node "$USERPROFILE/.agent-work/ticket.mjs" ticket-consolidate-done --args-stdin
   用 stdin 傳入 {"batch":"<批次>","notes":{"T-12":"寫到哪（一行）",...}}。
   結果的 commit.committed 不是 true 時，把 error 寫進報告。
```

忘了第 5 步時，下次整理會再處理同一批。因為第 3 步規定寫入前先找同主題的條目，結果只會更新、不會重複新增。

## profile CLAUDE.md 規則區（「去哪裡查工作單」）

這段寫在 profile 自己的設定文字裡。SkillPool 的程式不需要知道工作單：

- **新的 profile**：放進使用者自訂的預設 CLAUDE.md（SkillPool 0.4.4 起，`skillpool template` 看位置，`skillpool save <草稿.md> --template` 存），之後 `skillpool new` 建的 profile 都會有。要放在「## 跨專案記憶」上面。
- **既有的 profile**：照 SkillPool 改規則區的方式，`skillpool save <草稿.md> --name <profile>`，先看 diff 再 `--force`。

內容：

```markdown
## 工作單
- 做過的事記在工作單（`%USERPROFILE%\.agent-work\tickets\T-<n>.md`）。想知道某件事以前怎麼做、做到哪，用 ticket_list 查（可依資料夾、職位、關鍵字），再用 ticket_get 看內容。
- 沒有這兩個工具時，改用 `node "%USERPROFILE%\.agent-work\ticket.mjs" ticket-list '{"folder":"<資料夾>"}'`。
- 記憶裡的「（見 T-12）」指的就是那張單，要細節時再查。
```
